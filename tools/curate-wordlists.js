// curate-wordlists.js - KeySwitch Desktop
// =============================================================================
// Verifies hand-written candidate words and emits src/engine/wordlists-curated.js.
//
//   node tools/curate-wordlists.js [--report]
//
// Candidates live in tools/candidates/{he,en}.txt as plain whitespace-separated
// words, so they can be reviewed and extended without touching code.
//
// WHY A SEPARATE TOOL FROM generate-wordlists.js
// The generated lists come from a frequency corpus and are filtered for exact
// cross-layout collisions. These are curated by hand — names, modern
// vocabulary, inflected forms a subtitle corpus under-represents — so they get
// a STRICTER bar, because a hand-picked word has no frequency evidence behind
// it to justify any risk:
//
//   1. exact collision   — the layout-flip must not BE a word of the other
//                          language (the go/עם rule: adding "go" would make
//                          every correctly-typed "עם" get "corrected")
//   2. prefix collision  — nor with up to two Hebrew prefix letters (ובלכשמה)
//                          stripped, since prefixed forms like ועם are real
//   3. NEAR collision    — nor within one edit of a word of the other language.
//                          This is the addition. Real typing contains typos:
//                          if the flip of a candidate sits one keystroke away
//                          from an ordinary word, then every time somebody
//                          fat-fingers that word we would "correct" their typo
//                          into confident gibberish of the other language,
//                          which is far more alarming than leaving it alone.
//
// Checks run against the FULL shipped lexicons of both languages, which is
// also what keeps the existing wordlists-extra collision test passing: a
// curated word that collided with a generated word would be caught here first.
// =============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const dict = require('../src/engine/dictionaries');

const HE_ONLY = /^[א-ת]+$/;
const EN_ONLY = /^[a-z]+$/;
const MIN_LEN = 3;
// classify() matches a flip from TWO letters up ("en.length >= 2"), so the
// exact-collision check has to look that far down too — anything shorter here
// and a word like תמם sails through, because its flip ",no" strips to the
// English word "no" and every "no" anyone types would become תמם. The
// near-collision rule keeps the higher floor: at two letters practically
// everything is one edit from something, and rejecting on that would throw
// away the entire list for no real risk.
const MIN_FLIP_LEN = 2;

// classify() strips non-letters from the edges of a flip before looking it up
// (the , . ; / keys type letters on the other layout, so a flip legitimately
// carries them). Mirror that exactly, or the checks here would test a string
// classify() never actually looks at.
function flipToEn(heWord) {
  return dict.swapLayout(heWord, 'he2en')
    .replace(/^[^A-Za-z]+/, '').replace(/[^A-Za-z]+$/, '').toLowerCase();
}
function flipToHe(enWord) {
  return dict.swapLayout(enWord.toLowerCase(), 'en2he')
    .replace(/^[^֐-׿]+/, '').replace(/[^֐-׿]+$/, '');
}

// Edit distance <= 1, in one pass. Cheaper than a full Levenshtein matrix and
// this runs candidates x lexicon, which is millions of comparisons.
function withinOneEdit(a, b) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    let diff = 0;
    for (let i = 0; i < la; i++) {
      if (a[i] !== b[i] && ++diff > 1) return false;
    }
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

// Lexicon bucketed by length so a near-collision check only ever compares
// against words that could possibly be within one edit.
function buildIndex(words) {
  const byLen = new Map();
  const exact = new Set();
  for (const w of words) {
    exact.add(w);
    if (!byLen.has(w.length)) byLen.set(w.length, []);
    byLen.get(w.length).push(w);
  }
  return { exact, byLen };
}

function hasNearCollision(flip, index) {
  if (flip.length < MIN_LEN) return false;
  for (const len of [flip.length - 1, flip.length, flip.length + 1]) {
    const bucket = index.byLen.get(len);
    if (!bucket) continue;
    for (const w of bucket) if (withinOneEdit(flip, w)) return w;
  }
  return false;
}

