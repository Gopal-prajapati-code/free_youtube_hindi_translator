const DEFAULT_VOICE = "hi-IN-SwaraNeural";
const DEFAULT_RATE = "+12%";
const MAX_TRANSCRIPT = 300;

const state = {
  active: false,
  status: "idle",
  error: null,
  mode: null,
  transcript: [],
  voice: DEFAULT_VOICE,
  rate: DEFAULT_RATE,
  delayMs: 0,
  capturedTabId: null,
  activeLineId: null,
};

let creatingOffscreen = null;
let autoModeCache = null;

async function isAutoMode() {
  if (autoModeCache === null) {
    try {
      const saved = await chrome.storage.local.get(["autoMode"]);
      autoModeCache = saved.autoMode !== false;
    } catch (_err) {
      autoModeCache = true;
    }
  }
  return autoModeCache;
}

function resetRunState() {
  state.active = false;
  state.status = "idle";
  state.capturedTabId = null;
  state.activeLineId = null;
}

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (contexts.length > 0) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: "offscreen.html",
        reasons: ["USER_MEDIA", "AUDIO_PLAYBACK"],
        justification: "Capture tab audio and play translated Hindi speech.",
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function closeOffscreen() {
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    if (contexts.length > 0) {
      await chrome.offscreen.closeDocument();
    }
  } catch (_err) {
    // ignore
  }
}

async function sendToOffscreen(message, attempts = 8) {
  let lastError = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  throw lastError || new Error("Offscreen document is not responding.");
}

function tellContent(tabId, type) {
  if (tabId === undefined || tabId === null) return;
  chrome.tabs.sendMessage(tabId, { to: "content", type }).catch(() => {});
}

async function startDubbing(settings, targetTabId = null) {
  if (state.active) {
    return { ok: true };
  }
  let tab;
  if (targetTabId !== null && targetTabId !== undefined) {
    tab = await chrome.tabs.get(targetTabId);
  } else {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = tabs[0];
  }
  if (!tab || tab.id === undefined) {
    throw new Error("No active tab found.");
  }
  if (tab.url && !/^https?:/i.test(tab.url)) {
    throw new Error("Open a website (like YouTube) in this tab first.");
  }

  if (!(settings && settings.voice)) {
    try {
      const saved = await chrome.storage.local.get(["voice"]);
      if (saved && saved.voice) state.voice = saved.voice;
    } catch (_err) {
      // ignore
    }
  }
  state.voice = (settings && settings.voice) || state.voice || DEFAULT_VOICE;
  state.rate = (settings && settings.rate) || state.rate || DEFAULT_RATE;
  if (settings && typeof settings.delayMs === "number") {
    state.delayMs = Math.max(-1000, Math.min(3000, Math.round(settings.delayMs)));
  }
  state.error = null;

  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
  await ensureOffscreen();
  state.active = true;
  state.status = "connecting";
  state.capturedTabId = tab.id;
  state.mode = null;
  state.activeLineId = null;

  try {
    await sendToOffscreen({
      to: "offscreen",
      type: "start",
      streamId,
      voice: state.voice,
      rate: state.rate,
      delayMs: state.delayMs,
    });
  } catch (err) {
    resetRunState();
    state.error = String((err && err.message) || err);
    return { ok: false, error: state.error };
  }

  // YouTube pages have a timing-only content script (no visible UI).
  tellContent(tab.id, "track");
  return { ok: true };
}

async function stopDubbing() {
  state.status = "stopping";
  tellContent(state.capturedTabId, "untrack");
  try {
    await chrome.runtime.sendMessage({ to: "offscreen", type: "stop" });
  } catch (_err) {
    // offscreen may not exist
  }
  await closeOffscreen();
  resetRunState();
  return { ok: true };
}

function handleOffscreen(msg) {
  switch (msg.type) {
    case "status":
      state.status = msg.status;
      if (msg.status === "idle") {
        resetRunState();
      }
      break;
    case "mode":
      state.mode = msg.mode;
      break;
    case "segment":
      state.transcript.push({ id: msg.id, en: msg.en, hi: msg.hi });
      if (state.transcript.length > MAX_TRANSCRIPT) {
        state.transcript.splice(0, state.transcript.length - MAX_TRANSCRIPT);
      }
      break;
    case "active-line":
      state.activeLineId = msg.id;
      break;
    case "error":
      state.error = msg.message || "Unknown error";
      break;
    case "stopped":
      resetRunState();
      closeOffscreen();
      break;
    default:
      break;
  }
}

async function handleBackgroundMessage(msg, sender) {
  switch (msg.type) {
    case "get-state":
      return { ok: true, state: Object.assign({}, state, { autoMode: await isAutoMode() }) };
    case "set-auto":
      autoModeCache = Boolean(msg.autoMode);
      try {
        await chrome.storage.local.set({ autoMode: autoModeCache });
      } catch (_err) {
        // ignore
      }
      return { ok: true, autoMode: autoModeCache };
    case "arm":
      if ((await isAutoMode()) && !state.active) {
        try {
          await startDubbing({});
        } catch (_err) {
          // activeTab not granted yet; will retry on next play / icon click
        }
      }
      return { ok: true };
    case "auto-play": {
      if (!(await isAutoMode()) || state.active || state.status === "stopping") {
        return { ok: true };
      }
      const tabId = sender && sender.tab ? sender.tab.id : null;
      try {
        const saved = await chrome.storage.local.get(["voice"]);
        const settings = saved && saved.voice ? { voice: saved.voice } : {};
        const res = await startDubbing(settings, tabId);
        if (res && res.ok === false) {
          state.error =
            res.error ||
            "Auto-start failed. Click the Hindi Dubber icon once on this tab, then play the video.";
        }
      } catch (err) {
        state.error = String((err && err.message) || err);
      }
      return { ok: true };
    }
    case "start":
      try {
        return await startDubbing(msg.settings || {});
      } catch (err) {
        resetRunState();
        state.error = String((err && err.message) || err);
        return { ok: false, error: state.error };
      }
    case "stop":
      return stopDubbing();
    case "set-delay": {
      const delayMs = Math.max(-1000, Math.min(3000, Math.round(Number(msg.delayMs) || 0)));
      state.delayMs = delayMs;
      try {
        await chrome.runtime.sendMessage({ to: "offscreen", type: "delay", delayMs });
      } catch (_err) {
        // offscreen may not exist
      }
      return { ok: true, delayMs };
    }
    case "clear-transcript":
      state.transcript = [];
      return { ok: true };
    default:
      return { ok: false, error: "Unknown message type." };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.from === "offscreen") {
    handleOffscreen(msg);
    return;
  }
  if (msg.to === "background") {
    handleBackgroundMessage(msg, sender)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (state.active && state.capturedTabId === tabId) {
    stopDubbing();
  }
});
