// generate-instant.js - KeySwitch Desktop
// =============================================================================
// Emits src/engine/instant-words.js — the words that are converted the MOMENT
// they are finished, without waiting for a space.
//
//   node tools/generate-instant.js [--report] [--ext <extension-dir>]
//
// Normally a correction waits for a word boundary, because until the user
// stops typing a word we cannot know it is finished. Firing early on the wrong
// word rewrites text mid-sentence, which is the most alarming failure this app
// has. So the bar for joining this list is far higher than for being in the
// dictionary — a word qualifies only if every one of these holds:
//
//  1. LONG. At least MIN_LEN letters. Short words are where accidental
//     cross-layout matches live, and they are also the ones a user is most
//     likely to be part-way through typing.
//
//  2. NO TRIGGER THAT READS AS ORDINARY TEXT. The keys , . ; type ת ץ ף on the
//     Hebrew layout and / ' type q w, so a word containing one of those letters
//     is typed as a string containing real punctuation. That is fine in itself
//     — ",,jhk" is תתחיל and nobody types it by accident — but it is fatal when
//     the letters around the punctuation are themselves words: the trigger
//     "hello," would fire on anyone typing "hello" and a comma.
//
//     So the trigger is split on its punctuation and every letter-run is
//     examined. A run is disqualifying if it IS a word of the other language,
//     is within one edit of one, or is how one BEGINS — the last case because
//     ",under" would fire in the middle of ",understand". Runs that are plain
//     gibberish, which is what the flip of a real word almost always looks
//     like, are exactly what makes the trigger unmistakable.
//
//  3. NOT A PREFIX OF ANOTHER WORD. If the trigger for שלום also occurs while
//     typing שלומי, we would fire in the middle of the longer word. Requiring
//     that no other word in the language starts with this one removes that
//     class entirely.
//
//  4. NOT A WORD, OR NEAR-WORD, OF THE OTHER LANGUAGE. Same exact- and
//     one-edit collision rules the curated list uses. Without a boundary to
//     confirm the user is done, there is no second signal to fall back on, so
//     the trigger has to be unambiguous on its own.
//
//  5. COMMON. Drawn from the base dictionaries, the frequency-ranked head of
//     the generated lists, and the curated additions — not the long tail,
//     where corpus junk lives.
//
//  6. NOT THE START OF A WORD OF THE OTHER LANGUAGE. Rule 3 stops us firing
//     inside a longer word of the SAME language; this stops us firing inside a
//     correctly-typed word of the other one. The trigger for שמעון is "angui",
//     which is how "anguish" begins — so somebody typing "anguish" in plain
//     English would have watched it turn into שמעון five letters in. Hebrew
//     prefixed forms count too, since a prefix letter sits at the boundary
//     where the trigger has to start.
//
// EXCEPTIONS (see EXCEPTIONS below) may waive rule 1 — and ONLY rule 1. Length
// is the one rule here that is a proxy rather than a test: it is cheap cover
// for "short words collide and short words get typed through", and a word that
// demonstrably does neither is being kept out by the proxy alone. Rules 2-6 are
// the actual collision tests and every word, exception or not, must pass them.
// ==============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const dict = require('../src/engine/dictionaries');
const EXTRA = require('../src/engine/wordlists-extra');
const CURATED = require('../src/engine/wordlists-curated');

const MIN_LEN = 5;
const MAX_LEN = 14;
// How far down the frequency-ranked generated lists to trust for instant
// conversion. Deep in the tail sit typos and one-off names, and a wrong
// instant fire is much worse than a missed one.
const FREQ_HEAD = 8000;

