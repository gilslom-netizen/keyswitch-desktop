// learning.test.js - KeySwitch Desktop
// Tests for the local learning layer (src/learning) and the engine signals
// that feed it. Runs on any OS: the filesystem is a temp dir and the
// encryption provider is injected, so no Electron and no DPAPI are needed.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const keymap = require('../src/engine/keymap');
const dict = require('../src/engine/dictionaries');
const { AutocorrectEngine } = require('../src/engine/autocorrect-engine');
const filters = require('../src/learning/filters');
const { Journal } = require('../src/learning/journal');
const { PersonalDict } = require('../src/learning/personal-dict');
const { AppProfiles } = require('../src/learning/app-profiles');
const { LearningStore } = require('../src/learning');

// A stand-in for Electron's safeStorage. Deliberately NOT a no-op: it must
// actually transform the bytes, so a test can prove the journal file does not
// contain the words in the clear.
function makeFakeSecure({ available = true } = {}) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (s) => {
      const b = Buffer.from(s, 'utf8');
      for (let i = 0; i < b.length; i++) b[i] ^= 0x5a;
      return b;
    },
    decryptString: (b) => {
      const c = Buffer.from(b);
      for (let i = 0; i < c.length; i++) c[i] ^= 0x5a;
      return c.toString('utf8');
    }
  };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ks-learn-'));
}

function makeFakeSettings(overrides = {}) {
  const em = new EventEmitter();
  const data = { autocorrectEnabled: true, primaryLang: 'he', acWordState: {}, learnLocally: true, ...overrides };
  return {
    get: (k) => data[k],
    set: (k, v) => { data[k] = v; em.emit('change', k, v); },
    on: (ev, cb) => em.on(ev, cb),
    _data: data
  };
}

function makeFakeNative({ layout = 'en' } = {}) {
  const calls = { backspaces: 0, typed: '', capsToggles: 0, layoutSet: [] };
  return {
    calls,
    isSupported: true,
    getForegroundWindowId: () => 'win-1',
    getForegroundLayout: () => layout,
    setForegroundLayout: (l) => { calls.layoutSet.push(l); layout = l; return true; },
    isCapsLockOn: () => false,
    toggleCapsLock: () => { calls.capsToggles++; },
    replaceText: (n, t) => { calls.backspaces += n; calls.typed += t; return true; },
    getForegroundProcessName: () => 'notepad.exe',
    getForegroundWindowTitle: () => 'Untitled - Notepad',
    sendCtrlCombo: () => {},
    beep: () => {},
    VK: {}
  };
}

const press = (engine, keycode, opts = {}) => engine._onKeydown({
  keycode, shiftKey: !!opts.shiftKey, ctrlKey: !!opts.ctrlKey,
  altKey: false, metaKey: false, time: Date.now()
});

// ---------------------------------------------------------------------------
// filters — the gate that keeps secrets off disk
// ---------------------------------------------------------------------------
test('filters: a digit anywhere in the word disqualifies it', () => {
  assert.strictEqual(filters.isRecordableWord('Passw0rd'), false);
  assert.strictEqual(filters.isRecordableWord('abc123'), false);
  assert.strictEqual(filters.isRecordableWord('4580123412341234'), false);
});

test('filters: a digit elsewhere in the RUN disqualifies an innocent-looking word', () => {
  // The word itself is clean, but it was typed inside something that is not
  // prose. Only the engine can see the whole run, so it reports the flag.
  assert.strictEqual(filters.mayRecord('hunter', { runHasSensitiveChars: true }), false);
  assert.strictEqual(filters.mayRecord('hunter', { runHasSensitiveChars: false }), true);
});

test('filters: symbols, mixed script, ALL CAPS and structure are all rejected', () => {
  assert.strictEqual(filters.isRecordableWord('p@ssword'), false);
  assert.strictEqual(filters.isRecordableWord('שלוםhello'), false);
  assert.strictEqual(filters.isRecordableWord('SECRET'), false);
  assert.strictEqual(filters.isRecordableWord('me@example.com'), false);
  assert.strictEqual(filters.isRecordableWord('site.com'), false);
});

test('filters: ordinary words in either language are recordable', () => {
  assert.strictEqual(filters.isRecordableWord('מונחון'), true);
  assert.strictEqual(filters.isRecordableWord('kubernetes'), true);
  assert.strictEqual(filters.isRecordableWord('כיף'), true);
});

