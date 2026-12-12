// engine.test.js - KeySwitch Desktop
// Pure-JS tests for the conversion + detection engine (no Electron / no
// native modules needed — runs on any OS with `npm test`).
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { convertFullText } = require('../src/engine/shared_logic');
const dict = require('../src/engine/dictionaries');
const keymap = require('../src/engine/keymap');
const { AutocorrectEngine, computeRunStart, refineRunStart } = require('../src/engine/autocorrect-engine');

// ---------------------------------------------------------------------------
// convertFullText
// ---------------------------------------------------------------------------
test('convertFullText: EN-layout gibberish to Hebrew', () => {
  assert.strictEqual(convertFullText('akuo', 'en2he'), 'שלום');
});

test('convertFullText: Hebrew-layout gibberish to English', () => {
  assert.strictEqual(convertFullText('יקךךם', 'he2en').toLowerCase(), 'hello');
});

test('convertFullText: CapsLock gibberish converts to Hebrew', () => {
  assert.strictEqual(convertFullText('AKUO', 'en2he'), 'שלום');
});

// ---------------------------------------------------------------------------
// classify
// ---------------------------------------------------------------------------
test('classify: detects wrong-layout Hebrew typed on EN keyboard', () => {
  const r = dict.classify('akuo', false);
  assert.deepStrictEqual(r, { kind: 'wrong', lang: 'he', direction: 'en2he' });
});

test('classify: detects wrong-layout English typed on HE keyboard', () => {
  const r = dict.classify('יקךךם', false);
  assert.deepStrictEqual(r, { kind: 'wrong', lang: 'en', direction: 'he2en' });
});

test('classify: correct words are not flagged', () => {
  assert.strictEqual(dict.classify('שלום', false).kind, 'correct');
  assert.strictEqual(dict.classify('hello', false).kind, 'correct');
});

test('classify: intentional uppercase is left alone when CapsLock is off', () => {
  assert.strictEqual(dict.classify('AKUO', false).kind, 'unknown');
});

test('classify: uppercase gibberish IS flagged when CapsLock is on', () => {
  const r = dict.classify('AKUO', true);
  assert.deepStrictEqual(r, { kind: 'wrong', lang: 'he', direction: 'en2he' });
});

// The keys , . ; type the Hebrew letters ת ץ ף, and / types q when flipped
// back — so those characters are LETTERS of the intended word, not
// punctuation to strip. Regression tests for words that were never detected.
test('classify: Hebrew word ending in ת (comma key) is detected — זאת = "zt,"', () => {
  assert.deepStrictEqual(dict.classify('zt,', false), { kind: 'wrong', lang: 'he', direction: 'en2he' });
});

test('classify: Hebrew word starting with ת (comma key) is detected — תודה = ",usv"', () => {
  assert.deepStrictEqual(dict.classify(',usv', false), { kind: 'wrong', lang: 'he', direction: 'en2he' });
});

test('classify: Hebrew word ending in ף (semicolon key) is detected — כיף = "fh;"', () => {
  assert.deepStrictEqual(dict.classify('fh;', false), { kind: 'wrong', lang: 'he', direction: 'en2he' });
});

test('classify: correctly-typed English with real trailing punctuation stays correct', () => {
  assert.strictEqual(dict.classify('hello,', false).kind, 'correct');
  assert.strictEqual(dict.classify('nice.', false).kind, 'correct');
});

// ---------------------------------------------------------------------------
// cross-layout ambiguity
// ---------------------------------------------------------------------------
// A handful of words are real in BOTH scripts: "to" is also "אם", "go" is also
// "עם", "do" is also "גם". classify() has to call them 'correct' — correcting
// them would break every ordinary "to" — but that verdict means "leave this
// word alone", NOT "the user is typing this language", and the engine has to
// be able to tell the two apart.
test('isAmbiguous: a word that is real in both scripts is marked', () => {
  for (const w of ['to', 'go', 'do']) {
    const cls = dict.classify(w, false);
    assert.strictEqual(cls.kind, 'correct', `${w} must stay a word`);
    assert.strictEqual(dict.isAmbiguous(w, cls), true, `${w} spells a Hebrew word too`);
  }
  for (const w of ['אם', 'עם', 'גם']) {
    const cls = dict.classify(w, false);
    assert.strictEqual(cls.kind, 'correct', `${w} must stay a word`);
    assert.strictEqual(dict.isAmbiguous(w, cls), true, `${w} spells an English word too`);
  }
});

test('isAmbiguous: an ordinary word is not marked, in either language', () => {
  for (const w of ['hello', 'question', 'שלום', 'תודה']) {
    assert.strictEqual(dict.isAmbiguous(w, dict.classify(w, false)), false, w);
  }
});

test('isAmbiguous: only a correctly-typed word can be ambiguous', () => {
  // A mistake is not "evidence for neither side" — it is evidence.
  assert.strictEqual(dict.isAmbiguous('akuo', dict.classify('akuo', false)), false);
  assert.strictEqual(dict.isAmbiguous('xkcd', dict.classify('xkcd', false)), false);
});

// ---------------------------------------------------------------------------
// extended word lists (generated by tools/generate-wordlists.js)
// ---------------------------------------------------------------------------
test('wordlists-extra: at least 15000 added words per language', () => {
  const extra = require('../src/engine/wordlists-extra');
  assert.ok(extra.EXTRA_EN.length >= 15000, `EXTRA_EN has only ${extra.EXTRA_EN.length}`);
  assert.ok(extra.EXTRA_HE.length >= 15000, `EXTRA_HE has only ${extra.EXTRA_HE.length}`);
});

test('wordlists-extra: no added word collides with the other language (go/עם rule)', () => {
  const extra = require('../src/engine/wordlists-extra');
  const fullEN = new Set(dict.FULL_EN);
  const fullHE = new Set(dict.FULL_HE);
  const HE_ONLY = /^[א-ת]+$/;
  for (const w of extra.EXTRA_EN) {
    const flip = dict.swapLayout(w, 'en2he');
    if (!HE_ONLY.test(flip)) continue;
    assert.ok(!fullHE.has(flip), `EN "${w}" flips to Hebrew word "${flip}"`);
    let s = flip;
    for (let i = 0; i < 2 && s.length > 3 && dict.HE_PREFIXES.indexOf(s[0]) >= 0; i++) {
      s = s.slice(1);
      assert.ok(!fullHE.has(s), `EN "${w}" flips to prefixed Hebrew word "${flip}"`);
    }
  }
  for (const h of extra.EXTRA_HE) {
    const flip = dict.swapLayout(h, 'he2en').toLowerCase();
    assert.ok(!fullEN.has(flip), `HE "${h}" flips to English word "${flip}"`);
    for (const p of dict.HE_PREFIXES) {
      const pf = dict.swapLayout(p + h, 'he2en').toLowerCase();
      assert.ok(!fullEN.has(pf), `HE "${h}" prefix-flips to English word "${pf}"`);
    }
  }
});

test('wordlists-extra: ambiguous pair go/עם stays untouched in both languages', () => {
  assert.strictEqual(dict.classify('go', false).kind, 'correct');
  assert.strictEqual(dict.classify('עם', false).kind, 'correct');
});

// ---------------------------------------------------------------------------
// keymap
// ---------------------------------------------------------------------------
test('keymap: every letter key resolves in both layouts', () => {
  const K = keymap.UiohookKey;
  for (const name of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const en = keymap.keyToChar(K[name], 'en', false, false);
    const he = keymap.keyToChar(K[name], 'he', false, false);
    assert.strictEqual(en, name.toLowerCase());
    assert.ok(he && he !== en, `Hebrew mapping missing for ${name}`);
  }
});

test('keymap: Hebrew layout with CapsLock produces capital Latin letters', () => {
  const K = keymap.UiohookKey;
  assert.strictEqual(keymap.keyToChar(K.A, 'he', false, true), 'A');
  assert.strictEqual(keymap.keyToChar(K.A, 'he', false, false), 'ש');
});

test('keymap: shift symbols on EN layout', () => {
  const K = keymap.UiohookKey;
  assert.strictEqual(keymap.keyToChar(K['1'], 'en', true, false), '!');
  assert.strictEqual(keymap.keyToChar(K.Slash, 'en', true, false), '?');
});

// ---------------------------------------------------------------------------
// computeRunStart
// ---------------------------------------------------------------------------
test('computeRunStart: run starts after a correctly-typed opposite-script word', () => {
  const s = 'שלום akuo';
  const rs = computeRunStart(s, 0, s.length, 'en2he');
  assert.strictEqual(s.slice(rs), 'akuo');
});

test('computeRunStart: whole run converts when everything is wrong-layout', () => {
  const s = 'akuo kv';
  const rs = computeRunStart(s, 0, s.length, 'en2he');
  assert.strictEqual(rs, 0);
});

// ---------------------------------------------------------------------------
// refineRunStart
// ---------------------------------------------------------------------------
const classifyForRun = (w) => {
  const cls = dict.classify(w, false);
  if (cls.kind === 'correct') cls.ambiguous = dict.isAmbiguous(w, cls);
  return cls;
};

test('refineRunStart: the run stops at a correct word of the script it converts FROM', () => {
  // computeRunStart only stops at words already written in the TARGET script,
  // so on its own it would drag this "hello" into an en2he conversion.
  const s = 'hello akuo';
  const geometric = computeRunStart(s, 0, s.length, 'en2he');
  assert.strictEqual(geometric, 0, 'precondition: geometry alone reaches back to 0');
  assert.strictEqual(s.slice(refineRunStart(s, geometric, 6, classifyForRun)), 'akuo');
});

test('refineRunStart: correct Hebrew before a he2en mistake is not swept in', () => {
  // The same hole in the other direction: computeRunStart looks for LATIN
  // letters here and finds none in "שלום", so it reaches back past it.
  const s = 'שלום יקךךם';
  const geometric = computeRunStart(s, 0, s.length, 'he2en');
  assert.strictEqual(geometric, 0, 'precondition: geometry alone reaches back to 0');
  assert.strictEqual(s.slice(refineRunStart(s, geometric, 5, classifyForRun)), 'יקךךם');
});

test('refineRunStart: an ambiguous word joins a run that is proven mistyped', () => {
  // "nv to v,nubv" is מה אם התמונה typed on the English layout. The "to" in
  // the middle is also a real English word, but "nv" ahead of it is not — the
  // run is mistyped, so the ambiguous word converts with it.
  const s = 'nv to v,nubv';
  assert.strictEqual(refineRunStart(s, computeRunStart(s, 0, 6, 'en2he'), 6, classifyForRun), 0);
});

test('refineRunStart: an ambiguous word at the left edge follows the primary language', () => {
  // "to v,nubv" and "גם יקךךם" have the identical shape — an ambiguous word at
  // the run's own left edge, with nothing before it to say which language the
  // user was in. The tiebreak is which way the run converts.
  const en = 'to v,nubv';
  const enStart = (sweep) => refineRunStart(en, computeRunStart(en, 0, 3, 'en2he'), 3, classifyForRun, sweep);
  assert.strictEqual(enStart(true), 0, 'toward the primary language: "אם התמונה" opens a sentence');
  assert.strictEqual(enStart(false), 3, 'away from it: the "to" was probably meant');

  const he = 'גם יקךךם';
  const heStart = (sweep) => refineRunStart(he, computeRunStart(he, 0, 3, 'he2en'), 3, classifyForRun, sweep);
  assert.strictEqual(heStart(true), 0);
  assert.strictEqual(heStart(false), 3, 'a Hebrew גם before a forgotten-layout English word survives');
});

