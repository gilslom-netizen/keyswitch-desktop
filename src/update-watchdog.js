// update-watchdog.js - KeySwitch Desktop
// =============================================================================
// A background update quits the app and hands over to the NSIS installer,
// which is supposed to relaunch it. If anything in between fails (the
// installer aborts, cannot replace a locked file, is never spawned), nothing
// brings the app back: a tray app launched at login stays dead until the next
// reboot, and the user just notices that nothing gets corrected any more.
// That happened in real use with 1.6.2 -> 1.7.3, with no trace left behind.
//
// So before quitting to install, the app starts a small detached watchdog. It
// waits long enough for a normal install (about 40 s) to finish and relaunch
// the app, then starts the installed executable with --hidden — the old
// version if the install failed, the new one if only the relaunch did. If the
// app is already running, the single-instance lock makes this second launch
// quit at once, and main.js ignores a --hidden second instance (no window).
//
// It deliberately does not ask "is it running?" first: tasklist hangs in a
// detached process with no console (measured: no output after 10 s), so that
// check would either stall or always read as "not running".
//
// Pure functions here so the command can be tested without Electron.
// =============================================================================
'use strict';

const path = require('path');

const WATCHDOG_DELAY_SECS = 180;

// cmd.exe line for the watchdog. `ping -n` is the wait because `timeout`
// refuses to run without a console ("Input redirection is not supported"),
// and this process is detached and hidden.
function watchdogCommand(exePath, delaySecs = WATCHDOG_DELAY_SECS) {
  if (!exePath || !path.win32.isAbsolute(exePath) || /["%^&|<>\r\n]/.test(exePath)) return null;
  const secs = Math.max(1, Math.round(delaySecs));
  return `ping -n ${secs + 1} 127.0.0.1 >nul & start "" "${exePath}" --hidden`;
}

// Starts the watchdog. Returns true if it was spawned. Never throws: failing
// to arm the safety net must not stop the update itself.
function armUpdateWatchdog({ exePath, spawn, log, delaySecs } = {}) {
  try {
    const cmd = watchdogCommand(exePath, delaySecs);
    if (!cmd) { log && log(`watchdog not armed: unusable exe path ${exePath}`); return false; }
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true
    });
    if (child && typeof child.unref === 'function') child.unref();
    log && log(`watchdog armed (${delaySecs || WATCHDOG_DELAY_SECS}s) for ${exePath}`);
    return true;
  } catch (e) {
    log && log(`watchdog spawn failed: ${e && e.message}`);
    return false;
  }
}

module.exports = { watchdogCommand, armUpdateWatchdog, WATCHDOG_DELAY_SECS };
