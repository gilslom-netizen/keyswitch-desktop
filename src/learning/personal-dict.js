// personal-dict.js - KeySwitch Desktop
// =============================================================================
// Words this user taught the app by fixing them by hand. Consulted by
// dictionaries.classify(), so a name, a professional term or a piece of slang
// the shipped lexicon never heard of gets corrected from the second time on.
//
// This is the part of the learning system the user actually feels, and it
// needs nothing but their own machine — no server, no consent screen, no
// account. It is the reason the whole design is local-first.
//
// Encrypted at rest for the same reason as the journal: these are real words
// the user typed, which settings.json was never designed to hold.
// =============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const dict = require('../engine/dictionaries');

const HEB = /[֐-׿]/;
const MAX_WORDS = 2000;

class PersonalDict {
  constructor({ dir, secure, file = 'personal-dict.json' }) {
    this.file = path.join(dir, file);
    this.secure = secure;
    this.entries = new Map(); // word -> { lang, count, first, last }
    this.load();
  }

  get available() {
    try {
      return !!(this.secure && this.secure.isEncryptionAvailable && this.secure.isEncryptionAvailable());
    } catch (e) {
      return false;
    }
  }

  // Would learning this word make the app WORSE? A word whose layout-flip is a
  // real word in the other language turns every future typing of that other
  // word into a false correction — the exact collision the generated word
  // lists are filtered for (see tools/generate-wordlists.js and its test). A
  // user-taught word has to clear the same bar, or one odd name could poison
  // an everyday word: teaching a word is not worth breaking one.
  static collides(word) {
    const isHeb = HEB.test(word);
    const direction = isHeb ? 'he2en' : 'en2he';
    const flipped = dict.swapLayout(word, direction);
    const other = isHeb ? dict.FULL_EN : dict.FULL_HE;
    const set = other instanceof Set ? other : new Set(other);
    const probe = isHeb ? flipped.toLowerCase() : flipped;
    if (set.has(probe)) return true;
    // Hebrew accepts a one-letter prefix (ו/ב/ל/כ/ש/מ/ה) in classify(), so a
    // flip that becomes a real word once a prefix is stripped collides too.
    if (!isHeb && probe.length > 3 && dict.HE_PREFIXES.indexOf(probe[0]) >= 0) {
      if (set.has(probe.slice(1))) return true;
    }
    return false;
  }

  // Returns why it was or wasn't learned, so the UI can say something true.
  learn(word) {
    const w = String(word || '').trim();
    if (!w) return 'invalid';
    const isHeb = HEB.test(w);
    // Already known: nothing to learn, and re-adding it would imply the
    // shipped dictionary was at fault when it wasn't.
    if (dict.classify(w, false).kind === 'correct') return 'already-known';
    if (PersonalDict.collides(w)) return 'collides';
    if (this.entries.size >= MAX_WORDS && !this.entries.has(w)) return 'full';

    const now = Date.now();
    const prev = this.entries.get(w);
    if (prev) {
      prev.count += 1;
      prev.last = now;
    } else {
      this.entries.set(w, { lang: isHeb ? 'he' : 'en', count: 1, first: now, last: now });
    }
    this.save();
    this.apply();
    return prev ? 'reinforced' : 'added';
  }

  forget(word) {
    if (!this.entries.delete(String(word))) return false;
    this.save();
    this.apply();
    return true;
  }

  clear() {
    this.entries.clear();
    this.save();
    this.apply();
  }

  // Words are only handed to the classifier once the user has produced them
  // more than once by hand. A single occurrence is as likely to be a typo as a
  // word, and a wrong entry here shows up as a false correction.
  active() {
    const out = [];
    for (const [word, meta] of this.entries) if (meta.count >= 2) out.push(word);
    return out;
  }

  list() {
    return [...this.entries].map(([word, meta]) => ({ word, ...meta, active: meta.count >= 2 }))
      .sort((a, b) => b.last - a.last);
  }

  apply() {
    dict.setPersonalWords(this.active());
  }

  load() {
    if (!this.available) return;
    try {
      const raw = fs.readFileSync(this.file);
      const obj = JSON.parse(this.secure.decryptString(raw));
      if (obj && obj.words) this.entries = new Map(Object.entries(obj.words));
    } catch (e) {
      this.entries = new Map();
    }
    this.apply();
  }

  save() {
    if (!this.available) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const body = JSON.stringify({ v: 1, words: Object.fromEntries(this.entries) });
      fs.writeFileSync(this.file, this.secure.encryptString(body));
    } catch (e) {
      console.error('[KeySwitch] personal dictionary save failed:', e && e.message);
    }
  }
}

module.exports = { PersonalDict, MAX_WORDS };
