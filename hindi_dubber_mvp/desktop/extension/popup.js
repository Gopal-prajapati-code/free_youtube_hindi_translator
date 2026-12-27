const statusEl = document.getElementById("status");
const errorEl = document.getElementById("error");
const startBtn = document.getElementById("start");
const stopBtn = document.getElementById("stop");
const voiceSel = document.getElementById("voice");
const delayRange = document.getElementById("delay");
const delayVal = document.getElementById("delay-val");
const autoCheck = document.getElementById("auto");
const transcriptEl = document.getElementById("transcript");
const clearBtn = document.getElementById("clear");

const STATUS_LABELS = {
  idle: "Stopped",
  connecting: "Connecting...",
  listening: "Dubbing live",
  paused: "Paused (video)",
  stopping: "Stopping...",
};

let state = {
  active: false,
  status: "idle",
  error: null,
  mode: null,
  transcript: [],
  voice: "hi-IN-SwaraNeural",
  delayMs: 0,
  activeLineId: null,
  autoMode: true,
};

let rowById = new Map();

function delayLabel(ms) {
  return (ms / 1000).toFixed(1) + "s";
}

function updateHighlight() {
  for (const [id, row] of rowById.entries()) {
    if (state.activeLineId !== null && id === state.activeLineId) {
      row.classList.add("active");
    } else {
      row.classList.remove("active");
    }
  }
}

function renderStatus() {
  let label = STATUS_LABELS[state.status] || state.status || "Stopped";
  if (state.status === "listening" && state.mode) {
    label = state.mode === "captions" ? "Dubbing live (Captions)" : "Dubbing live (Audio)";
  }
  statusEl.textContent = label;
  statusEl.className = "badge " + (state.status || "idle");
  if (state.error) {
    errorEl.textContent = state.error;
    errorEl.hidden = false;
  } else {
    errorEl.hidden = true;
    errorEl.textContent = "";
  }
  startBtn.disabled = state.active;
  stopBtn.disabled = !state.active;
}

function appendSegment(seg) {
  const empty = transcriptEl.querySelector(".empty");
  if (empty) empty.remove();
  const row = document.createElement("div");
  row.className = "row";
  if (seg.id !== undefined && seg.id !== null) {
    row.dataset.id = String(seg.id);
    rowById.set(seg.id, row);
  }
  const en = document.createElement("div");
  en.className = "en";
  en.textContent = seg.en;
  const hi = document.createElement("div");
  hi.className = "hi";
  hi.textContent = seg.hi;
  row.append(en, hi);
  transcriptEl.appendChild(row);
  updateHighlight();
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
}

function renderTranscript() {
  transcriptEl.textContent = "";
  rowById = new Map();
  if (!state.transcript.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "No translation yet.";
    transcriptEl.appendChild(empty);
    return;
  }
  state.transcript.forEach(appendSegment);
}

function renderDelay() {
  const ms = Number(state.delayMs) || 0;
  delayRange.value = String(Math.max(-1, Math.min(3, ms / 1000)));
  delayVal.textContent = delayLabel(ms);
}

async function refreshState() {
  try {
    const res = await chrome.runtime.sendMessage({ to: "background", type: "get-state" });
    if (res && res.ok && res.state) {
      state = Object.assign({}, res.state);
      if (state.voice) voiceSel.value = state.voice;
      autoCheck.checked = state.autoMode !== false;
      renderDelay();
      renderTranscript();
      renderStatus();
    }
  } catch (_err) {
    // ignore
  }
}

async function armOnYouTubeIfAuto() {
  if (!state.autoMode || state.active) return;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (tab && tab.url && /^https:\/\/www\.youtube\.com\//i.test(tab.url)) {
      await chrome.runtime.sendMessage({ to: "background", type: "arm" });
    }
  } catch (_err) {
    // ignore
  }
}

autoCheck.addEventListener("change", async () => {
  state.autoMode = autoCheck.checked;
  try {
    await chrome.runtime.sendMessage({ to: "background", type: "set-auto", autoMode: autoCheck.checked });
  } catch (_err) {
    // ignore
  }
  if (autoCheck.checked) {
    await armOnYouTubeIfAuto();
    await refreshState();
  }
});

startBtn.addEventListener("click", async () => {
  state.error = null;
  state.active = true;
  state.status = "connecting";
  state.mode = null;
  renderStatus();
  const voice = voiceSel.value;
  const delayMs = Math.round(Number(delayRange.value) * 1000);
  try {
    await chrome.storage.local.set({ voice });
    const res = await chrome.runtime.sendMessage({
      to: "background",
      type: "start",
      settings: { voice, rate: "+12%", delayMs },
    });
    if (res && res.ok === false) {
      state.error = res.error || "Could not start.";
      state.active = false;
      state.status = "idle";
      renderStatus();
    }
  } catch (err) {
    state.error = String((err && err.message) || err);
    state.active = false;
    state.status = "idle";
    renderStatus();
  }
});

stopBtn.addEventListener("click", async () => {
  try {
    await chrome.runtime.sendMessage({ to: "background", type: "stop" });
  } catch (_err) {
    // ignore
  }
  await refreshState();
});

clearBtn.addEventListener("click", async () => {
  state.transcript = [];
  renderTranscript();
  try {
    await chrome.runtime.sendMessage({ to: "background", type: "clear-transcript" });
  } catch (_err) {
    // ignore
  }
});

delayRange.addEventListener("input", () => {
  const delayMs = Math.round(Number(delayRange.value) * 1000);
  state.delayMs = delayMs;
  delayVal.textContent = delayLabel(delayMs);
});

delayRange.addEventListener("change", async () => {
  const delayMs = Math.round(Number(delayRange.value) * 1000);
  state.delayMs = delayMs;
  try {
    await chrome.runtime.sendMessage({ to: "background", type: "set-delay", delayMs });
  } catch (_err) {
    // ignore
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.from !== "offscreen") return;
  if (msg.type === "status") {
    state.status = msg.status;
    if (msg.status === "idle") {
      state.active = false;
      state.mode = null;
      state.activeLineId = null;
    }
    renderStatus();
  } else if (msg.type === "mode") {
    state.mode = msg.mode;
    renderStatus();
  } else if (msg.type === "segment") {
    const seg = { id: msg.id, en: msg.en, hi: msg.hi };
    state.transcript.push(seg);
    appendSegment(seg);
  } else if (msg.type === "active-line") {
    state.activeLineId = msg.id;
    updateHighlight();
  } else if (msg.type === "error") {
    state.error = msg.message;
    renderStatus();
  }
});

(async function init() {
  try {
    const saved = await chrome.storage.local.get(["voice"]);
    if (saved && saved.voice) voiceSel.value = saved.voice;
  } catch (_err) {
    // ignore
  }
  await refreshState();
  renderDelay();
  await armOnYouTubeIfAuto();
})();
