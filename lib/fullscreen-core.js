'use strict';

// Small pure helpers for the Fullscreen button: validates the arguments passed
// to scripts/fullscreen-windows.ps1 and loads the saved fullscreen session.

const fs = require('fs');

const MODES = new Set(['find', 'minimize', 'restore', 'list']);

function isMarker(marker) {
  return typeof marker === 'string' && /^[A-Za-z0-9]{6,40}$/.test(marker);
}

function isHwnd(value) {
  return typeof value === 'string' && /^\d{1,20}$/.test(value);
}

// Builds the argv for powershell.exe. Every value is validated, so nothing from
// a request can turn into extra PowerShell arguments or commands.
function helperArgs(scriptPath, mode, options = {}) {
  if (!MODES.has(mode)) throw new Error('Unknown windows helper mode');
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Mode', mode];
  if (mode === 'find') {
    if (!isMarker(options.marker)) throw new Error('Invalid marker');
    args.push('-Marker', options.marker);
  }
  if (mode === 'minimize') {
    if (!isHwnd(String(options.target || ''))) throw new Error('Invalid target window');
    args.push('-Target', String(options.target));
  }
  if (options.stateFile) args.push('-StateFile', String(options.stateFile));
  return args;
}

function loadSession(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (j && j.on === true) {
      return {
        on: true,
        tabKey: typeof j.tabKey === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(j.tabKey) ? j.tabKey : null,
        windowId: Number.isInteger(j.windowId) ? j.windowId : null,
      };
    }
  } catch (_) {}
  return { on: false, tabKey: null, windowId: null };
}

module.exports = { helperArgs, loadSession, isMarker, isHwnd, MODES };