test('refineRunStart: a mistyped word vouches for the ambiguous words after it', () => {
  // Once something in the run is unambiguously mistyped, the ambiguous words
  // it covers convert with it and the tiebreak never comes into play.
  const s = 'nv to v,nubv';
  for (const sweep of [true, false]) {
    assert.strictEqual(refineRunStart(s, computeRunStart(s, 0, 6, 'en2he'), 6, classifyForRun, sweep), 0);
  }
});

test('refineRunStart: solidly-correct text outranks the tiebreak', () => {
  // The case that protects genuinely mixed-language typing: "hello" is real
  // English and nothing else in the script, so the run starts after it — and
  // the ambiguous "to" beside it goes with it, whichever way the run converts.
  const s = 'hello to v,nubv';
  for (const sweep of [true, false]) {
    assert.strictEqual(refineRunStart(s, computeRunStart(s, 0, 9, 'en2he'), 9, classifyForRun, sweep), 9);
  }
});

test('refineRunStart: a leading boundary mark is kept in the run', () => {
  // "(akuo" — the bracket has no word to classify, so the geometric answer
  // stands and the bracket still gets mirrored with the rest of the run.
  const s = '(akuo';
  assert.strictEqual(refineRunStart(s, computeRunStart(s, 0, s.length, 'en2he'), 1, classifyForRun), 0);
});

// ---------------------------------------------------------------------------
// AutocorrectEngine end-to-end with a fake native layer
// ---------------------------------------------------------------------------
// `deferLayout` / `deferCaps` model what Windows really does: both changes are
// asynchronous, and the APIs that read them back (GetKeyboardLayout,
// GetKeyState) keep reporting the OLD value until the target app pumps its
// message queue — which our hook, running at the front of the input pipeline,
// always beats. With them set, the fake accepts the request but keeps
// reporting the old state until settleLayout()/settleCaps() is called.
function makeFakeNative({ layout = 'en', caps = false, deferLayout = false, deferCaps = false } = {}) {
  const calls = { backspaces: 0, typed: '', capsToggles: 0, layoutSet: [] };
  return {
    calls,
    isSupported: true,
    getForegroundWindowId: () => 'win-1',
    getForegroundLayout: () => layout,
    setForegroundLayout: (lang) => {
      calls.layoutSet.push(lang);
      if (!deferLayout) layout = lang;
      return true;
    },
    isCapsLockOn: () => caps,
    toggleCapsLock: () => { calls.capsToggles++; if (!deferCaps) caps = !caps; },
    // The withheld change finally reaches the OS.
    settleLayout: () => { layout = calls.layoutSet[calls.layoutSet.length - 1] || layout; },
    settleCaps: () => { caps = !caps; },
    sendUnicodeText: (t) => { calls.typed += t; },
    sendBackspaces: (n) => { calls.backspaces += n; },
    // Atomic erase+retype (production path); feeds the same counters the
    // assertions check.
    replaceText: (n, t) => { calls.backspaces += n; calls.typed += t; },
    sendCtrlCombo: () => {},
    beep: () => {},
    VK: {}
  };
}

function makeFakeSettings(overrides = {}) {
  const { EventEmitter } = require('events');
  const em = new EventEmitter();
  const data = { autocorrectEnabled: true, primaryLang: 'he', acWordState: {}, ...overrides };
  return {
    get: (k) => data[k],
    set: (k, v) => { data[k] = v; em.emit('change', k, v); },
    on: (ev, cb) => em.on(ev, cb)
  };
}

function typeWord(engine, word) {
  engine._syncWindow();
  engine.lastKeyTime = Date.now();
  for (const ch of word) engine._appendChar(ch);
  engine._appendChar(' ');
  engine.evaluate();
}

test('engine: fixes wrong-layout word and switches keyboard to Hebrew', () => {
  const native = makeFakeNative({ layout: 'en', caps: false });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  const events = [];
  engine.on('corrected', (e) => events.push(e));

  typeWord(engine, 'akuo');

  assert.strictEqual(native.calls.backspaces, 5); // 'akuo' + trailing space
  assert.strictEqual(native.calls.typed, 'שלום ');
  assert.deepStrictEqual(native.calls.layoutSet, ['he']);
  assert.strictEqual(native.calls.capsToggles, 0);
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].converted, 'שלום');
  assert.strictEqual(events[0].layoutSwitched, true);
});

test('engine: CapsLock slip — turns CapsLock off, keeps already-correct layout', () => {
  const native = makeFakeNative({ layout: 'he', caps: true });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  const events = [];
  engine.on('corrected', (e) => events.push(e));

  typeWord(engine, 'AKUO'); // what CapsLock on the Hebrew layout puts on screen

  assert.strictEqual(native.calls.capsToggles, 1, 'CapsLock must be toggled off');
  assert.deepStrictEqual(native.calls.layoutSet, [], 'layout already Hebrew — must not switch');
  assert.strictEqual(native.calls.typed, 'שלום ');
  assert.strictEqual(events[0].capsFixed, true);
  assert.strictEqual(events[0].layoutSwitched, false);
});

test('engine: CapsLock slip on wrong layout — caps off AND layout switched', () => {
  const native = makeFakeNative({ layout: 'en', caps: true });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  typeWord(engine, 'AKUO');

  assert.strictEqual(native.calls.capsToggles, 1);
  assert.deepStrictEqual(native.calls.layoutSet, ['he']);
});

test('engine: revert restores original text, layout and CapsLock', () => {
  const native = makeFakeNative({ layout: 'en', caps: true });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  typeWord(engine, 'AKUO');
  native.calls.typed = '';
  native.calls.backspaces = 0;

  const ok = engine.revertLastFix();
  assert.strictEqual(ok, true);
  assert.strictEqual(native.calls.backspaces, 5); // 'שלום' + space
  assert.strictEqual(native.calls.typed, 'AKUO ');
  assert.strictEqual(native.calls.capsToggles, 2); // back on
  assert.deepStrictEqual(native.calls.layoutSet, ['he', 'en']); // switched back
  assert.strictEqual(engine.lastFix, null);
});

test('engine: rejection suppresses the same word afterwards', () => {
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  typeWord(engine, 'akuo');
  engine.revertLastFix();

  native.calls.typed = '';
  engine.cooldownUntil = 0; // skip the 30s cooldown for the test
  engine.resetRun();
  typeWord(engine, 'akuo');
  assert.strictEqual(native.calls.typed, '', 'suppressed word must not be re-corrected');
});

test('engine: correct words build confidence that blocks a following fix', () => {
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  typeWord(engine, 'שלום'); // correct Hebrew → confidence 1
  typeWord(engine, 'יקךךם'); // would be wrong/he2en, but confidence blocks it
  assert.strictEqual(native.calls.typed, '');
});

test('engine: confidence is cleared on run reset so detection stays live after returning to a field', () => {
  // Regression test for the "sometimes stops auto-correcting when I leave and
  // come back to the same field" bug. Build up confidence, then reset the run
  // (as happens on a mouse click / focus change / typing gap on the SAME
  // window), and confirm the next mistake is still corrected.
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  typeWord(engine, 'שלום');   // confidence 1 in this window
  engine.resetRun();          // left & returned to the same field / new burst
  native.calls.typed = '';

  typeWord(engine, 'יקךךם');  // 'hello' typed on the Hebrew layout → must correct
  assert.strictEqual(native.calls.typed.trim(), 'Hello'); // single word → capitalized
});

test('engine: does not fire on a word the dictionaries do not know', () => {
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  typeWord(engine, 'xkcd');
  assert.strictEqual(native.calls.typed, '');
});

test('engine: the persisted rejection map is pruned and never grows without bound', () => {
  const native = makeFakeNative({ layout: 'en' });
  const settings = makeFakeSettings();
  // Seed a large map: many expired one-off rejections (droppable) plus a few
  // permanent ones (count >= 3) that must be kept.
  const state = {};
  const old = Date.now() - 31 * 60 * 1000; // older than the 30-min suppress window
  for (let i = 0; i < 800; i++) state['h' + i] = { count: 1, last: old };
  state['keep1'] = { count: 3, last: old };
  state['keep2'] = { count: 5, last: old };
  settings.set('acWordState', state);

  const engine = new AutocorrectEngine({ native, settings });

  const keys = Object.keys(engine.wordState);
  assert.ok(keys.length < 800, `expired one-offs must be pruned (kept ${keys.length})`);
  assert.ok(engine.wordState.keep1 && engine.wordState.keep2, 'permanent entries must survive');
});

// Drive the engine through the REAL keydown path (guards, lag gate, layout
// checks) instead of _appendChar. `time` simulates the hook thread's event
// timestamp; omit `lagMs` for a fresh event.
function pressKey(engine, keycode, { shiftKey = false, lagMs = 0 } = {}) {
  engine._onKeydown({
    keycode, shiftKey, ctrlKey: false, altKey: false, metaKey: false,
    time: Date.now() - lagMs
  });
}

test('engine: stale space event (processing lag) skips the correction instead of erasing blind', () => {
  const keymapK = require('../src/engine/keymap').UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  // 'cuer' typed through the real keydown path with fresh timestamps
  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  // The space arrives 500ms late — the user may have typed more by now, so
  // injecting a correction could erase the wrong characters. Must skip.
  pressKey(engine, keymapK.Space, { lagMs: 500 });
  assert.strictEqual(native.calls.typed, '', 'late-processed space must not trigger injection');

  // A FRESH space right after corrects normally — the gate is per-event.
  pressKey(engine, keymapK.Space);
  assert.ok(native.calls.typed.includes('בוקר'), 'fresh space must still correct');
});

test('engine: a wall-clock step does not permanently disable detection', () => {
  // Regression test for the "sometimes it just stops correcting" bug: the
  // lag-gate baseline was the ALL-TIME minimum of (Date.now() - event.time).
  // Date.now() is NTP-disciplined (steps on time sync / resume from sleep)
  // while hook timestamps come from the tick counter, so after any forward
  // wall-clock step >150ms every event looked "late" forever and evaluation
  // was silently skipped until the app restarted.
  const keymapK = require('../src/engine/keymap').UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  // Calibrate the baseline with fresh events (a word no dictionary knows, so
  // no correction fires and the fake layout stays 'en'), then the wall clock
  // steps forward 5s: every event from here on reports a constant 5s "lag".
  for (const k of [keymapK.X, keymapK.K, keymapK.C, keymapK.D]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);
  engine.resetRun();

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k, { lagMs: 5000 });
  pressKey(engine, keymapK.Space, { lagMs: 5000 });
  assert.strictEqual(native.calls.typed, '', 'right after the step the gate correctly holds');

  // The apparent lag persists past LAG_RECAL_MS — real event-loop lag cannot
  // do that (processing events proves the loop is live), so the engine must
  // re-anchor its baseline and come back to life instead of staying dead.
  engine._lagSince = Date.now() - 2500;
  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k, { lagMs: 5000 });
  pressKey(engine, keymapK.Space, { lagMs: 5000 });
  assert.ok(native.calls.typed.includes('בוקר'),
    'detection must recover after the clocks are re-anchored');
});

test('engine: a backward wall-clock step re-anchors immediately and detection stays live', () => {
  const keymapK = require('../src/engine/keymap').UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.X, keymapK.K, keymapK.C, keymapK.D]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);
  engine.resetRun();

  // Wall clock steps BACK 5s → skew shrinks below the baseline. That must be
  // adopted as the new baseline on the spot (negative lag means "impossibly
  // early", not "late"), so the very next word still corrects.
  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k, { lagMs: -5000 });
  pressKey(engine, keymapK.Space, { lagMs: -5000 });
  assert.ok(native.calls.typed.includes('בוקר'),
    'a backward clock step must not disturb detection at all');
});

