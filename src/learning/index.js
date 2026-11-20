// index.js - KeySwitch Desktop / learning layer
// =============================================================================
// Turns what the engine observes into something that makes the app better,
// entirely on this machine. Nothing here opens a socket; there is no upload
// path in this code, by design (see docs/learning-and-telemetry.md).
//
// The idea that makes it cheap on privacy: when the user fixes a layout
// mistake by hand, the client ALREADY HOLDS THE DICTIONARY, so it can work out
// why the correction was missed without anybody reading the text.
//
//   the dictionary knew the word  → a gate blocked it → record the GATE, no word
//   the dictionary didn't know it → a real gap        → record the word
//
// In the first case nothing that could identify or embarrass anyone is stored
// at all; in the second the word still has to clear filters.js first.
// =============================================================================
'use strict';

const { EventEmitter } = require('events');
const dict = require('../engine/dictionaries');
const { Journal } = require('./journal');
const { PersonalDict } = require('./personal-dict');
const { AppProfiles } = require('./app-profiles');
const filters = require('./filters');

// A miss only becomes a suggestion after the user has made it more than once.
// One occurrence is as likely to be a typo as a real gap, and asking about it
// would spend the user's goodwill on noise.
const SUGGEST_AFTER = 2;

class LearningStore extends EventEmitter {
  constructor({ dir, secure, settings, native }) {
    super();
    this.settings = settings;
    this.native = native || null;
    this.journal = new Journal({ dir, secure });
    this.personal = new PersonalDict({ dir, secure });
    this.profiles = new AppProfiles({ settings });
    // Load the journal now so rows past their 90 days are dropped from disk at
    // launch, not only hidden from reads (see Journal.entries()).
    try { this.journal.entries(); } catch (e) {}
    this._onMissed = this._onMissed.bind(this);
    this._onCorrected = this._onCorrected.bind(this);
    this._onReverted = this._onReverted.bind(this);
    this._onFixUndone = this._onFixUndone.bind(this);
  }

  get enabled() {
    return this.settings.get('learnLocally') !== false && this.journal.available;
  }

  attach(engine) {
    this.engine = engine;
    engine.on('missed-correction', this._onMissed);
    engine.on('corrected', this._onCorrected);
    engine.on('reverted', this._onReverted);
    engine.on('fix-undone', this._onFixUndone);
  }

  detach(engine) {
    engine.off('missed-correction', this._onMissed);
    engine.off('corrected', this._onCorrected);
    engine.off('reverted', this._onReverted);
    engine.off('fix-undone', this._onFixUndone);
  }

  // Context the filters need. Both lookups can fail (they cross into Win32),
  // and a failure must read as "unknown", never as "safe".
  _context() {
    if (!this.native) return {};
    let processName = null;
    let windowTitle = null;
    try { processName = this.native.getForegroundProcessName(); } catch (e) {}
    try { windowTitle = this.native.getForegroundWindowTitle(); } catch (e) {}
    return { processName, windowTitle };
  }

  // Why did we miss this? See the header — the answer decides whether a word
  // is written down at all.
  triage({ typed, intended, direction, reason }) {
    const cls = dict.classify(typed, false);
    const knewIt = cls.kind === 'wrong' && cls.direction === direction;
    if (knewIt) return { gap: false, reason: reason || 'unknown-gate' };
    // The dictionary already knows the word the user meant. The usual cause
    // is a word erased half-typed ("hfu" for יכול): the fragment classifies
    // as nothing, but the word is no gap. Judging by the fragment alone filed
    // everyday words like יכול/עכשיו/with as "missing" and wrote them to disk.
    if (intended && dict.classify(intended, false).kind === 'correct') {
      return { gap: false, reason: reason || 'unknown-gate' };
    }
    // A reverse slip: the user erased a real word and retyped it in the WRONG
    // layout (סיסמה → "xhxnv"). The "intended" side is then gibberish, not a
    // word to learn. A real word erased, or a Latin "word" with no vowel at
    // all, marks it.
    if (typed && dict.classify(typed, false).kind === 'correct') return { gap: false, reason: 'reverse-slip' };
    if (direction === 'he2en' && intended && !/[aeiouy]/i.test(intended)) return { gap: false, reason: 'reverse-slip' };
    return { gap: true, reason: 'dictionary-gap' };
  }

