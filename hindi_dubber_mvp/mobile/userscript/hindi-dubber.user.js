// ==UserScript==
// @name         Hindi Dubber Mobile (YouTube)
// @namespace    hindi-dubber-mobile
// @version      0.3.0
// @description  Plays Hindi dubbed audio synced with YouTube captions using a local Termux backend (captions mode).
// @updateURL    https://raw.githubusercontent.com/Gopal-prajapati-code/free_youtube_hindi_translator/main/hindi_dubber_mvp/mobile/userscript/hindi-dubber.user.js
// @downloadURL  https://raw.githubusercontent.com/Gopal-prajapati-code/free_youtube_hindi_translator/main/hindi_dubber_mvp/mobile/userscript/hindi-dubber.user.js
// @match        https://www.youtube.com/*
// @match        https://m.youtube.com/*
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// @connect      www.youtube.com
// @connect      youtube.com
// @connect      m.youtube.com
// @run-at       document-idle
// ==/UserScript==

(() => {
  "use strict";

  const BACKEND = "http://127.0.0.1:8765";
  const LOOKAHEAD_MS = 14000;
  const GRACE_BEFORE_MS = 150;
  const TOLERANCE_AFTER_MS = 1400;
  const MAX_PENDING_TTS = 2;
  const DEFAULT_VOICE = "hi-IN-SwaraNeural";
  const DEFAULT_RATE = "+12%";

  const state = {
    active: false,
    videoId: null,
    lines: [],
    audio: new Map(),
    pending: new Set(),
    pendingTranslate: new Set(),
    translateFailed: new Set(),
    currentId: null,
    currentSource: null,
    currentInfo: null,
    delayMs: 0,
    voice: DEFAULT_VOICE,
    wasMuted: false,
    audioCtx: null,
    tickTimer: null,
    watchTimer: null,
    videoRef: null,
    resumeOnPlay: null,
    note: "",
  };

  // ---------------- panel UI ----------------

  const style = document.createElement("style");
  style.textContent = `
    #hdd-root { position: fixed; right: 10px; bottom: 84px; z-index: 2147483000; width: 240px; font-family: system-ui, sans-serif; font-size: 12px; color: #e5e7eb; background: #111827; border: 1px solid #374151; border-radius: 10px; box-shadow: 0 6px 20px rgba(0,0,0,.5); overflow: hidden; }
    #hdd-root .hdd-head { display: flex; align-items: center; justify-content: space-between; padding: 7px 9px; background: #1f2937; font-weight: 700; }
    #hdd-root .hdd-badge { padding: 1px 7px; border-radius: 999px; font-size: 10px; background: #374151; color: #d1d5db; font-weight: 600; }
    #hdd-root .hdd-badge.on { background: #064e3b; color: #6ee7b7; }
    #hdd-root .hdd-badge.paused { background: #78350f; color: #fcd34d; }
    #hdd-root .hdd-body { padding: 8px 9px 9px; }
    #hdd-root.hdd-collapsed .hdd-body { display: none; }
    #hdd-root .hdd-row { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; }
    #hdd-root select { flex: 1; padding: 5px; background: #1f2937; color: #e5e7eb; border: 1px solid #374151; border-radius: 6px; font-size: 12px; }
    #hdd-root button { padding: 7px 10px; border: 1px solid #374151; border-radius: 6px; background: #1f2937; color: #e5e7eb; font-size: 12px; cursor: pointer; }
    #hdd-root button.hdd-primary { flex: 1; background: #d97706; border-color: #d97706; color: #111827; font-weight: 700; }
    #hdd-root button:disabled { opacity: .45; }
    #hdd-root input[type=range] { flex: 1; accent-color: #d97706; }
    #hdd-root .hdd-note { color: #fca5a5; font-size: 11px; line-height: 1.35; margin-bottom: 6px; word-break: break-word; }
    #hdd-root .hdd-line { background: #0b1220; border: 1px solid #1f2937; border-radius: 6px; padding: 6px; min-height: 34px; }
    #hdd-root .hdd-en { color: #9ca3af; font-size: 10px; margin-bottom: 2px; }
    #hdd-root .hdd-hi { color: #f9fafb; font-size: 12px; line-height: 1.4; }
    #hdd-root .hdd-collapse { background: transparent !important; border: none !important; color: #9ca3af !important; padding: 0 4px !important; font-size: 14px !important; }
  `;
  document.documentElement.appendChild(style);

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  const root = el("div");
  root.id = "hdd-root";

  const head = el("div", "hdd-head");
  const title = el("span", "", "Hindi Dubber v0.3");
  const headRight = el("span");
  const badge = el("span", "hdd-badge", "Stopped");
  const collapseBtn = el("button", "hdd-collapse", "\u2212");
  collapseBtn.type = "button";
  headRight.append(badge, collapseBtn);
  head.append(title, headRight);

  const body = el("div", "hdd-body");
  const noteEl = el("div", "hdd-note");
  noteEl.hidden = true;

  const row1 = el("div", "hdd-row");
  const voiceSel = el("select");
  for (const [val, label] of [
    ["hi-IN-SwaraNeural", "Swara (F)"],
    ["hi-IN-MadhurNeural", "Madhur (M)"],
  ]) {
    const o = el("option", "", label);
    o.value = val;
    voiceSel.appendChild(o);
  }
  const startBtn = el("button", "hdd-primary", "Start");
  startBtn.type = "button";
  const stopBtn = el("button", "", "Stop");
  stopBtn.type = "button";
  stopBtn.disabled = true;
  row1.append(voiceSel, startBtn, stopBtn);

  const row2 = el("div", "hdd-row");
  row2.append(el("span", "", "Delay"));
  const delayRange = el("input");
  delayRange.type = "range";
  delayRange.min = "-1";
  delayRange.max = "3";
  delayRange.step = "0.1";
  delayRange.value = "0";
  const delayVal = el("span", "", "0.0s");
  row2.append(delayRange, delayVal);

  const lineBox = el("div", "hdd-line");
  const enEl = el("div", "hdd-en", "");
  const hiEl = el("div", "hdd-hi", "Tap Start, then play the video.");
  lineBox.append(enEl, hiEl);

  body.append(noteEl, row1, row2, lineBox);
  root.append(head, body);
  document.documentElement.appendChild(root);

  collapseBtn.addEventListener("click", () => {
    const collapsed = root.classList.toggle("hdd-collapsed");
    collapseBtn.textContent = collapsed ? "+" : "\u2212";
  });

  function setNote(text) {
    state.note = text || "";
    noteEl.textContent = state.note;
    noteEl.hidden = !state.note;
  }

  function setBadge(text, cls) {
    badge.textContent = text;
    badge.className = "hdd-badge" + (cls ? " " + cls : "");
  }

  function showLine(line) {
    enEl.textContent = line ? line.en : "";
    hiEl.textContent = line ? line.hi : "";
  }

  // ---------------- helpers ----------------

  function gmAvailable() {
    return typeof GM_xmlhttpRequest === "function";
  }

  function gmRequest(opts) {
    return new Promise((resolve, reject) => {
      if (!gmAvailable()) {
        reject(new Error("GM_xmlhttpRequest not available"));
        return;
      }
      try {
        GM_xmlhttpRequest(
          Object.assign({ timeout: 25000 }, opts, {
            onload: (res) => resolve(res),
            onerror: () => reject(new Error("GM network error")),
            ontimeout: () => reject(new Error("GM timeout")),
          })
        );
      } catch (err) {
        reject(err);
      }
    });
  }

  function errText(err) {
    return String((err && err.message) || err || "unknown error");
  }

  function logDebug() {
    try {
      const args = Array.prototype.slice.call(arguments);
      console.log.apply(console, ["[HindiDubber]"].concat(args));
    } catch (_err) {
      // ignore
    }
  }

  // Backend GET: browser fetch first (backend has CORS + Private-Network header),
  // then GM_xmlhttpRequest fallback.
  async function backendGetText(path) {
    const url = BACKEND + path;
    let firstErr = "";
    try {
      const r = await fetch(url, { method: "GET", mode: "cors", cache: "no-store" });
      if (r.ok) return await r.text();
      let detail = "";
      try {
        detail = await r.text();
      } catch (_err) {
        // ignore
      }
      firstErr = "HTTP " + r.status + (detail ? " " + detail.slice(0, 160) : "");
    } catch (err) {
      firstErr = errText(err);
    }
    if (gmAvailable()) {
      try {
        const res = await gmRequest({ method: "GET", url });
        if (res.status === 200) return res.responseText || "";
        firstErr += " / GM HTTP " + res.status + ((res.responseText || "").slice(0, 160));
      } catch (err) {
        firstErr += " / GM: " + errText(err);
      }
    }
    throw new Error(firstErr || "network error");
  }

  // Backend POST /tts: fetch first, GM fallback; returns ArrayBuffer of MP3.
  async function backendPostTts(payload) {
    const url = BACKEND + "/tts";
    const body = JSON.stringify(payload);
    let firstErr = "";
    try {
      const r = await fetch(url, {
        method: "POST",
        mode: "cors",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body,
      });
      if (r.ok) return await r.arrayBuffer();
      let detail = "";
      try {
        detail = await r.text();
      } catch (_err) {
        // ignore
      }
      firstErr = "HTTP " + r.status + (detail ? " " + detail.slice(0, 120) : "");
    } catch (err) {
      firstErr = errText(err);
    }
    if (gmAvailable()) {
      try {
        const res = await gmRequest({
          method: "POST",
          url,
          headers: { "Content-Type": "application/json" },
          data: body,
          responseType: "arraybuffer",
        });
        if (res.status === 200 && res.response) return res.response;
        firstErr += " / GM HTTP " + res.status;
      } catch (err) {
        firstErr += " / GM: " + errText(err);
      }
    }
    throw new Error(firstErr || "network error");
  }

  // Backend POST JSON (fetch first, GM fallback).
  async function backendPostJson(path, payload) {
    const url = BACKEND + path;
    const body = JSON.stringify(payload);
    let firstErr = "";
    try {
      const r = await fetch(url, {
        method: "POST",
        mode: "cors",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body,
      });
      if (r.ok) return await r.json();
      let detail = "";
      try {
        detail = await r.text();
      } catch (_err) {
        // ignore
      }
      firstErr = "HTTP " + r.status + (detail ? " " + detail.slice(0, 120) : "");
    } catch (err) {
      firstErr = errText(err);
    }
    if (gmAvailable()) {
      try {
        const res = await gmRequest({
          method: "POST",
          url,
          headers: { "Content-Type": "application/json" },
          data: body,
        });
        if (res.status === 200) return JSON.parse(res.responseText || "{}");
        firstErr += " / GM HTTP " + res.status;
      } catch (err) {
        firstErr += " / GM: " + errText(err);
      }
    }
    throw new Error(firstErr || "network error");
  }

  async function waitForVideo(timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const v = getVideo();
      if (v) return v;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return null;
  }

  function getVideo() {
    return document.querySelector("video.html5-main-video") || document.querySelector("video");
  }

  function getVideoId() {
    try {
      const u = new URL(location.href);
      if (u.searchParams.get("v")) return u.searchParams.get("v");
      const m = u.pathname.match(/\/shorts\/([^/?#]+)/);
      if (m) return m[1];
    } catch (_err) {
      // ignore
    }
    return null;
  }

  function pickEnTrack(tracks) {
    if (!Array.isArray(tracks)) return null;
    const manual = tracks.find((t) => t && t.languageCode === "en" && t.kind !== "asr");
    const auto = tracks.find((t) => t && t.languageCode === "en");
    const other = tracks.find((t) => t && typeof t.languageCode === "string" && t.languageCode.startsWith("en"));
    const t = manual || auto || other;
    return t && t.baseUrl ? t : null;
  }

  async function findCaptionBase(videoId) {
    try {
      const w = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
      const resp = w.ytInitialPlayerResponse;
      const tracks = resp && resp.captions && resp.captions.playerCaptionsTracklistRenderer && resp.captions.playerCaptionsTracklistRenderer.captionTracks;
      const t = pickEnTrack(tracks);
      if (t) return t.baseUrl;
    } catch (_err) {
      // ignore
    }
    try {
      for (const s of document.querySelectorAll("script")) {
        const txt = s.textContent || "";
        if (txt.indexOf('"captionTracks"') === -1) continue;
        const m = txt.match(/"captionTracks":(\[.*?\])/);
        if (!m) continue;
        try {
          const t = pickEnTrack(JSON.parse(m[1]));
          if (t) return t.baseUrl;
        } catch (_err) {
          // ignore
        }
      }
    } catch (_err) {
      // ignore
    }
    const watchUrl = "https://www.youtube.com/watch?v=" + encodeURIComponent(videoId) + "&hl=en";
    let pageText = "";
    try {
      const r = await fetch(watchUrl, { credentials: "include" });
      if (r.ok) pageText = await r.text();
    } catch (_err) {
      // cross-origin on m.youtube.com; GM below
    }
    if (!pageText && gmAvailable()) {
      try {
        const res = await gmRequest({ method: "GET", url: watchUrl });
        if (res.status === 200) pageText = res.responseText || "";
      } catch (_err) {
        // ignore
      }
    }
    if (pageText) {
      const m = pageText.match(/"captionTracks":(\[.*?\])/);
      if (m) {
        try {
          const t = pickEnTrack(JSON.parse(m[1].replace(/\\u0026/g, "&")));
          if (t) return t.baseUrl;
        } catch (_err) {
          // ignore
        }
      }
    }
    return null;
  }

  async function fetchCaptionEvents(baseUrl, tlang) {
    let url = baseUrl + (baseUrl.indexOf("fmt=") === -1 ? "&fmt=json3" : "");
    if (tlang) url += "&tlang=" + encodeURIComponent(tlang);

    let text = "";
    let errDetail = "";
    // 1) page fetch: same-origin with cookies when on www.youtube.com
    try {
      const r = await fetch(url, { credentials: "include" });
      if (r.ok) text = await r.text();
      else errDetail = "HTTP " + r.status;
    } catch (err) {
      errDetail = errText(err);
    }
    // 2) GM fallback: works cross-origin (m.youtube.com) and carries cookies
    if ((!text || text.length < 5) && gmAvailable()) {
      try {
        const res = await gmRequest({ method: "GET", url });
        if (res.status === 200 && res.responseText && res.responseText.length >= 5) {
          text = res.responseText;
        } else {
          errDetail += " / GM HTTP " + res.status;
        }
      } catch (err) {
        errDetail += " / GM: " + errText(err);
      }
    }
    if (!text || text.length < 5) {
      logDebug("caption fetch failed", url.slice(0, 100), errDetail);
      return null;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (_err) {
      return null;
    }
    if (!data || !Array.isArray(data.events)) return null;
    const events = [];
    for (const ev of data.events) {
      if (!ev || !Array.isArray(ev.segs)) continue;
      const t = ev.segs
        .map((s) => (s && s.utf8) || "")
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      if (!t) continue;
      events.push({ tStartMs: ev.tStartMs || 0, dDurationMs: ev.dDurationMs || 0, text: t });
    }
    return events.length ? events : null;
  }

  function mergeEnglishEvents(events) {
    const lines = [];
    let buf = [];
    let start = null;
    let end = null;
    const flush = () => {
      if (buf.length && start !== null) {
        const text = buf.join(" ").replace(/\s+/g, " ").trim();
        if (text) lines.push({ startMs: Math.round(start), endMs: Math.round(end || start), en: text });
      }
      buf = [];
      start = null;
      end = null;
    };
    for (const ev of events) {
      if (start === null) start = ev.tStartMs;
      end = Math.max(end || 0, ev.tStartMs + ev.dDurationMs);
      buf.push(ev.text);
      const joined = buf.join(" ");
      const endsSentence = /[.!?\u2026]["')\]]?\s*$/.test(ev.text);
      if (endsSentence || joined.length >= 150 || end - start >= 6000) flush();
    }
    flush();
    return lines;
  }

  function attachHindi(lines, hiEvents) {
    if (!hiEvents || !hiEvents.length) return lines;
    const buckets = lines.map(() => []);
    for (const ev of hiEvents) {
      const s = ev.tStartMs;
      const e = s + ev.dDurationMs;
      let best = -1;
      let bestOverlap = -1;
      for (let i = 0; i < lines.length; i++) {
        const ov = Math.min(e, lines[i].endMs) - Math.max(s, lines[i].startMs);
        if (ov > bestOverlap) {
          bestOverlap = ov;
          best = i;
        }
      }
      if (best < 0) {
        let nearest = 0;
        let nearestDist = Infinity;
        for (let i = 0; i < lines.length; i++) {
          const d = Math.abs(s - lines[i].startMs);
          if (d < nearestDist) {
            nearestDist = d;
            nearest = i;
          }
        }
        best = nearest;
      }
      buckets[best].push(ev.text);
    }
    return lines.map((line, i) => {
      const hi = buckets[i].join(" ").replace(/\s+/g, " ").trim();
      return { startMs: line.startMs, endMs: line.endMs, en: line.en, hi: hi || null };
    });
  }

  function desktopSiteHint() {
    return location.hostname.indexOf("m.youtube.com") === 0
      ? " Tip: open Edge menu and enable Desktop site, then refresh this page."
      : "";
  }

  async function loadCaptionsFromBackend(videoId) {
    const text = await backendGetText("/captions?v=" + encodeURIComponent(videoId));
    const data = JSON.parse(text || "{}");
    if (!data || !Array.isArray(data.lines) || !data.lines.length) return null;
    return data.lines.map((l) => ({ startMs: l.startMs, endMs: l.endMs, en: l.en, hi: null }));
  }

  async function loadCaptions(videoId) {
    let backendErr = "";
    // 1) Backend (yt-dlp) — reliable; Hindi is translated lazily per line.
    try {
      const lines = await loadCaptionsFromBackend(videoId);
      if (lines) {
        logDebug("captions from backend", lines.length, "lines");
        return { lines, translated: false };
      }
      backendErr = "backend returned no lines";
    } catch (err) {
      backendErr = errText(err);
      logDebug("backend captions failed:", backendErr);
    }
    // 2) Browser fallback: page timedtext.
    try {
      const base = await findCaptionBase(videoId);
      if (!base) {
        return {
          error:
            "No English captions found for this video (mobile works with captioned videos only)." +
            desktopSiteHint(),
        };
      }
      const enEvents = await fetchCaptionEvents(base, null);
      if (!enEvents) {
        return {
          error:
            "Could not load English captions. Backend: " +
            backendErr.slice(0, 140) +
            ". Tip: rerun deploy_termux.sh on the phone so mobile backend has yt-dlp." +
            desktopSiteHint(),
        };
      }
      const lines = mergeEnglishEvents(enEvents);
      if (!lines.length) return { error: "Captions are empty." };
      const hiEvents = await fetchCaptionEvents(base, "hi");
      logDebug("captions loaded from browser", lines.length, "lines; translated:", Boolean(hiEvents && hiEvents.length));
      const merged = hiEvents && hiEvents.length ? attachHindi(lines, hiEvents) : lines.map((l) => Object.assign({}, l, { hi: null }));
      return { lines: merged, translated: Boolean(hiEvents && hiEvents.length) };
    } catch (err) {
      return { error: "Caption error: " + errText(err) + desktopSiteHint() };
    }
  }

  // ---------------- audio backend ----------------

  async function checkBackend() {
    try {
      const text = await backendGetText("/health");
      const data = JSON.parse(text || "{}");
      if (data && data.ready) return { ok: true, detail: "" };
      return { ok: false, detail: "backend replied but not ready" };
    } catch (err) {
      return { ok: false, detail: errText(err) };
    }
  }

  function decodeAudio(arrayBuffer) {
    if (!state.audioCtx) return Promise.reject(new Error("no audio context"));
    return new Promise((resolve, reject) => {
      try {
        state.audioCtx.decodeAudioData(arrayBuffer.slice(0), resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  function requestTranslate(id) {
    if (state.pendingTranslate.has(id) || state.translateFailed.has(id)) return;
    const line = state.lines[id];
    if (!line || line.hi) return;
    state.pendingTranslate.add(id);
    backendPostJson("/translate", { text: line.en, target: "hi" })
      .then((data) => {
        state.pendingTranslate.delete(id);
        line.hi = data && data.text ? String(data.text) : line.en;
        tick();
      })
      .catch((err) => {
        state.pendingTranslate.delete(id);
        state.translateFailed.add(id);
        line.hi = line.en;
        logDebug("translate failed", errText(err));
        setNote("Hindi translation failed (" + errText(err).slice(0, 60) + "). Using English text.");
        tick();
      });
  }

  function requestTts(id) {
    if (state.pending.has(id) || state.audio.has(id)) return;
    const line = state.lines[id];
    if (!line || !line.hi) return;
    state.pending.add(id);
    backendPostTts({ text: line.hi, voice: state.voice, rate: DEFAULT_RATE })
      .then((buffer) => {
        state.pending.delete(id);
        return decodeAudio(buffer).then((decoded) => {
          if (!state.active) return;
          state.audio.set(id, decoded);
          tick();
        });
      })
      .catch((err) => {
        state.pending.delete(id);
        const detail = errText(err);
        logDebug("TTS failed", detail);
        if (detail.indexOf("HTTP 5") === 0) {
          setNote("Hindi voice failed (" + detail.slice(0, 60) + "). Check internet.");
        } else {
          setNote("Backend /tts failed: " + detail.slice(0, 90) + " — Is Termux backend running?");
        }
      });
  }

  // ---------------- scheduling ----------------

  function stopCurrentLine() {
    if (state.currentSource) {
      try {
        state.currentSource.onended = null;
        state.currentSource.stop();
        state.currentSource.disconnect();
      } catch (_err) {
        // ignore
      }
      state.currentSource = null;
    }
    state.currentInfo = null;
    if (state.currentId !== null) {
      state.currentId = null;
    }
  }

  function startLine(target, vt, video) {
    stopCurrentLine();
    const buffer = target._audioRef;
    if (!buffer || !state.audioCtx) return;
    const rate = Math.max(0.5, Math.min(2.5, video.playbackRate || 1));
    let offset = 0;
    let when = state.audioCtx.currentTime + 0.03;
    if (vt > target.startMs) {
      offset = (vt - target.startMs) / 1000;
    } else {
      when += (target.startMs - vt) / 1000 / rate;
    }
    if (offset >= buffer.duration / rate) return;
    const src = state.audioCtx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate;
    src.connect(state.audioCtx.destination);
    src.start(when, offset);
    state.currentSource = src;
    state.currentInfo = { id: target._id, startedAt: when, offset };
    state.currentId = target._id;
    showLine({ en: target.en, hi: target.hi });
    src.onended = () => {
      if (state.currentSource === src) {
        state.currentSource = null;
        state.currentInfo = null;
      }
    };
  }

  function tick() {
    if (!state.active) return;
    const video = getVideo();
    if (!video || !state.audioCtx || !state.lines.length) return;

    const nowVideoMs = video.currentTime * 1000;
    const vt = nowVideoMs - state.delayMs;

    // Long videos: keep memory bounded by evicting decoded audio well in the past.
    for (const i of Array.from(state.audio.keys())) {
      const line = state.lines[i];
      if (line && line.endMs < vt - 30000) state.audio.delete(i);
    }

    // Prefetch (translate -> TTS) ahead of video time, also while paused for instant start.
    let pendingTts = state.pending.size;
    let pendingTr = state.pendingTranslate.size;
    for (let i = 0; i < state.lines.length; i++) {
      const line = state.lines[i];
      if (line.endMs < vt - 1500) continue;
      if (line.startMs > vt + LOOKAHEAD_MS) break;
      if (!line.hi) {
        if (pendingTr >= MAX_PENDING_TTS) continue;
        if (state.pendingTranslate.has(i) || state.translateFailed.has(i)) continue;
        requestTranslate(i);
        pendingTr++;
        continue;
      }
      if (state.audio.has(i) || state.pending.has(i)) continue;
      if (pendingTts >= MAX_PENDING_TTS) continue;
      requestTts(i);
      pendingTts++;
    }

    if (video.paused || video.seeking) {
      if (state.currentSource) stopCurrentLine();
      setBadge("Paused", "paused");
      return;
    }

    setBadge("Live", "on");

    let target = null;
    for (let i = 0; i < state.lines.length; i++) {
      const line = state.lines[i];
      const buffer = state.audio.get(i);
      if (!buffer) continue;
      if (line.startMs - GRACE_BEFORE_MS <= vt && vt <= line.endMs + TOLERANCE_AFTER_MS) {
        if (!target || line.startMs > target.startMs) {
          target = Object.assign({}, line, { _id: i, _audioRef: buffer });
        }
      }
    }
    if (!target) return;

    if (state.currentInfo && state.currentInfo.id === target._id && state.currentSource) {
      if (state.audioCtx.currentTime > state.currentInfo.startedAt + 0.05) {
        const expected = Math.max(0, (vt - target.startMs) / 1000);
        const elapsed =
          (state.audioCtx.currentTime - state.currentInfo.startedAt) * (video.playbackRate || 1) + state.currentInfo.offset;
        if (Math.abs(expected - elapsed) > 0.7) startLine(target, vt, video);
      }
      return;
    }
    startLine(target, vt, video);
  }

  // ---------------- lifecycle ----------------

  function resetPlayback() {
    stopCurrentLine();
    state.lines = [];
    state.audio = new Map();
    state.pending = new Set();
    state.pendingTranslate = new Set();
    state.translateFailed = new Set();
    state.currentId = null;
    showLine(null);
    hiEl.textContent = "Loading captions...";
  }

  function stopDubbing(silent) {
    state.active = false;
    if (state.tickTimer) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
    if (state.watchTimer) {
      clearInterval(state.watchTimer);
      state.watchTimer = null;
    }
    stopCurrentLine();
    state.lines = [];
    state.audio.clear();
    state.pending.clear();
    state.pendingTranslate.clear();
    state.translateFailed.clear();
    if (state.videoRef && state.resumeOnPlay) {
      try {
        state.videoRef.removeEventListener("play", state.resumeOnPlay, true);
      } catch (_err) {
        // ignore
      }
    }
    state.videoRef = null;
    state.resumeOnPlay = null;
    const video = getVideo();
    if (video) {
      try {
        video.muted = state.wasMuted;
      } catch (_err) {
        // ignore
      }
    }
    startBtn.disabled = false;
    stopBtn.disabled = true;
    setBadge("Stopped", "");
    if (!silent) {
      enEl.textContent = "";
      hiEl.textContent = "Tap Start, then play the video.";
    }
    state.videoId = null;
  }

  async function startDubbing() {
    if (state.active) return;
    setNote("");
    startBtn.disabled = true;
    stopBtn.disabled = false;
    setBadge("Starting...", "");
    hiEl.textContent = "Checking local backend...";

    // Create/resume AudioContext synchronously inside the click gesture.
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!state.audioCtx) state.audioCtx = new AC();
      if (state.audioCtx.state === "suspended") await state.audioCtx.resume();
    } catch (_err) {
      setNote("Audio not available in this browser.");
      startBtn.disabled = false;
      stopBtn.disabled = true;
      setBadge("Stopped", "");
      return;
    }

    const video = await waitForVideo(5000);
    if (!video) {
      setNote("Open a YouTube video first.");
      startBtn.disabled = false;
      stopBtn.disabled = true;
      setBadge("Stopped", "");
      return;
    }

    const backend = await checkBackend();
    if (!backend.ok) {
      logDebug("backend check failed", backend.detail);
      setNote("Backend not reachable (" + backend.detail + "). In Termux run: bash run.sh");
      startBtn.disabled = false;
      stopBtn.disabled = true;
      setBadge("Stopped", "");
      hiEl.textContent = "Tap Start, then play the video.";
      return;
    }

    const videoId = getVideoId();
    if (!videoId) {
      setNote("Video id not found.");
      startBtn.disabled = false;
      stopBtn.disabled = true;
      setBadge("Stopped", "");
      return;
    }

    hiEl.textContent = "Loading captions...";
    const result = await loadCaptions(videoId);
    if (result.error) {
      setNote(result.error);
      startBtn.disabled = false;
      stopBtn.disabled = true;
      setBadge("Stopped", "");
      hiEl.textContent = "Not supported on this video.";
      return;
    }
    state.videoId = videoId;
    state.lines = result.lines;
    state.audio = new Map();
    state.pending = new Set();
    state.pendingTranslate = new Set();
    state.translateFailed = new Set();
    state.wasMuted = Boolean(video.muted);
    video.muted = true;
    state.active = true;

    // Mobile browsers may keep AudioContext suspended after async work;
    // the video "play" tap is a user gesture, so resume audio there.
    if (state.audioCtx && state.audioCtx.state === "suspended") {
      try {
        await state.audioCtx.resume();
      } catch (_err) {
        // resume will be retried on play
      }
    }
    if (state.videoRef && state.resumeOnPlay) {
      try {
        state.videoRef.removeEventListener("play", state.resumeOnPlay, true);
      } catch (_err) {
        // ignore
      }
    }
    state.videoRef = video;
    state.resumeOnPlay = () => {
      if (state.audioCtx && state.audioCtx.state === "suspended") {
        state.audioCtx.resume().catch(() => {});
      }
    };
    video.addEventListener("play", state.resumeOnPlay, true);

    showLine(null);
    hiEl.textContent = "Ready. Play the video.";
    setBadge("Ready", "on");
    startBtn.disabled = true;
    stopBtn.disabled = false;

    state.tickTimer = setInterval(tick, 100);
    state.watchTimer = setInterval(async () => {
      if (!state.active) return;
      if (getVideoId() !== state.videoId) {
        // New video in the same tab (YouTube SPA navigation)
        const id = getVideoId();
        state.wasMuted = Boolean(getVideo() && getVideo().muted);
        resetPlayback();
        const res = await loadCaptions(id);
        if (res.error) {
          setNote(res.error);
          stopDubbing(true);
          return;
        }
        state.videoId = id;
        state.lines = res.lines;
        state.audio = new Map();
        state.pending = new Set();
        state.pendingTranslate = new Set();
        state.translateFailed = new Set();
        setNote("");
        hiEl.textContent = "Ready. Play the video.";
      }
    }, 1000);
    tick();
  }

  startBtn.addEventListener("click", () => {
    startDubbing().catch((err) => {
      setNote(String((err && err.message) || err));
      stopDubbing(true);
    });
  });

  stopBtn.addEventListener("click", () => stopDubbing(false));

  voiceSel.addEventListener("change", () => {
    state.voice = voiceSel.value;
    try {
      localStorage.setItem("hdd_voice", state.voice);
    } catch (_err) {
      // ignore
    }
    if (state.active) {
      state.audio = new Map();
      state.pending = new Set();
      stopCurrentLine();
      setNote("Voice changed: next lines will use the new voice.");
      setTimeout(() => setNote(""), 2500);
    }
  });

  delayRange.addEventListener("input", () => {
    state.delayMs = Math.round(Number(delayRange.value) * 1000);
    delayVal.textContent = (state.delayMs / 1000).toFixed(1) + "s";
  });

  root.addEventListener("keydown", (e) => e.stopPropagation());
  root.addEventListener("keyup", (e) => e.stopPropagation());

  try {
    const savedVoice = localStorage.getItem("hdd_voice");
    if (savedVoice === "hi-IN-SwaraNeural" || savedVoice === "hi-IN-MadhurNeural") {
      state.voice = savedVoice;
      voiceSel.value = savedVoice;
    }
  } catch (_err) {
    // ignore
  }
})();