test('engine: real Backspace right after a correction is processed once echoes are consumed', () => {
  const keymapK = require('../src/engine/keymap').UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  typeWord(engine, 'akuo'); // buffer is now 'שלום '
  assert.strictEqual(engine.buffer, 'שלום ');

  // The full echo set of our own batch — 5 Backspaces ('akuo ' erased) and
  // 5 keycode-0 unicode downs ('שלום ' typed) — is swallowed…
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  assert.strictEqual(engine.buffer, 'שלום ', 'echo backspaces must not touch the buffer');
  for (let i = 0; i < 5; i++) pressKey(engine, 0);
  assert.strictEqual(engine._injectGuard, null, 'guard must disarm once every echo is consumed');

  // …but the NEXT Backspace is the user's and must take effect.
  pressKey(engine, keymapK.Backspace);
  assert.strictEqual(engine.buffer, 'שלום', 'a real backspace after the echoes must be processed');
});

test('engine: manually erasing a correction (no Escape/toast) suppresses it like an explicit revert', () => {
  // Regression test: a user who backspaces a bad "fix" and retypes it by hand,
  // rather than pressing Escape or clicking the toast, used to get no cooldown
  // at all — fix-undone fired but nothing suppressed the word, so the engine
  // "corrected" it again the very next time, forcing the same manual undo over
  // and over (see the fix-undone handler in _handleKeydown).
  const keymapK = require('../src/engine/keymap').UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  typeWord(engine, 'akuo'); // buffer 'שלום ', native typed 'שלום '
  // Consume the batch's own echoes (5 backspaces + 5 unicode chars), exactly
  // as production does — see the echo test above.
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);
  assert.strictEqual(engine._injectGuard, null);

  // The user's own first Backspace erases into the corrected text — an
  // implicit "undo" without touching the toast.
  const fixUndone = [];
  engine.on('fix-undone', (e) => fixUndone.push(e));
  pressKey(engine, keymapK.Backspace);
  assert.strictEqual(fixUndone.length, 1, 'fix-undone must fire on the implicit undo');

  // Retyping the same word must now be suppressed, same as an explicit revert.
  native.calls.typed = '';
  engine.cooldownUntil = 0; // isolate the per-word suppression from the blanket 30s cooldown
  engine.resetRun();
  typeWord(engine, 'akuo');
  assert.strictEqual(native.calls.typed, '', 'a manually-undone correction must not immediately re-fire');
});

test('engine: blocked injection (elevated window) records nothing and eats no keys', () => {
  const native = makeFakeNative({ layout: 'en' });
  native.replaceText = () => false; // UIPI: SendInput injected nothing
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  const events = [];
  engine.on('corrected', (e) => events.push(e));

  typeWord(engine, 'akuo');

  assert.strictEqual(events.length, 0, 'no corrected event for a fix that never reached the screen');
  assert.strictEqual(engine.lastFix, null, 'nothing to revert');
  assert.strictEqual(engine._injectGuard, null, 'guard must be disarmed — no echoes are coming');
  assert.deepStrictEqual(native.calls.layoutSet, [], 'layout must not be switched');
});

test('engine: third keyboard layout (not he/en) is left completely alone', () => {
  const keymapK = require('../src/engine/keymap').UiohookKey;
  const native = makeFakeNative({ layout: 'other' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  assert.strictEqual(engine.buffer, '', 'keystrokes on a third layout must not be modeled');
  pressKey(engine, keymapK.Space);
  assert.strictEqual(native.calls.typed, '', 'no correction may fire on a third layout');
});

test('engine: a hook event that throws inside the handler does not propagate', () => {
  const native = makeFakeNative({ layout: 'en' });
  native.getForegroundWindowId = () => { throw new Error('boom'); };
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  assert.doesNotThrow(() => pressKey(engine, require('../src/engine/keymap').UiohookKey.A));
});

test('engine: keystroke racing ahead of the correction batch is repaired, not lost', () => {
  // Regression test for the "typing while an auto-fix lands corrupts the
  // text" bug: a key pressed in the instant BEFORE our SendInput batch
  // reaches the screen first, so the batch's backspaces erase THAT key and
  // leave the first letter of the mistake behind. The hook stream is screen
  // order, so such a key arrives before the batch echoes — the engine must
  // repair the screen instead of pretending the key landed after the fix.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space); // correction: erase 'cuer ' (5), type 'בוקר '
  assert.strictEqual(native.calls.typed, 'בוקר ');
  native.calls.typed = '';
  native.calls.backspaces = 0;

  // The raced key: its hook event arrives BEFORE the batch echoes. On screen
  // the batch erased its character and left the 'a' of 'cuer' behind.
  pressKey(engine, keymapK.D);
  assert.strictEqual(engine.buffer, 'בוקר ', 'raced key must not enter the model yet');

  // Batch echoes complete (5 backspaces + 5 unicode downs) → repair fires:
  // erase leftover 'a' + 'בוקר ' (6 chars), retype 'בוקר ' plus the raced key
  // mapped to the layout the user meant (D on the Hebrew layout = 'ג').
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);
  assert.strictEqual(native.calls.backspaces, 6);
  assert.strictEqual(native.calls.typed, 'בוקר ג');
  assert.strictEqual(engine.buffer, 'בוקר ג');
  assert.strictEqual(engine.lastFix.typedAfter, 'ג', 'raced key must count as typed-after for revert');

  // The repair is guarded exactly like the original batch — consume its
  // echoes and confirm everything is calm and in sync.
  for (let i = 0; i < 6; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 6; i++) pressKey(engine, 0);
  assert.strictEqual(engine._injectGuard, null);
  assert.strictEqual(engine.buffer, 'בוקר ג');
});

test('engine: Hebrew word typed through punctuation keys is corrected in full', () => {
  // תודה typed on the English layout is ",usv" — its first letter ת lives on
  // the comma key, which the old tokenizer refused to treat as part of a
  // word, so the word was never corrected at all.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.Comma, keymapK.U, keymapK.S, keymapK.V]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);

  assert.strictEqual(native.calls.typed, 'תודה ');
  assert.strictEqual(native.calls.backspaces, 5); // ',usv' + trailing space
});

test('engine: English word with q typed on the Hebrew layout keeps its first letter', () => {
  // "question" on the Hebrew layout is "/וקדאןםמ" — the q lives on the '/'
  // key. The old tokenizer dropped it from the run, so the correction came
  // out as "Uestion".
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  const keys = [keymapK.Q, keymapK.U, keymapK.E, keymapK.S, keymapK.T, keymapK.I, keymapK.O, keymapK.N];
  for (const k of keys) pressKey(engine, k);
  pressKey(engine, keymapK.Space);

  assert.strictEqual(native.calls.typed, 'Question ');
  assert.strictEqual(native.calls.backspaces, 9); // '/וקדאןםמ' + trailing space
});

test('engine: English word ending in q on the Hebrew layout keeps its last letter', () => {
  // "iraq" on the Hebrew layout is "ןרש/" — the trailing q lives on the '/'
  // key. classify() already resolves the other letters to 'wrong' via a
  // misplaced Hebrew final letter (ן not at the true end) WITHOUT ever
  // looking at the '/', so the fix must still fold the '/' into the run or
  // it's dropped from the correction, leaving a stray '/' on screen.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.I, keymapK.R, keymapK.A, keymapK.Q]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);

  assert.strictEqual(native.calls.typed, 'Iraq '); // single word → capitalized
  assert.strictEqual(native.calls.backspaces, 5); // 'ןרש/' + trailing space
});

test('engine: an out-of-dictionary word followed by real punctuation is left alone', () => {
  // Regression for "the sound plays even when nothing needed fixing": a
  // word not in either dictionary, glued to an ordinary comma/period the
  // user typed on purpose, must NOT be treated as a layout mistake just
  // because it happens to be unrecognized. Only a word that is a genuine
  // dictionary hit as EXACTLY plain+punctuation triggers a fix (see the
  // "typed through punctuation keys" tests above) — an unrecognized word
  // stays 'unknown' and is left untouched, comma and all.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.X, keymapK.E, keymapK.R, keymapK.O, keymapK.X]) pressKey(engine, k);
  pressKey(engine, keymapK.Comma);
  pressKey(engine, keymapK.Space);

  assert.strictEqual(native.calls.typed, '', 'an unrecognized word + real punctuation must not be "corrected"');
});

test('engine: two real words joined only by a comma are not merged into one token', () => {
  // Regression for the tokenizer over-capture this session's punctuation fix
  // could have introduced: without a space, "hi,mom" must NOT be scanned as
  // one combined run (which could coincidentally flip to something bogus) —
  // the comma is a genuine boundary here since a real word ("mom") sits
  // right on its far side.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.H, keymapK.I]) pressKey(engine, k);
  pressKey(engine, keymapK.Comma);
  for (const k of [keymapK.M, keymapK.O, keymapK.M]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);

  assert.strictEqual(native.calls.typed, '', 'hi,mom must not be reinterpreted as one gibberish token');
});

test('engine: a 2-letter first word with no left context is never "corrected" (תיעUS class)', () => {
  // "וד" (U,S on the Hebrew layout) flips to the English word "us", but as the
  // very first word of a run the engine can't prove it isn't the tail of a
  // longer on-screen word (e.g. the end of "תיעוד"). It must be left alone —
  // otherwise "תיעוד" becomes "תיעUS". Two-letter fragments are the largest
  // collision class, so a first-word length floor kills them outright.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.U, keymapK.S]) pressKey(engine, k); // ו ד
  pressKey(engine, keymapK.Space);
  assert.strictEqual(native.calls.typed, '', 'a 2-letter first-word fragment must not trigger a fix');
});

// Simulate a long typing pause. `midWord` decides what the caret was left
// sitting on: true = the previous run stopped partway through a word (so
// whatever is typed next continues it), false = it stopped on a boundary.
function pauseTyping(engine, { midWord }) {
  const keymapK = keymap.UiohookKey;
  if (midWord) {
    for (const k of [keymapK.X, keymapK.K, keymapK.C]) pressKey(engine, k); // letters, no space
  }
  engine.lastKeyTime = Date.now() - 20000; // > FRESH_GAP
}

test('engine: an in-place resume mid-word never corrects the suffix, even for 3+ letters', () => {
  // The תיעוד→תיעUS mechanism: a >15s pause (or a post-correction glitch)
  // reset the run partway through a word the user is still typing, so the run
  // now begins at that word's SUFFIX. The caret hasn't moved, so this "word" —
  // however long — must never be treated as a standalone mistake.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  pauseTyping(engine, { midWord: true });
  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k); // 4 letters
  pressKey(engine, keymapK.Space);
  assert.strictEqual(native.calls.typed, '', 'the first word after a mid-word resume is held');
});

test('engine: a pause on a word BOUNDARY still corrects the next word (,rh. = תריץ)', () => {
  // Counterpart to the test above, and the regression the over-broad version
  // of that guard caused: pausing between words (or before typing anything at
  // all) leaves the caret on a boundary, so the next token is a whole word and
  // must stay fully correctable. ",rh." is תריץ — note it also depends on
  // BOTH its punctuation-typed letters (ת from ',' and ץ from '.') and on the
  // length floor counting the intended word's letters rather than the raw
  // keystrokes, which is what previously held it back.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  pauseTyping(engine, { midWord: false });
  for (const k of [keymapK.Comma, keymapK.R, keymapK.H, keymapK.Period]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);

  assert.strictEqual(native.calls.typed, 'תריץ ');
  assert.strictEqual(native.calls.backspaces, 5); // ',rh.' + trailing space
});

