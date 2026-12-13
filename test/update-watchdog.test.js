// update-watchdog.test.js - the safety net that relaunches the app if a
// background update quits it and the installer never brings it back.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { watchdogCommand, armUpdateWatchdog, WATCHDOG_DELAY_SECS } = require('../src/update-watchdog');

const EXE = 'C:\\Users\\someone\\AppData\\Local\\Programs\\KeySwitch\\KeySwitch.exe';

test('watchdog: waits, then starts the app hidden', () => {
  assert.strictEqual(watchdogCommand(EXE, 180),
    `ping -n 181 127.0.0.1 >nul & start "" "${EXE}" --hidden`);
});

test('watchdog: uses no console-only tools (timeout, tasklist hang when detached)', () => {
  assert.ok(!/\b(timeout|tasklist)\b/.test(watchdogCommand(EXE)));
});

test('watchdog: default delay leaves room for a normal install', () => {
  assert.ok(WATCHDOG_DELAY_SECS >= 120);
});

test('watchdog: refuses paths that would break out of the cmd line', () => {
  for (const bad of ['', null, 'KeySwitch.exe', 'C:\\a"b\\KeySwitch.exe', 'C:\\a&b\\KeySwitch.exe', 'C:\\%x%\\KeySwitch.exe']) {
    assert.strictEqual(watchdogCommand(bad), null);
  }
});

test('watchdog: arm spawns a detached, hidden cmd and unrefs it', () => {
  const calls = [];
  let unrefd = false;
  const ok = armUpdateWatchdog({
    exePath: EXE,
    spawn: (file, args, opts) => { calls.push({ file, args, opts }); return { unref: () => { unrefd = true; } }; },
    log: () => {}
  });
  assert.strictEqual(ok, true);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].file, 'cmd.exe');
  assert.strictEqual(calls[0].opts.detached, true);
  assert.strictEqual(calls[0].opts.windowsHide, true);
  assert.ok(calls[0].args.join(' ').includes('--hidden'));
  assert.ok(unrefd);
});

test('watchdog: a spawn failure is swallowed so the update still proceeds', () => {
  const logs = [];
  const ok = armUpdateWatchdog({ exePath: EXE, spawn: () => { throw new Error('boom'); }, log: (m) => logs.push(m) });
  assert.strictEqual(ok, false);
  assert.ok(logs.some((m) => m.includes('boom')));
});
