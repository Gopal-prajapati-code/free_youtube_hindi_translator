const BACKEND_URL = "ws://127.0.0.1:8765/ws";
const TARGET_RATE = 16000;
const CAPTION_AUDIO_TOLERANCE_MS = 1400;
const SPEECH_RMS_THRESHOLD = 0.010;

let socket = null;
let audioCtx = null;
let stream = null;
let sourceNode = null;
let workletNode = null;
let sinkNode = null;
let running = false;
let pendingVoice = "hi-IN-SwaraNeural";
let pendingRate = "+12%";
let delayMs = 0;

// audio fallback mode playback state
const liveSources = new Map();
let decodeChain = Promise.resolve();
let nextPlayTime = 0;
let lastSpeechAt = 0;

// captions mode state
let mode = "pending"; // pending | captions | audio
const lines = new Map();
let notifiedLines = new Set();
let currentSource = null;
let currentInfo = null;
let currentLineId = null;
let captionDecodeChain = Promise.resolve();
let schedulerTimer = null;
let lastPausedNotified = null;
const video = { timeMs: 0, paused: true, rate: 1, seeking: false, updatedAt: 0 };

function notify(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

function backendErrorText() {
  return "Cannot connect to local backend at 127.0.0.1:8765. Start backend\\run.bat and try again.";
}

function sendConfig() {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "config", voice: pendingVoice, rate: pendingRate }));
  }
}

// ---------------- audio fallback mode ----------------

function trimPlaybackForSilence() {
  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  let latestEnd = now;
  for (const [source, info] of Array.from(liveSources.entries())) {
    if (info.start > now + 0.03) {
      try {
        source.stop();
      } catch (_err) {
        // ignore
      }
      liveSources.delete(source);
    } else if (info.end > latestEnd) {
      latestEnd = info.end;
    }
  }
  nextPlayTime = latestEnd + 0.02;
}

function enqueueAudio(base64) {
  decodeChain = decodeChain.then(async () => {
    if (!audioCtx || !running) return;
    try {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const buffer = await audioCtx.decodeAudioData(bytes.buffer);
      if (!audioCtx || !running || mode !== "audio") return;
      const source = audioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(audioCtx.destination);
      const now = audioCtx.currentTime;
      if (nextPlayTime < now + 0.05) nextPlayTime = now + 0.05;
      const startAt = nextPlayTime;
      const endAt = startAt + buffer.duration;
      source.start(startAt);
      nextPlayTime = endAt + 0.02;
      liveSources.set(source, { start: startAt, end: endAt });
      source.onended = () => liveSources.delete(source);
    } catch (_err) {
      notify({ from: "offscreen", type: "error", message: "Could not decode or play Hindi audio." });
    }
  });
}

// ---------------- captions mode scheduler ----------------

function estimatedVideoMs() {
  let t = video.timeMs;
  if (!video.paused && !video.seeking) {
    t += (performance.now() - video.updatedAt) * video.rate;
  }
  return t - delayMs;
}

function stopCurrentLine() {
  if (currentSource) {
    try {
      currentSource.onended = null;
      currentSource.stop();
      currentSource.disconnect();
    } catch (_err) {
      // ignore
    }
    currentSource = null;
  }
  currentInfo = null;
  if (currentLineId !== null) {
    currentLineId = null;
    notify({ from: "offscreen", type: "active-line", id: null });
  }
}

function startLine(target, vt) {
  stopCurrentLine();
  const buffer = target.audio;
  if (!buffer || !audioCtx) return;
  const rate = Math.max(0.5, Math.min(2.5, video.rate || 1));
  let offset = 0;
  let when = audioCtx.currentTime + 0.03;
  if (vt > target.startMs) {
    offset = (vt - target.startMs) / 1000;
  } else {
    when += (target.startMs - vt) / 1000 / rate;
  }
  if (offset >= buffer.duration / rate) return;
  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  src.playbackRate.value = rate;
  src.connect(audioCtx.destination);
  src.start(when, offset);
  currentSource = src;
  currentInfo = { id: target.id, startedAt: when, offset };
  currentLineId = target.id;
  notify({ from: "offscreen", type: "active-line", id: target.id });
  src.onended = () => {
    if (currentSource === src) {
      currentSource = null;
      currentInfo = null;
      currentLineId = null;
      notify({ from: "offscreen", type: "active-line", id: null });
    }
  };
}