test('engine: after an in-place resume the suspect first token is never swept into a later run', () => {
  // Holding the first word is not enough on its own — a later word's
  // conversion run could start at index 0 and drag the un-modeled fragment
  // back in, corrupting it anyway. The fragment before the first observed
  // space must stay sealed for the whole run.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  pauseTyping(engine, { midWord: true });
  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space); // first (suspect) token — held
  assert.strictEqual(native.calls.typed, '', 'first token held');

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space); // a real, boundary-aligned word — corrects
  assert.strictEqual(native.calls.typed, 'בוקר ', 'only the boundary-aligned word converts');
  assert.strictEqual(native.calls.backspaces, 5, 'the run never reaches back into the sealed token');
  assert.strictEqual(engine.buffer, 'cuer בוקר ', 'the suspect token is left exactly as typed');
});

test('engine: common Hebrew words needing BOTH punctuation-typed letters are corrected', () => {
  // 96 dictionary words flip to gibberish that begins AND ends with a
  // punctuation-typed letter — תוספת is ",uxp,", תוכנית is ",ufbh,", תמליץ is
  // ",nkh.". Trying only one edge at a time left every one of them
  // undetected, and for a few (תשומת = ",aun,") a single edge hit a shorter
  // word, which would have erased the word and stranded the leading comma.
  const keymapK = keymap.UiohookKey;
  const inst = require('../src/engine/instant-words');
  const CH = { ',': keymapK.Comma, '.': keymapK.Period, ';': keymapK.Semicolon };
  for (const [gibberish, expected] of [[',uxp,', 'תוספת'], [',ufbh,', 'תוכנית'],
    [',nkh.', 'תמליץ'], [',mr;', 'תצרף'], [',aun,', 'תשומת']]) {
    const native = makeFakeNative({ layout: 'en' });
    const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
    for (const ch of gibberish) pressKey(engine, CH[ch] || keymapK[ch.toUpperCase()]);
    // Several of these are now instant words, so they convert on their last
    // keystroke rather than waiting for the space. Either route must produce
    // the same word and erase exactly the gibberish that was typed.
    const wasInstant = !!inst.lookupInstant(gibberish);
    assert.strictEqual(!!native.calls.typed, wasInstant,
      `${gibberish}: converted before the boundary iff it is an instant word`);
    if (!wasInstant) pressKey(engine, keymapK.Space);
    assert.strictEqual(native.calls.typed.trim(), expected, `${gibberish} must become ${expected}`);
    assert.strictEqual(native.calls.backspaces, gibberish.length + (wasInstant ? 0 : 1),
      `${gibberish}: exactly the typed word is erased`);
  }
});

test('engine: a follow-up opposite-direction fix never re-flips the previous correction', () => {
  // Corruption regression: user types "cuer" → corrected to "בוקר" and the
  // layout flips to Hebrew. They keep typing "hello", which now lands as
  // "יקךךם" on the Hebrew layout. That he2en mistake's run would start at 0
  // and drag the good "בוקר" back into the conversion, turning it into
  // "Cuer". The run must be clamped to start after the prior fix's output.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space); // → "בוקר " on screen, layout now 'he'
  assert.strictEqual(native.calls.typed, 'בוקר ');
  // consume the correction's echoes so the guard disarms cleanly
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);
  native.calls.typed = '';
  native.calls.backspaces = 0;

  // "hello" on the Hebrew layout → י ק ך ך ם. "hello" is an instant word, so
  // this converts on its last letter rather than waiting for the space.
  for (const k of [keymapK.H, keymapK.E, keymapK.L, keymapK.L, keymapK.O]) pressKey(engine, k);

  // Only the second word is re-flipped; "בוקר" is untouched.
  assert.ok(!native.calls.typed.includes('Cuer'), 'the prior fix must not be re-flipped');
  assert.strictEqual(native.calls.backspaces, 5, 'only "יקךךם" is erased, not the whole line');
  assert.strictEqual(native.calls.typed, 'Hello'); // single word → capitalized
  assert.strictEqual(engine.buffer, 'בוקר Hello');
});

test('engine: the run clamp still protects a prior fix on the space-triggered path', () => {
  // Same protection as above for a word that is NOT instant, so the clamp
  // itself keeps being exercised even as the instant list grows.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  const instant = require('../src/engine/instant-words');

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space); // → "בוקר ", layout now 'he'
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);
  native.calls.typed = '';
  native.calls.backspaces = 0;

  // "the" on the Hebrew layout → א ט ק, too short to be an instant word.
  const keys = [keymapK.T, keymapK.H, keymapK.E];
  assert.strictEqual(instant.lookupInstant('אטק'), null, 'precondition: not instant');
  for (const k of keys) pressKey(engine, k);
  assert.strictEqual(native.calls.typed, '', 'nothing fires before the boundary');
  pressKey(engine, keymapK.Space);

  assert.ok(!native.calls.typed.includes('Cuer'), 'the prior fix must not be re-flipped');
  assert.strictEqual(native.calls.backspaces, 4, 'only "אטק " is erased');
  assert.strictEqual(engine.buffer, 'בוקר The ');
});

test('engine: toggling autocorrect off clears the stale run', () => {
  // While disabled the buffer stops mirroring the screen. Re-enabling within
  // the freshness window must never evaluate the leftover text.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const settings = makeFakeSettings();
  const engine = new AutocorrectEngine({ native, settings });

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  assert.strictEqual(engine.buffer, 'cuer');

  settings.set('autocorrectEnabled', false);
  assert.strictEqual(engine.buffer, '', 'stale run must be dropped on toggle');

  settings.set('autocorrectEnabled', true);
  pressKey(engine, keymapK.Space);
  assert.strictEqual(native.calls.typed, '', 'no correction may fire from a stale buffer');
});

test('engine: unmodelable key racing the batch drops the run instead of guessing', () => {
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);
  native.calls.typed = '';
  native.calls.backspaces = 0;

  // An arrow key raced ahead of the batch: the caret moved before the
  // replacement landed, so the screen state is unknowable. No repair may be
  // injected — the run must simply be dropped.
  pressKey(engine, keymapK.ArrowLeft);
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);

  assert.strictEqual(native.calls.typed, '', 'no repair batch on an unknowable screen');
  assert.strictEqual(native.calls.backspaces, 0);
  assert.strictEqual(engine.buffer, '', 'run dropped');
  assert.strictEqual(engine.lastFix, null, 'nothing safe to revert');
  assert.strictEqual(engine._injectGuard, null);
});

test('engine: the first key after a correction is modeled in the NEW layout, not the stale one', () => {
  // The "first letter after a swap comes out in the wrong language" bug.
  // WM_INPUTLANGCHANGEREQUEST is POSTED, and Windows hands posted messages to
  // an app ahead of queued input — so the app applies the new layout before it
  // draws the next keystroke, while GetKeyboardLayout() still reports the old
  // one to us until that app pumps its queue. Re-reading the OS therefore gave
  // the stale answer: the buffer recorded 'd' where the screen showed 'ג', the
  // run desynced from the screen, and every later correction in that run
  // erased the wrong characters. The engine must trust the switch it just
  // requested until the OS confirms or the request visibly failed.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en', deferLayout: true });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);
  assert.deepStrictEqual(native.calls.layoutSet, ['he'], 'the switch is requested');
  assert.strictEqual(native.getForegroundLayout(), 'en', 'but the OS still reports the old layout');
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);

  pressKey(engine, keymapK.D);
  assert.strictEqual(engine.buffer, 'בוקר ג',
    'the key must be modeled on the Hebrew layout the app is already using');

  // Once the OS agrees, the expectation is retired and the OS is authoritative again.
  native.settleLayout();
  pressKey(engine, keymapK.S);
  assert.strictEqual(engine._pendingLayout, null, 'a confirmed switch stops being modeled');
  assert.strictEqual(engine.buffer, 'בוקר גד');
});

test('engine: a layout switch the app ignored stops being modeled once it expires', () => {
  // Some apps never honor WM_INPUTLANGCHANGEREQUEST (Explorer reverts it on
  // the next activation). The optimistic model must be a short-lived bet, not
  // a permanent belief, or the buffer would stay wrong for the whole run.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en', deferLayout: true });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);

  engine._pendingLayout.until = Date.now() - 1; // the request never took effect
  pressKey(engine, keymapK.D);
  assert.strictEqual(engine._pendingLayout, null, 'the stale expectation is dropped');
  assert.strictEqual(engine.buffer, 'בוקר d', 'and the OS becomes authoritative again');
});

test('engine: keys racing a CapsLock-slip fix are retyped as Hebrew, not CAPITALS', () => {
  // The CapsLock-off toggle is injected as key events, so GetKeyState() still
  // reports "on" while the correction's text echoes are coming back — and the
  // repair path resolved the raced keystrokes under that stale state, mapping
  // them to CAPITAL LATIN letters. Typing through a CapsLock correction
  // therefore re-injected the exact gibberish the correction had just removed.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'he', caps: true, deferCaps: true });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space); // 'CUER ' → 'בוקר ', CapsLock turned off
  assert.strictEqual(native.calls.capsToggles, 1);
  assert.deepStrictEqual(native.calls.layoutSet, [], 'layout was already Hebrew');
  native.calls.typed = '';
  native.calls.backspaces = 0;

  pressKey(engine, keymapK.D); // raced ahead of the batch
  assert.strictEqual(native.isCapsLockOn(), true, 'the OS still reports CapsLock on');
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);

  assert.strictEqual(native.calls.typed, 'בוקר ג', 'the raced key is Hebrew, not "D"');
  assert.strictEqual(engine.buffer, 'בוקר ג');
});

test('engine: a word finished while a correction is landing still gets corrected', () => {
  // A fast typist keeps going straight through an auto-fix. The keys that race
  // the correction batch are collected and repaired onto the screen — but the
  // SPACE among them was consumed as a raced keystroke, not processed as a
  // word boundary, so the word it closed never reached evaluate() and was
  // silently never corrected. Typing through one correction quietly disabled
  // the next one; the evaluation has to be deferred until the repair settles.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space); // 'cuer ' → 'בוקר ', layout now Hebrew

  // Without pausing, they type "this" + space — which lands on the Hebrew
  // layout as "איןד ". All five keys race the correction batch.
  for (const k of [keymapK.T, keymapK.H, keymapK.I, keymapK.S, keymapK.Space]) pressKey(engine, k);
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);
  assert.strictEqual(engine.buffer, 'בוקר איןד ', 'the raced word is repaired onto the screen');

  native.calls.typed = '';
  native.calls.backspaces = 0;
  // All five of the batch's backspaces landed on the raced keys, so 'cuer '
  // survived intact: the repair erases 'cuer בוקר ' (10) and retypes
  // 'בוקר איןד ' (10). Consume its echoes to settle the screen.
  for (let i = 0; i < 10; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 10; i++) pressKey(engine, 0);

  assert.strictEqual(native.calls.typed, 'This ', 'the word typed during the fix is corrected too');
  assert.strictEqual(native.calls.backspaces, 5, 'only "איןד " is erased — never the prior fix');
  assert.strictEqual(engine.buffer, 'בוקר This ');
});

test('engine: a HALF-typed word racing a correction is never converted', () => {
  // The counterpart guard to the test above: deferred evaluation may only fire
  // when the raced keystrokes left the run on a word boundary. Mid-word, the
  // last token is still being written and converting it would mangle it.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);
  for (const k of [keymapK.T, keymapK.H, keymapK.I, keymapK.S]) pressKey(engine, k); // no space
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);

  native.calls.typed = '';
  // Repair: erase 'cuer' + 'בוקר ' (9), retype 'בוקר ' + 'איןד' (9).
  for (let i = 0; i < 9; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 9; i++) pressKey(engine, 0);
  assert.strictEqual(engine._injectGuard, null, 'the repair settled cleanly');
  assert.strictEqual(native.calls.typed, '', 'an unfinished word must not be converted');
  assert.strictEqual(engine.buffer, 'בוקר איןד');
});