test('filters: length bounds hold at both ends', () => {
  assert.strictEqual(filters.isRecordableWord('ab'), false);
  assert.strictEqual(filters.isRecordableWord('a'.repeat(16)), false);
  assert.strictEqual(filters.isRecordableWord('abc'), true);
});

test('filters: password managers and credential prompts are refused outright', () => {
  assert.strictEqual(filters.isBlockedContext({ processName: 'KeePass.exe' }), true);
  assert.strictEqual(filters.isBlockedContext({ processName: '1Password.exe' }), true);
  assert.strictEqual(filters.isBlockedContext({ windowTitle: 'Sign in to your account' }), true);
  assert.strictEqual(filters.isBlockedContext({ windowTitle: 'הזינו סיסמה' }), true);
  assert.strictEqual(filters.isBlockedContext({ processName: 'notepad.exe', windowTitle: 'notes.txt' }), false);
});

// ---------------------------------------------------------------------------
// journal
// ---------------------------------------------------------------------------
test('journal: entries survive a round trip and the file is not plaintext', () => {
  const dir = tmpDir();
  const j = new Journal({ dir, secure: makeFakeSecure() });
  assert.strictEqual(j.available, true);
  j.append({ kind: 'miss', reason: 'dictionary-gap', dir: 'en2he', len: 6, word: 'מונחון' });

  const onDisk = fs.readFileSync(j.file, 'utf8');
  assert.ok(!onDisk.includes('מונחון'), 'the word must not be readable in the file');

  const fresh = new Journal({ dir, secure: makeFakeSecure() });
  const rows = fresh.entries();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].word, 'מונחון');
});

test('journal: without encryption it disables itself rather than writing plaintext', () => {
  const dir = tmpDir();
  const j = new Journal({ dir, secure: makeFakeSecure({ available: false }) });
  assert.strictEqual(j.available, false);
  assert.strictEqual(j.append({ kind: 'miss' }), false);
  assert.deepStrictEqual(j.entries(), []);
  assert.strictEqual(fs.existsSync(j.file), false, 'nothing may be written at all');
});

test('journal: expired entries are dropped on read', () => {
  const dir = tmpDir();
  const secure = makeFakeSecure();
  const j = new Journal({ dir, secure, ttlDays: 90 });
  j.append({ kind: 'miss' });
  // Rewrite the single row with a timestamp older than the TTL.
  const old = { v: 1, t: Date.now() - 100 * 24 * 60 * 60 * 1000, kind: 'miss' };
  fs.writeFileSync(j.file, secure.encryptString(JSON.stringify(old)).toString('base64') + '\n');
  assert.deepStrictEqual(new Journal({ dir, secure }).entries(), []);
});

test('journal: purge really removes the file, not just the cache', () => {
  const dir = tmpDir();
  const j = new Journal({ dir, secure: makeFakeSecure() });
  j.append({ kind: 'miss', word: 'מונחון' });
  assert.ok(fs.existsSync(j.file));
  j.purge();
  assert.strictEqual(fs.existsSync(j.file), false);
  assert.deepStrictEqual(new Journal({ dir, secure: makeFakeSecure() }).entries(), []);
});

test('journal: purgeSince keeps older rows and drops recent ones', () => {
  const dir = tmpDir();
  const secure = makeFakeSecure();
  const j = new Journal({ dir, secure });
  const long = Date.now() - 3 * 60 * 60 * 1000;
  fs.writeFileSync(j.file, secure.encryptString(JSON.stringify({ v: 1, t: long, kind: 'miss', word: 'ישן' })).toString('base64') + '\n');
  j._cache = null;
  j.append({ kind: 'miss', word: 'חדש' });
  j.purgeSince(Date.now() - 60 * 60 * 1000);
  const words = new Journal({ dir, secure }).entries().map((r) => r.word);
  assert.deepStrictEqual(words, ['ישן']);
});