function tickCaptions() {
  if (!running || mode !== "captions" || !audioCtx) return;
  if (video.paused || video.seeking) {
    if (currentSource) stopCurrentLine();
    return;
  }
  const vt = estimatedVideoMs();

  // Long videos: keep memory bounded by evicting decoded audio well in the past.
  for (const item of lines.values()) {
    if (item.audio && typeof item.endMs === "number" && item.endMs < vt - 30000) {
      delete item.audio;
    }
  }

  let target = null;
  for (const item of lines.values()) {
    if (!item.audio || typeof item.startMs !== "number") continue;
    if (item.startMs - 150 <= vt && vt <= item.endMs + CAPTION_AUDIO_TOLERANCE_MS) {
      if (!target || item.startMs > target.startMs) target = item;
    }
  }
  if (!target) return;

  if (currentInfo && currentInfo.id === target.id && currentSource) {
    if (audioCtx.currentTime > currentInfo.startedAt + 0.05) {
      const expected = Math.max(0, (vt - target.startMs) / 1000);
      const elapsed = (audioCtx.currentTime - currentInfo.startedAt) * (video.rate || 1) + currentInfo.offset;
      if (Math.abs(expected - elapsed) > 0.7) startLine(target, vt);
    }
    return;
  }
  startLine(target, vt);
}

function resetCaptionsState() {
  stopCurrentLine();
  lines.clear();
  notifiedLines = new Set();
  captionDecodeChain = Promise.resolve();
}

function switchMode(newMode) {
  if (mode === newMode) return;
  mode = newMode;
  resetCaptionsState();
  notify({ from: "offscreen", type: "mode", mode: newMode });
}

function handleLine(msg) {
  const existing = lines.get(msg.id) || {};
  Object.assign(existing, {
    id: msg.id,
    en: msg.en,
    hi: msg.hi,
    startMs: msg.startMs,
    endMs: msg.endMs,
  });
  lines.set(msg.id, existing);
  if (!notifiedLines.has(msg.id)) {
    notifiedLines.add(msg.id);
    notify({ from: "offscreen", type: "segment", id: msg.id, en: msg.en, hi: msg.hi });
  }
}

function storeLineAudio(id, base64) {
  captionDecodeChain = captionDecodeChain.then(async () => {
    if (!running || mode !== "captions" || !audioCtx) return;
    try {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const buffer = await audioCtx.decodeAudioData(bytes.buffer);
      if (!audioCtx || !running) return;
      const item = lines.get(id) || { id };
      item.audio = buffer;
      lines.set(id, item);
      tickCaptions();
    } catch (_err) {
      notify({ from: "offscreen", type: "error", message: "Could not decode Hindi audio." });
    }
  });
}

function handleVideoState(msg) {
  if (typeof msg.timeMs === "number") video.timeMs = msg.timeMs;
  if (typeof msg.paused === "boolean") video.paused = msg.paused;
  if (typeof msg.rate === "number" && msg.rate > 0) video.rate = msg.rate;
  video.seeking = Boolean(msg.seeking);
  video.updatedAt = performance.now();

  if (mode === "captions") {
    if (video.paused || video.seeking) stopCurrentLine();
    tickCaptions();
  }
  if (running && lastPausedNotified !== null && video.paused !== lastPausedNotified) {
    lastPausedNotified = video.paused;
    notify({ from: "offscreen", type: "status", status: video.paused ? "paused" : "listening" });
  }
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(
      JSON.stringify({
        type: "video-state",
        timeMs: video.timeMs,
        paused: video.paused,
        rate: video.rate,
        seeking: video.seeking,
      })
    );
  }
}

// ---------------- backend messages ----------------

function handleBackendMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (_err) {
    return;
  }
  if (msg.type === "ready") {
    sendConfig();
    if (running) {
      lastPausedNotified = video.paused;
      notify({ from: "offscreen", type: "status", status: video.paused ? "paused" : "listening" });
    }
  } else if (msg.type === "mode") {
    switchMode(msg.mode === "captions" ? "captions" : "audio");
  } else if (msg.type === "reset") {
    resetCaptionsState();
  } else if (msg.type === "line") {
    handleLine(msg);
  } else if (msg.type === "tts") {
    if (mode === "captions") {
      storeLineAudio(msg.id, msg.audio);
    } else {
      enqueueAudio(msg.audio);
    }
  } else if (msg.type === "segment") {
    notify({ from: "offscreen", type: "segment", id: msg.id, en: msg.en, hi: msg.hi });
  } else if (msg.type === "error") {
    notify({ from: "offscreen", type: "error", message: msg.message || "Backend error." });
  }
}

// ---------------- lifecycle ----------------