test('engine: a window that ignores layout switches stops being modeled optimistically', () => {
  // Some windows never honor WM_INPUTLANGCHANGEREQUEST. Betting on the switch
  // helps everywhere else, but repeating the bet on a window that has already
  // proven it ignores the request would mis-model its keystrokes after every
  // single correction — so one expired expectation is enough to stop guessing.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en', deferLayout: true });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);

  engine._pendingLayout.until = Date.now() - 1; // the request was ignored
  pressKey(engine, keymapK.D);
  assert.ok(engine._ignoresLayoutSwitch.has('win-1'), 'the window is remembered as ignoring');

  // A later correction in the same window must not raise a new expectation.
  engine.resetRun();
  engine.cooldownUntil = 0;
  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);
  assert.strictEqual(engine._pendingLayout, null, 'no second bet on a window that ignores us');
});

test('engine: ? ! " ( ) [ ] close a word and trigger the correction', () => {
  // In a chat, "fi?" is followed by Enter and the message is gone — waiting
  // for a space there means waiting forever. These seven marks are safe to
  // treat as boundaries precisely because they are NOT letters on either
  // layout, unlike , . ; / which type ת ץ ף and q on the Hebrew side.
  const keymapK = keymap.UiohookKey;
  const cases = [
    ['?', keymapK.Slash, true], ['!', keymapK['1'], true], ['"', keymapK.Quote, true],
    [')', keymapK['0'], true], ['(', keymapK['9'], true],
    [']', keymapK.BracketRight, false], ['[', keymapK.BracketLeft, false]
  ];
  for (const [mark, keycode, shiftKey] of cases) {
    const native = makeFakeNative({ layout: 'en' });
    const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
    for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
    pressKey(engine, keycode, { shiftKey });
    assert.strictEqual(native.calls.backspaces, 5, `${mark}: the mark is erased with the word`);
    assert.ok(native.calls.typed.startsWith('בוקר'), `${mark}: converted to בוקר`);
    assert.strictEqual(native.calls.typed.length, 5, `${mark}: the mark comes back with it`);
    assert.deepStrictEqual(native.calls.layoutSet, ['he'], `${mark}: layout switched`);
  }
});

test('engine: ? ! " pass through a correction unchanged', () => {
  const keymapK = keymap.UiohookKey;
  for (const [mark, keycode] of [['?', keymapK.Slash], ['!', keymapK['1']], ['"', keymapK.Quote]]) {
    const native = makeFakeNative({ layout: 'en' });
    const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
    for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
    pressKey(engine, keycode, { shiftKey: true });
    assert.strictEqual(native.calls.typed, 'בוקר' + mark);
    assert.strictEqual(engine.buffer, 'בוקר' + mark);
  }
});

test('engine: brackets are MIRRORED by a correction, as the Hebrew layout does', () => {
  // Shift+9 is "(" on the English layout and ")" on the Hebrew one — the
  // layout swaps them deliberately, because in right-to-left text a logical
  // ")" is what renders as the opening bracket. convertFullText mirrors them
  // for exactly that reason and the engine must not "helpfully" preserve them:
  // doing so puts the wrong bracket on every parenthesised Hebrew correction.
  const keymapK = keymap.UiohookKey;
  const cases = [
    [keymapK['9'], true, '('],  // typed "(" → must come back as ")"
    [keymapK['0'], true, ')'],
    [keymapK.BracketLeft, false, '['],
    [keymapK.BracketRight, false, ']']
  ];
  const mirror = { '(': ')', ')': '(', '[': ']', ']': '[' };
  for (const [keycode, shiftKey, typedMark] of cases) {
    const native = makeFakeNative({ layout: 'en' });
    const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
    for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
    pressKey(engine, keycode, { shiftKey });
    assert.strictEqual(native.calls.typed, 'בוקר' + mirror[typedMark],
      `"${typedMark}" must come back as "${mirror[typedMark]}"`);
  }
});

test('engine: a LEADING bracket is mirrored too, not left behind', () => {
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  pressKey(engine, keymapK['9'], { shiftKey: true }); // "("
  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);
  assert.strictEqual(native.calls.backspaces, 6, 'the bracket is part of the run');
  assert.strictEqual(native.calls.typed, ')בוקר ');
});

test('engine: , . ; / still are NOT boundaries — they are letters on the other layout', () => {
  // Regression guard for the boundary change: making these marks boundaries
  // too would break every Hebrew word that ends in ת ץ ף, because the key
  // that types those letters IS the comma/period/semicolon key.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  // "zt," is זאת — the trailing comma is the letter ת, not punctuation.
  for (const k of [keymapK.Z, keymapK.T]) pressKey(engine, k);
  pressKey(engine, keymapK.Comma);
  assert.strictEqual(native.calls.typed, '', 'no correction yet — the word is not closed');
  pressKey(engine, keymapK.Space);
  assert.strictEqual(native.calls.typed, 'זאת ', 'and the comma is part of the word');
});

test('engine: a second word before a boundary mark converts without touching the first', () => {
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k);
  pressKey(engine, keymapK.Space);
  for (let i = 0; i < 5; i++) pressKey(engine, keymapK.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);
  native.calls.typed = '';
  native.calls.backspaces = 0;
  // "the" on the Hebrew layout (א ט ק) is not an instant word, so it waits for
  // the '!' boundary — and only that word is touched.
  for (const k of [keymapK.T, keymapK.H, keymapK.E]) pressKey(engine, k);
  pressKey(engine, keymapK['1'], { shiftKey: true });
  assert.strictEqual(native.calls.backspaces, 4, 'only "אטק!" is erased');
  assert.strictEqual(native.calls.typed, 'The!');
});

// ---------------------------------------------------------------------------
// curated word lists (tools/curate-wordlists.js)
// ---------------------------------------------------------------------------
test('wordlists-curated: at least 800 hand-verified words per language', () => {
  const c = require('../src/engine/wordlists-curated');
  assert.ok(c.CURATED_HE.length >= 800, `CURATED_HE has only ${c.CURATED_HE.length}`);
  assert.ok(c.CURATED_EN.length >= 800, `CURATED_EN has only ${c.CURATED_EN.length}`);
});

test('wordlists-curated: at least 200 of them are names, per language', () => {
  const c = require('../src/engine/wordlists-curated');
  const names = require('../tools/candidates/.accepted-names.json');
  const he = new Set(c.CURATED_HE);
  const en = new Set(c.CURATED_EN);
  assert.ok(names.he.length >= 200, `only ${names.he.length} Hebrew names`);
  assert.ok(names.en.length >= 200, `only ${names.en.length} English names`);
  for (const n of names.he) assert.ok(he.has(n), `Hebrew name "${n}" missing from the shipped list`);
  for (const n of names.en) assert.ok(en.has(n), `English name "${n}" missing from the shipped list`);
});

test('wordlists-curated: every word is pure letters of its own language', () => {
  const c = require('../src/engine/wordlists-curated');
  for (const w of c.CURATED_HE) assert.ok(/^[א-ת]{3,}$/.test(w), `bad Hebrew entry "${w}"`);
  for (const w of c.CURATED_EN) assert.ok(/^[a-z]{3,}$/.test(w), `bad English entry "${w}"`);
});