  _onMissed(ev) {
    if (!this.enabled) return;
    const ctx = { ...this._context(), runHasSensitiveChars: ev.runHasSensitiveChars };
    const { gap, reason } = this.triage(ev);
    this.profiles.note(ctx.processName, 'missed');

    const entry = { kind: 'miss', reason, dir: ev.direction, len: ev.intended.length };
    // The word rides along ONLY for a genuine dictionary gap, and only if it
    // survives the filters. Everything else is a structural record with no
    // text in it whatsoever.
    if (gap && filters.mayRecord(ev.intended, ctx)) entry.word = ev.intended;
    this.journal.append(entry);

    if (entry.word) {
      const seen = this.pendingSuggestions().find((s) => s.word === entry.word);
      if (seen && seen.count >= SUGGEST_AFTER) this.emit('suggestion-ready', seen);
    }
  }

  _onCorrected(info) {
    if (!this.enabled) return;
    const ctx = this._context();
    this.profiles.note(ctx.processName, 'corrected');
    this.journal.append({ kind: 'fix', dir: info.direction, words: info.wordCount });
  }

  _onReverted(info) {
    if (!this.enabled) return;
    const ctx = this._context();
    this.profiles.note(ctx.processName, 'rejected');
    // Explicitly rejected: the word is a false positive. The engine already
    // suppresses it by hash; all that is added here is the counter that lets
    // the per-app profile go quiet in a window where we keep getting it wrong.
    this.journal.append({ kind: 'reject', explicit: true, dir: info && info.direction });
  }

  _onFixUndone(info) {
    if (!this.enabled) return;
    const ctx = this._context();
    this.profiles.note(ctx.processName, 'rejected');
    this.journal.append({ kind: 'reject', explicit: false, dir: info && info.direction });
  }

  // Words the journal has seen the user fix by hand, ranked by how often.
  // This is what the "help us get it right" card offers them.
  pendingSuggestions() {
    const declined = new Set(this.settings.get('learnDeclined') || []);
    const counts = new Map();
    for (const row of this.journal.entries()) {
      if (row.kind !== 'miss' || !row.word) continue;
      if (declined.has(row.word)) continue;
      if (this.personal.entries.has(row.word)) continue;
      // A word the shipped dictionary already knows can't be taught —
      // acceptSuggestion() would answer 'already-known' and change nothing,
      // and the card would keep offering it forever. Rows journaled before
      // triage() learned to spot these are filtered here too.
      if (dict.classify(row.word, false).kind === 'correct') continue;
      const c = counts.get(row.word) || { word: row.word, count: 0, last: 0 };
      c.count += 1;
      c.last = Math.max(c.last, row.t);
      counts.set(row.word, c);
    }
    return [...counts.values()]
      .filter((c) => c.count >= SUGGEST_AFTER)
      .sort((a, b) => b.count - a.count || b.last - a.last);
  }

  acceptSuggestion(word) {
    // learn() counts occurrences and only activates a word on the second one;
    // an explicit "yes" from the user is worth more than that, so it is
    // applied twice to make the word live immediately.
    const r = this.personal.learn(word);
    if (r === 'added') this.personal.learn(word);
    return r;
  }

  declineSuggestion(word) {
    const declined = new Set(this.settings.get('learnDeclined') || []);
    declined.add(word);
    this.settings.set('learnDeclined', [...declined].slice(-500));
  }

  // ---------------------------------------------------------------------------
  // User-facing controls. Every one of these must actually do what it says —
  // a "forget" button that only clears a cache is worse than none at all,
  // because the user now believes the data is gone.
  // ---------------------------------------------------------------------------
  forgetAll() {
    this.journal.purge();
    this.personal.clear();
    this.settings.set('learnDeclined', []);
  }

  forgetLastHour() {
    this.journal.purgeSince(Date.now() - 60 * 60 * 1000);
  }

  overview() {
    const stats = this.journal.stats();
    return {
      available: this.journal.available,
      enabled: this.enabled,
      entries: stats.total,
      byReason: stats.byReason,
      learned: this.personal.list(),
      suggestions: this.enabled ? this.pendingSuggestions().slice(0, 5) : []
    };
  }
}

module.exports = { LearningStore, SUGGEST_AFTER };