// ---------------------------------------------------------------------------
// personal dictionary
// ---------------------------------------------------------------------------
test('personal-dict: a learned word starts being corrected once reinforced', () => {
  const dir = tmpDir();
  const pd = new PersonalDict({ dir, secure: makeFakeSecure() });
  try {
    const word = 'מונחון';
    assert.strictEqual(dict.classify(word, false).kind, 'unknown', 'precondition: unknown word');
    assert.strictEqual(pd.learn(word), 'added');
    // One sighting is not enough — it could just as easily have been a typo.
    assert.strictEqual(dict.classify(word, false).kind, 'unknown');
    assert.strictEqual(pd.learn(word), 'reinforced');
    assert.strictEqual(dict.classify(word, false).kind, 'correct');
    // And the gibberish that flips to it is now a detectable mistake.
    const typed = dict.swapLayout(word, 'he2en');
    assert.deepStrictEqual(dict.classify(typed, false),
      { kind: 'wrong', lang: 'he', direction: 'en2he' });
  } finally {
    pd.clear();
  }
});

test('personal-dict: a word that would break an existing word is refused', () => {
  const dir = tmpDir();
  const pd = new PersonalDict({ dir, secure: makeFakeSecure() });
  try {
    // "עם" flips to "go" — learning it would turn every "go" into a mistake.
    // (It is already a known word, which the guard catches first; the point of
    // the test is that neither path lets it through.)
    const r = pd.learn('עם');
    assert.ok(r === 'already-known' || r === 'collides', `unexpected: ${r}`);
    assert.strictEqual(dict.classify('go', false).kind, 'correct', 'go must stay a word');
  } finally {
    pd.clear();
  }
});

test('personal-dict: survives a restart and re-applies itself to the classifier', () => {
  const dir = tmpDir();
  const secure = makeFakeSecure();
  const a = new PersonalDict({ dir, secure });
  try {
    a.learn('מונחון');
    a.learn('מונחון');
    dict.setPersonalWords([]); // simulate a fresh process
    assert.strictEqual(dict.classify('מונחון', false).kind, 'unknown');
    const b = new PersonalDict({ dir, secure });
    assert.strictEqual(dict.classify('מונחון', false).kind, 'correct');
    assert.strictEqual(b.list().length, 1);
  } finally {
    dict.setPersonalWords([]);
  }
});

test('personal-dict: forgetting a word removes it from the classifier too', () => {
  const dir = tmpDir();
  const pd = new PersonalDict({ dir, secure: makeFakeSecure() });
  try {
    pd.learn('מונחון'); pd.learn('מונחון');
    assert.strictEqual(dict.classify('מונחון', false).kind, 'correct');
    assert.strictEqual(pd.forget('מונחון'), true);
    assert.strictEqual(dict.classify('מונחון', false).kind, 'unknown');
  } finally {
    pd.clear();
  }
});

// ---------------------------------------------------------------------------
// app profiles
// ---------------------------------------------------------------------------
test('app-profiles: an app the user keeps rejecting goes quiet', () => {
  const settings = makeFakeSettings();
  const p = new AppProfiles({ settings });
  assert.strictEqual(p.stance('cmd.exe'), 'normal');
  for (let i = 0; i < 4; i++) p.note('cmd.exe', 'rejected');
  assert.strictEqual(p.stance('cmd.exe'), 'quiet');
});

test('app-profiles: an app where corrections are also accepted stays live', () => {
  const settings = makeFakeSettings();
  const p = new AppProfiles({ settings });
  for (let i = 0; i < 4; i++) p.note('chrome.exe', 'rejected');
  for (let i = 0; i < 4; i++) p.note('chrome.exe', 'corrected');
  assert.strictEqual(p.stance('chrome.exe'), 'normal');
});

test('app-profiles: an unknown process name is inert', () => {
  const settings = makeFakeSettings();
  const p = new AppProfiles({ settings });
  p.note(null, 'rejected');
  assert.strictEqual(p.stance(null), 'normal');
  assert.deepStrictEqual(p.list(), []);
});

// ---------------------------------------------------------------------------
// engine signals
// ---------------------------------------------------------------------------
test('engine: Ctrl+Backspace records the deleted word instead of discarding it', () => {
  const K = keymap.UiohookKey;
  const engine = new AutocorrectEngine({ native: makeFakeNative(), settings: makeFakeSettings() });
  for (const k of [K.X, K.K, K.C, K.D]) press(engine, k);
  press(engine, K.Backspace, { ctrlKey: true });
  const seen = engine._recentDeletions().map((d) => d.text);
  assert.deepStrictEqual(seen, ['xkcd']);
  assert.strictEqual(engine.buffer, '', 'the run is still dropped — app semantics vary');
});

