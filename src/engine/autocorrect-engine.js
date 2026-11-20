// autocorrect-engine.js - KeySwitch Desktop
// =============================================================================
// System-wide automatic wrong-keyboard-layout detection.
//
// Ported from the browser extension's autocorrect.js with one deliberate
// difference: after fixing the mistyped text, the desktop app SWITCHES THE
// ACTUAL KEYBOARD LAYOUT of the focused window instead of live-remapping every
// subsequent keystroke. CapsLock slips are handled per spec:
//   1. If CapsLock was on when the mistake was detected — turn CapsLock off.
//   2. Then check whether the active layout already matches the language the
//      user meant; switch it only if it doesn't.
// The mistyped text itself is erased with synthetic Backspaces and retyped
// with layout-independent Unicode key events, so this works in any app —
// Word, Excel, blocked Chrome pages, Google Docs/canvas pages, terminals.
//
// Because we cannot read the focused app's text, the engine reconstructs the
// current "fresh typing run" from the global keyboard hook (see keymap.js).
// The run resets on focus change, mouse click, navigation keys, shortcuts and
// typing gaps — the same freshness model as the extension's FRESH_GAP logic.
// =============================================================================
'use strict';

const { EventEmitter } = require('events');
const crypto = require('crypto');
const { convertFullText } = require('./shared_logic');
const dict = require('./dictionaries');
const keymap = require('./keymap');
const instant = require('./instant-words');

// Rejected words are tracked so the engine stops re-suggesting the same
// false-positive, but the word itself may be sensitive (it's arbitrary text
// the user typed — potentially part of a password mistyped in the wrong
// layout). It must never sit in %APPDATA%\KeySwitch\settings.json as
// recoverable plaintext, so only a one-way hash of it is ever persisted —
// this is an internal tracking key, not a secret we need to decrypt later,
// so a hash (not encryption/safeStorage) is the right tool here.
function hashWord(word) {
  return crypto.createHash('sha256').update(word.toLowerCase()).digest('hex');
}

const FRESH_GAP = 15000;
const REJECT_COOLDOWN_MS = 30 * 1000;
const WORD_SUPPRESS_MS = 30 * 60 * 1000;
const HARD_OFF_MS = 5 * 60 * 1000;
const FIX_TRACK_MS = 30 * 1000;
const INJECT_GUARD_MS = 600;
// If we are processing a key event more than this long after it physically
// happened (event-loop lag: GC pause, busy main process), the user may have
// typed MORE keys that are already on screen but not yet delivered to us —
// injecting a correction now would erase the wrong characters. Detection is
// skipped for that word instead (a missed correction is harmless; a corrupted
// line is not).
const MAX_EVENT_LAG_MS = 150;
// Apparent lag that persists longer than this is not lag at all. Genuine
// event-loop lag is over the moment we are running again — and we ARE running
// (we're processing the event) — so a stale burst clears within milliseconds.
// A "delay" that every event keeps reporting for seconds on end means the two
// clocks moved apart: Date.now() is the NTP-disciplined wall clock (steps on
// time sync / resume from sleep) while hook timestamps come from the tick
// counter, and the two also drift by seconds per day on a long tray session.
// Without this recalibration a single forward wall-clock step >150ms would
// leave every future event looking "late" — and detection silently dead until
// the app restarts (the "sometimes it just stops correcting" bug).
const LAG_RECAL_MS = 2000;
// How long to trust our OWN request to change the layout / CapsLock over what
// the OS currently reports.
//
// Both changes are asynchronous, and both are read back through APIs that lag
// them. The layout switch is a POSTED message (WM_INPUTLANGCHANGEREQUEST):
// Windows hands posted messages to an app ahead of queued input regardless of
// order, so the app applies the new layout before it renders the keys the user
// is typing right now — but GetKeyboardLayout() keeps reporting the OLD layout
// until that app actually pumps its queue, which our hook (running at the very
// front of the input pipeline) always beats. CapsLock is injected as key
// events and GetKeyState() lags them the same way.
//
// So for a few keystrokes right after a correction, asking the OS gives the
// stale answer while the screen already shows the new one — the buffer records
// 'a' where the app drew 'ש', the run desyncs from the screen, and from there
// the next word is classified from garbage (missed correction) or "fixed" with
// a run that no longer matches what's on screen (corrupted text). Modeling our
// own pending change is strictly more accurate than re-reading it. The
// expectation is confirmed and dropped the moment the OS agrees, and expires
// on its own if the app ignored the request (some apps do), so a wrong guess
// can never outlive a few keystrokes.
const PENDING_STATE_MS = 300;
// Backspaces closer together than this are one erasure of one fragment.
const DELETE_STITCH_MS = 3000;
// How long after erasing something a retyped word still counts as the user
// fixing THAT text by hand (the self-correction signal).
const SELF_CORRECT_WINDOW_MS = 20000;
const DELETE_RING_MAX = 8;
const DECLINE_MAX = 20;

