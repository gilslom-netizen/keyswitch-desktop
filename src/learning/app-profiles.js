// app-profiles.js - KeySwitch Desktop
// =============================================================================
// Per-application tuning. The engine already builds "confidence" per window
// handle, but a window handle dies with the window — so everything it learned
// about your terminal is gone the next time you open one.
//
// Keying the same idea on the PROCESS NAME makes it stick: an app where the
// user keeps rejecting corrections (a terminal, an IDE, a game chat) goes
// quiet on its own and stays quiet, while an app where corrections are always
// accepted stays fully live. No text is involved — only a process name and
// three counters.
//
// The process name comes from Win32 and can fail (or be unavailable off
// Windows), in which case every method here is inert and the engine simply
// behaves as it does today.
// =============================================================================
'use strict';

// Go quiet only on a clear, one-sided pattern: several rejections and
// essentially nothing accepted. A user who takes some corrections and refuses
// others in the same app wants it on.
const QUIET_MIN_REJECTS = 4;
const QUIET_MAX_ACCEPT_RATIO = 0.2;
const MAX_APPS = 100;

class AppProfiles {
  constructor({ settings }) {
    this.settings = settings;
    this.data = settings.get('appProfiles') || {};
  }

  _key(processName) {
    if (!processName || typeof processName !== 'string') return null;
    return processName.toLowerCase();
  }

  note(processName, kind) {
    const key = this._key(processName);
    if (!key) return;
    const p = this.data[key] || { corrected: 0, rejected: 0, missed: 0 };
    if (kind === 'corrected') p.corrected += 1;
    else if (kind === 'rejected') p.rejected += 1;
    else if (kind === 'missed') p.missed += 1;
    else return;
    this.data[key] = p;
    this._prune();
    this.settings.set('appProfiles', this.data);
  }

  // 'quiet'  — the user keeps rejecting here; hold back.
  // 'normal' — everything else.
  stance(processName) {
    const key = this._key(processName);
    if (!key) return 'normal';
    const p = this.data[key];
    if (!p) return 'normal';
    if (p.rejected < QUIET_MIN_REJECTS) return 'normal';
    const total = p.corrected + p.rejected;
    if (total > 0 && p.corrected / total > QUIET_MAX_ACCEPT_RATIO) return 'normal';
    return 'quiet';
  }

  list() {
    return Object.entries(this.data)
      .map(([app, p]) => ({ app, ...p, stance: this.stance(app) }))
      .sort((a, b) => (b.corrected + b.rejected + b.missed) - (a.corrected + a.rejected + a.missed));
  }

  reset(processName) {
    const key = this._key(processName);
    if (key) delete this.data[key];
    else this.data = {};
    this.settings.set('appProfiles', this.data);
  }

  // Keep the persisted map bounded — the same concern as the engine's
  // rejection map: a long-lived tray session must not grow settings.json
  // without limit.
  _prune() {
    const keys = Object.keys(this.data);
    if (keys.length <= MAX_APPS) return;
    const weight = (k) => {
      const p = this.data[k];
      return p.corrected + p.rejected + p.missed;
    };
    keys.sort((a, b) => weight(a) - weight(b));
    for (let i = 0; i < keys.length - MAX_APPS; i++) delete this.data[keys[i]];
  }
}

module.exports = { AppProfiles, QUIET_MIN_REJECTS };