test('engine: retyping an erased word in the other layout reports a missed correction', () => {
  // The gold signal: the user typed a word in the wrong layout, we did not
  // catch it, and they cleaned it up by hand. "xkcd" is in no dictionary, so
  // this is a genuine gap rather than a gate that fired.
  const K = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  const misses = [];
  engine.on('missed-correction', (m) => misses.push(m));

  for (const k of [K.X, K.K, K.C, K.D]) press(engine, k); // "xkcd"
  press(engine, K.Space);                                  // not corrected
  for (let i = 0; i < 5; i++) press(engine, K.Backspace);  // erased by hand
  // They switch to Hebrew and retype the same physical keys: ס ל ב ג
  native.setForegroundLayout('he');
  for (const k of [K.X, K.K, K.C, K.D]) press(engine, k);
  press(engine, K.Space);

  assert.strictEqual(misses.length, 1, 'exactly one missed-correction');
  assert.strictEqual(misses[0].typed, 'xkcd');
  assert.strictEqual(misses[0].intended, 'סלבג');
  assert.strictEqual(misses[0].direction, 'en2he');
  assert.strictEqual(misses[0].reason, 'not-in-dictionary',
    'evaluate() saw the word and had no entry for it');
});

test('engine: a word erased before space is reported as pre-empted, not as a failure', () => {
  // The user did not give us the chance — they fixed it before the boundary
  // that triggers evaluation. Worth counting, but it is not a detection bug
  // and must not be filed as one.
  const K = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  const misses = [];
  engine.on('missed-correction', (m) => misses.push(m));

  for (const k of [K.X, K.K, K.C, K.D]) press(engine, k);
  press(engine, K.Backspace, { ctrlKey: true });
  native.setForegroundLayout('he');
  for (const k of [K.X, K.K, K.C, K.D]) press(engine, k);
  press(engine, K.Space);

  assert.strictEqual(misses.length, 1);
  assert.strictEqual(misses[0].reason, 'pre-empted');
});

test('engine: ordinary retyping is not mistaken for a self-correction', () => {
  const K = keymap.UiohookKey;
  const engine = new AutocorrectEngine({ native: makeFakeNative(), settings: makeFakeSettings() });
  const misses = [];
  engine.on('missed-correction', (m) => misses.push(m));

  for (const k of [K.X, K.K, K.C, K.D]) press(engine, k);
  for (let i = 0; i < 4; i++) press(engine, K.Backspace);
  for (const k of [K.H, K.E, K.L, K.L, K.O]) press(engine, k); // an unrelated word
  press(engine, K.Space);
  assert.deepStrictEqual(misses, [], 'deleting and typing something else is not a signal');
});

test('engine: erasing into a correction reports it as undone', () => {
  const K = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  const undone = [];
  engine.on('fix-undone', (e) => undone.push(e));

  for (const k of [K.C, K.U, K.E, K.R]) press(engine, k);
  press(engine, K.Space); // → "בוקר "
  for (let i = 0; i < 5; i++) press(engine, K.Backspace); // echoes
  for (let i = 0; i < 5; i++) press(engine, 0);
  press(engine, K.Backspace); // the user's own, erasing into the fix

  assert.strictEqual(undone.length, 1);
  assert.strictEqual(undone[0].converted, 'בוקר ');
  assert.strictEqual(undone[0].direction, 'en2he', 'the journal needs the direction of a rejection');
});

test('engine: the per-app quiet stance holds a correction back', () => {
  const K = keymap.UiohookKey;
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings: makeFakeSettings() });
  engine.appStance = () => 'quiet';
  for (const k of [K.C, K.U, K.E, K.R]) press(engine, k);
  press(engine, K.Space);
  assert.strictEqual(native.calls.typed, '', 'no correction in an app the user silenced');
  assert.strictEqual(engine._declines.get('cuer').reason, 'app-quiet');
});

// ---------------------------------------------------------------------------
// LearningStore — triage and the end-to-end path
// ---------------------------------------------------------------------------
test('learning: a gated miss is journaled WITHOUT the word', () => {
  // The dictionary knew "akuo"; something else stopped the correction. There
  // is nothing to learn from the text, so none is kept.
  const settings = makeFakeSettings();
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings, native: makeFakeNative() });
  store._onMissed({
    typed: 'akuo', intended: 'שלום', direction: 'en2he',
    reason: 'confidence', runHasSensitiveChars: false, windowId: 'w'
  });
  const rows = store.journal.entries();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].reason, 'confidence');
  assert.strictEqual(rows[0].word, undefined, 'a known word is never written down');
  assert.strictEqual(rows[0].dir, 'en2he');
});

