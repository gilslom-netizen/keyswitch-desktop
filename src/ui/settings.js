// settings.js - KeySwitch Desktop settings window
// Mirrors the extension's popup.js behavior, backed by IPC instead of
// chrome.storage.
'use strict';

document.addEventListener('DOMContentLoaded', async () => {
  const ks = window.keyswitch;

  const pasteArea = document.getElementById('pasteArea');
  const resultEl = document.getElementById('resultBox');
  const copyBtn = document.getElementById('copyBtn');
  const settingsBtn = document.getElementById('settingsBtn');
  const settingsView = document.getElementById('settingsView');
  const mainView = document.getElementById('mainView');
  const autocorrectToggle = document.getElementById('autocorrectToggle');
  const autoNotifySelect = document.getElementById('autoNotifySelect');
  const showManualToastToggle = document.getElementById('showManualToastToggle');
  const manualSoundToggle = document.getElementById('manualSoundToggle');
  const primaryLangSelect = document.getElementById('primaryLangSelect');
  const launchAtLoginToggle = document.getElementById('launchAtLoginToggle');
  const shortcutCapture = document.getElementById('shortcutCapture');
  const shortcutHint = document.getElementById('shortcutHint');
  const backBtn = document.getElementById('backBtn');
  const donateLink = document.getElementById('donateLink');
  const learnLocallyToggle = document.getElementById('learnLocallyToggle');
  const learnPanel = document.getElementById('learnPanel');
  const learnList = document.getElementById('learnList');
  const learnSuggestion = document.getElementById('learnSuggestion');
  const forgetAllBtn = document.getElementById('forgetAllBtn');
  const forgetHourBtn = document.getElementById('forgetHourBtn');

  // -------------------------------------------------------------------------
  // "My dictionary" — words KeySwitch learned from this user, and the words it
  // suspects it missed. Everything shown here lives only on this machine, and
  // every row can be removed. Visibility is the point: a feature that watches
  // typing has to show its work, or it is indistinguishable from one that
  // hides it.
  // -------------------------------------------------------------------------
  async function refreshLearning() {
    if (!learnPanel || !ks.learningOverview) return;
    let info;
    try { info = await ks.learningOverview(); } catch (e) { return; }
    learnPanel.style.display = info.enabled ? '' : 'none';
    if (!info.enabled) return;

    // One suggestion at a time — a wall of questions is a chore, one is a
    // pleasant micro-interaction.
    learnSuggestion.textContent = '';
    const s = (info.suggestions || [])[0];
    if (s) {
      const card = document.createElement('div');
      card.className = 'learn-card';
      const q = document.createElement('div');
      q.className = 'q';
      q.append('שמתי לב שתיקנתם בעצמכם את ');
      const w = document.createElement('span');
      w.className = 'w';
      w.dir = 'auto';
      w.textContent = s.word;
      q.append(w, ' — להוסיף אותה למילון?');
      const btns = document.createElement('div');
      btns.className = 'learn-btns';
      const yes = document.createElement('button');
      yes.textContent = 'כן, תלמד';
      yes.addEventListener('click', async () => {
        await ks.learningAccept(s.word);
        refreshLearning();
      });
      const no = document.createElement('button');
      no.className = 'no';
      no.textContent = 'לא, תודה';
      no.addEventListener('click', () => {
        ks.learningDecline(s.word);
        refreshLearning();
      });
      btns.append(yes, no);
      card.append(q, btns);
      learnSuggestion.append(card);
    }

    learnList.textContent = '';
    const learned = info.learned || [];
    if (!learned.length) {
      const empty = document.createElement('div');
      empty.className = 'learn-empty';
      empty.textContent = 'עדיין לא נלמדו מילים. תקנו מילה בעצמכם פעמיים ו-KeySwitch יציע ללמוד אותה.';
      learnList.append(empty);
      return;
    }
    for (const item of learned) {
      const row = document.createElement('div');
      row.className = 'learn-item';
      const left = document.createElement('div');
      const word = document.createElement('span');
      word.dir = 'auto';
      word.textContent = item.word;
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = item.active ? 'פעילה' : 'ממתינה לאישור נוסף';
      left.append(word, meta);
      const del = document.createElement('button');
      del.textContent = '🗑';
      del.title = 'הסר מהמילון';
      del.addEventListener('click', () => {
        ks.learningForgetWord(item.word);
        refreshLearning();
      });
      row.append(left, del);
      learnList.append(row);
    }
  }

  if (learnLocallyToggle) {
    learnLocallyToggle.addEventListener('change', () => {
      ks.setSetting('learnLocally', learnLocallyToggle.checked);
      refreshLearning();
    });
  }
  if (forgetAllBtn) {
    forgetAllBtn.addEventListener('click', () => {
      ks.learningForgetAll();
      refreshLearning();
    });
  }
  if (forgetHourBtn) {
    forgetHourBtn.addEventListener('click', () => {
      ks.learningForgetHour();
      refreshLearning();
    });
  }

  async function doConvert(text) {
    if (!text) {
      resultEl.textContent = '';
      if (pasteArea) pasteArea.removeAttribute('dir');
      return;
    }
    const converted = await ks.convertText(text);
    resultEl.textContent = converted;
    const isHeb = /[א-ת]/.test(converted);
    resultEl.dir = isHeb ? 'rtl' : 'ltr';
    if (pasteArea) pasteArea.dir = isHeb ? 'rtl' : 'ltr';
  }
  // Auto-convert on paste
  if (pasteArea) {
    pasteArea.addEventListener('paste', () => {
      setTimeout(() => doConvert(pasteArea.value), 0);
    });
    // Also convert on Enter key press
    pasteArea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        doConvert(pasteArea.value);
      }
    });
    // Clear result when textarea is cleared
    pasteArea.addEventListener('input', () => {
      doConvert(pasteArea.value);
    });
  }

  copyBtn.addEventListener('click', async () => {
    const text = resultEl.textContent;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      const oldIcon = copyBtn.textContent; copyBtn.textContent = '✅';
      setTimeout(() => { copyBtn.textContent = oldIcon; }, 1500);
    } catch (err) {}
  });

  function showSettings(show) {
    settingsView.style.display = show ? 'block' : 'none';
    mainView.style.display = show ? 'none' : 'block';
  }
  settingsBtn.addEventListener('click', () => {
    const show = settingsView.style.display === 'none';
    showSettings(show);
    if (show) refreshLearning();
  });
  backBtn.addEventListener('click', () => showSettings(false));

  donateLink.addEventListener('click', (e) => {
    // Open in the system browser, not inside the app window.
    e.preventDefault();
    ks.openExternal(donateLink.href);
  });

  // --- Load settings -------------------------------------------------------
  // Map the two underlying booleans (showAutoToast / autoSound) to the single
  // 3-way "auto notification" dropdown and back.
  const notifyModeFromSettings = (st) =>
    (st.showAutoToast !== false) ? 'toast' : (st.autoSound ? 'sound' : 'silent');

  const s = await ks.getSettings();
  autocorrectToggle.checked = s.autocorrectEnabled !== false;
  autoNotifySelect.value = notifyModeFromSettings(s);
  showManualToastToggle.checked = s.showManualToast !== false;
  manualSoundToggle.checked = s.manualSound !== false;
  primaryLangSelect.value = s.primaryLang || 'he';
  launchAtLoginToggle.checked = s.launchAtLogin !== false;
  if (learnLocallyToggle) learnLocallyToggle.checked = s.learnLocally !== false;
  shortcutCapture.textContent = s.manualShortcut || 'Alt+Shift+J';
  shortcutHint.textContent = s.manualShortcut || 'Alt+Shift+J';
  document.getElementById('versionLabel').textContent = 'גרסה ' + (s.appVersion || '');
  if (!s.platformSupported) document.getElementById('unsupportedBox').style.display = 'block';
  refreshLearning();

  autocorrectToggle.addEventListener('change', () => ks.setSetting('autocorrectEnabled', autocorrectToggle.checked));
  autoNotifySelect.addEventListener('change', () => {
    const mode = autoNotifySelect.value;
    ks.setSetting('showAutoToast', mode === 'toast');
    ks.setSetting('autoSound', mode === 'sound');
  });
  showManualToastToggle.addEventListener('change', () => ks.setSetting('showManualToast', showManualToastToggle.checked));
  manualSoundToggle.addEventListener('change', () => ks.setSetting('manualSound', manualSoundToggle.checked));
  primaryLangSelect.addEventListener('change', () => ks.setSetting('primaryLang', primaryLangSelect.value));
  launchAtLoginToggle.addEventListener('change', () => ks.setSetting('launchAtLogin', launchAtLoginToggle.checked));

  // --- Shortcut recorder ----------------------------------------------------
  let recording = false;
  shortcutCapture.addEventListener('click', () => {
    recording = true;
    shortcutCapture.classList.add('recording');
    shortcutCapture.textContent = 'הקישו צירוף...';
    shortcutCapture.focus();
  });
  shortcutCapture.addEventListener('blur', () => {
    if (!recording) return;
    recording = false;
    shortcutCapture.classList.remove('recording');
    ks.getSettings().then((cur) => { shortcutCapture.textContent = cur.manualShortcut || 'Alt+Shift+J'; });
  });
  shortcutCapture.addEventListener('keydown', (e) => {
    if (!recording) return;
    e.preventDefault();
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Super');
    let key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
    // e.key is layout-dependent: recording while the HEBREW layout is active
    // yields 'ח' for the J key — not a valid Electron accelerator, so the
    // shortcut silently failed to register. Use the PHYSICAL key (e.code)
    // for letters and digits so recording works on any active layout.
    if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
    else if (/^Digit[0-9]$/.test(e.code)) key = e.code.slice(5);
    if (key === ' ') key = 'Space';
    parts.push(key);
    if (parts.length < 2) return; // require at least one modifier
    const accel = parts.join('+');
    recording = false;
    shortcutCapture.classList.remove('recording');
    shortcutCapture.textContent = accel;
    shortcutHint.textContent = accel;
    ks.setSetting('manualShortcut', accel);
  });

  // --- Stats ----------------------------------------------------------------
  const statsBox = document.getElementById('statsBox');
  function renderStats(stats) {
    if (stats.total > 0) {
      document.getElementById('totalSaved').textContent = stats.total.toLocaleString();
      document.getElementById('autoStats').textContent = stats.auto.toLocaleString();
      document.getElementById('manualStats').textContent = stats.manual.toLocaleString();
      statsBox.style.display = 'block';
    } else {
      statsBox.style.display = 'none';
    }
  }
  renderStats(await ks.getStats());
  ks.onStatsChanged(renderStats);

  ks.onSettingsChanged(({ key, value }) => {
    if (key === 'autocorrectEnabled') autocorrectToggle.checked = value !== false;
    // showAutoToast / autoSound both feed the single auto-notification dropdown;
    // re-read the full settings to resolve the resulting mode when either changes.
    if (key === 'showAutoToast' || key === 'autoSound') {
      ks.getSettings().then((cur) => { autoNotifySelect.value = notifyModeFromSettings(cur); });
    }
    if (key === 'showManualToast') showManualToastToggle.checked = value !== false;
    if (key === 'manualSound') manualSoundToggle.checked = value !== false;
    if (key === 'primaryLang') primaryLangSelect.value = value || 'he';
    if (key === 'launchAtLogin') launchAtLoginToggle.checked = value !== false;
    if (key === 'manualShortcut') { shortcutCapture.textContent = value; shortcutHint.textContent = value; }
  });

  if (pasteArea) pasteArea.focus();
});