test('wordlists-curated: words that only appear in candidate comments never ship', () => {
  // The tool split candidate files on '\n' only; on a CRLF checkout the '#'
  // comment was never stripped and heading words ("adjectives", "surnames")
  // were shipped as English words.
  const fs = require('fs');
  const path = require('path');
  const c = require('../src/engine/wordlists-curated');
  const shipped = new Set(c.CURATED_HE.concat(c.CURATED_EN));
  const dir = path.join(__dirname, '..', 'tools', 'candidates');
  const files = ['he.txt', 'en.txt', 'he-names.txt', 'en-names.txt']
    .map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/)]);
  // A word listed for real in ANY candidate file may also appear in a comment.
  const real = new Set(files.flatMap(([, lines]) => lines.map((l) => l.replace(/#.*$/, '')))
    .join(' ').split(/\s+/));
  for (const [f, lines] of files) {
    for (const l of lines) {
      const m = l.match(/#(.*)$/);
      if (!m) continue;
      for (const w of m[1].toLowerCase().split(/[^a-zא-ת]+/)) {
        if (w && !real.has(w)) assert.ok(!shipped.has(w), `comment word "${w}" from ${f} shipped`);
      }
    }
  }
});

test('wordlists-curated: round-2 vocabulary converts when typed on the wrong layout', () => {
  // A sample of the round-2 additions, bare and with a prefix letter.
  for (const he of ['במובייל', 'השורט', 'בתכלס', 'התעלם', 'רציפה', 'שקופה', 'וחתוכה',
    'לפרופילים', 'מכפלה', 'ותנצל']) {
    const typed = dict.swapLayout(he, 'he2en');
    const cls = dict.classify(typed, false);
    assert.strictEqual(cls.kind, 'wrong', `${he} typed as "${typed}" was not detected`);
    assert.strictEqual(convertFullText(typed, 'en2he'), he);
  }
  for (const en of ['chatgpt', 'linux']) {
    const typed = dict.swapLayout(en, 'en2he');
    assert.strictEqual(dict.classify(typed, false).direction, 'he2en', `${en} typed as "${typed}" was not detected`);
  }
});

test('wordlists-curated: no curated word duplicates a shipped one', () => {
  const c = require('../src/engine/wordlists-curated');
  const extra = require('../src/engine/wordlists-extra');
  const priorHE = new Set(dict.BASE_HE.concat(extra.EXTRA_HE));
  const priorEN = new Set(dict.BASE_EN.concat(extra.EXTRA_EN));
  for (const w of c.CURATED_HE) assert.ok(!priorHE.has(w), `duplicate Hebrew word "${w}"`);
  for (const w of c.CURATED_EN) assert.ok(!priorEN.has(w), `duplicate English word "${w}"`);
  assert.strictEqual(new Set(c.CURATED_HE).size, c.CURATED_HE.length, 'duplicates within CURATED_HE');
  assert.strictEqual(new Set(c.CURATED_EN).size, c.CURATED_EN.length, 'duplicates within CURATED_EN');
});

test('wordlists-curated: no curated word collides across layouts', () => {
  // Same rule as the generated lists: a curated word whose layout-flip is a
  // real word of the other language would make that word get "corrected"
  // every time somebody types it on purpose.
  const c = require('../src/engine/wordlists-curated');
  const fullEN = new Set(dict.FULL_EN);
  const fullHE = new Set(dict.FULL_HE);
  const strip = (s, re) => s.replace(re, '');
  for (const h of c.CURATED_HE) {
    const flip = strip(strip(dict.swapLayout(h, 'he2en'), /^[^A-Za-z]+/), /[^A-Za-z]+$/).toLowerCase();
    assert.ok(!fullEN.has(flip), `HE "${h}" flips to English word "${flip}"`);
    for (const p of dict.HE_PREFIXES) {
      const pf = strip(strip(dict.swapLayout(p + h, 'he2en'), /^[^A-Za-z]+/), /[^A-Za-z]+$/).toLowerCase();
      assert.ok(!fullEN.has(pf), `HE "${h}" prefix-flips to English word "${pf}"`);
    }
  }
  for (const w of c.CURATED_EN) {
    const flip = strip(strip(dict.swapLayout(w, 'en2he'), /^[^֐-׿]+/), /[^֐-׿]+$/);
    assert.ok(!fullHE.has(flip), `EN "${w}" flips to Hebrew word "${flip}"`);
    let s = flip;
    for (let i = 0; i < 2 && s.length > 3 && dict.HE_PREFIXES.indexOf(s[0]) >= 0; i++) {
      s = s.slice(1);
      assert.ok(!fullHE.has(s), `EN "${w}" flips to prefixed Hebrew word "${flip}"`);
    }
  }
});

test('wordlists-curated: no curated word is within ONE EDIT of a word of the other language', () => {
  // The stricter bar these get over the generated lists. Real typing contains
  // typos: if a curated word's flip sits one keystroke from an ordinary word,
  // every fat-fingered instance of that word would be "corrected" into
  // confident gibberish of the other language.
  const c = require('../src/engine/wordlists-curated');
  const withinOne = (a, b) => {
    if (Math.abs(a.length - b.length) > 1) return false;
    if (a.length === b.length) {
      let d = 0;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++d > 1) return false;
      return true;
    }
    const s = a.length < b.length ? a : b;
    const l = a.length < b.length ? b : a;
    let i = 0, j = 0, skipped = false;
    while (i < s.length && j < l.length) {
      if (s[i] === l[j]) { i++; j++; continue; }
      if (skipped) return false;
      skipped = true; j++;
    }
    return true;
  };
  const bucket = (words) => {
    const m = new Map();
    for (const w of words) {
      if (!m.has(w.length)) m.set(w.length, []);
      m.get(w.length).push(w);
    }
    return m;
  };
  const enByLen = bucket(dict.FULL_EN);
  const heByLen = bucket(dict.FULL_HE);
  const strip = (s, a, b) => s.replace(a, '').replace(b, '');
  const check = (flip, byLen, label) => {
    if (flip.length < 3) return;
    for (const len of [flip.length - 1, flip.length, flip.length + 1]) {
      for (const w of byLen.get(len) || []) {
        assert.ok(!withinOne(flip, w), `${label} — "${flip}" is one edit from "${w}"`);
      }
    }
  };
  for (const h of c.CURATED_HE) {
    check(strip(dict.swapLayout(h, 'he2en'), /^[^A-Za-z]+/, /[^A-Za-z]+$/).toLowerCase(), enByLen, `HE "${h}"`);
  }
  for (const w of c.CURATED_EN) {
    check(strip(dict.swapLayout(w, 'en2he'), /^[^֐-׿]+/, /[^֐-׿]+$/), heByLen, `EN "${w}"`);
  }
});

test('wordlists-curated: curated words are actually detected as layout mistakes', () => {
  // End-to-end proof that adding them changed behavior: typing one of these on
  // the wrong layout is now a mistake the engine recognises.
  const c = require('../src/engine/wordlists-curated');
  // Take real curated words and type them on the wrong layout.
  for (const word of ['ארכיון', 'אוניברסיטה', 'המשכיות']) {
    assert.ok(c.CURATED_HE.includes(word), `precondition: ${word} is curated`);
    assert.strictEqual(dict.classify(word, false).kind, 'correct', `${word} is a word`);
    const typed = dict.swapLayout(word, 'he2en');
    const r = dict.classify(typed, false);
    assert.strictEqual(r.kind, 'wrong', `"${typed}" (${word}) should be a recognised mistake`);
    assert.strictEqual(r.direction, 'en2he');
  }
  for (const word of ['kubernetes', 'stethoscope', 'pomegranate']) {
    assert.ok(c.CURATED_EN.includes(word), `precondition: ${word} is curated`);
    assert.strictEqual(dict.classify(word, false).kind, 'correct', `${word} is a word`);
    const typed = dict.swapLayout(word, 'en2he');
    const r = dict.classify(typed, false);
    assert.strictEqual(r.kind, 'wrong', `"${typed}" (${word}) should be a recognised mistake`);
    assert.strictEqual(r.direction, 'he2en');
  }
});

// ---------------------------------------------------------------------------
// instant conversion (no space needed) — src/engine/instant-words.js
// ---------------------------------------------------------------------------
test('instant-words: a trigger holds only letters and the marks a flip produces', () => {
  // ת ץ ף come back as , . ; and q w come back as / ' — those five marks are
  // legitimate inside a trigger. Anything else means the flip produced
  // something we did not model, and it must never become a trigger.
  const inst = require('../src/engine/instant-words');
  for (const [typed, [word]] of Object.entries(inst.INSTANT)) {
    const heWord = /[א-ת]/.test(word);
    const re = heWord ? /^[a-z,./;']+$/ : /^[א-ת,./;']+$/;
    assert.ok(re.test(typed), `trigger "${typed}" (${word}) holds an unexpected character`);
  }
});

test('instant-words: no trigger reads as ordinary words and punctuation', () => {
  // Triggers ARE allowed to carry punctuation — ",,jhkh" is תתחילי and nobody
  // types that by accident. What is fatal is punctuation with real words
  // around it: "hello," would fire on anyone typing "hello" and a comma. So
  // every letter-run between the marks has to be gibberish in the other
  // language: not a word, not one edit from one, and not how one begins.
  const inst = require('../src/engine/instant-words');
  const enSet = new Set(dict.FULL_EN);
  const heSet = new Set(dict.FULL_HE);
  const startsOf = (words, min) => {
    const out = new Set();
    for (const w of words) for (let i = min; i < w.length; i++) out.add(w.slice(0, i));
    return out;
  };
  const hePrefixed = [];
  for (const w of dict.FULL_HE) for (const p of dict.HE_PREFIXES) hePrefixed.push(p + w);
  const enStarts = startsOf(dict.FULL_EN, 3);
  const heStarts = startsOf(dict.FULL_HE.concat(hePrefixed), 3);
  const bucket = (words) => {
    const m = new Map();
    for (const w of words) {
      if (!m.has(w.length)) m.set(w.length, []);
      m.get(w.length).push(w);
    }
    return m;
  };
  const enByLen = bucket(dict.FULL_EN);
  const heByLen = bucket(dict.FULL_HE);
  const withinOne = (a, b) => {
    if (Math.abs(a.length - b.length) > 1) return false;
    if (a.length === b.length) {
      let d = 0;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++d > 1) return false;
      return true;
    }
    const sh = a.length < b.length ? a : b;
    const lo = a.length < b.length ? b : a;
    let i = 0, j = 0, skipped = false;
    while (i < sh.length && j < lo.length) {
      if (sh[i] === lo[j]) { i++; j++; continue; }
      if (skipped) return false;
      skipped = true; j++;
    }
    return true;
  };

  let withPunct = 0;
  for (const [typed, [word]] of Object.entries(inst.INSTANT)) {
    const heWord = /[א-ת]/.test(word);
    const probe = heWord ? typed.toLowerCase() : typed;
    if (/[,./;']/.test(probe)) withPunct++;
    const exact = heWord ? enSet : heSet;
    const byLen = heWord ? enByLen : heByLen;
    const starts = heWord ? enStarts : heStarts;
    for (const run of probe.split(/[,./;']/)) {
      if (run.length >= 2) {
        assert.ok(!exact.has(run), `trigger "${typed}" (${word}): run "${run}" is a word`);
        for (const len of [run.length - 1, run.length, run.length + 1]) {
          for (const w of byLen.get(len) || []) {
            assert.ok(!withinOne(run, w), `trigger "${typed}": run "${run}" is one edit from "${w}"`);
          }
        }
      }
      if (run.length >= 3) {
        assert.ok(!starts.has(run), `trigger "${typed}" (${word}): run "${run}" starts a word`);
      }
    }
  }
  assert.ok(withPunct >= 500,
    `only ${withPunct} triggers carry punctuation — the rule stopped being exercised`);
});

test('instant-words: every trigger is reachable by the engine', () => {
  // _checkInstant only looks after a word character or one of , . ; / — a
  // trigger ending in anything else would sit in the table permanently dead.
  const inst = require('../src/engine/instant-words');
  const isWordChar = (c) => /[A-Za-z֐-׿0-9']/.test(c);
  for (const typed of Object.keys(inst.INSTANT)) {
    const last = typed[typed.length - 1];
    assert.ok(isWordChar(last) || ',./;'.indexOf(last) >= 0,
      `trigger "${typed}" ends in "${last}" and could never fire`);
  }
});
test('instant-words: no trigger is a prefix of another trigger', () => {
  // The property that stops a fire in the middle of a longer word.
  const inst = require('../src/engine/instant-words');
  const all = Object.keys(inst.INSTANT);
  const set = new Set(all);
  for (const t of all) {
    for (let i = inst.INSTANT_MIN_LEN; i < t.length; i++) {
      assert.ok(!set.has(t.slice(0, i)), `trigger "${t}" starts with trigger "${t.slice(0, i)}"`);
    }
  }
});

test('instant-words: no trigger is a word of the other language', () => {
  const inst = require('../src/engine/instant-words');
  const fullEN = new Set(dict.FULL_EN);
  const fullHE = new Set(dict.FULL_HE);
  for (const [typed, [word]] of Object.entries(inst.INSTANT)) {
    if (/[א-ת]/.test(word)) assert.ok(!fullEN.has(typed.toLowerCase()), `trigger "${typed}" is an English word`);
    else assert.ok(!fullHE.has(typed), `trigger "${typed}" is a Hebrew word`);
  }
});

test('instant-words: every trigger converts back to its own word', () => {
  const inst = require('../src/engine/instant-words');
  for (const [typed, [word, dirCode]] of Object.entries(inst.INSTANT)) {
    const direction = dirCode === 0 ? 'en2he' : 'he2en';
    assert.strictEqual(convertFullText(typed, direction).toLowerCase(), word.toLowerCase(),
      `trigger "${typed}" does not convert to "${word}"`);
  }
});

test('instant-words: the list is large enough to be worth having', () => {
  const inst = require('../src/engine/instant-words');
  assert.ok(Object.keys(inst.INSTANT).length >= 2000,
    `only ${Object.keys(inst.INSTANT).length} instant words`);
  // The generator's MIN_LEN is 5; the table's floor is lower only because of
  // the hand-listed EXCEPTIONS, and each of those is spelled out below.
  assert.ok(inst.INSTANT_MIN_LEN >= 4, 'triggers must be relatively long');
});

// The exceptions waive the length rule and nothing else, so the guarantee to
// hold onto is that each one still passes every collision rule — otherwise a
// hand-added entry could quietly reintroduce the hazard the length rule covers.
const LENGTH_EXCEPTIONS = ['akuo']; // שלום

test('instant-words: only the listed exceptions are shorter than the generator bar', () => {
  const inst = require('../src/engine/instant-words');
  const short = Object.keys(inst.INSTANT).filter((t) => t.length < 5);
  assert.deepStrictEqual(short.sort(), LENGTH_EXCEPTIONS.slice().sort());
});

test('instant-words: a length exception still clears every collision rule', () => {
  const inst = require('../src/engine/instant-words');
  const fullEN = new Set(dict.FULL_EN);
  const fullHE = new Set(dict.FULL_HE);
  for (const trigger of LENGTH_EXCEPTIONS) {
    const [word] = inst.INSTANT[trigger];
    const he = /[א-ת]/.test(word);
    const other = he ? dict.FULL_EN : dict.FULL_HE;
    const own = he ? dict.FULL_HE : dict.FULL_EN;

    assert.ok(!(he ? fullEN : fullHE).has(trigger.toLowerCase()),
      `"${trigger}" is a word of the other language`);
    // Rule 3: nothing in its own language continues past this word, so the
    // trigger can never fire inside a longer one. For שלום this holds because
    // ם is a final letter.
    assert.deepStrictEqual(own.filter((w) => w !== word && w.startsWith(word)), [],
      `"${word}" is a prefix of a longer word of its own language`);
    // Rule 6: nor is the trigger how a word of the other language begins.
    assert.deepStrictEqual(other.filter((w) => w !== trigger && w.startsWith(trigger)), [],
      `"${trigger}" starts a word of the other language`);
    assert.strictEqual(convertFullText(trigger, he ? 'en2he' : 'he2en').toLowerCase(), word.toLowerCase());
  }
});

test('engine: שלום converts on its last letter, with no space', () => {
  // The length exception, end to end: the word people type into a chat box and
  // send with Enter, where a correction that waits for a space never lands.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.A, keymapK.K, keymapK.U, keymapK.O]) pressKey(engine, k);

  assert.strictEqual(native.calls.backspaces, 4, 'only the four typed letters are erased');
  assert.strictEqual(native.calls.typed, 'שלום', 'converted before any boundary arrived');
  assert.deepStrictEqual(native.calls.layoutSet, ['he']);
  assert.strictEqual(engine.buffer, 'שלום');
});

test('engine: שלומי is not cut short by the שלום trigger', () => {
  // The hazard the length rule normally covers. It cannot reach שלום, because
  // שלומי is typed "akunh" — with the ordinary מ, not the final ם — so the
  // trigger is not a prefix of it and never fires mid-word.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.A, keymapK.K, keymapK.U, keymapK.N, keymapK.H]) pressKey(engine, k);
  assert.strictEqual(engine.buffer, 'akunh', 'nothing fired part-way through the longer word');

  pressKey(engine, keymapK.Space);
  assert.strictEqual(native.calls.typed, 'שלומי ', 'and the whole word converts on the boundary');
});

test('engine: an instant word converts on its last letter, with no space', () => {
  const keymapK = keymap.UiohookKey;
  const inst = require('../src/engine/instant-words');
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  // "hello" typed on the Hebrew layout comes out as יקךךם.
  assert.ok(inst.lookupInstant('יקךךם'), 'precondition: an instant word');
  for (const k of [keymapK.H, keymapK.E, keymapK.L, keymapK.L, keymapK.O]) pressKey(engine, k);

  assert.strictEqual(native.calls.typed, 'Hello', 'converted without a boundary');
  assert.strictEqual(native.calls.backspaces, 5);
  assert.deepStrictEqual(native.calls.layoutSet, ['en'], 'and the layout follows');
});

test('engine: an instant trigger converts the whole run, not just itself', () => {
  // The bug this file's ambiguity work exists for. "מה אם התמונה" typed on the
  // English layout is "nv to v,nubv":
  //   * "nv" (מה) is two letters at the very start of the run, so the
  //     first-word guard holds it — correctly, it cannot see the caret;
  //   * "to" (אם) is a real English word, so it read as proof the user was
  //     typing English;
  //   * "v,nubv" (התמונה) is an instant trigger, and it converted ALONE.
  // The screen was left reading "nv to התמונה", and the lastFix clamp then
  // sealed those first two words out of every later run for good. A trigger is
  // the strongest evidence there is that the run around it was mistyped, so it
  // now converts the same span a space-triggered correction would.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  const key = {
    n: keymapK.N, v: keymapK.V, t: keymapK.T, o: keymapK.O, u: keymapK.U,
    b: keymapK.B, ',': keymapK.Comma, ' ': keymapK.Space
  };
  const run = 'nv to v,nubv';
  assert.ok(require('../src/engine/instant-words').lookupInstant('v,nubv'),
    'precondition: התמונה is an instant word');
  for (const ch of run) pressKey(engine, key[ch]);

  assert.strictEqual(native.calls.typed, 'מה אם התמונה', 'the whole sentence, not one word');
  assert.strictEqual(native.calls.backspaces, run.length, 'and all of it is erased first');
  assert.deepStrictEqual(native.calls.layoutSet, ['he']);
});

test('engine: a word real in both scripts does not suppress the next correction', () => {
  // "to" is also "אם", so it says nothing about which language is being typed.
  // Counting it as a correctly-typed English word put a 1 in the confidence
  // window, which then blocked the next TEN words from being corrected.
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  typeWord(engine, 'to');  // אם — or English "to"; evidence for neither
  typeWord(engine, 'kt');  // לא typed on the English layout
  assert.notStrictEqual(native.calls.typed, '', 'the mistake after it must still be caught');
  // ...and with Hebrew primary the run converts toward it, so "אם לא" is read
  // as the Hebrew opening it almost certainly was.
  assert.strictEqual(native.calls.typed, 'אם לא ');
});

test('engine: an ordinary correct word still suppresses the next correction', () => {
  // The other half of the same rule: only AMBIGUOUS words went neutral. A word
  // that is real in one script only is still evidence, and still guards
  // against a false positive in the middle of a genuine burst.
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  typeWord(engine, 'hello');
  typeWord(engine, 'kt');
  assert.strictEqual(native.calls.typed, '', 'confidence from a solid word must still hold');
});

test('engine: a two-letter opener held by the first-word guard is still swept in', () => {
  // Reported: "אז עכשיו הגרסה על" typed on the English layout is
  // "tz gfahu vdrxv gk", and the screen was left reading "tz עכשיו הגרסה על".
  // "tz" (אז) is two letters at the very start of the run, so the first-word
  // guard holds it — correctly, it cannot see the caret. One word later
  // "gfahu" (עכשיו) fires as an instant trigger, and it has to bring the held
  // opener with it rather than convert around it.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  const key = {
    t: keymapK.T, z: keymapK.Z, g: keymapK.G, f: keymapK.F, a: keymapK.A,
    h: keymapK.H, u: keymapK.U, ' ': keymapK.Space
  };
  assert.ok(require('../src/engine/instant-words').lookupInstant('gfahu'),
    'precondition: עכשיו is an instant word');
  for (const ch of 'tz gfahu') pressKey(engine, key[ch]);

  assert.strictEqual(native.calls.typed, 'אז עכשיו', 'the opener converts too');
  assert.strictEqual(native.calls.backspaces, 'tz gfahu'.length);
});

test('engine: an intentional Hebrew word before a forgotten-layout English one survives', () => {
  // The mirror of the case above, and the reason the leading-ambiguous rule
  // follows the primary language rather than always sweeping: "גם" is real
  // Hebrew that also spells "do". Here the user typed it on purpose and only
  // forgot to switch back for "hello", so the run must start at the English
  // word — converting toward English is converting AWAY from their primary.
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  typeWord(engine, 'גם');
  typeWord(engine, 'יקךךם'); // "hello" typed without switching back
  assert.strictEqual(native.calls.typed, 'Hello ', 'only the English word is rewritten');
});

test('engine: an instant run stops at correctly-typed text in the same script', () => {
  // The sweep must not run away with ordinary English on its way back to a
  // Hebrew mistake: "hello" is solid, so the run starts after it — and the
  // ambiguous "to" between them goes with the side that has actual evidence.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  const key = {
    h: keymapK.H, e: keymapK.E, l: keymapK.L, o: keymapK.O, t: keymapK.T,
    u: keymapK.U, b: keymapK.B, n: keymapK.N, v: keymapK.V, ',': keymapK.Comma,
    ' ': keymapK.Space
  };
  for (const ch of 'hello to v,nubv') pressKey(engine, key[ch]);

  assert.strictEqual(native.calls.typed, 'התמונה', 'only the trigger word');
  assert.strictEqual(native.calls.backspaces, 'v,nubv'.length);
});

test('engine: a non-instant word still waits for a boundary', () => {
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  for (const k of [keymapK.C, keymapK.U, keymapK.E, keymapK.R]) pressKey(engine, k); // בוקר, 4 letters
  assert.strictEqual(native.calls.typed, '', 'too short to be instant');
  pressKey(engine, keymapK.Space);
  assert.strictEqual(native.calls.typed, 'בוקר ');
});

test('engine: an instant trigger only fires at an observed word boundary', () => {
  // Mid-word it must stay silent: the letters before it are part of a word the
  // user is still typing, and converting a suffix is the תיעוד→תיעUS hazard.
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  pressKey(engine, keymapK.X); // one letter first — no boundary before the trigger
  for (const k of [keymapK.H, keymapK.E, keymapK.L, keymapK.L, keymapK.O]) pressKey(engine, k);
  assert.strictEqual(native.calls.typed, '', 'a trigger glued to a preceding word must not fire');
});

test('engine: an instant trigger is held after an in-place resume', () => {
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  pauseTyping(engine, { midWord: true }); // caret may sit mid-word on screen
  for (const k of [keymapK.H, keymapK.E, keymapK.L, keymapK.L, keymapK.O]) pressKey(engine, k);
  assert.strictEqual(native.calls.typed, '', 'no instant fire with an unknown left edge');
});

test('engine: a rejected instant word stops firing instantly', () => {
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [keymapK.H, keymapK.E, keymapK.L, keymapK.L, keymapK.O]) pressKey(engine, k);
  assert.strictEqual(native.calls.typed, 'Hello');
  engine.revertLastFix();

  native.calls.typed = '';
  engine.cooldownUntil = 0; // skip the 30s cooldown for the test
  engine.resetRun();
  for (const k of [keymapK.H, keymapK.E, keymapK.L, keymapK.L, keymapK.O]) pressKey(engine, k);
  assert.strictEqual(native.calls.typed, '', 'a word the user rejected must not fire again');
});

test('engine: an instant fire during the cooldown is held', () => {
  const keymapK = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  // One key first so the window is already synced — _syncWindow clears the
  // cooldown on a focus change, which would otherwise defeat the test.
  pressKey(engine, keymapK.Space);
  engine.cooldownUntil = Date.now() + 30000;
  for (const k of [keymapK.H, keymapK.E, keymapK.L, keymapK.L, keymapK.O]) pressKey(engine, k);
  assert.strictEqual(native.calls.typed, '');
});

// ---------------------------------------------------------------------------
// fuzz — invariants that must hold no matter what the user types
// ---------------------------------------------------------------------------
test('engine: driven typing never throws and never desyncs the model', () => {
  // The engine reconstructs the screen from a keystroke stream, so its one
  // non-negotiable invariant is that what it asks to ERASE is exactly the
  // slice of its own model at the offset it names. If those ever disagree, a
  // correction eats the wrong characters — the corruption class this whole
  // engine exists to avoid.
  //
  // Two things this harness has to get right, both learned the hard way:
  //   * The input must actually PRODUCE corrections. Uniformly random
  //     keystrokes essentially never spell a dictionary word, so the stream is
  //     built from real mistyped words; a fuzzer that never reaches the code
  //     it guards is worse than no fuzzer, because it reads as coverage.
  //   * Violations are COLLECTED, not thrown. _onKeydown deliberately swallows
  //     exceptions so a hook callback can never take down the process, which
  //     means an assertion thrown from inside a fix is silently eaten.
  const K = keymap.UiohookKey;

  const strokeFor = (ch, layout) => {
    for (const name of Object.keys(K)) {
      for (const shiftKey of [false, true]) {
        if (keymap.keyToChar(K[name], layout, shiftKey, false) === ch) {
          return { keycode: K[name], shiftKey };
        }
      }
    }
    return null;
  };
  const wordStrokes = (word, layout) => {
    const out = [];
    for (const ch of word) {
      const s = strokeFor(ch, layout);
      if (!s) return null;
      out.push(s);
    }
    return out;
  };

  // Words typed on the WRONG layout — the mistake the engine exists for.
  const mistakes = [];
  for (const w of ['שלום', 'תודה', 'בבקשה', 'שנינו', 'מסעדה', 'ארכיון']) {
    mistakes.push({ strokes: wordStrokes(w, 'he'), layout: 'en' });
  }
  for (const w of ['hello', 'kubernetes', 'question', 'iraq', 'meticulous']) {
    mistakes.push({ strokes: wordStrokes(w, 'en'), layout: 'he' });
  }
  assert.ok(mistakes.every((m) => m.strokes), 'every fuzz word must be typable');

  const noise = [
    K.Space, K.Backspace, K.Enter, K.Tab, K.ArrowLeft, K.Escape, 0,
    K.Comma, K.Period, K.Semicolon, K.Slash, K.Quote,
    K['1'], K['9'], K['0'], K.BracketLeft, K.BracketRight,
    K.X, K.Z, K.J, K.V, K.G
  ];

  let seed = 20260813; // deterministic, so a failure is reproducible
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };

  const violations = [];
  let corrections = 0;
  for (let round = 0; round < 60; round++) {
    const native = makeFakeNative({ layout: round % 2 ? 'he' : 'en' });
    const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
    const origApply = engine._applyFix.bind(engine);
    engine._applyFix = (fix) => {
      corrections++;
      // _applyFix has not rewritten the buffer yet, so this is the live model
      // exactly as the decision was made against it.
      const model = engine.buffer;
      const slice = model.slice(fix.runStart, fix.runStart + fix.runOriginal.length);
      if (slice !== fix.runOriginal) {
        violations.push(`round ${round}: erasing ${JSON.stringify(fix.runOriginal)} but the model holds ${JSON.stringify(slice)} at ${fix.runStart} (model ${JSON.stringify(model)})`);
      }
      if (fix.runStart < 0 || fix.runStart + fix.runOriginal.length > model.length) {
        violations.push(`round ${round}: run [${fix.runStart}, +${fix.runOriginal.length}) is outside the model of length ${model.length}`);
      }
      return origApply(fix);
    };

    const press = (keycode, shiftKey) => {
      engine._onKeydown({
        keycode, shiftKey: !!shiftKey, ctrlKey: false, altKey: false,
        metaKey: false, time: Date.now()
      });
      if (engine.buffer.length > 2001) violations.push(`round ${round}: buffer grew to ${engine.buffer.length}`);
    };

    for (let i = 0; i < 120; i++) {
      if (rnd(3) === 0) {
        const m = mistakes[rnd(mistakes.length)];
        native.setForegroundLayout(m.layout);
        for (const st of m.strokes) press(st.keycode, st.shiftKey);
      } else {
        press(noise[rnd(noise.length)], rnd(4) === 0);
      }
    }
    assert.doesNotThrow(() => engine.revertLastFix(), `round ${round}: revert threw`);
  }

  assert.deepStrictEqual(violations, [], 'model/screen invariant broken');
  // If this ever hits zero the assertions above quietly stopped running.
  assert.ok(corrections >= 30, `fuzz only produced ${corrections} corrections`);
});