test('learning: a genuine dictionary gap keeps the word', () => {
  const settings = makeFakeSettings();
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings, native: makeFakeNative() });
  store._onMissed({
    typed: 'xkcd', intended: 'סלבג', direction: 'en2he',
    reason: 'not-in-dictionary', runHasSensitiveChars: false, windowId: 'w'
  });
  const rows = store.journal.entries();
  assert.strictEqual(rows[0].reason, 'dictionary-gap');
  assert.strictEqual(rows[0].word, 'סלבג');
});

test('learning: a gap inside a sensitive run is journaled with no word', () => {
  const settings = makeFakeSettings();
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings, native: makeFakeNative() });
  store._onMissed({
    typed: 'xkcd', intended: 'סלבג', direction: 'en2he',
    reason: 'not-in-dictionary', runHasSensitiveChars: true, windowId: 'w'
  });
  assert.strictEqual(store.journal.entries()[0].word, undefined,
    'a run carrying digits or symbols never contributes text');
});

test('learning: nothing is recorded from a password manager', () => {
  const settings = makeFakeSettings();
  const native = makeFakeNative();
  native.getForegroundProcessName = () => 'KeePass.exe';
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings, native });
  store._onMissed({
    typed: 'xkcd', intended: 'סלבג', direction: 'en2he',
    reason: 'not-in-dictionary', runHasSensitiveChars: false, windowId: 'w'
  });
  assert.strictEqual(store.journal.entries()[0].word, undefined);
});

test('learning: a word is only suggested after the user fixes it twice', () => {
  const settings = makeFakeSettings();
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings, native: makeFakeNative() });
  const miss = {
    typed: 'xkcd', intended: 'סלבג', direction: 'en2he',
    reason: 'not-in-dictionary', runHasSensitiveChars: false, windowId: 'w'
  };
  store._onMissed(miss);
  assert.deepStrictEqual(store.pendingSuggestions(), [], 'once is not a pattern');
  store._onMissed(miss);
  const s = store.pendingSuggestions();
  assert.strictEqual(s.length, 1);
  assert.strictEqual(s[0].word, 'סלבג');
});

test('learning: declining a suggestion retires it for good', () => {
  const settings = makeFakeSettings();
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings, native: makeFakeNative() });
  const miss = {
    typed: 'xkcd', intended: 'סלבג', direction: 'en2he',
    reason: 'not-in-dictionary', runHasSensitiveChars: false, windowId: 'w'
  };
  store._onMissed(miss); store._onMissed(miss);
  store.declineSuggestion('סלבג');
  assert.deepStrictEqual(store.pendingSuggestions(), []);
  store._onMissed(miss);
  assert.deepStrictEqual(store.pendingSuggestions(), [], 'and stays retired');
});

test('learning: accepting a suggestion makes the word correctable immediately', () => {
  const settings = makeFakeSettings();
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings, native: makeFakeNative() });
  try {
    assert.strictEqual(dict.classify('סלבג', false).kind, 'unknown');
    store.acceptSuggestion('סלבג');
    assert.strictEqual(dict.classify('סלבג', false).kind, 'correct',
      'one explicit yes is worth more than two silent sightings');
    assert.deepStrictEqual(store.pendingSuggestions(), [], 'and it leaves the queue');
  } finally {
    store.personal.clear();
  }
});

test('learning: turning it off stops all recording', () => {
  const settings = makeFakeSettings({ learnLocally: false });
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings, native: makeFakeNative() });
  store._onMissed({
    typed: 'xkcd', intended: 'סלבג', direction: 'en2he',
    reason: 'not-in-dictionary', runHasSensitiveChars: false, windowId: 'w'
  });
  assert.deepStrictEqual(store.journal.entries(), []);
});

