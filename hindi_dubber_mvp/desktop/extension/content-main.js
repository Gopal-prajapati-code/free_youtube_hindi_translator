(() => {
  if (window.top !== window) return;

  const MARK = "hd-timing";
  const EVENTS = ["play", "playing", "pause", "seeking", "seeked", "ratechange", "ended", "loadeddata", "waiting"];

  let tracking = false;
  let videoEl = null;
  let pollTimer = null;
  let captionsKey = null;
  let lastStateKey = "";

  function post(payload) {
    window.postMessage(Object.assign({ source: MARK }, payload), "*");
  }

  function getVideo() {
    return document.querySelector("video.html5-main-video") || document.querySelector("video");
  }

  function getKey() {
    const params = new URLSearchParams(location.search);
    return location.pathname + "|" + (params.get("v") || "");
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

  function findCaptionTrack() {
    const candidates = [];
    try {
      if (window.ytInitialPlayerResponse) candidates.push(window.ytInitialPlayerResponse);
    } catch (_err) {
      // ignore
    }
    try {
      const player = document.getElementById("movie_player");
      if (player && typeof player.getPlayerResponse === "function") {
        candidates.push(player.getPlayerResponse());
      }
    } catch (_err) {
      // ignore
    }
    try {
      const args = window.ytplayer && window.ytplayer.config && window.ytplayer.config.args;
      if (args && args.player_response) {
        candidates.push(typeof args.player_response === "string" ? JSON.parse(args.player_response) : args.player_response);
      }
    } catch (_err) {
      // ignore
    }
    for (const resp of candidates) {
      if (!resp || !resp.captions) continue;
      const list = resp.captions.playerCaptionsTracklistRenderer;
      const tracks = list && list.captionTracks;
      if (!Array.isArray(tracks) || !tracks.length) continue;
      const manual = tracks.find((t) => t && t.languageCode === "en" && t.kind !== "asr");
      const auto = tracks.find((t) => t && t.languageCode === "en");
      const other = tracks.find((t) => t && typeof t.languageCode === "string" && t.languageCode.startsWith("en"));
      const track = manual || auto || other;
      if (track && track.baseUrl) return track;
    }
    return null;
  }

  async function loadCaptions() {
    const videoId = getVideoId();
    try {
      const track = findCaptionTrack();
      if (!track) {
        post({ kind: "captions", events: null, videoId, error: "no english caption track" });
        return;
      }
      const url = track.baseUrl + (track.baseUrl.indexOf("fmt=") === -1 ? "&fmt=json3" : "");
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      const events = [];
      if (data && Array.isArray(data.events)) {
        for (const ev of data.events) {
          if (!ev || !Array.isArray(ev.segs)) continue;
          const text = ev.segs.map((s) => (s && s.utf8) || "").join("").replace(/\s+/g, " ").trim();
          if (!text) continue;
          events.push({
            tStartMs: ev.tStartMs || 0,
            dDurationMs: ev.dDurationMs || 0,
            segs: [{ utf8: text }],
          });
        }
      }
      if (!events.length) throw new Error("empty captions");
      post({ kind: "captions", events, videoId, lang: track.languageCode, auto: track.kind === "asr" });
    } catch (err) {
      post({ kind: "captions", events: null, videoId, error: String((err && err.message) || err) });
    }
  }

  function sendState(force) {
    const v = getVideo();
    if (!v) return;
    const payload = {
      kind: "video-state",
      timeMs: Math.round((v.currentTime || 0) * 1000),
      paused: Boolean(v.paused),
      rate: v.playbackRate || 1,
      seeking: Boolean(v.seeking),
    };
    const key = payload.timeMs + "|" + payload.paused + "|" + payload.rate + "|" + payload.seeking;
    if (!force && key === lastStateKey) return;
    lastStateKey = key;
    post(payload);
  }

  function onVideoEvent() {
    sendState(true);
  }

  function attachVideo(v) {
    if (videoEl === v) return;
    detachVideo();
    videoEl = v;
    for (const name of EVENTS) {
      v.addEventListener(name, onVideoEvent, true);
    }
  }

  function detachVideo() {
    if (!videoEl) return;
    for (const name of EVENTS) {
      videoEl.removeEventListener(name, onVideoEvent, true);
    }
    videoEl = null;
  }

  function maybeLoadCaptions() {
    const key = getKey();
    if (captionsKey !== key) {
      captionsKey = key;
      lastStateKey = "";
      loadCaptions();
    }
  }

  function startTracking() {
    tracking = true;
    const v = getVideo();
    if (v) attachVideo(v);
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (!tracking) return;
      const current = getVideo();
      if (current && current !== videoEl) attachVideo(current);
      maybeLoadCaptions();
      if (current && !current.paused) sendState(false);
    }, 250);
    sendState(true);
    maybeLoadCaptions();
  }

  function stopTracking() {
    tracking = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    captionsKey = null;
    lastStateKey = "";
    detachVideo();
  }

  // Lightweight always-on watcher: tells the extension when the video starts
  // playing, so it can auto-start even before manual tracking is enabled.
  let watchedVideo = null;

  function onAutoPlay() {
    if (!tracking) post({ kind: "video-control", action: "play" });
  }

  function attachAutoWatch(v) {
    if (!v || watchedVideo === v) return;
    if (watchedVideo) watchedVideo.removeEventListener("play", onAutoPlay, true);
    watchedVideo = v;
    watchedVideo.addEventListener("play", onAutoPlay, true);
  }

  setInterval(() => {
    try {
      attachAutoWatch(getVideo());
    } catch (_err) {
      // ignore
    }
  }, 800);

  setTimeout(() => {
    try {
      attachAutoWatch(getVideo());
    } catch (_err) {
      // ignore
    }
  }, 1000);

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "hd-bridge") return;
    if (data.command === "track") startTracking();
    else if (data.command === "untrack") stopTracking();
  });

  document.addEventListener("yt-navigate-finish", () => {
    if (!tracking) return;
    lastStateKey = "";
    sendState(true);
    maybeLoadCaptions();
  });
})();
