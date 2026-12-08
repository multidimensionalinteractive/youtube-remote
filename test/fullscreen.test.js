'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const F = require('../lib/fullscreen-core');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

describe('fullscreen helper arguments', () => {
  it('builds find arguments with a valid marker', () => {
    const a = F.helperArgs('s.ps1', 'find', { marker: 'YTRFSabc123', stateFile: 'x.json' });
    assert.deepEqual(a.slice(5), ['-Mode', 'find', '-Marker', 'YTRFSabc123', '-StateFile', 'x.json']);
  });
  it('rejects markers that could inject arguments', () => {
    for (const bad of ['', 'short', 'abc def', '-Command', 'a;b', 'x'.repeat(41), '$(calc)']) {
      assert.throws(() => F.helperArgs('s.ps1', 'find', { marker: bad }), /Invalid marker/);
    }
  });
  it('only accepts numeric window handles for minimize', () => {
    assert.deepEqual(F.helperArgs('s.ps1', 'minimize', { target: '12345' }).slice(-2), ['-Target', '12345']);
    assert.throws(() => F.helperArgs('s.ps1', 'minimize', { target: '12; rm' }), /Invalid target/);
    assert.throws(() => F.helperArgs('s.ps1', 'minimize', {}), /Invalid target/);
  });
  it('rejects unknown modes', () => {
    assert.throws(() => F.helperArgs('s.ps1', 'killall'), /Unknown/);
  });
  it('loads a saved session and ignores junk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytr-fs-'));
    const f = path.join(dir, 's.json');
    assert.deepEqual(F.loadSession(f), { on: false, tabKey: null, windowId: null });
    fs.writeFileSync(f, JSON.stringify({ on: true, tabKey: 't12', windowId: 5 }));
    assert.deepEqual(F.loadSession(f), { on: true, tabKey: 't12', windowId: 5 });
    fs.writeFileSync(f, '\uFEFF' + JSON.stringify({ on: true, tabKey: '../x', windowId: 'a' }));
    assert.deepEqual(F.loadSession(f), { on: true, tabKey: null, windowId: null });
    fs.writeFileSync(f, 'not json');
    assert.equal(F.loadSession(f).on, false);
  });
});

describe('fullscreen wiring', () => {
  const server = read('server.js');
  const content = read('extension/content.js');
  const background = read('extension/background.js');
  const html = read('public/index.html');
  const ps = read('scripts/fullscreen-windows.ps1');

  it('server exposes toggleFullscreen through the authenticated command endpoint', () => {
    assert.match(server, /'selectTab', 'toggleFullscreen',/);
    assert.match(server, /if \(action === 'toggleFullscreen'\) return toggleFullscreen\(\);/);
    assert.match(server, /if \(msg && msg\.type === 'fullscreenExited'\)/);
  });
  it('fullscreen targets the controlled tab only', () => {
    assert.match(server, /const sel = tabs\.selected\(\);\n  if \(!sel \|\| !sel\.socket\) throw new Error\('No YouTube tab is connected/);
    assert.match(server, /await callBridgeOn\(sel\.socket, 'fsPrepare'/);
  });
  it('extension uses Chrome window fullscreen and restores the previous state', () => {
    assert.match(background, /chrome\.windows\.update\(win\.id, \{ state: 'fullscreen' \}\)/);
    assert.match(background, /chrome\.windows\.update\(windowId, \{ state: prev \}\)/);
    assert.match(background, /chrome\.windows\.onBoundsChanged/);
  });
  it('content script stretches the player with CSS and can clear the title marker', () => {
    assert.match(content, /yt-remote-video-fs/);
    assert.match(content, /function fsUnmarkTitle\(\)/);
    assert.match(content, /fsServerEvent\('fullscreenExited'\)/);
  });
  it('phone UI has the Fullscreen toggle', () => {
    assert.match(html, /id="btnFullscreen"/);
    assert.match(html, /command\('toggleFullscreen'\)/);
    assert.match(html, /function renderFullscreen\(on\)/);
  });
  it('windows helper validates its mode and skips the desktop and taskbar', () => {
    assert.match(ps, /ValidateSet\('find','minimize','restore','list'\)/);
    assert.match(ps, /'Shell_TrayWnd'/);
    assert.match(ps, /'Progman'/);
  });
  it('fullscreen state files are git-ignored', () => {
    const gi = read('.gitignore');
    assert.match(gi, /^\.fullscreen-windows\.json$/m);
    assert.match(gi, /^\.fullscreen-windows\.json\.session\.json$/m);
  });
});