test('engine: an instant trigger is never fired from Object.prototype', () => {
  // lookupInstant is fed raw slices of user text. On a plain object the
  // strings "constructor", "toString" and "__proto__" would each return an
  // inherited member and read as a match.
  const inst = require('../src/engine/instant-words');
  for (const probe of ['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty']) {
    assert.strictEqual(inst.lookupInstant(probe), null, `"${probe}" must not match`);
  }
});

test('engine: typing an instant word straight through a correction still converts it', () => {
  // The raced keys finish an instant word mid-repair. There is no boundary for
  // evaluate() to work with, so without the instant re-check the word is lost.
  const K = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [K.C, K.U, K.E, K.R]) pressKey(engine, k);
  pressKey(engine, K.Space); // "cuer " -> "בוקר ", layout now 'he'
  // Without pausing they type "hello" on the now-Hebrew layout: 5 raced keys.
  for (const k of [K.H, K.E, K.L, K.L, K.O]) pressKey(engine, k);
  for (let i = 0; i < 5; i++) pressKey(engine, K.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);
  assert.strictEqual(engine.buffer, 'בוקר יקךךם', 'raced word repaired onto the screen');

  native.calls.typed = '';
  native.calls.backspaces = 0;
  // Repair echoes: erase 'cuer בוקר ' (10), retype 'בוקר יקךךם' (10).
  for (let i = 0; i < 10; i++) pressKey(engine, K.Backspace);
  for (let i = 0; i < 10; i++) pressKey(engine, 0);

  assert.strictEqual(native.calls.typed, 'Hello', 'the instant word converts once the screen settles');
  assert.strictEqual(engine.buffer, 'בוקר Hello');
});