test('learning: forgetAll erases the journal, the dictionary and the declines', () => {
  const settings = makeFakeSettings();
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings, native: makeFakeNative() });
  try {
    store._onMissed({
      typed: 'xkcd', intended: 'סלבג', direction: 'en2he',
      reason: 'not-in-dictionary', runHasSensitiveChars: false, windowId: 'w'
    });
    store.acceptSuggestion('סלבג');
    store.declineSuggestion('אחר');
    store.forgetAll();
    assert.deepStrictEqual(store.journal.entries(), []);
    assert.deepStrictEqual(store.personal.list(), []);
    assert.deepStrictEqual(settings.get('learnDeclined'), []);
    assert.strictEqual(dict.classify('סלבג', false).kind, 'unknown');
  } finally {
    store.personal.clear();
  }
});

test('learning: the engine-to-journal path works end to end', () => {
  const K = keymap.UiohookKey;
  const settings = makeFakeSettings();
  const native = makeFakeNative({ layout: 'en' });
  const engine = new AutocorrectEngine({ native, settings });
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings, native });
  store.attach(engine);

  for (const k of [K.X, K.K, K.C, K.D]) press(engine, k);
  press(engine, K.Space);
  for (let i = 0; i < 5; i++) press(engine, K.Backspace);
  native.setForegroundLayout('he');
  for (const k of [K.X, K.K, K.C, K.D]) press(engine, k);
  press(engine, K.Space);

  const rows = store.journal.entries().filter((r) => r.kind === 'miss');
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].word, 'סלבג');
  assert.strictEqual(rows[0].reason, 'dictionary-gap');
});

// ---------------------------------------------------------------------------
// Regressions found in a real 1.6.2 journal (2026-11-20)
// ---------------------------------------------------------------------------
test('learning: a known word erased half-typed is not a dictionary gap', () => {
  // "hfu" is the start of "hfuk" (יכול). The fragment classifies as nothing,
  // but the dictionary knows the word — it must not be written to disk.
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings: makeFakeSettings(), native: makeFakeNative() });
  store._onMissed({
    typed: 'hfu', intended: 'יכול', direction: 'en2he',
    reason: 'pre-empted', runHasSensitiveChars: false, windowId: 'w'
  });
  const row = store.journal.entries()[0];
  assert.strictEqual(row.word, undefined);
  assert.strictEqual(row.reason, 'pre-empted');
});

test('learning: a word retyped in the WRONG layout is not learned', () => {
  // Erased "סיסמה", retyped it as "xhxnv" — the "intended" side is gibberish.
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings: makeFakeSettings(), native: makeFakeNative() });
  store._onMissed({
    typed: 'סיסמה', intended: 'xhxnv', direction: 'he2en',
    reason: 'pre-empted', runHasSensitiveChars: false, windowId: 'w'
  });
  assert.strictEqual(store.journal.entries()[0].word, undefined);
});

test('learning: a word the dictionary already knows is never suggested', () => {
  // Rows like these were journaled by 1.6.2; accepting one did nothing.
  const store = new LearningStore({ dir: tmpDir(), secure: makeFakeSecure(), settings: makeFakeSettings(), native: makeFakeNative() });
  for (let i = 0; i < 3; i++) store.journal.append({ kind: 'miss', reason: 'dictionary-gap', dir: 'en2he', len: 4, word: 'יכול' });
  assert.deepStrictEqual(store.pendingSuggestions(), []);
});

test('journal: expired rows are removed from the FILE when it is loaded', () => {
  const dir = tmpDir();
  const secure = makeFakeSecure();
  const enc = (r) => secure.encryptString(JSON.stringify(r)).toString('base64');
  const file = path.join(dir, 'learning.jsonl');
  const old = { v: 1, t: Date.now() - 100 * 24 * 60 * 60 * 1000, kind: 'miss', word: 'ישן' };
  const fresh = { v: 1, t: Date.now(), kind: 'fix' };
  fs.writeFileSync(file, enc(old) + '\n' + enc(fresh) + '\n');
  assert.strictEqual(new Journal({ dir, secure }).entries().length, 1);
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 1, 'the expired row must be gone from disk');
});

test('journal: a line that fails to decrypt blocks the rewrite', () => {
  // A passing DPAPI fault must not turn into deleting the whole journal.
  const dir = tmpDir();
  const secure = makeFakeSecure();
  const file = path.join(dir, 'learning.jsonl');
  const old = { v: 1, t: Date.now() - 100 * 24 * 60 * 60 * 1000, kind: 'miss' };
  fs.writeFileSync(file, secure.encryptString(JSON.stringify(old)).toString('base64') + '\nnot-a-row\n');
  new Journal({ dir, secure }).entries();
  assert.strictEqual(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 2);
});
