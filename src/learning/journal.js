// journal.js - KeySwitch Desktop
// =============================================================================
// The local learning journal: an append-only record of what the engine got
// right and wrong, kept ONLY on this machine.
//
// Two deliberate choices:
//
// * Encrypted at rest, always. settings.json is plaintext, which is fine
//   because it only ever holds one-way hashes. This file holds real words the
//   user typed, so it goes through Electron's safeStorage (DPAPI on Windows,
//   keyed to the Windows account). If encryption is unavailable the journal
//   DISABLES ITSELF rather than falling back to plaintext — there is no
//   version of "write the user's words to disk in the clear" that is worth a
//   feature.
//
// * A file, not a database. The volume here is thousands of rows, and the app
//   already carries two native dependencies (koffi, uiohook-napi); adding a
//   third for this would cost more in build fragility than it buys. One
//   base64 line per entry appends without rewriting, which is exactly the
//   access pattern.
// =============================================================================
'use strict';

const fs = require('fs');
const path = require('path');

const SCHEMA = 1;
const DEFAULT_MAX = 5000;
const DEFAULT_TTL_DAYS = 90;

class Journal {
  // `secure` is Electron's safeStorage (or anything with the same three
  // methods) — injected rather than required, so the engine's tests can run
  // this code without Electron.
  constructor({ dir, secure, file = 'learning.jsonl', maxEntries = DEFAULT_MAX, ttlDays = DEFAULT_TTL_DAYS }) {
    this.file = path.join(dir, file);
    this.secure = secure;
    this.maxEntries = maxEntries;
    this.ttlMs = ttlDays * 24 * 60 * 60 * 1000;
    this._cache = null;
  }

  get available() {
    try {
      return !!(this.secure && this.secure.isEncryptionAvailable && this.secure.isEncryptionAvailable());
    } catch (e) {
      return false;
    }
  }

  append(entry) {
    if (!this.available) return false;
    const row = { v: SCHEMA, t: Date.now(), ...entry };
    let line;
    try {
      line = this.secure.encryptString(JSON.stringify(row)).toString('base64');
    } catch (e) {
      return false;
    }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, line + '\n', 'utf8');
    } catch (e) {
      console.error('[KeySwitch] journal append failed:', e && e.message);
      return false;
    }
    if (this._cache) this._cache.push(row);
    // Compacting on a plain counter rather than on every append keeps the
    // common path a single appendFileSync.
    if (this._cache && this._cache.length > this.maxEntries) this.compact();
    return true;
  }

  entries() {
    if (this._cache) return this._cache;
    this._cache = this._read();
    // _read() hides expired and excess rows, but they stayed in the file: the
    // only rewrite was compact(), reached only past maxEntries, so a 90-day
    // promise held on screen while months-old words sat on disk. Rewrite now.
    // Not when a line failed to decrypt — that can be a passing DPAPI fault,
    // and rewriting from what we could read would destroy the rest.
    if (this._dropped && !this._unreadable) this.compact();
    return this._cache;
  }

  _read() {
    if (!this.available) return [];
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      return [];
    }
    const cutoff = Date.now() - this.ttlMs;
    const out = [];
    this._dropped = 0;
    this._unreadable = 0;
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let row;
      try {
        row = JSON.parse(this.secure.decryptString(Buffer.from(line, 'base64')));
      } catch (e) {
        this._unreadable++;
        continue; // a line we can't read (different machine/account) is skipped
      }
      if (!row || row.v !== SCHEMA) { this._unreadable++; continue; }
      if (row.t < cutoff) { this._dropped++; continue; }
      out.push(row);
    }
    if (out.length > this.maxEntries) this._dropped += out.length - this.maxEntries;
    return out.slice(-this.maxEntries);
  }

  // Rewrite the file from the in-memory view, dropping expired and excess
  // rows. Written to a temp file and renamed so a crash can't truncate the
  // journal to nothing.
  compact() {
    if (!this.available) return;
    // Compact whatever the in-memory view currently holds — NOT a fresh read
    // of the file. purgeSince() works by narrowing that view and calling us,
    // so re-reading here would resurrect the very rows it just dropped and
    // leave a "forget" button that silently forgets nothing.
    const cutoff = Date.now() - this.ttlMs;
    const rows = this.entries().filter((r) => r.t >= cutoff).slice(-this.maxEntries);
    this._cache = rows;
    const tmp = this.file + '.tmp';
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const body = rows
        .map((r) => this.secure.encryptString(JSON.stringify(r)).toString('base64'))
        .join('\n');
      fs.writeFileSync(tmp, body ? body + '\n' : '', 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error('[KeySwitch] journal compact failed:', e && e.message);
      try { fs.unlinkSync(tmp); } catch (e2) {}
    }
  }

  // "Forget everything." Must actually remove the file, not just empty the
  // cache — a purge button that leaves the data on disk is worse than no
  // button, because the user now believes it is gone.
  purge() {
    this._cache = [];
    try { fs.unlinkSync(this.file); } catch (e) {}
  }

  // "Forget the last hour" — the panic button for someone who just typed
  // something they'd rather the app had not seen.
  purgeSince(sinceMs) {
    const rows = this.entries().filter((r) => r.t < sinceMs);
    this._cache = rows;
    this.compact();
  }

  stats() {
    const rows = this.entries();
    const byReason = {};
    for (const r of rows) {
      if (r.kind !== 'miss') continue;
      byReason[r.reason] = (byReason[r.reason] || 0) + 1;
    }
    return { total: rows.length, byReason };
  }
}

module.exports = { Journal, SCHEMA };
