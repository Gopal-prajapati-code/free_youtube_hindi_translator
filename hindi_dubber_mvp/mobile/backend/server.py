from __future__ import annotations

import asyncio
import json
import logging
import re
import sys
import time
import urllib.parse
import urllib.request
from collections import OrderedDict
from contextlib import suppress

for _stream in (sys.stdout, sys.stderr):
    with suppress(Exception):
        _stream.reconfigure(encoding="utf-8", errors="replace")

import edge_tts
import uvicorn
import yt_dlp
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("hindi-dubber-mobile")
logging.getLogger("edge_tts").setLevel(logging.WARNING)
logging.getLogger("yt_dlp").setLevel(logging.ERROR)

HOST = "127.0.0.1"
PORT = 8765

VOICES = {
    "female": "hi-IN-SwaraNeural",
    "male": "hi-IN-MadhurNeural",
}
DEFAULT_VOICE = VOICES["female"]
DEFAULT_RATE = "+12%"
MAX_TEXT_LEN = 600
MAX_CACHE_ITEMS = 300
TTS_TIMEOUT_S = 20

cache: "OrderedDict[str, bytes]" = OrderedDict()
tts_sem = asyncio.Semaphore(3)

CAPTION_CACHE_TTL_S = 600
CAPTION_MAX_LINE_CHARS = 150
CAPTION_MAX_LINE_MS = 6000
caption_cache: dict[str, tuple[float, list]] = {}
translate_cache: "OrderedDict[str, str]" = OrderedDict()
BROWSER_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/130.0 Safari/537.36"
    ),
    "Accept-Language": "en-US,en;q=0.9",
}
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,20}$")


class TtsRequest(BaseModel):
    text: str
    voice: str | None = None
    rate: str | None = None


class TranslateRequest(BaseModel):
    text: str
    target: str = "hi"


async def synthesize(text: str, voice: str, rate: str) -> bytes:
    communicate = edge_tts.Communicate(text, voice=voice, rate=rate)
    parts: list[bytes] = []
    async for chunk in communicate.stream():
        if chunk["type"] == "audio":
            parts.append(chunk["data"])
    return b"".join(parts)


def cache_get(key: str) -> bytes | None:
    data = cache.get(key)
    if data is not None:
        cache.move_to_end(key)
    return data


def cache_put(key: str, data: bytes):
    cache[key] = data
    cache.move_to_end(key)
    while len(cache) > MAX_CACHE_ITEMS:
        cache.popitem(last=False)


