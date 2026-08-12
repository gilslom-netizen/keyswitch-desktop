// win.js - KeySwitch Desktop
// =============================================================================
// Thin Win32 layer (via koffi FFI). Everything the engine needs from the OS:
//   * which window is focused and which keyboard layout it uses
//   * switching that layout (WM_INPUTLANGCHANGEREQUEST) — the desktop app's
//     replacement for the extension's per-character live remapping
//   * CapsLock state + toggling it off when a caps slip is detected
//   * synthesizing keystrokes (SendInput): backspaces to erase the wrong text,
//     KEYEVENTF_UNICODE to retype the corrected text layout-independently,
//     and Ctrl+C / Ctrl+V for the manual-conversion shortcut
//
// On non-Windows platforms (development / CI) every call becomes a no-op and
// `isSupported` is false, so the pure-JS engine and UI still run.
// =============================================================================
'use strict';

const IS_WIN = process.platform === 'win32';

const VK = {
  BACK: 0x08, SHIFT: 0x10, CONTROL: 0x11, MENU: 0x12, CAPITAL: 0x14,
  RETURN: 0x0D, C: 0x43, V: 0x56
};
const KEYEVENTF = { KEYUP: 0x0002, UNICODE: 0x0004 };
const WM_INPUTLANGCHANGEREQUEST = 0x0050;
const KLF_ACTIVATE = 0x00000001;
const LAYOUT_KLID = { he: '0000040D', en: '00000409' };

function makeStub() {
  return {
    isSupported: false,
    getForegroundWindowId: () => '0',
    getForegroundLayout: () => 'en',
    setForegroundLayout: () => false,
    getForegroundWindowTitle: () => null,
    getForegroundProcessName: () => null,
    isCapsLockOn: () => false,
    toggleCapsLock: () => {},
    sendUnicodeText: () => {},
    sendBackspaces: () => {},
    replaceText: () => {},
    sendCtrlCombo: () => {},
    beep: () => {},
    playWav: () => false,
    VK
  };
}

