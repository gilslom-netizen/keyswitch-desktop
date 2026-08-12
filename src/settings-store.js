// settings-store.js - KeySwitch Desktop
// =============================================================================
// JSON settings persisted to %APPDATA%\KeySwitch\settings.json.
// The keys intentionally match the browser extension's chrome.storage.local
// keys (autocorrectEnabled, showAutoToast, showManualToast, primaryLang,
// totalCorrectedWords, ...) so behavior and docs stay in sync between the two
// projects. The NSIS installer pre-seeds this same file with the choices the
// user made on the installer's settings page (or with settings embedded in
// the download link's KSCFG token).
// =============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const DEFAULTS = {
  autocorrectEnabled: true,
  // Auto-correction feedback default is SOUND, not the toast: the notification
  // sound now starts within milliseconds (native winmm playback), it is less
  // intrusive than a popup while typing, and a correction can still be undone
  // instantly with Escape. The toast remains available in settings.
  // toast on -> toast shown (sound ignored); toast off + sound on -> sound
  // only; toast off + sound off -> fully silent. Existing installations keep
  // whatever they have persisted in settings.json — this only affects fresh
  // installs.
  showAutoToast: false,
  // Manual-shortcut toast is OFF by default: pressing the shortcut is an
  // explicit, deliberate action, so a confirmation popup every time is noise.
  showManualToast: false,
  // A short chime after a manual conversion IS on by default: it's unobtrusive
  // audible confirmation that the shortcut worked, useful precisely because the
  // manual toast is off.
  manualSound: true,
  autoSound: true,
  primaryLang: 'he',
  manualShortcut: 'Alt+Shift+J',
  launchAtLogin: true,
  welcomeShown: false, // one-time first-run welcome screen
  totalCorrectedWords: 0,
  totalAutoCorrectedWords: 0,
  totalManualCorrectedWords: 0,
  acWordState: {},
  // Local learning (src/learning). ON by default and deliberately so: nothing
  // it produces ever leaves this machine — there is no upload path in the code
  // — and what it produces is a dictionary of the user's own words that makes
  // corrections work where they previously didn't. It can be turned off, and
  // everything it stored can be erased, from the settings window.
  learnLocally: true,
  // Words offered in the "help us get it right" card and waved away. Kept so
  // the same word is never suggested twice.
  learnDeclined: [],
  // Per-application counters (see src/learning/app-profiles.js). Process names
  // and three integers — no text the user typed.
  appProfiles: {}
};

class SettingsStore extends EventEmitter {
  constructor(dir) {
    super();
    this.file = path.join(dir, 'settings.json');
    this.data = { ...DEFAULTS };
    this._saveTimer = null;
    this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = { ...DEFAULTS, ...parsed };
    } catch (e) {
      this.data = { ...DEFAULTS };
    }
  }

  get(key) {
    return this.data[key];
  }

  all() {
    return { ...this.data };
  }

  set(key, value) {
    if (this.data[key] === value && typeof value !== 'object') return;
    this.data[key] = value;
    this._scheduleSave();
    this.emit('change', key, value);
  }

  increment(key, by = 1) {
    this.set(key, (Number(this.data[key]) || 0) + by);
  }

  _scheduleSave() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.save(), 250);
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (e) {
      console.error('[KeySwitch] failed to save settings:', e);
    }
  }
}

module.exports = { SettingsStore, DEFAULTS };