// Are these the same word, allowing for the user having also fixed a typo
// while they were retyping it? Exact for short words (where a single edit is
// most of the word); one edit of slack for longer ones.
function isCloseEnough(a, b) {
  a = a.toLowerCase();
  b = b.toLowerCase();
  if (a === b) return true;
  if (a.length < 4 || b.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  return levenshtein(a, b, 1) <= 1;
}

// Levenshtein distance, abandoned as soon as it provably exceeds `max`.
function levenshtein(a, b, max) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

const isWordChar = (c) => c != null && /[A-Za-z֐-׿0-9']/.test(c);
const isBoundaryChar = (c) => c != null && !isWordChar(c);

// ',' '.' '/' ';' physically TYPE LETTERS on the opposite layout (ת ץ . ף on
// Hebrew; '/' is q when flipped back to English) — a word like זאת ("zt,"),
// כיף ("fh;") or question ("/וקדאןםמ") needs one of these glued to it to be
// complete. But they are NOT permanent word characters (see isWordChar
// above): treating them as such would let the scanner cross straight through
// a real boundary — two ordinary words typed without a space, "wait,ok",
// would merge into one nonsense token instead of staying two separate,
// correctly-classified words. Instead evaluate() tries the plain letters-only
// word first and only ever considers ONE such character, glued to exactly
// ONE edge, as a fallback — see the "punctuation-letter fallback" comment
// there for why that also guards against misreading ordinary punctuation
// ("wait," / "nice.") as part of the word.
const PUNCT_EXT_CHARS = ',./;';

// Characters that CLOSE a word as firmly as a space does, so a correction
// fires the moment one is typed. "fi?" is כן? — waiting for a space there
// means waiting forever, because the next thing the user presses is Enter and
// the message is gone.
//
// All seven are safe to treat this way precisely because they are NOT letters
// on either layout: each key produces a bracket/mark in both Hebrew and
// English (the pairs ( ) and [ ] swap sides between layouts, but a paren is
// still a paren). That is exactly what separates them from , . ; / — those
// DO type letters on the opposite layout (ת ץ ף and q), which is why they
// stay out of this set and are handled as part of the word instead.
const BOUNDARY_PUNCT = '?!"()[]';
// Trailing run of whitespace and/or boundary marks — the tail that is carried
// through a correction verbatim rather than converted.
const TRAIL_RE = /[\s?!"()[\]]+$/;
// The first observed word boundary of any kind (see the cold-resume seal).
const ANY_BOUNDARY_RE = /[\s?!"()[\]]/;

// Where should the re-converted block start? Identical semantics to the
// extension's computeRunStart: never re-flip a word the user already typed
// correctly in the opposite script.
function computeRunStart(str, freshStart, wordEnd, direction) {
  const stopOnHeb = (direction === 'en2he');
  let cut = freshStart;
  let i = freshStart;
  while (i < wordEnd) {
    while (i < wordEnd && isBoundaryChar(str[i])) i++;
    if (i >= wordEnd) break;
    const s = i;
    while (i < wordEnd && isWordChar(str[i])) i++;
    const w = str.slice(s, i);
    const isOpposite = stopOnHeb ? /[֐-׿]/.test(w) : /[A-Za-z]/.test(w);
    if (isOpposite) cut = i;
  }
  let rs = cut;
  while (rs < wordEnd && /\s/.test(str[rs])) rs++;
  return rs;
}

// The half of the run-start decision computeRunStart cannot make on geometry
// alone. It only stops at words already written in the TARGET script, so a run
// on its way back to a mistake will happily sweep up ordinary text that is
// already correct in the script we are converting FROM — and flip it into
// gibberish. (In the he2en direction that is every Hebrew word before the
// mistake: computeRunStart looks for Latin letters there and finds none.)
// evaluate() has been shielded from this by the confidence gate rather than by
// the run start itself, which is not the same thing: the gate is per-window,
// is cleared on every reset, and its ten-slot window forgets.
//
// So: within the block computeRunStart selected, walk the words RIGHT TO LEFT
// and pull the left edge forward to just after the first solidly-correct word.
//
// Right-to-left, rather than the obvious forward scan, because of ambiguous
// words (dictionaries.isAmbiguous): "to" is exactly as much "אם" as it is
// "to", so it can neither stop the sweep nor justify one. An ambiguous word
// with a mistyped word to its LEFT is vouched for by it and converts with the
// run — that is what makes the whole of "nv to v,nubv" become "מה אם התמונה".
//
// An ambiguous word at the run's own left edge has no such voucher, and there
// the reading genuinely is a coin flip that the word lists cannot call:
//
//   "to tpar ,akj kh"   is either "אם אפשר תשלח לי" or an English "to"
//                       followed, implausibly, by a Hebrew sentence
//   "גם יקךךם 'םרךג"    is either "Do hello world" or a Hebrew "גם" followed
//                       by "hello world" typed without switching layouts
//
// Both runs have the identical shape, so `sweepLeadingAmbiguous` breaks the
// tie with the one fact the engine does hold: which language this user mostly
// types. A run converting TOWARD the primary language is most likely a whole
// sentence in it, and the ambiguous word its opening word — Hebrew sentences
// beginning אם / גם / עם are ordinary. A run converting AWAY from it is most
// likely a word the user meant, followed by a foreign one they forgot to
// switch for. Mixed 'primary' claims neither and stays out of it.
//
// Note what does NOT depend on this: an ambiguous word next to solidly correct
// text ("hello to ,eugv") is settled by the hard stop below, which is the case
// that protects genuinely mixed-language typing.
function refineRunStart(str, runStart, wordEnd, classifyWord, sweepLeadingAmbiguous) {
  let cut = wordEnd;
  let leadingAmbiguous = false;
  let i = wordEnd;
  while (i > runStart) {
    while (i > runStart && isBoundaryChar(str[i - 1])) i--;
    if (i <= runStart) break;
    const e = i;
    while (i > runStart && isWordChar(str[i - 1])) i--;
    const cls = classifyWord(str.slice(i, e));
    if (cls.kind === 'correct') {
      if (!cls.ambiguous) return cut; // solid text in this script — the run starts after it
      leadingAmbiguous = true;        // ambiguous — evidence for neither side, so far
      continue;
    }
    cut = i;                          // mistyped or unrecognized — the run reaches back here
    leadingAmbiguous = false;         // and it vouches for the ambiguous words after it
  }
  // Ambiguous words are still sitting at the left edge, unvouched for.
  if (leadingAmbiguous && !sweepLeadingAmbiguous) return cut;
  // Otherwise nothing contradicted the geometric answer, so keep it — it also
  // carries leading boundary marks such as an opening bracket, which the word
  // scan above steps over and `cut` would drop.
  return runStart;
}

class AutocorrectEngine extends EventEmitter {
  constructor({ native, settings }) {
    super();
    this.native = native;
    this.settings = settings;
    this.enabled = settings.get('autocorrectEnabled') !== false;
    dict.applyPrimaryLang(settings.get('primaryLang') || 'he');

    this.buffer = '';
    this.windowId = null;
    this.lastKeyTime = 0;
    this.ignoreUntil = 0;
    this._injectGuard = null;
    // True when the current run began from an IN-PLACE resume — a reset where
    // the caret provably did NOT move (a >FRESH_GAP pause, or a post-correction
    // inject-guard timeout) rather than a deliberate relocation (click, nav,
    // window switch). After such a resume the run's first "word" may actually
    // be the SUFFIX of a word the user is still typing on screen, so it must
    // not be "corrected" (see the first-word guard in evaluate()).
    this._coldResume = false;
    // Calibration for _eventLag(): minimum observed skew between our clock
    // and the hook thread's event timestamps (which use an arbitrary base —
    // milliseconds since boot on Windows), plus the start time of the current
    // streak of above-gate readings (see LAG_RECAL_MS).
    this._timeSkew = null;
    this._lagSince = 0;
    // Changes we requested from the OS that it has not reported back yet —
    // { value, until } each, see PENDING_STATE_MS and _effectiveLayout/Caps.
    this._pendingLayout = null;
    this._pendingCaps = null;
    // Windows that were seen to IGNORE a layout-switch request (see
    // _expectLayout). Their keystrokes keep being modeled from the OS.
    this._ignoresLayoutSwitch = new Set();
    // Text the USER erased (never our own injected backspaces, which are
    // swallowed as echoes). This is what makes a missed correction visible:
    // when the text they erase flips to the text they then retype, they were
    // fixing a layout mistake by hand that we should have caught. The ring
    // therefore has to OUTLIVE resetRun() — erasing a word is exactly the kind
    // of event that ends a run — and is only dropped on a window change, where
    // it would no longer describe the same text. See _recordDeletion.
    this._deleted = [];
    this._pendingDelete = null;
    // Why evaluate() declined to fix a word, keyed by the word, so a later
    // self-correction can be attributed to the gate that caused it.
    this._declines = new Map();

    this.wordState = settings.get('acWordState') || {};
    // A long-lived tray session accumulates a hashed entry per rejected word
    // forever. Drop the ones that can no longer affect anything at startup so
    // settings.json can't bloat over months/years (slowing every load & save).
    if (this._pruneWordState()) this.settings.set('acWordState', this.wordState);
    this.cooldownUntil = 0;
    this.sessionRejections = 0;
    this.hardOff = null; // { windowId, until }
    this.confidence = new Map(); // windowId -> { window: [], lang }
    this.lastFix = null;

    // Screen-space rectangle of the currently visible toast window, if any, so
    // clicks on it don't reset the run (set by main.js). null = no protection.
    this.protectedRect = null;

    this.uiohook = null;
    this._onKeydown = this._onKeydown.bind(this);
    this._onKeyup = this._onKeyup.bind(this);
    this._onMousedown = this._onMousedown.bind(this);

    settings.on('change', (key, value) => {
      if (key === 'autocorrectEnabled') {
        this.enabled = value !== false;
        // While disabled the buffer stops mirroring the screen, so whatever
        // is in it is stale the moment the feature is toggled. Without this
        // reset, re-enabling within the freshness window evaluated (and
        // could "correct") text that no longer matches what's on screen.
        this.resetRun();
      }
      if (key === 'primaryLang') dict.applyPrimaryLang(value);
      if (key === 'acWordState' && value) this.wordState = value;
    });
  }

  start() {
    if (!this.native.isSupported) return false;
    try {
      const { uIOhook } = require('uiohook-napi');
      this.uiohook = uIOhook;
      this.uiohook.on('keydown', this._onKeydown);
      this.uiohook.on('keyup', this._onKeyup);
      this.uiohook.on('mousedown', this._onMousedown);
      this.uiohook.start();
      return true;
    } catch (e) {
      console.error('[KeySwitch] keyboard hook failed to start:', e);
      return false;
    }
  }

  stop() {
    if (!this.uiohook) return;
    try {
      this.uiohook.off('keydown', this._onKeydown);
      this.uiohook.off('keyup', this._onKeyup);
      this.uiohook.off('mousedown', this._onMousedown);
      this.uiohook.stop();
    } catch (e) {}
    this.uiohook = null;
  }

  resetRun() {
    this.buffer = '';
    // Clear the per-window "confidence" accumulator too. It tracks how many
    // correct words the user typed in a row so a genuine word isn't mistaken
    // for a layout error mid-burst — but it must NOT survive across typing
    // bursts. On surfaces with a stable window handle (e.g. the Windows search
    // box), leaving a field and returning keeps the same windowId, so without
    // this the leftover confidence could silently suppress the FIRST mistake
    // after you come back — the "sometimes it stops auto-correcting when I
    // return to the field" bug. A fresh burst must start with a clean slate so
    // detection is always live.
    this.confidence.clear();
    // Every reset is "clean" (a fresh, boundary-aligned start) by default; the
    // two in-place-resume call sites re-set this to true immediately after
    // calling resetRun(). A deliberate relocation (click/nav/window switch)
    // therefore always leaves it false, so switch-and-type keeps working.
    this._coldResume = false;
    this._endFixTracking();
  }

  _endFixTracking() {
    this.lastFix = null;
    this.emit('fix-tracking-ended');
  }

  // ---------------------------------------------------------------------------
  // DELETION TRACKING — the raw material for "we missed a correction"
  // ---------------------------------------------------------------------------
  // Backspace erases right-to-left, so consecutive presses are stitched onto
  // the FRONT of the fragment being built. A pause or a different key closes
  // the fragment; only fragments containing an actual word character are kept.
  _recordDeletion(text) {
    if (!text) return;
    const now = Date.now();
    const p = this._pendingDelete;
    if (p && now - p.time < DELETE_STITCH_MS) {
      p.text = text + p.text;
      p.time = now;
      return;
    }
    this._closeDeletion();
    this._pendingDelete = { text, time: now };
  }

  _closeDeletion() {
    const p = this._pendingDelete;
    this._pendingDelete = null;
    if (!p) return;
    if (!/[A-Za-z֐-׿]/.test(p.text)) return; // punctuation/space only — nothing to learn
    this._deleted.push(p);
    if (this._deleted.length > DELETE_RING_MAX) this._deleted.shift();
  }

  // Everything erased recently enough that a retyped word could plausibly be
  // the SAME word in the other layout.
  _recentDeletions() {
    const now = Date.now();
    const all = this._pendingDelete ? this._deleted.concat([this._pendingDelete]) : this._deleted;
    return all.filter((d) => now - d.time <= SELF_CORRECT_WINDOW_MS);
  }

  _clearDeletions() {
    this._deleted = [];
    this._pendingDelete = null;
  }

  // Record why a word was NOT corrected, so that if the user then fixes it by
  // hand we can say which gate cost them the correction instead of guessing.
  _decline(reason, word) {
    if (!word) return;
    this._declines.set(word, { reason, time: Date.now() });
    if (this._declines.size > DECLINE_MAX) {
      this._declines.delete(this._declines.keys().next().value);
    }
  }

  // The keyboard layout the focused app will use for the keys being typed
  // RIGHT NOW — our own pending switch while it is still in flight, otherwise
  // whatever the OS reports. See PENDING_STATE_MS for why the OS answer is the
  // stale one here. Three things retire the expectation: the OS agreeing with
  // it (confirmed), the deadline passing (the app ignored our request), and the
  // user moving to a third layout entirely (nothing left to model).
  _effectiveLayout() {
    const actual = this.native.getForegroundLayout();
    const p = this._pendingLayout;
    if (!p) return actual;
    if (actual === p.value) { this._pendingLayout = null; return actual; }
    if (Date.now() > p.until) {
      // The deadline passed with the OS never agreeing: this window did not
      // honor the request. Some never do (Explorer reverts the layout on the
      // next activation), so remember it and stop guessing for this window
      // instead of mis-modeling its keystrokes again on every correction.
      this._ignoresLayoutSwitch.add(p.windowId);
      if (this._ignoresLayoutSwitch.size > 50) this._ignoresLayoutSwitch.clear();
      this._pendingLayout = null;
      return actual;
    }
    if (actual !== 'he' && actual !== 'en') { this._pendingLayout = null; return actual; }
    return p.value;
  }

  // Same idea for CapsLock, which we change by injecting key events.
  _effectiveCaps() {
    const actual = this.native.isCapsLockOn();
    const p = this._pendingCaps;
    if (!p) return actual;
    if (actual === p.value || Date.now() > p.until) {
      this._pendingCaps = null;
      return actual;
    }
    return p.value;
  }

  _expectLayout(lang) {
    if (this._ignoresLayoutSwitch.has(this.windowId)) return;
    this._pendingLayout = { value: lang, until: Date.now() + PENDING_STATE_MS, windowId: this.windowId };
  }

  _expectCaps(on) {
    this._pendingCaps = { value: on, until: Date.now() + PENDING_STATE_MS };
  }

  // How late are we processing this hook event, in ms? The hook thread stamps
  // events with its own clock (arbitrary base), so the offset to Date.now()
  // is unknown — the smallest offset observed so far is the zero-lag
  // baseline, and anything above it is processing delay. But the two clocks
  // are NOT locked to each other (wall-clock time sync, suspend/resume, tick
  // drift), so the baseline must never be trusted forever: a reading below
  // the baseline adopts it immediately, and a streak of above-gate readings
  // that outlives LAG_RECAL_MS proves the clocks moved apart — real lag
  // cannot persist, because processing this event means the loop is live —
  // so the baseline is re-anchored instead of gating detection forever.
  _eventLag(e) {
    if (!e || typeof e.time !== 'number' || !isFinite(e.time) || e.time <= 0) return 0;
    const now = Date.now();
    const skew = now - e.time;
    if (this._timeSkew === null || skew <= this._timeSkew) {
      this._timeSkew = skew;
      this._lagSince = 0;
      return 0;
    }
    const lag = skew - this._timeSkew;
    if (lag <= MAX_EVENT_LAG_MS) {
      this._lagSince = 0;
      return lag;
    }
    if (!this._lagSince) {
      this._lagSince = now;
    } else if (now - this._lagSince > LAG_RECAL_MS) {
      this._timeSkew = skew;
      this._lagSince = 0;
      return 0;
    }
    return lag;
  }

  // A hook callback must never throw into uiohook's native dispatcher — an
  // uncaught exception there can take down the whole hook (or the process).
  // The real handlers live in _handleKeydown/_handleMousedown below.
  _onKeydown(e) {
    try { this._handleKeydown(e); } catch (err) {
      console.error('[KeySwitch] keydown handler failed:', err);
    }
  }

  _onMousedown(e) {
    try { this._handleMousedown(e); } catch (err) {
      console.error('[KeySwitch] mouse handler failed:', err);
    }
  }

  _handleMousedown(e) {
    // A click INSIDE our own toast window (e.g. the "החזר טקסט מקורי ועצור"
    // button) must not tear down the run — otherwise the global mouse hook
    // would clear lastFix before the button's own handler runs, and the revert
    // would find nothing to undo. main.js keeps protectedRect in sync with the
    // visible toast's screen bounds.
    const r = this.protectedRect;
    if (r && e && typeof e.x === 'number' && typeof e.y === 'number' &&
        e.x >= r.x && e.x <= r.x + r.width && e.y >= r.y && e.y <= r.y + r.height) {
      return;
    }
    // A click ordered ahead of our in-flight batch moved the caret before the
    // replacement landed — the screen no longer matches the model, and a
    // repair must never be injected over an unknown caret position. Poison
    // the guard; its completion then drops the run instead of repairing.
    const g = this._injectGuard;
    if (g && Date.now() <= g.until) { g.poisoned = true; return; }
    if (Date.now() < this.ignoreUntil) return;
    this.resetRun();
  }

  _syncWindow() {
    const id = this.native.getForegroundWindowId();
    if (id !== this.windowId) {
      this.windowId = id;
      this.resetRun();
      // The layout is per-window, so an expectation raised for the window we
      // just left says nothing about this one — drop it and read the OS again.
      // (CapsLock is global, so its expectation still stands.)
      this._pendingLayout = null;
      // Text erased in another window says nothing about what is typed here.
      this._clearDeletions();
      this._declines.clear();
      // A different window is a fresh context: clear the anti-nag state left
      // over from rejections in the previous app/field, so detection is
      // immediately live here. Without this, on a long-running tray session
      // these counters accumulate forever and the engine grows over-quiet.
      // (These are intentionally NOT cleared in resetRun(), which also fires on
      // mere clicks — that would defeat the cooldown right after a revert in
      // the same field.)
      this.cooldownUntil = 0;
      this.sessionRejections = 0;
      this.hardOff = null;
      return true;
    }
    return false;
  }

  _handleKeydown(e) {
    const now = Date.now();
    const lag = this._eventLag(e);
    // Consume the hook echoes of OUR OWN injected replacement first. The hook
    // delivers every input event in true screen order, and a SendInput batch
    // is contiguous in that stream — so the echo block is an exact fence:
    //  * Backspace and keycode-0 (KEYEVENTF_UNICODE/VK_PACKET — physical
    //    keyboards never produce it) echoes are counted precisely against
    //    what the batch contained, and the guard disarms the moment the last
    //    echo is consumed.
    //  * A PHYSICAL key seen while echoes are still pending was pressed
    //    BEFORE the batch: it reached the screen first, and the batch's
    //    backspaces erased IT instead of the tail of the mistyped run —
    //    leaving the run's first character(s) behind. Processing such a key
    //    normally (the old behavior — it assumed every key during the guard
    //    landed AFTER the replacement) silently desynced the buffer from the
    //    screen, and every later correction then erased the wrong characters:
    //    the "leftover mistakes / duplicated corrections while typing through
    //    an auto-fix" bug. Raced keys are collected instead, and once the
    //    echoes complete the fix is REPAIRED in one more atomic batch (see
    //    _completeInjectGuard).
    //  * A key that reached the screen mid-stream or moved the caret (echo
    //    miscount, shortcut, nav key, mouse click) poisons the guard: the
    //    screen is unknowable, so the run is dropped rather than guessed at.
    if (this._injectGuard) {
      const g = this._injectGuard;
      if (now > g.until) {
        // Echoes never (fully) arrived — event-loop stall or another hook
        // interfered. The screen can no longer be trusted: drop the run and
        // process this event as fresh input. The caret didn't move, so — as in
        // the typing-gap case — only a buffer that stopped mid-word means the
        // next token continues a word already on screen.
        const midWord = isWordChar(this.buffer[this.buffer.length - 1]);
        this._injectGuard = null;
        this.ignoreUntil = 0;
        this.resetRun();
        this._coldResume = midWord;
      } else if (e.keycode === keymap.UiohookKey.Backspace && g.backspaces > 0) {
        if (g.unicode !== g.uniTotal) g.poisoned = true; // out-of-order echo — count is off
        g.backspaces--;
        if (g.backspaces === 0 && g.unicode === 0) this._completeInjectGuard();
        return;
      } else if (e.keycode === 0) {
        if (g.unicode > 0) {
          if (g.backspaces > 0) g.poisoned = true; // unicode before erases done — count is off
          g.unicode--;
          if (g.backspaces === 0 && g.unicode === 0) this._completeInjectGuard();
        }
        return; // never physical — swallow regardless
      } else if (keymap.MODIFIER_KEYS.has(e.keycode)) {
        return; // produces no screen character — no ordering to repair
      } else {
        if (g.backspaces !== g.bsTotal || e.ctrlKey || e.metaKey || e.altKey) {
          g.poisoned = true; // arrived mid-echo-stream / a shortcut fired — unknowable screen
        } else {
          g.strays.push({ keycode: e.keycode, shiftKey: !!e.shiftKey });
        }
        return;
      }
    }
    if (!this.enabled) return;
    if (keymap.MODIFIER_KEYS.has(e.keycode)) return;

    this._syncWindow();
    if (now - this.lastKeyTime > FRESH_GAP) {
      // A gap this long ends the previous run, and the caret stays where the
      // user left it. Whether that is a problem depends on WHERE it was: only
      // if the previous run stopped in the MIDDLE of a word does the text they
      // now type continue that word (making the next token a suffix, the
      // תיעוד→תיעUS hazard). The buffer tells us exactly — if its last
      // character was part of a word, we were mid-word. If it ended with a
      // space (or there was no run at all), the caret sits at a boundary and
      // the next token is a whole word, so it stays fully correctable: this is
      // the ordinary "pause, then type" case and must not be held back.
      const midWord = isWordChar(this.buffer[this.buffer.length - 1]);
      this.resetRun();
      this._coldResume = midWord;
    }
    this.lastKeyTime = now;

    // Ctrl+Backspace is the most common way there is to delete a word you just
    // mistyped — which makes it the single most informative keystroke the
    // engine sees, and it used to be thrown away by the blanket shortcut rule
    // below. Record the word it removes before dropping the run.
    //
    // The run itself is still dropped rather than modeled: what Ctrl+Backspace
    // actually erases differs between applications (whether the trailing space
    // goes with the word, and some older Win32 edit controls insert a literal
    // DEL character instead of deleting at all), and a buffer that disagrees
    // with the screen is exactly what makes a later correction erase the wrong
    // characters. Guessing here would risk corruption to save a reset that
    // costs almost nothing.
    if (e.ctrlKey && !e.altKey && !e.metaKey && e.keycode === keymap.UiohookKey.Backspace) {
      const m = this.buffer.match(/[^\s]+\s*$/);
      if (m) this._recordDeletion(m[0]);
      this._closeDeletion();
      this.resetRun();
      return;
    }
    // Shortcuts select/paste/undo/jump — the run model no longer matches the
    // screen, so drop it (same rule as the extension's live session).
    if (e.ctrlKey || e.metaKey || e.altKey) { this.resetRun(); return; }

    if (e.keycode === keymap.UiohookKey.Escape) {
      if (this.lastFix) {
        // A stale Escape means more (undelivered) keys may already be on
        // screen — reverting now would erase the wrong characters. Keep the
        // fix tracked; pressing Escape again (a fresh event) will revert.
        if (lag <= MAX_EVENT_LAG_MS) this.revertLastFix();
      } else {
        this.resetRun();
      }
      return;
    }
    if (e.keycode === keymap.UiohookKey.Backspace) {
      if (this.lastFix) {
        if (this.lastFix.typedAfter.length) this.lastFix.typedAfter = this.lastFix.typedAfter.slice(0, -1);
        else {
          // Erasing into text we just "corrected" is the user rejecting it
          // without touching the toast — the strongest implicit false-positive
          // signal there is, and it used to be discarded silently AND left the
          // cooldown/suppression state untouched, so retyping the same word by
          // hand did nothing to stop the next mistaken "fix": the engine kept
          // re-firing on it every time, forcing the user to redo this same
          // manual undo over and over. Registering the rejection here — same
          // bookkeeping revertLastFix() uses — gives it the same 30s cooldown
          // and per-word suppression the toast/Escape path already gets.
          this._registerRejection(this.lastFix.triggerWord || this.lastFix.original);
          this.emit('fix-undone', {
            original: this.lastFix.original,
            converted: this.lastFix.converted,
            triggerWord: this.lastFix.triggerWord,
            targetLang: this.lastFix.targetLang,
            direction: this.lastFix.direction
          });
          this._endFixTracking();
        }
      }
      if (this.buffer.length) this._recordDeletion(this.buffer[this.buffer.length - 1]);
      this.buffer = this.buffer.slice(0, -1);
      return;
    }
    if (keymap.NAV_KEYS.has(e.keycode)) { this.resetRun(); return; }

    const boundary = keymap.boundaryChar(e.keycode);
    if (boundary != null) {
      // Enter/Tab often submit a message or move focus — the text may be gone
      // by the time we could fix it, so they only close the run. Space is the
      // safe trigger. Evaluation happens right here at space-KEYDOWN: by the
      // time this async hook callback runs in JS, the OS long since delivered
      // the physical space to the focused app, and our injected replacement is
      // queued after any already-pending input anyway. Evaluating at keyup
      // (the previous design) opened a ~50-100ms window in which a fast
      // typist's next letter entered the buffer BEFORE evaluation — the word
      // extractor then saw that letter as the "last word" and the real mistake
      // was silently skipped (missed corrections during fast typing).
      //
      // The lag gate is the "kept typing during detection" protection: when
      // this space is being processed late, keys typed after it may already
      // be on screen but not yet delivered to us, and a correction computed
      // from our (older) model would erase the wrong characters. Skip this
      // word; the buffer itself stays in sync because the pending events are
      // still delivered in order.
      if (boundary === ' ') {
        this._appendChar(' ');
        if (lag <= MAX_EVENT_LAG_MS) {
          try { this.evaluate(); } catch (err) { console.error('[KeySwitch] evaluate failed:', err); }
        }
      } else {
        this.resetRun();
      }
      return;
    }

    const layout = this._effectiveLayout();
    // A third layout (Arabic, Russian, ...) — we can't model what's on screen,
    // and "correcting" text typed in it would corrupt it. Stay out of the way
    // until the user is back on Hebrew/English.
    if (layout !== 'he' && layout !== 'en') { this.buffer = ''; return; }
    const caps = this._effectiveCaps();
    const ch = keymap.keyToChar(e.keycode, layout, !!e.shiftKey, caps);
    if (ch == null) return;
    this._appendChar(ch);

    // ? ! " ( ) [ ] end a word, so evaluate right here rather than waiting for
    // a space that may never come — in a chat, "fi?" is followed by Enter and
    // the message is already sent. Same lag gate as the space path: processing
    // this late means keys we haven't been handed yet may already be on screen.
    if (BOUNDARY_PUNCT.indexOf(ch) >= 0) {
      if (lag <= MAX_EVENT_LAG_MS) {
        try { this.evaluate(); } catch (err) { console.error('[KeySwitch] evaluate failed:', err); }
      }
      return;
    }

    // Some words don't need a boundary at all — see _checkInstant.
    if (lag <= MAX_EVENT_LAG_MS) {
      try { this._checkInstant(); } catch (err) { console.error('[KeySwitch] instant check failed:', err); }
    }
  }

  _appendChar(ch) {
    this._closeDeletion(); // typing again ends whatever was being erased
    this.buffer += ch;
    this._trimBuffer();
    if (this.lastFix) {
      if (Date.now() - this.lastFix.time > FIX_TRACK_MS) this._endFixTracking();
      else this.lastFix.typedAfter += ch;
    }
  }

  // Cap the run buffer. Trimming shifts every index, so lastFix.runStart —
  // an index into this buffer — must shift with it (during long continuous
  // typing with no click/nav/gap the run never resets, so the cap IS reached
  // and an unadjusted runStart would desync the model on the next revert).
  _trimBuffer() {
    if (this.buffer.length <= 2000) return;
    const cut = this.buffer.length - 1000;
    this.buffer = this.buffer.slice(cut);
    if (this.lastFix) {
      if (this.lastFix.runStart >= cut) this.lastFix.runStart -= cut;
      else this._endFixTracking();
    }
  }

  // Evaluation moved to space-KEYDOWN (see _onKeydown); the keyup listener is
  // kept only so uiohook keeps a consistent handler set — nothing to do here.
  _onKeyup() {}

  // ---------------------------------------------------------------------------
  // DETECTION
  // ---------------------------------------------------------------------------
  evaluate() {
    if (!this.enabled) return;
    const now = Date.now();

    const buf = this.buffer;
    const rawEnd = buf.replace(TRAIL_RE, '').length;
    if (rawEnd === 0) return;

    // A single ',' '.' ';' '/' glued to the word may be the final/initial
    // LETTER of an intended Hebrew word (see PUNCT_EXT_CHARS above) — but it
    // is tried only as a FALLBACK, one character, on one edge, and only when
    // the plain letters-only word doesn't already explain itself. This is
    // what keeps ordinary punctuation silent: "wait," classifies "wait" as a
    // real word first and stops right there, never even looking at the comma;
    // only a word that is NOT in any dictionary on its own (so it would
    // otherwise sit there unrecognized) ever gets the punctuation folded in,
    // and even then only if the result is a real dictionary word.
    const trailPunct = PUNCT_EXT_CHARS.indexOf(buf[rawEnd - 1]) >= 0 ? buf[rawEnd - 1] : null;
    const coreEnd = trailPunct ? rawEnd - 1 : rawEnd;

    let start = coreEnd;
    while (start > 0 && isWordChar(buf[start - 1])) start--;
    if (start >= coreEnd && !trailPunct) return;

    const plainWord = buf.slice(start, coreEnd);
    // The leading counterpart is a genuine boundary only if nothing of the
    // same kind (letter or another such punctuation mark) sits just beyond
    // it — otherwise "hi,mom" would have its comma treated as mom's initial
    // letter while still being glued to an unrelated word on the other side.
    const leadChar = start > 0 ? buf[start - 1] : null;
    const leadPunct = (leadChar && PUNCT_EXT_CHARS.indexOf(leadChar) >= 0 &&
      (start < 2 || (!isWordChar(buf[start - 2]) && PUNCT_EXT_CHARS.indexOf(buf[start - 2]) < 0)))
      ? leadChar : null;

    const capsOn = this._effectiveCaps();
    let word = plainWord;
    let wordStart = start;
    let wordEnd = coreEnd;
    let cls = plainWord ? dict.classify(plainWord, capsOn) : { kind: 'unknown' };

    if (cls.kind === 'unknown') {
      // Candidates are tried MOST-INCLUSIVE FIRST. Many very common Hebrew
      // words need BOTH edges at once — תוספת is ",uxp,", תוכנית is ",ufbh,",
      // תמליץ is ",nkh." — and neither single-edge slice of those is a word,
      // so a trail-then-lead-only chain left all of them undetected. Worse,
      // for a few (תשומת = ",aun,") a single-edge slice DOES hit a shorter
      // word ("שומת"), which would fire a correction that erases the word but
      // leaves the leading comma stranded on screen. Trying the both-edges
      // candidate first resolves the whole word and avoids that partial fix.
      //
      // Each candidate must still resolve to a REAL word of 3+ letters: a
      // coincidental 2-letter match (a stray "c," landing on some short real
      // word) is far likelier to be noise than an intentional mistake, and
      // classify() itself already only ever returns 'wrong' for a genuine
      // dictionary hit — this length floor just adds margin against short
      // accidental collisions on top of that.
      const candidates = [];
      if (leadPunct && trailPunct) {
        candidates.push({ w: leadPunct + plainWord + trailPunct, s: start - 1, e: rawEnd });
      }
      if (trailPunct) candidates.push({ w: plainWord + trailPunct, s: start, e: rawEnd });
      if (leadPunct) candidates.push({ w: leadPunct + plainWord, s: start - 1, e: coreEnd });
      for (const c of candidates) {
        if (c.w.length < 3) continue;
        const extCls = dict.classify(c.w, capsOn);
        if (extCls.kind === 'wrong') {
          word = c.w; wordStart = c.s; wordEnd = c.e; cls = extCls;
          break;
        }
      }
    }

    // '/' is the ONE punctuation mark that can appear on the he2en side for a
    // reason unrelated to the fallback above: it's what the Hebrew layout's Q
    // key physically produces, so it can sit at either edge of an English
    // word that has a leading/trailing 'q' (e.g. "question", "iraq"). classify()
    // often already resolves such a run to 'wrong' from the OTHER letters
    // alone (typically via a Hebrew final letter landing mid-word) without
    // ever looking at the '/' — so, unlike the fallback above, this check
    // runs even when cls is already 'wrong', or the fix would silently erase
    // everything except the letter the '/' represents. The boundary-safety
    // check on leadPunct/trailPunct is what still keeps this from swallowing
    // an unrelated adjacent word.
    if (cls.kind === 'wrong' && cls.direction === 'he2en') {
      if (trailPunct === '/' && wordEnd === coreEnd) { wordEnd = rawEnd; word = word + '/'; }
      if (leadPunct === '/' && wordStart === start) { wordStart = start - 1; word = '/' + word; }
    }

    // The user retyping, in the other layout, something they just erased is
    // them fixing a layout mistake BY HAND — a correction we owed them and
    // did not deliver. Checked before the gates below so it is reported even
    // when the retyped word is itself perfectly ordinary (the usual case:
    // they erased gibberish and typed the real word). Skipped when this word
    // is itself a mistake we are about to fix, which is a different story.
    if (cls.kind !== 'wrong') this._checkSelfCorrection(word, buf, wordStart);

    // Anti-nag gates. These sit AFTER classification (rather than at the top
    // of evaluate, where they used to short-circuit immediately) purely so the
    // word that each one silenced can be named in _decline — the confidence
    // window is still never touched when one of them fires, so behavior is
    // unchanged.
    if (now < this.cooldownUntil) { this._decline('cooldown', word); return; }
    if (this.hardOff && this.hardOff.windowId === this.windowId && now < this.hardOff.until) {
      this._decline('hard-off', word);
      return;
    }
    if (this._isSuppressed(word)) { this._decline('suppressed', word); return; }
    // An app where this user keeps rejecting corrections (a terminal, an IDE,
    // a game chat) has earned the benefit of the doubt permanently, not just
    // for the lifetime of one window handle. Supplied by the learning layer;
    // absent, this is always 'normal' and nothing changes.
    if (this.appStance && this.appStance() === 'quiet') { this._decline('app-quiet', word); return; }
    if (cls.kind === 'unknown') { this._decline('not-in-dictionary', word); return; }

    // First-word safety. The engine can't read the screen, so for the FIRST
    // word of a run (nothing modeled to its left) it cannot know whether more
    // letters precede it on screen. If a mid-word reset started this run
    // partway through a word the user is still typing, this "word" is really
    // that word's SUFFIX — and short Hebrew suffixes flip to real English
    // words ("וד"→"us", "ין"→"in", …), so "correcting" one turns an on-screen
    // "תיעוד" into "תיעUS". Guard the first word only (later words in the run
    // sit after an observed space, so their left edge is known):
    //   * right after an in-place resume, never touch it — highest fragment risk;
    //   * otherwise require ≥3 letters, so a 2-letter accidental fragment
    //     (the largest and most collision-prone class) can never trigger.
    // A word with an observed boundary before it (wordStart > 0) keeps full
    // sensitivity, including 2-letter corrections.
    if (cls.kind === 'wrong' && wordStart === 0) {
      // Count the letters of the INTENDED word, not of the raw keystrokes:
      // ',' '.' ';' '/' each type a letter on the target layout, so measuring
      // the raw token undercounts. ",rh." looks like 2 letters but is the
      // 4-letter word "תריץ" — counting raw was what wrongly held it back.
      const letters = dict.swapLayout(word, cls.direction).replace(/[^A-Za-z֐-׿]/g, '').length;
      if (this._coldResume) { this._decline('cold-resume', word); return; }
      if (letters < 3) { this._decline('first-word-guard', word); return; }
    }

    const decision = this._applyConfidenceGate(cls, word);
    if (!decision) {
      if (cls.kind === 'wrong') this._decline('confidence', word);
      return;
    }

    let runStart = computeRunStart(buf, 0, wordEnd, decision.direction);
    runStart = refineRunStart(buf, runStart, wordStart, (w) => this._classifyForRun(w, capsOn),
      this._sweepLeadingAmbiguous(decision.direction));
    // Never drag a PREVIOUS correction's output back into the run. computeRunStart
    // stops at correctly-typed OPPOSITE-script words, but a prior fix's text is in
    // the SAME script we're now converting FROM (e.g. after "akuo"→"שלום" the user
    // types "hello" on the now-Hebrew layout → "יקךךם"; that he2en mistake's run
    // would otherwise start at 0 and re-flip the good "שלום" into "Akuo"). The
    // confidence gate only blocks this when the preceding word was a *correctly
    // typed* word (pushes 1); a preceding word that we corrected pushes 0, so it
    // doesn't block — this clamp is what protects the fixed text in that case.
    if (this.lastFix) {
      const fixedEnd = this.lastFix.runStart + this.lastFix.converted.length;
      if (runStart < fixedEnd && fixedEnd <= wordStart) {
        runStart = fixedEnd;
        while (runStart < wordEnd && /\s/.test(buf[runStart])) runStart++;
      }
    }
    // Seal the suspect fragment after an in-place resume. Holding the first
    // word (above) isn't enough on its own: a LATER word's run can still start
    // at index 0 and sweep that un-modeled fragment back in — e.g. the held
    // "וד" of "תיעוד" would be dragged into the next word's conversion and
    // corrupted anyway. So while cold, no run may begin before the first
    // OBSERVED boundary; everything to its left is the unknown-context
    // fragment and stays untouched for the life of the run.
    if (this._coldResume) {
      const sp = buf.search(ANY_BOUNDARY_RE);
      if (sp >= 0) {
        let cf = sp + 1;
        while (cf < wordEnd && /\s/.test(buf[cf])) cf++;
        if (runStart < cf) runStart = cf;
      }
    }
    const runOriginal = buf.slice(runStart);
    // Whitespace only — deliberately NOT the boundary marks. Those stay inside
    // the converted core so convertFullText handles them exactly as the
    // browser extension does: ? ! " pass through untouched, while ( ) [ ] are
    // MIRRORED, because the Hebrew layout swaps those keys for RTL and a
    // logical ")" is what renders as an opening bracket in Hebrew text.
    // Carrying them through verbatim instead would have quietly produced the
    // wrong bracket on every parenthesised Hebrew correction.
    const trailMatch = runOriginal.match(/\s+$/);
    const runTrail = trailMatch ? trailMatch[0] : '';
    const runCore = runTrail ? runOriginal.slice(0, -runTrail.length) : runOriginal;
    const runConverted = convertFullText(runCore, decision.direction);
    if (!runCore || runConverted === runCore) return;

    this._applyFix({ runStart, runOriginal, runCore, runTrail, runConverted, decision, word, capsOn });
  }

  // Convert on the LAST LETTER, with no boundary needed.
  //
  // Normally a correction waits for a space, because until the user stops
  // typing a word there is no way to know it is finished. But for a word whose
  // wrong-layout form could not plausibly be anything else, waiting is pure
  // cost: in a chat the next key after the word is Enter, and the message is
  // gone before a space ever arrives. src/engine/instant-words.js holds the
  // words that earned this — long, typed with letter keys only, not a prefix
  // of any other word in their language, and neither a word nor a near-word of
  // the other language (see tools/generate-instant.js for why each rule).
  //
  // The trigger must still begin at an OBSERVED boundary. Firing on a suffix
  // of something already on screen is the תיעוד→תיעUS hazard, and here there
  // is no trailing space to prove the word ended, so the left edge has to be
  // something we actually watched the user type.
  _checkInstant() {
    if (!this.enabled) return false;
    const buf = this.buffer;
    if (!buf.length) return false;
    // A trigger can END in , . ; — those keys type ת ץ ף on the Hebrew layout,
    // and Hebrew is full of words ending in them (תקשורת, תוכניות, תשלום). So
    // the check has to run after one of those too, not only after a letter, or
    // every such word would sit in the table permanently unreachable.
    const last = buf[buf.length - 1];
    if (!isWordChar(last) && PUNCT_EXT_CHARS.indexOf(last) < 0) return false;

    const now = Date.now();
    if (now < this.cooldownUntil) return false;
    if (this.hardOff && this.hardOff.windowId === this.windowId && now < this.hardOff.until) return false;

    // NOTE: appStance() and _isSuppressed() are deliberately checked only AFTER
    // a trigger matches. This runs on every single letter the user types, and
    // both are expensive — appStance reaches Win32 (OpenProcess +
    // QueryFullProcessImageName) and _isSuppressed hashes the word. Paying
    // either per keystroke would add exactly the kind of main-process lag the
    // engine has to gate against elsewhere. A match is rare; the gates run then.
    const max = Math.min(instant.INSTANT_MAX_LEN, buf.length);
    for (let len = max; len >= instant.INSTANT_MIN_LEN; len--) {
      const start = buf.length - len;
      // Longest match wins, so a word that merely ends with a shorter trigger
      // converts as itself.
      if (start > 0 && !ANY_BOUNDARY_RE.test(buf[start - 1])) continue;
      // At index 0 after an in-place resume we cannot see the left edge at
      // all, and this path has no boundary to fall back on.
      if (start === 0 && this._coldResume) continue;
      // Never reach back into text we already corrected. An instant fix leaves
      // no trailing space, so the very next letter sits flush against its
      // output — and a trigger starting at that output's own boundary would
      // swallow it and flip it back. evaluate() has the same clamp.
      if (this.lastFix && start < this.lastFix.runStart + this.lastFix.converted.length) continue;
      const typed = buf.slice(start);
      const hit = instant.lookupInstant(typed);
      if (!hit) continue;
      if (this._isSuppressed(typed)) { this._decline('suppressed', typed); continue; }
      if (this.appStance && this.appStance() === 'quiet') { this._decline('app-quiet', typed); return false; }

      // The trigger fires without a boundary, but it is still a correction of
      // a RUN, not of one word — and it used to convert only itself. Typing
      // מה אם התמונה on the English layout gives "nv to v,nubv": the trigger
      // is the third word, so the screen was left reading "nv to התמונה", and
      // the lastFix clamp below then sealed those two words out of every later
      // run for good. A trigger is the strongest evidence the engine has that
      // the run it sits in was typed on the wrong layout, so it converts the
      // same span evaluate() would — same computeRunStart, same refinement,
      // same two clamps.
      const capsOn = this._effectiveCaps();
      let runStart = computeRunStart(buf, 0, start, hit.direction);
      runStart = refineRunStart(buf, runStart, start, (w) => this._classifyForRun(w, capsOn),
        this._sweepLeadingAmbiguous(hit.direction));
      // Never reach back into text we already corrected (the same clamp the
      // trigger's own left edge got above, now that the run can start before
      // it), and never before the first observed boundary while cold.
      if (this.lastFix) {
        const fixedEnd = this.lastFix.runStart + this.lastFix.converted.length;
        if (runStart < fixedEnd && fixedEnd <= start) {
          runStart = fixedEnd;
          while (runStart < start && /\s/.test(buf[runStart])) runStart++;
        }
      }
      if (this._coldResume) {
        const sp = buf.search(ANY_BOUNDARY_RE);
        if (sp >= 0) {
          let cf = sp + 1;
          while (cf < start && /\s/.test(buf[cf])) cf++;
          if (runStart < cf) runStart = cf;
        }
      }
      if (runStart > start) runStart = start;
      // The trigger ends the buffer (that is what made it fire), so the run is
      // everything from here on and there is no trailing whitespace to carry.
      const runCore = buf.slice(runStart);
      const converted = convertFullText(runCore, hit.direction);
      if (!converted || converted === runCore) continue;
      this._applyFix({
        runStart,
        runOriginal: runCore,
        runCore,
        runTrail: '',
        runConverted: converted,
        decision: { direction: hit.direction },
        word: typed,
        capsOn
      });
      return true;
    }
    return false;
  }

  // Did the user just retype, by hand, something we should have converted for
  // them? Compares the word they finished against everything they recently
  // erased, flipped through both layouts. A hit means: they typed a word in
  // the wrong layout, we did not catch it, and they cleaned it up themselves.
  //
  // Nothing is stored here — the engine only reports. Whether the word may be
  // written down at all is decided by the learning layer's filters, because
  // arbitrary typed text can be a password and this engine has no way to know.
  _checkSelfCorrection(intended, buf, wordStart) {
    const deletions = this._recentDeletions();
    if (!deletions.length) return;
    const clean = (s) => s.replace(/^[^A-Za-z֐-׿,./;']+/, '').replace(/[^A-Za-z֐-׿,./;']+$/, '');
    const target = clean(intended);
    if (target.length < 2) return;

    for (let i = deletions.length - 1; i >= 0; i--) {
      const typed = clean(deletions[i].text);
      if (typed.length < 2 || typed === target) continue;
      for (const direction of ['en2he', 'he2en']) {
        if (!isCloseEnough(dict.swapLayout(typed, direction), target)) continue;
        const record = this._declines.get(typed);
        this._deleted = this._deleted.filter((d) => d !== deletions[i]);
        if (this._pendingDelete === deletions[i]) this._pendingDelete = null;
        this.emit('missed-correction', {
          typed,
          intended: target,
          direction,
          // Why we didn't catch it. No decline record means evaluate() never
          // even saw the word: the user erased it before pressing space, so
          // there was never an opportunity — worth counting (they are not
          // waiting for us) but it is not a detection failure.
          reason: record ? record.reason : 'pre-empted',
          // A run carrying digits or symbols is treated as unrecordable by the
          // learning layer; surfaced here because only the engine sees the run.
          runHasSensitiveChars: /[^A-Za-z֐-׿\s,./;']/.test(buf.slice(0, wordStart) + target),
          windowId: this.windowId
        });
        return;
      }
    }
  }

  // May a run converting in this direction claim an ambiguous word sitting at
  // its own unobserved left edge? Only when it converts TOWARD the language
  // this user mostly types — see refineRunStart for why that is the tiebreak.
  _sweepLeadingAmbiguous(direction) {
    return (direction === 'en2he' ? 'he' : 'en') === dict.getPrimaryLang();
  }

  // classify() plus the cross-layout ambiguity flag, which is the extra bit
  // refineRunStart needs to decide whether a 'correct' word is real evidence
  // about the script being typed or merely a word that exists in both.
  _classifyForRun(word, capsOn) {
    const cls = dict.classify(word, capsOn);
    if (cls.kind === 'correct') cls.ambiguous = dict.isAmbiguous(word, cls);
    return cls;
  }

  // Confidence-window gate. Takes an already-computed classify() result
  // (never re-derives it) because the window itself is stateful — evaluate()
  // may need to try several candidate classifications (plain word, then a
  // punctuation-extended fallback) before settling on one, and only the FINAL
  // winner may ever touch this window; scoring an intermediate candidate
  // would corrupt the confidence history with a result that was discarded.
  _applyConfidenceGate(cls, word) {
    if (cls.kind === 'unknown') return null;
    // A word that is real in BOTH scripts proves nothing about which one the
    // user is typing (see dictionaries.isAmbiguous). Scoring it as a correct
    // word of the script it happens to be written in is what made a single
    // "to" inside "nv to v,nubv" ("מה אם התמונה") suppress the correction for
    // every word that followed it. Leave the window untouched instead.
    if (cls.kind === 'correct' && dict.isAmbiguous(word, cls)) return null;

    let vst = this.confidence.get(this.windowId);
    if (!vst) { vst = { window: [], lang: null }; this.confidence.set(this.windowId, vst); }
    if (this.confidence.size > 50) this.confidence.clear();

    if (cls.kind === 'correct') {
      if (vst.lang && cls.lang !== vst.lang) vst.window = [];
      vst.lang = cls.lang;
      vst.window.push(1);
      if (vst.window.length > 10) vst.window.shift();
      return null;
    }

    const confidence = vst.window.reduce((s, v) => s + v, 0);
    vst.window.push(0);
    if (vst.window.length > 10) vst.window.shift();
    return confidence > 0 ? null : { direction: cls.direction };
  }

  // ---------------------------------------------------------------------------
  // FIX: erase the wrong run, retype it converted, then align the OS state —
  // CapsLock off first if it was the culprit, keyboard layout switched only if
  // it still doesn't match the language the user actually meant.
  // ---------------------------------------------------------------------------
  // Arm the guard covering the hook echoes of a SendInput batch we're about
  // to emit. Both echo kinds are counted exactly — `preText` is what the
  // batch erases (one Backspace echo per character) and `typed` is what it
  // types (one keycode-0 echo per UTF-16 unit) — so the guard knows precisely
  // when the batch has fully echoed back and disarms on the spot. Until then,
  // any physical key that arrives raced AHEAD of the batch (hook order is
  // screen order) and is collected for the repair in _completeInjectGuard.
  _armInjectGuard({ preText, typed, targetLayout, trackFix, evalAfter, strayEnd }) {
    const until = Date.now() + INJECT_GUARD_MS;
    this.ignoreUntil = until; // also blocks the mouse path while echoes are pending
    this._injectGuard = {
      until,
      bsTotal: preText.length,
      backspaces: preText.length,
      uniTotal: typed.length,
      unicode: typed.length,
      preText,
      typed,
      targetLayout: targetLayout || null,
      trackFix: !!trackFix,
      evalAfter: !!evalAfter,
      strayEnd: !!strayEnd,
      strays: [],
      poisoned: false
    };
  }

  _disarmInjectGuard() {
    this._injectGuard = null;
    this.ignoreUntil = 0;
  }

  // Every echo of the last injected batch has been consumed. If physical
  // keystrokes raced AHEAD of that batch, they reached the screen first and
  // the batch's backspaces erased them instead of the end of `preText` — the
  // screen now shows: …prefix + preText[0..k) + typed. Repair it with one
  // more atomic batch: erase those k leftover characters plus the typed text,
  // then retype the text followed by the raced keystrokes mapped to the
  // layout the user meant. The repair is guarded exactly like the original
  // batch, so a keystroke racing the repair is handled recursively.
  _completeInjectGuard() {
    const g = this._injectGuard;
    this._injectGuard = null;
    this.ignoreUntil = 0;
    if (!g.strays.length && !g.poisoned) {
      // The screen is settled and the buffer matches it again. If the raced
      // keystrokes this guard repaired had FINISHED a word (see evalAfter
      // below), that word never got its space-keydown evaluation — the space
      // was consumed as a stray, not processed as a boundary. Evaluating it
      // now is the only chance it gets: without this, every word a fast typist
      // completes while a correction is still landing is silently skipped, so
      // typing straight through one correction quietly disables the next one.
      if (g.evalAfter) {
        try { this.evaluate(); } catch (err) { console.error('[KeySwitch] evaluate failed:', err); }
      } else if (g.strayEnd) {
        // The raced keys stopped mid-word, so there is nothing for evaluate()
        // to judge — but an instant word needs no boundary, and one may have
        // been completed by those very keystrokes. Without this, typing an
        // instant word straight through a correction silently loses it.
        try { this._checkInstant(); } catch (err) { console.error('[KeySwitch] instant check failed:', err); }
      }
      return;
    }
    if (g.poisoned || !g.targetLayout || g.strays.length > g.preText.length) {
      this.resetRun();
      return;
    }
    // The CapsLock state the RE-typed keystrokes must be resolved under is the
    // one we are moving to, not the one the OS still reports: when the fix was
    // a caps slip we already sent the CapsLock-off toggle, and its own hook
    // echo lands after the text echoes that brought us here. Reading the OS
    // directly returned the pre-fix `true` and mapped every raced key to a
    // CAPITAL LATIN letter — so typing through a CapsLock correction re-injected
    // exactly the gibberish the correction had just removed.
    const caps = this._effectiveCaps();
    let strayText = '';
    for (const s of g.strays) {
      const ch = (s.keycode === keymap.UiohookKey.Space)
        ? ' '
        : keymap.keyToChar(s.keycode, g.targetLayout, s.shiftKey, caps);
      // Backspace/nav/Enter/… changed the screen in a way we can't model —
      // drop the run rather than inject over an unknown state.
      if (ch == null) { this.resetRun(); return; }
      strayText += ch;
    }
    const preText = g.preText.slice(0, g.strays.length) + g.typed;
    const typed = g.typed + strayText;
    // Evaluate once this repair has echoed back, but ONLY if the raced keys
    // left the run sitting on a word boundary — that is the exact state
    // evaluate() is built for. Mid-word (…"abc d") the last token is still
    // being typed, and converting it would mangle a half-written word.
    this._armInjectGuard({
      preText,
      typed,
      targetLayout: g.targetLayout,
      trackFix: g.trackFix,
      evalAfter: g.evalAfter || /\s$/.test(strayText),
      strayEnd: true
    });
    const injected = this.native.replaceText(preText.length, typed);
    if (injected === false) {
      this._disarmInjectGuard();
      this.resetRun();
      return;
    }
    this.buffer += strayText;
    this._trimBuffer();
    if (g.trackFix && this.lastFix) this.lastFix.typedAfter += strayText;
  }

  _applyFix(fix) {
    const { runStart, runOriginal, runCore, runTrail, runConverted, decision, word, capsOn } = fix;
    const targetLang = decision.direction === 'en2he' ? 'he' : 'en';
    const prevLayout = this._effectiveLayout();

    this._armInjectGuard({
      preText: runOriginal,
      typed: runConverted + runTrail,
      targetLayout: targetLang,
      trackFix: true
    });

    // 1. Replace the wrong run in ONE atomic SendInput batch (erase + retype).
    //    A single batch can't be interleaved with real user input, so a key
    //    the user presses mid-correction lands cleanly after the whole
    //    replacement instead of in the middle of it. Unicode injection is
    //    layout-independent, so ordering vs. the layout switch is irrelevant.
    const injected = this.native.replaceText(runOriginal.length, runConverted + runTrail);
    if (injected === false) {
      // SendInput was blocked (elevated window, secure desktop, UIPI):
      // NOTHING reached the screen, so record nothing, notify nothing, and
      // drop the guard immediately so no real keystroke gets eaten as an
      // "echo" of a batch that never happened.
      this._disarmInjectGuard();
      this.resetRun();
      return;
    }

    // 2. CapsLock-first policy (per spec): a caps slip is fixed by turning
    //    CapsLock off, and only then do we check whether the layout is wrong.
    //    Both changes are asynchronous and both are read back through APIs that
    //    lag them, so each one we successfully request is also modeled until
    //    the OS catches up — otherwise the next few keystrokes are interpreted
    //    under the pre-fix state (see PENDING_STATE_MS).
    let capsFixed = false;
    if (capsOn) {
      capsFixed = this.native.toggleCapsLock() !== false;
      if (capsFixed) this._expectCaps(false);
    }
    let layoutSwitched = false;
    if (prevLayout !== targetLang) {
      layoutSwitched = this.native.setForegroundLayout(targetLang);
      if (layoutSwitched) this._expectLayout(targetLang);
    }

    this.buffer = this.buffer.slice(0, runStart) + runConverted + runTrail;
    this.lastFix = {
      time: Date.now(),
      windowId: this.windowId,
      runStart,
      original: runOriginal,
      converted: runConverted + runTrail,
      typedAfter: '',
      triggerWord: word,
      capsFixed,
      layoutSwitched,
      prevLayout,
      targetLang,
      direction: decision.direction
    };

    const wordCount = runConverted.trim() ? runConverted.trim().split(/\s+/).length : 0;
    this.emit('corrected', {
      original: runCore,
      converted: runConverted,
      direction: decision.direction,
      capsFixed,
      layoutSwitched,
      targetLang,
      wordCount
    });
  }

  // "החזר טקסט מקורי ועצור" — restore the exact original keystrokes, put
  // CapsLock and the layout back the way they were, and register the rejection
  // (cooldown + per-word suppression, keyed by hash — see hashWord above).
  revertLastFix() {
    const fix = this.lastFix;
    if (!fix) return false;
    if (fix.windowId !== this.native.getForegroundWindowId()) { this._endFixTracking(); return false; }

    const eraseLen = fix.converted.length + fix.typedAfter.length;
    this._armInjectGuard({
      preText: fix.converted + fix.typedAfter,
      typed: fix.original + fix.typedAfter,
      targetLayout: (fix.prevLayout === 'he' || fix.prevLayout === 'en') ? fix.prevLayout : null,
      trackFix: false
    });
    // Same atomic erase+retype as _applyFix, so a keystroke during the revert
    // can't land in the middle of it.
    const injected = this.native.replaceText(eraseLen, fix.original + fix.typedAfter);
    if (injected === false) {
      // Injection blocked — the corrected text is still on screen. Keep the
      // fix tracked (a later Escape/click can retry) and swallow no echoes.
      this._disarmInjectGuard();
      return false;
    }

    if (fix.capsFixed && this.native.toggleCapsLock() !== false) this._expectCaps(true);
    if (fix.layoutSwitched && (fix.prevLayout === 'he' || fix.prevLayout === 'en')) {
      if (this.native.setForegroundLayout(fix.prevLayout)) this._expectLayout(fix.prevLayout);
    }

    this.buffer = this.buffer.slice(0, fix.runStart) + fix.original + fix.typedAfter;
    this._registerRejection(fix.triggerWord || fix.original);
    this.lastFix = null;
    // The learning layer journals the direction of every rejection.
    this.emit('reverted', { direction: fix.direction });
    return true;
  }

  // ---------------------------------------------------------------------------
  // REJECTION BOOKKEEPING (cooldown, hard-off, per-word suppression keyed by
  // a one-way hash — never the literal word; see hashWord above)
  // ---------------------------------------------------------------------------
  _registerRejection(word) {
    if (!word) return;
    const now = Date.now();
    this.cooldownUntil = now + REJECT_COOLDOWN_MS;
    this.sessionRejections += 1;
    if (this.sessionRejections >= 3) {
      this.hardOff = { windowId: this.windowId, until: now + HARD_OFF_MS };
    }
    const key = hashWord(word);
    const st = this.wordState[key] || { count: 0, last: 0 };
    st.count += 1;
    st.last = now;
    this.wordState[key] = st;
    this._pruneWordState();
    this.settings.set('acWordState', this.wordState);
  }

  // Bound the persisted rejection map. Entries that are BELOW the permanent
  // threshold (count < 3) and older than the suppression window already have
  // no effect on _isSuppressed(), so dropping them changes no behavior. A hard
  // cap on top of that guards against the pathological case of thousands of
  // distinct permanently-suppressed words. Returns true if anything changed.
  // The size guard keeps this a no-op on every normal-sized map (no cost in
  // the common case).
  _pruneWordState() {
    const keys = Object.keys(this.wordState);
    if (keys.length < 500) return false;
    const now = Date.now();
    let changed = false;
    for (const k of keys) {
      const st = this.wordState[k];
      if (!st || (st.count < 3 && (now - (st.last || 0)) >= WORD_SUPPRESS_MS)) {
        delete this.wordState[k];
        changed = true;
      }
    }
    const MAX = 5000;
    const left = Object.keys(this.wordState);
    if (left.length > MAX) {
      left.sort((a, b) => (this.wordState[a].last || 0) - (this.wordState[b].last || 0));
      for (let i = 0; i < left.length - MAX; i++) { delete this.wordState[left[i]]; changed = true; }
    }
    return changed;
  }

  _isSuppressed(word) {
    const st = this.wordState[hashWord(word)];
    if (!st) return false;
    if (st.count >= 3) return true;
    return (Date.now() - st.last < WORD_SUPPRESS_MS);
  }
}

module.exports = { AutocorrectEngine, computeRunStart, refineRunStart };