function makeWin() {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const winmm = koffi.load('winmm.dll');

  const KEYBDINPUT = koffi.struct('KS_KEYBDINPUT', {
    wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32',
    time: 'uint32', dwExtraInfo: 'uint64'
  });
  const MOUSEINPUT = koffi.struct('KS_MOUSEINPUT', {
    dx: 'int32', dy: 'int32', mouseData: 'uint32', dwFlags: 'uint32',
    time: 'uint32', dwExtraInfo: 'uint64'
  });
  const INPUT_UNION = koffi.union('KS_INPUT_UNION', { mi: MOUSEINPUT, ki: KEYBDINPUT });
  const INPUT = koffi.struct('KS_INPUT', { type: 'uint32', u: INPUT_UNION });

  const GetForegroundWindow = user32.func('void* __stdcall GetForegroundWindow()');
  const GetWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(void*, void*)');
  const GetKeyboardLayout = user32.func('void* __stdcall GetKeyboardLayout(uint32)');
  const GetKeyState = user32.func('int16 __stdcall GetKeyState(int32)');
  const LoadKeyboardLayoutW = user32.func('void* __stdcall LoadKeyboardLayoutW(str16, uint32)');
  const PostMessageW = user32.func('bool __stdcall PostMessageW(void*, uint32, uint64, void*)');
  const SendInput = user32.func('uint32 __stdcall SendInput(uint32, KS_INPUT*, int32)');
  const MessageBeep = user32.func('bool __stdcall MessageBeep(uint32)');
  const PlaySoundW = winmm.func('bool __stdcall PlaySoundW(void*, void*, uint32)');

  // Foreground-window context, used ONLY by the learning layer to decide
  // whether a window is one we refuse to learn from (a password manager, a
  // credential prompt). Declared in its own guarded block: everything above is
  // load-bearing, and makeWin() throwing would drop the whole app to the
  // no-op stub — so a koffi signature this build dislikes must disable these
  // two lookups alone, not correction itself.
  let GetWindowTextW = null;
  let GetWindowThreadProcessIdOut = null;
  let OpenProcess = null;
  let QueryFullProcessImageNameW = null;
  let CloseHandle = null;
  try {
    const kernel32 = koffi.load('kernel32.dll');
    GetWindowTextW = user32.func('int32 __stdcall GetWindowTextW(void*, _Out_ void*, int32)');
    GetWindowThreadProcessIdOut = user32.func('uint32 __stdcall GetWindowThreadProcessId(void*, _Out_ uint32*)');
    OpenProcess = kernel32.func('void* __stdcall OpenProcess(uint32, bool, uint32)');
    QueryFullProcessImageNameW = kernel32.func('bool __stdcall QueryFullProcessImageNameW(void*, uint32, _Out_ void*, _Inout_ uint32*)');
    CloseHandle = kernel32.func('bool __stdcall CloseHandle(void*)');
  } catch (e) {
    GetWindowTextW = null;
    console.error('[KeySwitch] window-context lookups unavailable:', e && e.message);
  }
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

  const SND = { ASYNC: 0x0001, NODEFAULT: 0x0002, MEMORY: 0x0004 };
  // The WAV buffer currently handed to PlaySoundW. SND_ASYNC means winmm keeps
  // reading the memory image after the call returns, so the buffer must stay
  // referenced or the GC could free it mid-playback.
  let playingWav = null;

  const INPUT_KEYBOARD = 1;
  const INPUT_SIZE = koffi.sizeof(INPUT);

  // The REAL input-locale handles seen on the user's own windows, remembered
  // per language the first time each is observed.
  //
  // LAYOUT_KLID below is a guess — "00000409" is US English specifically. On a
  // machine whose English is UK/IL/…, LoadKeyboardLayoutW would force the US
  // layout into the system's loaded list (KLF_ACTIVATE activates it system-wide
  // since Windows 8) and then ask the window to switch to a layout the user
  // never installed: a visible side effect, and a switch that may simply not
  // stick. But we already read the active HKL on every keystroke, so the
  // genuine handle for each language walks past us constantly — recording it is
  // free and makes the common case exact. LoadKeyboardLayoutW stays as the
  // fallback for a language we have not seen yet.
  const observedHkl = { he: null, en: null };

  function keyInput(wVk, wScan, dwFlags) {
    return { type: INPUT_KEYBOARD, u: { ki: { wVk, wScan, dwFlags, time: 0, dwExtraInfo: 0 } } };
  }

  function send(inputs) {
    if (!inputs.length) return 0;
    return SendInput(inputs.length, inputs, INPUT_SIZE);
  }

  function hwndId(hwnd) {
    try { return String(koffi.address(hwnd)); } catch (e) { return '0'; }
  }

  return {
    isSupported: true,
    VK,

    getForegroundWindowId() {
      return hwndId(GetForegroundWindow());
    },

    // 'he' | 'en' | 'other' for the layout active in the focused window.
    getForegroundLayout() {
      const hwnd = GetForegroundWindow();
      const tid = GetWindowThreadProcessId(hwnd, null);
      const hkl = GetKeyboardLayout(tid);
      const langId = Number(BigInt(koffi.address(hkl)) & 0xFFFFn);
      let lang = 'other';
      if (langId === 0x040D) lang = 'he';
      else if ((langId & 0xFF) === 0x09) lang = 'en'; // any English variant
      // Remember the handle the user's own system actually uses for this
      // language, so switching TO it later needs no guesswork (see observedHkl).
      if (lang !== 'other' && !observedHkl[lang]) observedHkl[lang] = hkl;
      return lang;
    },

    // Ask the focused window to switch its input language. Returns true if the
    // request was posted (the switch itself is asynchronous).
    setForegroundLayout(lang) {
      let hkl = observedHkl[lang];
      if (!hkl) {
        const klid = LAYOUT_KLID[lang];
        if (!klid) return false;
        hkl = LoadKeyboardLayoutW(klid, KLF_ACTIVATE);
      }
      if (!hkl) return false;
      const hwnd = GetForegroundWindow();
      return !!PostMessageW(hwnd, WM_INPUTLANGCHANGEREQUEST, 0, hkl);
    },

    isCapsLockOn() {
      return (GetKeyState(VK.CAPITAL) & 1) === 1;
    },

    // Title of the focused window, or null if it can't be read. Used only to
    // recognize credential prompts — never stored, never logged.
    getForegroundWindowTitle() {
      if (!GetWindowTextW) return null;
      try {
        const buf = Buffer.alloc(512);
        const n = GetWindowTextW(GetForegroundWindow(), buf, 255);
        if (!n || n < 0) return null;
        return buf.toString('utf16le', 0, Math.min(n * 2, buf.length));
      } catch (e) {
        return null;
      }
    },

    // Executable name of the focused window's process ("chrome.exe"), or null.
    // PROCESS_QUERY_LIMITED_INFORMATION is deliberately the weakest right that
    // answers the question — it works without elevation and reads nothing out
    // of the target process.
    getForegroundProcessName() {
      if (!GetWindowThreadProcessIdOut || !OpenProcess || !QueryFullProcessImageNameW) return null;
      let handle = null;
      try {
        const pid = [0];
        GetWindowThreadProcessIdOut(GetForegroundWindow(), pid);
        if (!pid[0]) return null;
        handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid[0]);
        if (!handle) return null;
        const buf = Buffer.alloc(1024);
        const size = [512];
        if (!QueryFullProcessImageNameW(handle, 0, buf, size)) return null;
        const full = buf.toString('utf16le', 0, Math.min(size[0] * 2, buf.length));
        return full.split(/[\\/]/).pop() || null;
      } catch (e) {
        return null;
      } finally {
        if (handle && CloseHandle) { try { CloseHandle(handle); } catch (e) {} }
      }
    },

    // Returns false when the events were blocked (e.g. UIPI: the focused
    // window is elevated and we are not), so the engine doesn't record a
    // CapsLock change that never happened.
    toggleCapsLock() {
      return send([
        keyInput(VK.CAPITAL, 0, 0),
        keyInput(VK.CAPITAL, 0, KEYEVENTF.KEYUP)
      ]) === 2;
    },

    // Types text into the focused app using KEYEVENTF_UNICODE, which is
    // independent of the active keyboard layout — the corrected text comes out
    // right no matter which layout the fix routine just switched to.
    sendUnicodeText(text) {
      const inputs = [];
      for (const ch of text) {
        if (ch === '\n') {
          inputs.push(keyInput(VK.RETURN, 0, 0), keyInput(VK.RETURN, 0, KEYEVENTF.KEYUP));
          continue;
        }
        const code = ch.charCodeAt(0);
        inputs.push(keyInput(0, code, KEYEVENTF.UNICODE));
        inputs.push(keyInput(0, code, KEYEVENTF.UNICODE | KEYEVENTF.KEYUP));
        if (ch.length > 1) { // surrogate pair second unit
          const lo = ch.charCodeAt(1);
          inputs.push(keyInput(0, lo, KEYEVENTF.UNICODE));
          inputs.push(keyInput(0, lo, KEYEVENTF.UNICODE | KEYEVENTF.KEYUP));
        }
      }
      send(inputs);
    },

    sendBackspaces(n) {
      const inputs = [];
      for (let i = 0; i < n; i++) {
        inputs.push(keyInput(VK.BACK, 0, 0), keyInput(VK.BACK, 0, KEYEVENTF.KEYUP));
      }
      send(inputs);
    },

    // Erase-and-retype in ONE SendInput call. Win32 guarantees that events
    // inside a single SendInput batch are NOT interspersed with real user
    // input — so a keystroke the user types at the exact moment of an
    // auto-correction can only land BEFORE or AFTER the whole replacement,
    // never in the middle of it (which used to be possible when the erase and
    // the retype were two separate calls, and could corrupt the text on
    // screen for fast typists).
    //
    // Returns true only when EVERY event was injected. SendInput is
    // all-or-nothing when blocked by UIPI (elevated target window) — it
    // returns 0 and nothing reaches the screen — so on false the engine
    // knows the screen is untouched and records nothing.
    replaceText(backspaceCount, text) {
      const inputs = [];
      for (let i = 0; i < backspaceCount; i++) {
        inputs.push(keyInput(VK.BACK, 0, 0), keyInput(VK.BACK, 0, KEYEVENTF.KEYUP));
      }
      for (const ch of text) {
        if (ch === '\n') {
          inputs.push(keyInput(VK.RETURN, 0, 0), keyInput(VK.RETURN, 0, KEYEVENTF.KEYUP));
          continue;
        }
        const code = ch.charCodeAt(0);
        inputs.push(keyInput(0, code, KEYEVENTF.UNICODE));
        inputs.push(keyInput(0, code, KEYEVENTF.UNICODE | KEYEVENTF.KEYUP));
        if (ch.length > 1) { // surrogate pair second unit
          const lo = ch.charCodeAt(1);
          inputs.push(keyInput(0, lo, KEYEVENTF.UNICODE));
          inputs.push(keyInput(0, lo, KEYEVENTF.UNICODE | KEYEVENTF.KEYUP));
        }
      }
      return send(inputs) === inputs.length;
    },

    // Ctrl+<letter>, releasing Shift/Alt first so a physically-held hotkey
    // combo (Alt+Shift+J) doesn't contaminate the synthesized shortcut.
    sendCtrlCombo(letterVk) {
      send([
        keyInput(VK.MENU, 0, KEYEVENTF.KEYUP),
        keyInput(VK.SHIFT, 0, KEYEVENTF.KEYUP),
        keyInput(VK.CONTROL, 0, 0),
        keyInput(letterVk, 0, 0),
        keyInput(letterVk, 0, KEYEVENTF.KEYUP),
        keyInput(VK.CONTROL, 0, KEYEVENTF.KEYUP)
      ]);
    },

    // Short audible feedback for the "sound only" auto-correction mode.
    // 0xFFFFFFFF = a simple standard beep (no bundled sound asset needed).
    beep() {
      try { MessageBeep(0xFFFFFFFF); } catch (e) {}
    },

    // Plays an in-memory WAV via winmm — straight from the main process, with
    // no IPC hop to a renderer and no MP3 decode, so the notification sound
    // starts within a few milliseconds of the correction instead of after the
    // renderer's Audio pipeline spins up. Returns false if playback could not
    // start (caller falls back to the renderer path / MessageBeep).
    playWav(wavBuffer) {
      try {
        playingWav = wavBuffer;
        return !!PlaySoundW(wavBuffer, null, SND.MEMORY | SND.ASYNC | SND.NODEFAULT);
      } catch (e) {
        return false;
      }
    }
  };
}

let impl;
if (IS_WIN) {
  try { impl = makeWin(); }
  catch (e) {
    console.error('[KeySwitch] Failed to init Win32 layer:', e);
    impl = makeStub();
  }
} else {
  impl = makeStub();
}

module.exports = impl;