// A Hebrew candidate is unsafe if any of its legitimate prefixed forms flips
// onto a real English word — a user typing that English word would have it
// rewritten into the prefixed Hebrew form.
function prefixFlipsHe(heWord) {
  const out = [flipToEn(heWord)];
  for (const p of dict.HE_PREFIXES) out.push(flipToEn(p + heWord));
  for (const p of dict.HE_PREFIXES) {
    for (const q of dict.HE_PREFIXES) out.push(flipToEn(p + q + heWord));
  }
  return out;
}

// An English candidate's Hebrew flip is unsafe if it IS a Hebrew word, or
// becomes one once up to two leading prefix letters are stripped.
function prefixStripsEn(enWord) {
  const flip = flipToHe(enWord);
  const out = [flip];
  let s = flip;
  for (let i = 0; i < 2 && s.length > MIN_LEN && dict.HE_PREFIXES.indexOf(s[0]) >= 0; i++) {
    s = s.slice(1);
    out.push(s);
  }
  return out;
}

function readCandidates(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    console.error(`missing candidate file: ${file}`);
    process.exit(1);
  }
  return raw
    // \r?\n, not '\n': on a Windows checkout (core.autocrlf) every line ends
    // in \r, '.' does not match it, so /#.*$/ never reached the end of the
    // line and comment words ("adjectives", "surnames") shipped as words.
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, ''))
    .join(' ')
    .split(/\s+/)
    .filter(Boolean);
}

function curate({ candidates, lang, ownIndex, otherIndex }) {
  const shape = lang === 'he' ? HE_ONLY : EN_ONLY;
  const accepted = [];
  const rejected = [];
  const seen = new Set();

  for (const raw of candidates) {
    const word = lang === 'he' ? raw : raw.toLowerCase();
    const reject = (why, detail) => rejected.push({ word, why, detail });

    if (seen.has(word)) continue;
    seen.add(word);
    if (word.length < MIN_LEN) { reject('too-short'); continue; }
    if (!shape.test(word)) { reject('bad-shape'); continue; }
    if (ownIndex.exact.has(word)) { reject('already-known'); continue; }

    const flips = lang === 'he' ? prefixFlipsHe(word) : prefixStripsEn(word);
    let bad = null;
    for (const f of flips) {
      if (f.length < MIN_FLIP_LEN) continue;
      if (otherIndex.exact.has(f)) { bad = ['exact-collision', f]; break; }
    }
    if (!bad) {
      // The near-collision rule applies to the DIRECT flip only. Prefixed
      // forms are already a stretch; requiring them to also be two edits away
      // from every word of the other language rejects almost everything for a
      // risk that needs two coincidences at once.
      const direct = flips[0];
      const near = hasNearCollision(direct, otherIndex);
      if (near) bad = ['near-collision', `${direct} ~ ${near}`];
    }
    if (bad) { reject(bad[0], bad[1]); continue; }

    accepted.push(word);
    // Accepting a word makes it part of the lexicon for every candidate after
    // it, so two candidates can never be accepted that collide with each other.
    ownIndex.exact.add(word);
    if (!ownIndex.byLen.has(word.length)) ownIndex.byLen.set(word.length, []);
    ownIndex.byLen.get(word.length).push(word);
  }
  return { accepted, rejected };
}

function wrap(words, perLine = 20) {
  const lines = [];
  for (let i = 0; i < words.length; i += perLine) {
    lines.push(words.slice(i, i + perLine).join(' '));
  }
  return lines.join('\n');
}

