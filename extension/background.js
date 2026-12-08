// Optional helper: open/focus a YouTube tab if none exists.
// The content script owns the WebSocket bridge while a YouTube page is open.

async function findYouTubeTab() {
  const tabs = await chrome.tabs.query({
    url: ['*://www.youtube.com/*', '*://youtube.com/*', '*://m.youtube.com/*'],
  });
  if (!tabs.length) return null;
  return tabs.find((t) => t.active) || tabs[0];
}

chrome.action.onClicked.addListener(async () => {
  const tab = await findYouTubeTab();
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: 'https://www.youtube.com/', active: true });
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  const tab = await findYouTubeTab();
  if (!tab) await chrome.tabs.create({ url: 'https://www.youtube.com/', active: false });
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.action !== 'focusYouTube' || !sender.tab) return;
  (async () => {
    await chrome.tabs.update(sender.tab.id, { active: true });
    await chrome.windows.update(sender.tab.windowId, { focused: true });
    reply({ ok: true });
  })().catch((e) => reply({ error: e.message }));
  return true;
});

// Only tabs on the exact YouTube domain or its subdomains are eligible.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.action === 'reloadExtension') {
    reply({ ok: true, reloading: true });
    setTimeout(() => chrome.runtime.reload(), 250);
    return;
  }
  if (msg.action !== 'cleanupYouTube' || !sender.tab) return;
  (async () => {
    const keep = sender.tab.id;
    const tabs = await chrome.tabs.query({});
    const remove = tabs.filter((t) => {
      if (t.id === keep || !t.url) return false;
      try {
        const h = new URL(t.url).hostname;
        return h === 'youtube.com' || h.endsWith('.youtube.com');
      } catch {
        return false;
      }
    }).map((t) => t.id);
    if (remove.length) await chrome.tabs.remove(remove);
    reply({ ok: true, kept: keep, closed: remove.length });
  })().catch((e) => reply({ error: e.message }));
  return true;
});

async function reloadYouTubeTabs() {
  const tabs = await chrome.tabs.query({
    url: ['*://www.youtube.com/*', '*://youtube.com/*', '*://m.youtube.com/*'],
  });
  for (const t of tabs) {
    try { await chrome.tabs.reload(t.id); } catch (_) {}
  }
}
chrome.runtime.onInstalled.addListener(() => { reloadYouTubeTabs(); });

// Tells a YouTube tab its own Chrome tab id and window, so the remote can list
// every open YouTube tab and control the one you pick.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || msg.action !== 'whoAmI' || !sender.tab) return;
  reply({ tabId: sender.tab.id, windowId: sender.tab.windowId, index: sender.tab.index });
});

// ------------------------------------------------------------ Fullscreen
// Used by the remote's Fullscreen button. Puts the browser window that holds
// the controlled YouTube tab into Chrome's fullscreen (F11 style) on the
// monitor that window is on, and remembers the window's previous state so
// exiting puts it back. The server adds a short marker to the tab title so it
// can find this window on Windows and minimize the other windows.
const FS_KEY = 'ytRemoteFullscreenWindow';
const fsWatched = new Map(); // windowId -> tabId

async function fsRemember(windowId, tabId, prevState) {
  await chrome.storage.local.set({ [FS_KEY]: { windowId, tabId, prevState } });
}
async function fsSaved() {
  const r = await chrome.storage.local.get([FS_KEY]);
  return (r && r[FS_KEY]) || null;
}

async function fsPrepare(tabId, marker) {
  const tab = await chrome.tabs.get(tabId);
  const win = await chrome.windows.get(tab.windowId);
  await chrome.tabs.update(tabId, { active: true });
  // Remember the state to go back to before anything changes it.
  await fsRemember(win.id, tabId, win.state === 'minimized' || win.state === 'fullscreen' ? 'maximized' : win.state);
  if (win.state === 'minimized') {
    await chrome.windows.update(win.id, { state: 'normal' });
  }
  try { await chrome.windows.update(win.id, { focused: true }); } catch (_) {}
  try {
    await chrome.tabs.sendMessage(tabId, { action: 'fsMarkTitle', marker });
  } catch (_) {}
  const after = await chrome.windows.get(win.id);
  return { ok: true, windowId: win.id, state: win.state === 'minimized' ? 'normal' : win.state, currentState: after.state };
}

async function fsEnter(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const win = await chrome.windows.get(tab.windowId);
  const saved = await fsSaved();
  const prevState = saved && saved.windowId === win.id ? saved.prevState : (win.state === 'fullscreen' ? 'maximized' : win.state);
  await fsRemember(win.id, tabId, prevState === 'minimized' ? 'normal' : prevState);
  fsWatched.set(win.id, tabId);
  if (win.state !== 'fullscreen') await chrome.windows.update(win.id, { state: 'fullscreen' });
  try { await chrome.windows.update(win.id, { focused: true }); } catch (_) {}
  const after = await chrome.windows.get(win.id);
  return { ok: true, windowId: win.id, state: after.state, prevState };
}

async function fsExit(tabId) {
  const saved = await fsSaved();
  // Prefer the window we put in fullscreen; only fall back to the sender's window.
  let windowId = saved ? saved.windowId : null;
  if (windowId == null && tabId != null) {
    try { windowId = (await chrome.tabs.get(tabId)).windowId; } catch (_) {}
  }
  if (windowId == null) return { ok: true, restored: false };
  fsWatched.delete(windowId);
  let restored = false;
  try {
    const win = await chrome.windows.get(windowId);
    if (win.state === 'fullscreen') {
      const prev = saved && saved.prevState && saved.prevState !== 'fullscreen' && saved.prevState !== 'minimized' ? saved.prevState : 'maximized';
      await chrome.windows.update(windowId, { state: prev });
    }
    restored = true;
  } catch (_) {}
  await chrome.storage.local.remove([FS_KEY]);
  return { ok: true, restored };
}

// The user left fullscreen on the PC (F11 or Esc): tell the server so it can
// bring back the windows it minimized.
chrome.windows.onBoundsChanged.addListener(async (win) => {
  if (win.state === 'fullscreen') return;
  if (!fsWatched.has(win.id)) {
    // The service worker may have restarted; fall back to the saved record.
    const saved = await fsSaved();
    if (!saved || saved.windowId !== win.id) return;
    fsWatched.set(win.id, saved.tabId);
  }
  const tabId = fsWatched.get(win.id);
  fsWatched.delete(win.id);
  await chrome.storage.local.remove([FS_KEY]);
  try { await chrome.tabs.sendMessage(tabId, { action: 'fsUserExited' }); } catch (_) {
    // The tab may be gone; any connected YouTube tab can pass the message on.
    const tabs = await chrome.tabs.query({ url: ['*://www.youtube.com/*', '*://youtube.com/*', '*://m.youtube.com/*'] });
    for (const t of tabs) { try { await chrome.tabs.sendMessage(t.id, { action: 'fsUserExited' }); break; } catch (_) {} }
  }
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || !sender.tab) return;
  if (msg.action === 'fsPrepare') {
    const marker = typeof msg.marker === 'string' && /^[A-Za-z0-9]{6,40}$/.test(msg.marker) ? msg.marker : '';
    fsPrepare(sender.tab.id, marker).then(reply).catch((e) => reply({ error: e.message }));
    return true;
  }
  if (msg.action === 'fsEnter') {
    fsEnter(sender.tab.id).then(reply).catch((e) => reply({ error: e.message }));
    return true;
  }
  if (msg.action === 'fsExit') {
    fsExit(sender.tab.id).then(reply).catch((e) => reply({ error: e.message }));
    return true;
  }
});