// The punctuation a layout flip can legitimately produce: ת ץ ף come back as
// , . ; and q w come back as / ' . Nothing else may ever appear in a trigger.
const TRIGGER_PUNCT = ",./;'";
const TRIGGER_PUNCT_RE = /[,./;']/g;
// Letter-run thresholds for rule 2. Two letters is enough to be a real word
// ("ok", "hi"); three before a run is long enough for "is this how a word
// starts?" to mean anything.
const RUN_WORD_MIN = 2;
const RUN_PREFIX_MIN = 3;

// Words admitted below MIN_LEN by hand. Each one still has to clear rules 2-6
// like everything else — the only thing an entry buys is the length waiver, and
// the generator refuses to emit an exception that fails any other rule.
//
// Each entry must say which hazard the length rule was standing in for, and why
// it cannot reach this word.
const EXCEPTIONS = {
  // שלום is four letters, one under the bar. Both hazards that the bar exists
  // to cover miss it:
  //
  //   Accidental collision — "akuo" is not an English word, is not within one
  //   edit of one, and is not how one begins. (Rules 4 and 6 verify this; they
  //   are not waived.)
  //
  //   Firing mid-word — impossible here for a structural reason, not a
  //   statistical one: the word ends in a FINAL letter. No Hebrew word
  //   continues past ם, so "akuo" cannot be a prefix of a longer word the way
  //   the header's own example (שלום inside שלומי) suggests — שלומי is typed
  //   "akunh", with the ordinary מ. There is nothing for the trigger to sit
  //   inside of.
  //
  // And it is the word this feature is most for: the one people type into a
  // chat box and send with Enter, where a correction that waits for a space
  // never arrives.
  he: ['שלום'],
  en: [],
};

function withinOneEdit(a, b) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    let d = 0;
    for (let i = 0; i < la; i++) if (a[i] !== b[i] && ++d > 1) return false;
    return true;
  }
  const s = la < lb ? a : b;
  const l = la < lb ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < s.length && j < l.length) {
    if (s[i] === l[j]) { i++; j++; continue; }
    if (skipped) return false;
    skipped = true;
    j++;
  }
  return true;
}

function bucketByLen(words) {
  const m = new Map();
  for (const w of words) {
    if (!m.has(w.length)) m.set(w.length, []);
    m.get(w.length).push(w);
  }
  return m;
}

// Rule 3, cheaply: build the set of all proper prefixes of every word in the
// language, then a candidate is disqualified if it appears in it.
function buildPrefixSet(words, min = MIN_LEN) {
  const prefixes = new Set();
  for (const w of words) {
    for (let i = min; i < w.length; i++) prefixes.add(w.slice(0, i));
  }
  return prefixes;
}

// Rule 2. A trigger may carry punctuation, but only if the letters around it
// could not plausibly be somebody typing ordinary words and punctuation.
function unsafeRun(trigger, { exact, byLen, starts }) {
  for (const run of trigger.split(TRIGGER_PUNCT_RE)) {
    if (run.length >= RUN_WORD_MIN) {
      if (exact.has(run)) return `run "${run}" is a word`;
      for (const len of [run.length - 1, run.length, run.length + 1]) {
        for (const w of byLen.get(len) || []) {
          if (withinOneEdit(run, w)) return `run "${run}" is one edit from "${w}"`;
        }
      }
    }
    if (run.length >= RUN_PREFIX_MIN && starts.has(run)) return `run "${run}" starts a word`;
  }
  return null;
}