def _http_get_json(url: str, timeout: int = 25):
    req = urllib.request.Request(url, headers=BROWSER_HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as res:
        data = res.read()
    if not data:
        return None
    return json.loads(data.decode("utf-8", errors="replace"))


def _pick_caption_url(info: dict, lang: str) -> str | None:
    for store in (info.get("subtitles") or {}, info.get("automatic_captions") or {}):
        candidates = store.get(lang)
        if not candidates:
            for key, value in store.items():
                if key == lang or key.startswith(lang + "-"):
                    candidates = value
                    break
        if not candidates:
            continue
        for fmt in candidates:
            if isinstance(fmt, dict) and fmt.get("ext") == "json3" and fmt.get("url"):
                return fmt["url"]
    return None


def _json3_to_events(data) -> list[dict]:
    events = []
    if not isinstance(data, dict):
        return events
    for ev in data.get("events") or []:
        if not isinstance(ev, dict):
            continue
        segs = ev.get("segs")
        if not isinstance(segs, list):
            continue
        text = "".join(str(s.get("utf8", "")) for s in segs if isinstance(s, dict))
        text = re.sub(r"\s+", " ", text.replace("\n", " ")).strip()
        if not text:
            continue
        events.append(
            {
                "tStartMs": int(ev.get("tStartMs", 0) or 0),
                "dDurationMs": int(ev.get("dDurationMs", 0) or 0),
                "segs": [{"utf8": text}],
            }
        )
    return events


def _merge_caption_events(events: list[dict]) -> list[dict]:
    lines: list[dict] = []
    buf: list[str] = []
    start: int | None = None
    end: int | None = None

    def flush():
        nonlocal buf, start, end
        if buf and start is not None:
            text = re.sub(r"\s+", " ", " ".join(buf)).strip()
            if text:
                lines.append({"startMs": int(start), "endMs": int(end or start), "en": text})
        buf = []
        start = None
        end = None

    for ev in events:
        text = "".join(str(s.get("utf8", "")) for s in ev.get("segs", []) if isinstance(s, dict)).strip()
        if not text:
            continue
        t0 = int(ev.get("tStartMs", 0))
        t1 = t0 + max(int(ev.get("dDurationMs", 0)), 0)
        if start is None:
            start = t0
        end = max(end or 0, t1)
        buf.append(text)
        joined = " ".join(buf)
        ends_sentence = bool(re.search(r"[.!?\u2026][\"')\]]?$", text))
        if ends_sentence or len(joined) >= CAPTION_MAX_LINE_CHARS or (end - start) >= CAPTION_MAX_LINE_MS:
            flush()
    flush()
    return lines


def fetch_caption_lines_sync(video_id: str) -> list[dict]:
    """Fetch English captions for a YouTube video using yt-dlp (bypasses browser timedtext limits)."""
    now = time.time()
    cached = caption_cache.get(video_id)
    if cached and now - cached[0] < CAPTION_CACHE_TTL_S:
        return cached[1]

    opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "noplaylist": True,
        "socket_timeout": 20,
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
    if not isinstance(info, dict):
        return []
    url = _pick_caption_url(info, "en")
    if not url:
        log.info("No English caption track for %s", video_id)
        return []
    data = _http_get_json(url)
    events = _json3_to_events(data)
    lines = _merge_caption_events(events)
    caption_cache[video_id] = (now, lines)
    log.info("Captions for %s: %d events -> %d lines", video_id, len(events), len(lines))
    return lines


def translate_sync(text: str, target: str) -> str:
    key = f"{target}|{text}"
    if key in translate_cache:
        translate_cache.move_to_end(key)
        return translate_cache[key]
    query = urllib.parse.quote(text)
    url = (
        "https://translate.googleapis.com/translate_a/single"
        f"?client=gtx&sl=en&tl={urllib.parse.quote(target)}&dt=t&q={query}"
    )
    data = _http_get_json(url, timeout=15)
    result = ""
    if isinstance(data, list) and data and isinstance(data[0], list):
        result = "".join(part[0] for part in data[0] if isinstance(part, list) and part and part[0])
    result = re.sub(r"\s+", " ", result).strip()
    if result:
        translate_cache[key] = result
        translate_cache.move_to_end(key)
        while len(translate_cache) > 2000:
            translate_cache.popitem(last=False)
    return result


app = FastAPI(title="Hindi Dubber Mobile Backend")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


@app.middleware("http")
async def allow_private_network(request, call_next):
    response = await call_next(request)
    # Chrome Private Network Access: an HTTPS public page (youtube.com) fetching
    # http://127.0.0.1 needs this header on the CORS preflight/response.
    response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response


@app.get("/health")
async def health():
    return {
        "ready": True,
        "voices": VOICES,
        "defaultVoice": DEFAULT_VOICE,
        "cacheItems": len(cache),
        "version": "0.3.0",
    }


@app.get("/captions")
async def captions(v: str):
    video_id = (v or "").strip()
    if not VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=400, detail="invalid video id")
    try:
        lines = await asyncio.wait_for(asyncio.to_thread(fetch_caption_lines_sync, video_id), timeout=45)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="caption fetch timed out (check internet)")
    except Exception as exc:
        log.exception("caption fetch failed")
        raise HTTPException(status_code=502, detail=f"caption fetch failed: {exc}")
    if not lines:
        raise HTTPException(status_code=404, detail="no English captions for this video")
    return {"videoId": video_id, "lines": lines, "count": len(lines)}


@app.post("/translate")
async def translate(req: TranslateRequest):
    text = re.sub(r"\s+", " ", (req.text or "")).strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is empty")
    target = req.target if req.target in ("hi", "mr", "gu", "ta", "te", "bn", "ur") else "hi"
    try:
        result = await asyncio.wait_for(asyncio.to_thread(translate_sync, text[:1500], target), timeout=20)
    except Exception as exc:
        log.exception("translate failed")
        raise HTTPException(status_code=502, detail=f"translation failed: {exc}")
    if not result:
        raise HTTPException(status_code=502, detail="empty translation")
    return {"text": result, "target": target}


@app.post("/tts")
async def tts(req: TtsRequest):
    text = re.sub(r"\s+", " ", (req.text or "")).strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is empty")
    if len(text) > MAX_TEXT_LEN:
        text = text[:MAX_TEXT_LEN]

    voice = req.voice if req.voice in VOICES.values() else DEFAULT_VOICE
    rate = req.rate if isinstance(req.rate, str) and re.fullmatch(r"[+-]\d{1,3}%", req.rate) else DEFAULT_RATE

    key = f"{voice}|{rate}|{text}"
    cached = cache_get(key)
    if cached is not None:
        return Response(content=cached, media_type="audio/mpeg", headers={"X-Cache": "hit"})

    started = time.perf_counter()
    try:
        async with tts_sem:
            audio = await asyncio.wait_for(synthesize(text, voice, rate), timeout=TTS_TIMEOUT_S)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="Hindi voice timed out (check internet)")
    except Exception as exc:
        log.exception("TTS failed")
        raise HTTPException(status_code=502, detail=f"Hindi voice failed: {exc}")

    if not audio:
        raise HTTPException(status_code=502, detail="Empty audio returned")

    cache_put(key, audio)
    log.info("TTS %.1fs %.0fKB voice=%s text=%s", time.perf_counter() - started, len(audio) / 1024, voice, text[:60])
    return Response(content=audio, media_type="audio/mpeg", headers={"X-Cache": "miss"})


if __name__ == "__main__":
    uvicorn.run(app, host=HOST, port=PORT, log_level="warning")