async function start(msg) {
  if (running) {
    await stop();
  }
  pendingVoice = msg.voice || pendingVoice;
  pendingRate = msg.rate || pendingRate;
  delayMs = Number(msg.delayMs) || 0;
  mode = "pending";
  video.timeMs = 0;
  video.paused = true;
  video.rate = 1;
  video.seeking = false;
  video.updatedAt = performance.now();
  lastPausedNotified = null;
  running = true;
  notify({ from: "offscreen", type: "status", status: "connecting" });

  const ws = new WebSocket(BACKEND_URL);
  ws.binaryType = "arraybuffer";
  ws.onmessage = (event) => handleBackendMessage(event.data);
  socket = ws;

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(backendErrorText()));
    }, 5000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error(backendErrorText()));
    };
  });

  ws.onclose = () => {
    if (running) {
      notify({ from: "offscreen", type: "error", message: "Backend connection closed." });
      stop();
    }
  };

  const mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: msg.streamId,
      },
    },
    video: false,
  });
  stream = mediaStream;

  audioCtx = new AudioContext();
  await audioCtx.resume().catch(() => {});
  await audioCtx.audioWorklet.addModule("pcm-worklet.js");

  sourceNode = audioCtx.createMediaStreamSource(mediaStream);
  workletNode = new AudioWorkletNode(audioCtx, "pcm-processor", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: "explicit",
    processorOptions: { targetRate: TARGET_RATE },
  });
  sinkNode = audioCtx.createGain();
  sinkNode.gain.value = 0;

  // Captured stream is intentionally not routed to speakers, so the original
  // English audio stays muted while Hindi plays.
  sourceNode.connect(workletNode);
  workletNode.connect(sinkNode);
  sinkNode.connect(audioCtx.destination);

  workletNode.port.onmessage = (event) => {
    const pcm = new Int16Array(event.data);
    let sum = 0;
    let count = 0;
    for (let i = 0; i < pcm.length; i += 4) {
      const v = pcm[i] / 32768;
      sum += v * v;
      count++;
    }
    const rms = count ? Math.sqrt(sum / count) : 0;
    const nowMs = performance.now();
    if (rms >= SPEECH_RMS_THRESHOLD) {
      lastSpeechAt = nowMs;
    } else if (lastSpeechAt && nowMs - lastSpeechAt > 1200) {
      trimPlaybackForSilence();
    }
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 512 * 1024) {
      ws.send(event.data);
    }
  };

  mediaStream.getAudioTracks().forEach((track) => {
    track.onended = () => {
      if (running) {
        notify({ from: "offscreen", type: "error", message: "Tab audio capture stopped." });
        stop();
      }
    };
  });

  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = setInterval(tickCaptions, 100);

  if (ws.readyState === WebSocket.OPEN) {
    sendConfig();
    if (lastPausedNotified === null) {
      lastPausedNotified = video.paused;
      notify({ from: "offscreen", type: "status", status: video.paused ? "paused" : "listening" });
    }
  }
}

function cleanup() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
  stopCurrentLine();
  if (socket) {
    socket.onclose = null;
    socket.onmessage = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch (_err) {
      // ignore
    }
    socket = null;
  }
  if (workletNode) {
    try {
      workletNode.port.onmessage = null;
      workletNode.disconnect();
    } catch (_err) {
      // ignore
    }
    workletNode = null;
  }
  if (sourceNode) {
    try {
      sourceNode.disconnect();
    } catch (_err) {
      // ignore
    }
    sourceNode = null;
  }
  if (sinkNode) {
    try {
      sinkNode.disconnect();
    } catch (_err) {
      // ignore
    }
    sinkNode = null;
  }
  if (stream) {
    stream.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    stream = null;
  }
  for (const source of liveSources.keys()) {
    try {
      source.stop();
    } catch (_err) {
      // ignore
    }
  }
  liveSources.clear();
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  decodeChain = Promise.resolve();
  nextPlayTime = 0;
  lastSpeechAt = 0;
  lines.clear();
  notifiedLines = new Set();
  captionDecodeChain = Promise.resolve();
  mode = "pending";
  lastPausedNotified = null;
}

async function stop() {
  running = false;
  cleanup();
  notify({ from: "offscreen", type: "status", status: "idle" });
  notify({ from: "offscreen", type: "stopped" });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.to !== "offscreen") return;
  if (msg.type === "start") {
    start(msg)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        const message = String((err && err.message) || err);
        running = false;
        cleanup();
        notify({ from: "offscreen", type: "error", message });
        notify({ from: "offscreen", type: "status", status: "idle" });
        sendResponse({ ok: false, error: message });
      });
    return true;
  }
  if (msg.type === "stop") {
    stop()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === "config") {
    pendingVoice = msg.voice || pendingVoice;
    pendingRate = msg.rate || pendingRate;
    sendConfig();
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "delay") {
    delayMs = Number(msg.delayMs) || 0;
    tickCaptions();
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "video-state") {
    if (running) handleVideoState(msg);
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "captions") {
    if (running && socket && socket.readyState === WebSocket.OPEN) {
      if (Array.isArray(msg.events) && msg.events.length) {
        socket.send(
          JSON.stringify({
            type: "captions",
            events: msg.events,
            videoMs: Math.round(estimatedVideoMs()),
          })
        );
      } else if (msg.videoId) {
        // Browser timedtext failed (empty/429): backend fetches captions via yt-dlp.
        socket.send(JSON.stringify({ type: "captions-request", videoId: msg.videoId }));
      } else {
        socket.send(JSON.stringify({ type: "mode", mode: "audio" }));
      }
    }
    sendResponse({ ok: true });
    return;
  }
});