test('instant-words: no trigger is how a word of the OTHER language begins', () => {
  // Rule 3 stops an instant fire inside a longer word of the same language;
  // this is the other half. The trigger for שמעון is "angui" — which is how
  // "anguish" starts, so somebody typing that word in plain English would have
  // watched it become שמעון five letters in. Hebrew prefixed forms count too,
  // because a prefix letter sits exactly where a trigger is allowed to start.
  const inst = require('../src/engine/instant-words');
  const starts = (words) => {
    const m = new Map();
    for (const w of words) {
      for (let i = inst.INSTANT_MIN_LEN; i < w.length; i++) {
        if (!m.has(w.slice(0, i))) m.set(w.slice(0, i), w);
      }
    }
    return m;
  };
  const hePrefixed = [];
  for (const w of dict.FULL_HE) for (const p of dict.HE_PREFIXES) hePrefixed.push(p + w);
  const enStarts = starts(dict.FULL_EN);
  const heStarts = starts(dict.FULL_HE.concat(hePrefixed));
  for (const [trigger, [word]] of Object.entries(inst.INSTANT)) {
    const inside = /[א-ת]/.test(word)
      ? enStarts.get(trigger.toLowerCase())
      : heStarts.get(trigger);
    assert.ok(!inside, `typing "${inside}" would fire "${trigger}" → ${word}`);
  }
});

test('engine: an instant fire never reaches back into a previous correction', () => {
  // An instant fix leaves no trailing space, so the next letter sits flush
  // against its output. A trigger starting at that output's own boundary would
  // swallow the corrected text and flip it straight back.
  const K = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [K.H, K.E, K.L, K.L, K.O]) pressKey(engine, k); // → "Hello", layout 'en'
  assert.strictEqual(native.calls.typed, 'Hello');
  for (let i = 0; i < 5; i++) pressKey(engine, K.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);
  native.calls.typed = '';
  native.calls.backspaces = 0;

  // Keep typing with no space at all.
  for (const k of [K.S, K.D, K.F, K.G, K.H, K.J]) pressKey(engine, k);
  assert.ok(engine.buffer.startsWith('Hello'), 'the correction stays intact');
  assert.strictEqual(native.calls.backspaces, 0, 'nothing re-erased the corrected word');
});

test('engine: a bracket does not break the deletion / self-correction signal', () => {
  const K = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  const misses = [];
  engine.on('missed-correction', (m) => misses.push(m));

  pressKey(engine, K['9'], { shiftKey: true }); // "("
  for (const k of [K.X, K.K, K.C, K.D]) pressKey(engine, k);
  for (let i = 0; i < 4; i++) pressKey(engine, K.Backspace);
  native.setForegroundLayout('he');
  for (const k of [K.X, K.K, K.C, K.D]) pressKey(engine, k);
  pressKey(engine, K.Space);
  assert.strictEqual(misses.length, 1, 'the bracket must not hide the erased word');
  assert.strictEqual(misses[0].typed, 'xkcd');
});

test('engine: the instant clamp holds even if the word lists ever allow the overlap', () => {
  // Today no instant word is a prefix of another trigger, so this clamp never
  // fires in practice — it is defence in depth for the day the generated lists
  // change. Drive the state directly so the guard itself stays covered: a fix
  // is on record, and a trigger match is offered that starts inside it.
  const K = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'he' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });

  for (const k of [K.H, K.E, K.L, K.L, K.O]) pressKey(engine, k); // → "Hello"
  assert.strictEqual(engine.lastFix.runStart, 0);
  assert.strictEqual(engine.lastFix.converted, 'Hello');
  for (let i = 0; i < 5; i++) pressKey(engine, K.Backspace);
  for (let i = 0; i < 5; i++) pressKey(engine, 0);

  // Pretend a trigger exists that begins where the corrected text begins.
  const inst = require('../src/engine/instant-words');
  const real = inst.lookupInstant;
  inst.lookupInstant = (typed) => (typed === 'Hellox' ? { word: 'זזזזזז', direction: 'en2he' } : real(typed));
  try {
    native.calls.typed = '';
    native.calls.backspaces = 0;
    pressKey(engine, K.X); // buffer becomes "Hellox"
    assert.strictEqual(native.calls.typed, '', 'must not swallow the previous correction');
    assert.strictEqual(engine.buffer, 'Hellox');
  } finally {
    inst.lookupInstant = real;
  }
});

test('engine: a word ending in ת converts instantly on the comma key', () => {
  // תקשורת is typed ",eaur," on the English layout — it both starts and ends
  // with the comma key, because ת lives there. Before the punctuation rule was
  // lifted these words could not be instant at all, and the engine only looked
  // for a trigger after a letter, so they were unreachable twice over.
  const K = keymap.UiohookKey;
  const inst = require('../src/engine/instant-words');
  assert.ok(inst.lookupInstant(',eaur,'), 'precondition: תקשורת is an instant word');

  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  for (const k of [K.Comma, K.E, K.A, K.U, K.R, K.Comma]) pressKey(engine, k);
  assert.strictEqual(native.calls.typed, 'תקשורת', 'converted on the final comma, no space');
  assert.strictEqual(native.calls.backspaces, 6);
  assert.deepStrictEqual(native.calls.layoutSet, ['he']);
});

test('engine: a word starting with ת converts instantly (תתחילי)', () => {
  const K = keymap.UiohookKey;
  const inst = require('../src/engine/instant-words');
  assert.ok(inst.lookupInstant(',,jhkh'), 'precondition: תתחילי is an instant word');

  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  for (const k of [K.Comma, K.Comma, K.J, K.H, K.K, K.H]) pressKey(engine, k);
  assert.strictEqual(native.calls.typed, 'תתחילי');
  assert.strictEqual(engine.buffer, 'תתחילי');
});

test('engine: an ordinary word followed by a comma is never mistaken for a trigger', () => {
  // The hazard the lifted rule opened up, and the reason every letter-run has
  // to be gibberish: "hello," must stay "hello,".
  const K = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  for (const k of [K.H, K.E, K.L, K.L, K.O]) pressKey(engine, k);
  pressKey(engine, K.Comma);
  assert.strictEqual(native.calls.typed, '', 'ordinary English plus a comma must be left alone');
  assert.strictEqual(engine.buffer, 'hello,');
});

test('engine: real English words followed by punctuation are all left alone', () => {
  const K = keymap.UiohookKey;
  const CH = { ',': K.Comma, '.': K.Period, ';': K.Semicolon };
  const words = ['hello', 'thanks', 'please', 'sorry', 'question', 'because', 'system'];
  for (const word of words) {
    for (const mark of [',', '.', ';']) {
      const native = makeFakeNative({ layout: 'en' });
      const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
      for (const ch of word) pressKey(engine, K[ch.toUpperCase()]);
      pressKey(engine, CH[mark]);
      assert.strictEqual(native.calls.typed, '', `"${word}${mark}" must not be converted`);
    }
  }
});
