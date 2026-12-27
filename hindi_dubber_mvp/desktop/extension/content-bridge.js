(() => {
  if (window.top !== window) return;

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "hd-timing") return;
    if (data.kind === "captions") {
      chrome.runtime
        .sendMessage({
          to: "offscreen",
          type: "captions",
          events: data.events || null,
          videoId: data.videoId || null,
          error: data.error || null,
        })
        .catch(() => {});
    } else if (data.kind === "video-state") {
      chrome.runtime
        .sendMessage({
          to: "offscreen",
          type: "video-state",
          timeMs: data.timeMs,
          paused: data.paused,
          rate: data.rate,
          seeking: data.seeking,
        })
        .catch(() => {});
    } else if (data.kind === "video-control" && data.action === "play") {
      chrome.runtime.sendMessage({ to: "background", type: "auto-play" }).catch(() => {});
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.to !== "content") return;
    if (msg.type === "track" || msg.type === "untrack") {
      window.postMessage({ source: "hd-bridge", command: msg.type }, "*");
    }
  });
})();