function main() {
  const report = process.argv.includes('--report');
  const dir = path.join(__dirname, 'candidates');
  const EXTRA = require('../src/engine/wordlists-extra');

  // The reference lexicons must EXCLUDE this tool's own output, or a re-run
  // would reject every word it accepted last time as "already known" and emit
  // an empty list. "Own" (for de-duplication) is therefore always the shipped
  // lists WITHOUT the curated file, while "other" (for collision checks) is
  // seeded with the previous pass's accepted words so the two curated lists
  // are also checked against each other. Two passes reach a fixed point; a
  // third is run to prove it.
  const baseHe = dict.BASE_HE.concat(EXTRA.EXTRA_HE);
  const baseEn = dict.BASE_EN.concat(EXTRA.EXTRA_EN);
  const files = {
    he: readCandidates(path.join(dir, 'he.txt')),
    heNames: readCandidates(path.join(dir, 'he-names.txt')),
    en: readCandidates(path.join(dir, 'en.txt')),
    enNames: readCandidates(path.join(dir, 'en-names.txt'))
  };

  function runPass(prevHe, prevEn) {
    const heOwn = buildIndex(baseHe);
    const enOwn = buildIndex(baseEn);
    const heOther = buildIndex(baseHe.concat(prevHe));
    const enOther = buildIndex(baseEn.concat(prevEn));
    // Words before names: whichever source claims a duplicate owns it, and
    // ordinary vocabulary should not be counted toward the name total.
    const he = curate({ candidates: files.he, lang: 'he', ownIndex: heOwn, otherIndex: enOther });
    const heNames = curate({ candidates: files.heNames, lang: 'he', ownIndex: heOwn, otherIndex: enOther });
    const en = curate({ candidates: files.en, lang: 'en', ownIndex: enOwn, otherIndex: heOther });
    const enNames = curate({ candidates: files.enNames, lang: 'en', ownIndex: enOwn, otherIndex: heOther });
    return {
      he: { accepted: he.accepted.concat(heNames.accepted), rejected: he.rejected.concat(heNames.rejected) },
      en: { accepted: en.accepted.concat(enNames.accepted), rejected: en.rejected.concat(enNames.rejected) },
      heNames: heNames.accepted,
      enNames: enNames.accepted
    };
  }

  let r = runPass([], []);
  r = runPass(r.he.accepted, r.en.accepted);
  const check = runPass(r.he.accepted, r.en.accepted);
  if (check.he.accepted.length !== r.he.accepted.length ||
      check.en.accepted.length !== r.en.accepted.length) {
    console.error('curation did not converge — re-run or widen the candidate lists');
    process.exit(1);
  }
  const { he, en, heNames, enNames } = r;

  const out = `// wordlists-curated.js - KeySwitch Desktop
// =============================================================================
// AUTO-GENERATED by tools/curate-wordlists.js — DO NOT EDIT BY HAND.
// Edit tools/candidates/{he,en}{,-names}.txt and re-run the tool instead.
//
// Hand-curated additions on top of the corpus-generated wordlists-extra.js:
// names, modern vocabulary and inflected forms that a subtitle frequency
// corpus under-represents. Every word here passed three checks — its
// layout-flip is not a word of the other language, is not one with Hebrew
// prefix letters stripped, and is not within ONE EDIT of a word of the other
// language (so a typo in ordinary text can never be "corrected" into it).
// =============================================================================
'use strict';

const CURATED_HE = \`
${wrap(he.accepted)}
\`.trim().split(/\\s+/);

const CURATED_EN = \`
${wrap(en.accepted)}
\`.trim().split(/\\s+/);

module.exports = { CURATED_HE, CURATED_EN };
`;

  fs.writeFileSync(path.join(__dirname, '..', 'src', 'engine', 'wordlists-curated.js'), out, 'utf8');
  fs.writeFileSync(path.join(dir, '.accepted-names.json'),
    JSON.stringify({ he: heNames, en: enNames }, null, 0));

  const summary = (name, r2) => {
    const by = {};
    for (const x of r2.rejected) by[x.why] = (by[x.why] || 0) + 1;
    console.log(`${name}: accepted ${r2.accepted.length}, rejected ${r2.rejected.length}`, by);
  };
  summary('HE', he);
  summary('EN', en);
  console.log(`  names accepted — HE ${heNames.length}, EN ${enNames.length}`);

  if (report) {
    for (const [name, r2] of [['HE', he], ['EN', en]]) {
      console.log(`\n--- ${name} rejections ---`);
      for (const x of r2.rejected) {
        if (x.why === 'already-known') continue;
        console.log(`  ${x.word.padEnd(16)} ${x.why}${x.detail ? '  (' + x.detail + ')' : ''}`);
      }
    }
  }
}

main();
