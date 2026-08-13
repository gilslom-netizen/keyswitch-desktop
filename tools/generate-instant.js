// generate-instant.js - KeySwitch Desktop
// =============================================================================
// Emits src/engine/instant-words.js — the words that are converted the MOMENT
// they are finished, without waiting for a space.
//
//   node tools/generate-instant.js [--report]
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
//  2. NO PUNCTUATION-TYPED LETTERS. The keys , . ; type ת ץ ף on the Hebrew
//     layout and / ' type q w — so a word containing those letters is typed as
//     a string containing real punctuation, which appears constantly in
//     ordinary text. Excluding them means the trigger string can never collide
//     with someone simply typing a comma.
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
// =============================================================================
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

// Hebrew letters that live on punctuation keys, and English letters that live
// on punctuation keys of the Hebrew layout. See rule 2.
const HE_PUNCT_LETTERS = /[תץף]/;
const EN_PUNCT_LETTERS = /[qw]/;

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
function buildPrefixSet(words) {
  const prefixes = new Set();
  for (const w of words) {
    for (let i = MIN_LEN; i < w.length; i++) prefixes.add(w.slice(0, i));
  }
  return prefixes;
}

function main() {
  const report = process.argv.includes('--report');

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

  const heCommon = dict.BASE_HE.concat(EXTRA.EXTRA_HE.slice(0, FREQ_HEAD), CURATED.CURATED_HE);
  const enCommon = dict.BASE_EN.concat(EXTRA.EXTRA_EN.slice(0, FREQ_HEAD), CURATED.CURATED_EN);

  const rejected = [];

  function pick({ words, lang }) {
    const out = new Map(); // typed form -> intended word
    const seen = new Set();
    const isHe = lang === 'he';
    const shape = isHe ? /^[א-ת]+$/ : /^[a-z]+$/;
    const punct = isHe ? HE_PUNCT_LETTERS : EN_PUNCT_LETTERS;
    const ownPrefixes = isHe ? hePrefixes : enPrefixes;
    const otherSet = isHe ? enSet : heSet;
    const otherByLen = isHe ? enByLen : heByLen;
    const direction = isHe ? 'en2he' : 'he2en';

    for (const raw of words) {
      const word = isHe ? raw : raw.toLowerCase();
      if (seen.has(word)) continue;
      seen.add(word);
      const rej = (why) => { if (report) rejected.push([lang, word, why]); };

      if (word.length < MIN_LEN || word.length > MAX_LEN) { rej('length'); continue; }
      if (!shape.test(word)) { rej('shape'); continue; }
      if (punct.test(word)) { rej('punct-letter'); continue; }
      if (ownPrefixes.has(word)) { rej('prefix-of-another-word'); continue; }

      // What the user physically types when this word is written on the wrong
      // layout — the string we watch for.
      const typed = dict.swapLayout(word, isHe ? 'he2en' : 'en2he');
      const probe = isHe ? typed.toLowerCase() : typed;
      // Rules 2 guarantees this, but assert it: the trigger must be letters
      // only, or it could be tripped by ordinary punctuation.
      if (!(isHe ? /^[a-z]+$/ : /^[א-ת]+$/).test(probe)) { rej('trigger-not-letters'); continue; }
      if (otherSet.has(probe)) { rej('exact-collision'); continue; }

      let near = false;
      for (const len of [probe.length - 1, probe.length, probe.length + 1]) {
        for (const w of otherByLen.get(len) || []) {
          if (withinOneEdit(probe, w)) { near = true; break; }
        }
        if (near) break;
      }
      if (near) { rej('near-collision'); continue; }

      // Two different words must never want the same trigger.
      // Rule 6: the trigger must not be how a word of the other language
      // begins, or typing that word normally fires a conversion mid-word.
      const otherStarts = isHe ? enWordStarts : heWordStarts;
      if (otherStarts.has(probe)) { rej('prefix-of-other-language-word'); continue; }

      if (out.has(typed)) { rej('ambiguous-trigger'); continue; }
      out.set(typed, { word, direction });
    }
    return out;
  }

  const he = pick({ words: heCommon, lang: 'he' });
  const en = pick({ words: enCommon, lang: 'en' });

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
// long enough (${MIN_LEN}+ letters), typed with letter keys only (so the trigger can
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

  if (report) {
    const by = {};
    for (const [, , why] of rejected) by[why] = (by[why] || 0) + 1;
    console.log('rejections:', by);
  }
}

main();
