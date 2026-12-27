from __future__ import annotations

import asyncio
import logging
import re
import sys
import time
from collections import OrderedDict
from contextlib import suppress

for _stream in (sys.stdout, sys.stderr):
    with suppress(Exception):
        _stream.reconfigure(encoding="utf-8", errors="replace")

import edge_tts
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("hindi-dubber-mobile")
logging.getLogger("edge_tts").setLevel(logging.WARNING)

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


class TtsRequest(BaseModel):
    text: str
    voice: str | None = None
    rate: str | None = None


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
    return {"ready": True, "voices": VOICES, "defaultVoice": DEFAULT_VOICE, "cacheItems": len(cache)}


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
