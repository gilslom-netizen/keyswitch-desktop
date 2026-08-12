// filters.js - KeySwitch Desktop
// =============================================================================
// The gate every piece of typed text must pass before it may be written down.
//
// A global keyboard hook sees everything: passwords, card numbers, private
// messages. The engine already refuses to persist rejected words in the clear
// for exactly this reason (see hashWord in autocorrect-engine.js). The
// learning layer needs the actual word — a hash cannot tell you which words
// are missing from a dictionary — so the protection has to move here instead,
// and it has to be conservative to the point of throwing away useful data.
//
// The single most effective rule is the cheapest one: a run containing a digit
// or an unusual symbol is never recorded. Passwords, card numbers, IDs, keys
// and codes nearly all contain one, and ordinary prose nearly never does.
// =============================================================================
'use strict';

const HEB = /[֐-׿]/;
const LAT = /[A-Za-z]/;

// The only non-letters allowed inside a recordable word. These four keys TYPE
// LETTERS on the opposite layout (, . ; are ת ץ ף and / is q), so they are
// part of the word rather than punctuation around it.
const ALLOWED_PUNCT = /^[A-Za-z֐-׿,./;']+$/;

const MIN_LEN = 3;
const MAX_LEN = 15;

// Windows whose very purpose is handling secrets. Matched case-insensitively
// against the foreground process name.
const BLOCKED_PROCESSES = new Set([
  'keepass.exe', 'keepassxc.exe', '1password.exe', '1passwordbroker.exe',
  'bitwarden.exe', 'dashlane.exe', 'lastpass.exe', 'enpass.exe',
  'nordpass.exe', 'roboform.exe', 'protonpass.exe',
  'consent.exe', 'credentialuibroker.exe', 'lsass.exe', 'logonui.exe'
]);

// Window titles that suggest a credential prompt, in both languages.
const BLOCKED_TITLE = /(password|passwd|passphrase|login|log in|sign in|credential|authenticat|unlock|2fa|otp|סיסמ|כניסה|התחבר|אימות|הזדהות)/i;

// Shapes that are never a dictionary word but often a secret or an identifier.
const LOOKS_STRUCTURED = /(@|:\/\/|\\|^[a-z]:\/|\.(com|net|org|co\.il|io|exe|dll)$)/i;

// Is this word, on its own, something we are willing to write to disk?
function isRecordableWord(word) {
  if (typeof word !== 'string') return false;
  const w = word.trim();
  if (w.length < MIN_LEN || w.length > MAX_LEN) return false;
  // Any digit or unusual symbol disqualifies it — see the header note.
  if (!ALLOWED_PUNCT.test(w)) return false;
  // A word must be in ONE script. Mixed script is either a typo mid-switch or
  // something structured, never a dictionary entry.
  if (HEB.test(w) && LAT.test(w)) return false;
  if (!HEB.test(w) && !LAT.test(w)) return false;
  if (LOOKS_STRUCTURED.test(w)) return false;
  // ALL CAPS is either shouting, an acronym, or a CapsLock slip. None of them
  // teach us a word, and an acronym is disproportionately likely to be a code.
  if (LAT.test(w) && w === w.toUpperCase() && w !== w.toLowerCase()) return false;
  return true;
}

// Is the window the user is typing into one we refuse to learn from at all?
function isBlockedContext({ processName, windowTitle } = {}) {
  if (processName && BLOCKED_PROCESSES.has(String(processName).toLowerCase())) return true;
  if (windowTitle && BLOCKED_TITLE.test(String(windowTitle))) return true;
  return false;
}

// The full decision for one observed word. `runHasSensitiveChars` comes from
// the engine, which is the only place that can see the whole typing run: a
// word can look innocent while sitting inside "Passw0rd!" — so one digit
// anywhere in the run disqualifies everything in it.
function mayRecord(word, ctx = {}) {
  if (ctx.runHasSensitiveChars) return false;
  if (isBlockedContext(ctx)) return false;
  return isRecordableWord(word);
}

module.exports = {
  mayRecord,
  isRecordableWord,
  isBlockedContext,
  MIN_LEN,
  MAX_LEN,
  BLOCKED_PROCESSES,
  BLOCKED_TITLE
};