function main() {
  const report = process.argv.includes('--report');
  // The Chrome extension ships the same table (see the emitter at the end).
  // Same convention as tools/generate-wordlists.js.
  const extIdx = process.argv.indexOf('--ext');
  const extDir = extIdx >= 0 ? process.argv[extIdx + 1] : null;
  if (extIdx >= 0 && !extDir) {
    console.error('usage: node tools/generate-instant.js [--report] [--ext <extension-dir>]');
    process.exit(1);
  }

  const heAll = dict.FULL_HE;
  const enAll = dict.FULL_EN;
  const heSet = new Set(heAll);
  const enSet = new Set(enAll);
  const heByLen = bucketByLen(heAll);
  const enByLen = bucketByLen(enAll);
  const hePrefixes = buildPrefixSet(heAll);
  const enPrefixes = buildPrefixSet(enAll);
  // Rule 6. For Hebrew, also index the legitimate prefixed forms (ובלכשמה +
  // word): those begin at a word boundary too, which is exactly where a
  // trigger is allowed to start.
  const hePrefixed = [];
  for (const w of heAll) for (const p of dict.HE_PREFIXES) hePrefixed.push(p + w);
  const heWordStarts = buildPrefixSet(heAll.concat(hePrefixed));
  const enWordStarts = enPrefixes;
  // Same idea but from RUN_PREFIX_MIN up, for testing the letter-runs INSIDE a
  // trigger rather than the whole trigger.
  const heRunStarts = buildPrefixSet(heAll.concat(hePrefixed), RUN_PREFIX_MIN);
  const enRunStarts = buildPrefixSet(enAll, RUN_PREFIX_MIN);

  const heCommon = dict.BASE_HE.concat(EXTRA.EXTRA_HE.slice(0, FREQ_HEAD), CURATED.CURATED_HE);
  const enCommon = dict.BASE_EN.concat(EXTRA.EXTRA_EN.slice(0, FREQ_HEAD), CURATED.CURATED_EN);

  const rejected = [];

  function pick({ words, lang }) {
    const out = new Map(); // typed form -> intended word
    const seen = new Set();
    const isHe = lang === 'he';
    // Exceptions are pushed through the same pipeline as everything else, so
    // they are checked against every rule but the one they waive. Putting them
    // FIRST also means an exception wins any ambiguous-trigger tie.
    const exempt = new Set(EXCEPTIONS[lang] || []);
    const failedExceptions = [];
    const shape = isHe ? /^[א-ת]+$/ : /^[a-z]+$/;
    const ownPrefixes = isHe ? hePrefixes : enPrefixes;
    const otherSet = isHe ? enSet : heSet;
    const otherByLen = isHe ? enByLen : heByLen;
    const direction = isHe ? 'en2he' : 'he2en';

    for (const raw of words) {
      const word = isHe ? raw : raw.toLowerCase();
      if (seen.has(word)) continue;
      seen.add(word);
      const rej = (why) => {
        if (report) rejected.push([lang, word, why]);
        // An exception rejected by anything other than the length rule is a
        // mistake in EXCEPTIONS, not a quiet skip: it means the word was hand-
        // picked on an assumption the collision rules disagree with. Collected
        // here and thrown after the pass, so the list names every bad entry.
        if (exempt.has(word) && why !== 'length') failedExceptions.push(`${word} (${why})`);
      };

      const waived = exempt.has(word);
      // An exception waives the lower bound only. MAX_LEN is a buffer bound in
      // the engine, not a safety proxy, so nothing may exceed it.
      if (word.length > MAX_LEN) { rej('length'); continue; }
      if (word.length < MIN_LEN && !waived) { rej('length'); continue; }
      if (!shape.test(word)) { rej('shape'); continue; }
      if (ownPrefixes.has(word)) { rej('prefix-of-another-word'); continue; }

      // What the user physically types when this word is written on the wrong
      // layout — the string we watch for.
      const typed = dict.swapLayout(word, isHe ? 'he2en' : 'en2he');
      const probe = isHe ? typed.toLowerCase() : typed;
      // A trigger may only ever contain letters of the other script plus the
      // five marks a layout flip can produce. Anything else means the flip
      // produced something we did not model, and it must not become a trigger.
      const allowed = isHe ? /^[a-z,./;']+$/ : /^[א-ת,./;']+$/;
      if (!allowed.test(probe)) { rej('trigger-unexpected-chars'); continue; }

      const runIndex = isHe
        ? { exact: enSet, byLen: enByLen, starts: enRunStarts }
        : { exact: heSet, byLen: heByLen, starts: heRunStarts };

      if (TRIGGER_PUNCT_RE.test(probe)) {
        TRIGGER_PUNCT_RE.lastIndex = 0; // the regex is /g — reset before reuse
        // Rule 2: the punctuation is fine, the letters around it may not be.
        const why = unsafeRun(probe, runIndex);
        if (why) { rej('reads-as-ordinary-text'); continue; }
      } else {
        TRIGGER_PUNCT_RE.lastIndex = 0;
        if (otherSet.has(probe)) { rej('exact-collision'); continue; }
        let near = false;
        for (const len of [probe.length - 1, probe.length, probe.length + 1]) {
          for (const w of otherByLen.get(len) || []) {
            if (withinOneEdit(probe, w)) { near = true; break; }
          }
          if (near) break;
        }
        if (near) { rej('near-collision'); continue; }
      }

      // Two different words must never want the same trigger.
      // Rule 6: the trigger must not be how a word of the other language
      // begins, or typing that word normally fires a conversion mid-word.
      // Rule 6 tests the whole trigger against real word beginnings. A trigger
      // carrying punctuation can never be one (words hold no punctuation), so
      // for those the equivalent check already ran per letter-run in rule 2.
      const otherStarts = isHe ? enWordStarts : heWordStarts;
      if (otherStarts.has(probe)) { rej('prefix-of-other-language-word'); continue; }

      if (out.has(typed)) { rej('ambiguous-trigger'); continue; }
      out.set(typed, { word, direction });
    }
    if (failedExceptions.length) {
      throw new Error(`EXCEPTIONS[${lang}] rejected by a rule they do not waive: ${failedExceptions.join(', ')}`);
    }
    for (const w of exempt) {
      if (![...out.values()].some((v) => v.word === w)) {
        throw new Error(`EXCEPTIONS[${lang}] contains "${w}", which never reached the picker — it is not in the common word lists.`);
      }
    }
    return out;
  }

  const he = pick({ words: EXCEPTIONS.he.concat(heCommon), lang: 'he' });
  const en = pick({ words: EXCEPTIONS.en.concat(enCommon), lang: 'en' });

  const rows = [];
  for (const [typed, v] of he) rows.push([typed, v.word, v.direction]);
  for (const [typed, v] of en) rows.push([typed, v.word, v.direction]);
  rows.sort((a, b) => a[0].localeCompare(b[0]));

  const lens = rows.map((r) => r[0].length);
  const minLen = Math.min(...lens);
  const maxLen = Math.max(...lens);

  const body = rows.map(([typed, word, dir]) =>
    `  ${JSON.stringify(typed)}: ${JSON.stringify([word, dir === 'en2he' ? 0 : 1])}`).join(',\n');

  const out = `// instant-words.js - KeySwitch Desktop
// =============================================================================
// AUTO-GENERATED by tools/generate-instant.js — DO NOT EDIT BY HAND.
//
// Words converted the MOMENT they are finished, with no space needed. Typing
// "${rows[0] ? rows[0][0] : ''}" turns into "${rows[0] ? rows[0][1] : ''}" on the last keystroke.
//
// Every entry cleared five rules the ordinary dictionary does not have to:
// long enough (${MIN_LEN}+ letters, bar the hand-listed EXCEPTIONS in the
// generator, which waive that rule and no other), typed with letter keys only (so the trigger can
// never be tripped by ordinary punctuation), not a prefix of any other word in
// its language (so it cannot fire mid-word), not a word or near-word of the
// other language, and common rather than corpus tail. See the generator.
//
// Value shape: [intended word, direction] where direction 0 = en2he, 1 = he2en.
// =============================================================================
'use strict';

const INSTANT_MIN_LEN = ${minLen};
const INSTANT_MAX_LEN = ${maxLen};

// A NULL-PROTOTYPE object on purpose. Lookups here are fed raw slices of what
// the user typed, so on a plain object the strings "constructor", "toString"
// and "__proto__" would every one of them return an inherited member and read
// as a match — a correction fired from Object.prototype.
const INSTANT = Object.assign(Object.create(null), {
${body}
});

// Trigger -> { word, direction } or null. Case-folded because a CapsLock slip
// on the Hebrew layout produces the same keys in capital Latin letters.
function lookupInstant(typed) {
  const hit = INSTANT[typed] || INSTANT[typed.toLowerCase()];
  if (!hit) return null;
  return { word: hit[0], direction: hit[1] === 0 ? 'en2he' : 'he2en' };
}

module.exports = { INSTANT, lookupInstant, INSTANT_MIN_LEN, INSTANT_MAX_LEN };
`;

  fs.writeFileSync(path.join(__dirname, '..', 'src', 'engine', 'instant-words.js'), out, 'utf8');
  console.log(`instant words: ${rows.length} (HE ${he.size}, EN ${en.size}), trigger length ${minLen}-${maxLen}`);

  // The extension gets the identical table, as a content-script global rather
  // than a CommonJS module. Same list on both sides on purpose: a word that is
  // safe to convert without a boundary is safe in either product, and a user
  // running both should not see two different behaviours.
  if (extDir) {
    const extOut = `// instant_words.js - KeySwitch
// =============================================================================
// AUTO-GENERATED by the desktop repo's tools/generate-instant.js —
// DO NOT EDIT BY HAND. The words converted the MOMENT they are finished, with
// no space needed: typing "${rows[0] ? rows[0][0] : ''}" turns into "${rows[0] ? rows[0][1] : ''}" on the last
// keystroke. Identical to the desktop app's src/engine/instant-words.js.
//
// Every entry cleared five rules the ordinary dictionary does not have to:
// long enough (${MIN_LEN}+ letters, bar the generator's hand-listed exceptions,
// which waive that rule and no other), typed with letter keys only, not a
// prefix of any other word in its language, not a word or near-word of the
// other language, and common rather than corpus tail.
//
// Loaded as a content script before autocorrect.js, which picks it up via the
// KS_INSTANT_WORDS global.
//
// Value shape: [intended word, direction] where direction 0 = en2he, 1 = he2en.
// =============================================================================
'use strict';

var KS_INSTANT_WORDS = {
  MIN_LEN: ${minLen},
  MAX_LEN: ${maxLen},
  // A NULL-PROTOTYPE object on purpose. Lookups here are fed raw slices of what
  // the user typed, so on a plain object the strings "constructor", "toString"
  // and "__proto__" would every one of them return an inherited member and read
  // as a match — a correction fired from Object.prototype.
  WORDS: Object.assign(Object.create(null), {
${body}
  })
};
`;
    const extFile = path.join(extDir, 'instant_words.js');
    fs.writeFileSync(extFile, extOut, 'utf8');
    console.log(`wrote ${extFile}`);
  }

  if (report) {
    const by = {};
    for (const [, , why] of rejected) by[why] = (by[why] || 0) + 1;
    console.log('rejections:', by);
  }
}

main();
