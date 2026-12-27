from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
import sys
import time
from contextlib import asynccontextmanager, suppress

os.environ.setdefault("ARGOS_CHUNK_TYPE", "MINISBD")
for _stream in (sys.stdout, sys.stderr):
    with suppress(Exception):
        _stream.reconfigure(encoding="utf-8", errors="replace")

import edge_tts
import numpy as np
import uvicorn
from argostranslate import package as argos_package
from argostranslate import translate as argos_translate
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from faster_whisper import WhisperModel

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("hindi-dubber")
logging.getLogger("argostranslate").setLevel(logging.WARNING)
logging.getLogger("faster_whisper").setLevel(logging.WARNING)

HOST = "127.0.0.1"
PORT = 8765
SAMPLE_RATE = 16000
MODEL_SIZE = "base.en"
COMPUTE_TYPE = "int8"
CPU_THREADS = 4

VOICES = {
    "female": "hi-IN-SwaraNeural",
    "male": "hi-IN-MadhurNeural",
}
DEFAULT_VOICE = VOICES["female"]
DEFAULT_RATE = "+12%"

CAPTION_LOOKAHEAD_MS = 10000
CAPTION_PAST_GRACE_MS = 1500
CAPTION_MAX_LINE_CHARS = 150
CAPTION_MAX_LINE_MS = 6000
MODE_DECISION_TIMEOUT_S = 2.0

engines: dict = {"model": None, "argos_ready": False, "error": None}


class SpeechSegmenter:
    """Energy based VAD with endpointing on trailing silence."""

    def __init__(
        self,
        sample_rate: int = SAMPLE_RATE,
        threshold: float = 0.010,
        silence_ms: int = 400,
        min_speech_ms: int = 250,
        max_segment_ms: int = 4000,
        preroll_ms: int = 250,
    ):
        self.sample_rate = sample_rate
        self.threshold = threshold
        self.silence_samples = int(sample_rate * silence_ms / 1000)
        self.min_speech_samples = int(sample_rate * min_speech_ms / 1000)
        self.max_segment_samples = int(sample_rate * max_segment_ms / 1000)
        self.preroll_samples = int(sample_rate * preroll_ms / 1000)
        self.pre_roll = np.zeros(0, dtype=np.float32)
        self.chunks: list[np.ndarray] = []
        self.segment_len = 0
        self.silence_len = 0
        self.active = False

    def _reset(self):
        self.chunks = []
        self.segment_len = 0
        self.silence_len = 0
        self.active = False

    def _flush(self) -> np.ndarray | None:
        if not self.chunks:
            self._reset()
            return np.zeros(0, dtype=np.float32)
        audio = np.concatenate(self.chunks)
        self._reset()
        return audio

    def feed(self, samples: np.ndarray) -> list[np.ndarray]:
        out: list[np.ndarray] = []
        if samples.size == 0:
            return out
        rms = float(np.sqrt(np.mean(samples ** 2)))
        is_speech = rms >= self.threshold

        if not self.active:
            if is_speech:
                self.active = True
                self.chunks = [self.pre_roll, samples] if self.pre_roll.size else [samples]
                self.segment_len = sum(len(c) for c in self.chunks)
                self.silence_len = 0
                self.pre_roll = np.zeros(0, dtype=np.float32)
            else:
                joined = np.concatenate((self.pre_roll, samples)) if self.pre_roll.size else samples
                if joined.size > self.preroll_samples:
                    joined = joined[-self.preroll_samples:]
                self.pre_roll = joined.astype(np.float32, copy=False)
            return out

        self.chunks.append(samples)
        self.segment_len += samples.size
        if is_speech:
            self.silence_len = 0
        else:
            self.silence_len += samples.size

        if self.silence_len >= self.silence_samples:
            if self.segment_len - self.silence_len >= self.min_speech_samples:
                audio = self._flush()
                if audio is not None:
                    out.append(audio)
            else:
                self._reset()
        elif self.segment_len >= self.max_segment_samples:
            audio = self._flush()
            if audio is not None:
                out.append(audio)
        return out

    def flush(self) -> np.ndarray | None:
        if not self.active:
            return None
        audio = self._flush()
        if audio is None or audio.size < self.min_speech_samples:
            return None
        return audio


def merge_caption_events(events: list) -> list[dict]:
    """Merge short YouTube caption events into natural timed sentences."""
    lines: list[dict] = []
    buf: list[str] = []
    start: int | None = None
    end: int | None = None

    def flush_line():
        nonlocal buf, start, end
        if buf and start is not None:
            text = re.sub(r"\s+", " ", " ".join(buf)).strip()
            if text:
                lines.append({"startMs": int(start), "endMs": int(end or start), "en": text})
        buf = []
        start = None
        end = None

    for ev in events:
        if not isinstance(ev, dict):
            continue
        segs = ev.get("segs")
        if not isinstance(segs, list):
            continue
        text = "".join(str(s.get("utf8", "")) for s in segs if isinstance(s, dict))
        text = re.sub(r"\s+", " ", text.replace("\n", " ")).strip()
        if not text:
            continue
        try:
            t0 = int(ev.get("tStartMs", 0))
            dur = int(ev.get("dDurationMs", 0))
        except (TypeError, ValueError):
            continue
        t1 = t0 + max(dur, 0)
        if start is None:
            start = t0
        end = max(end or 0, t1)
        buf.append(text)
        joined = " ".join(buf)
        ends_sentence = bool(re.search(r"[.!?…][\"')\]]?$", text))
        if ends_sentence or len(joined) >= CAPTION_MAX_LINE_CHARS or (end - start) >= CAPTION_MAX_LINE_MS:
            flush_line()
    flush_line()
    return lines


def load_engines():
    try:
        log.info("Loading faster-whisper '%s' (%s, %s threads)...", MODEL_SIZE, COMPUTE_TYPE, CPU_THREADS)
        engines["model"] = WhisperModel(
            MODEL_SIZE,
            device="cpu",
            compute_type=COMPUTE_TYPE,
            cpu_threads=CPU_THREADS,
        )
        log.info("Whisper model loaded.")
    except Exception as exc:
        engines["error"] = f"Whisper model load failed: {exc}"
        log.exception("Whisper load failed")
        return

    try:
        installed = argos_package.get_installed_packages()
        if not any(p.from_code == "en" and p.to_code == "hi" for p in installed):
            log.info("Argos English->Hindi package missing, installing...")
            argos_package.update_package_index()
            available = argos_package.get_available_packages()
            match = next((p for p in available if p.from_code == "en" and p.to_code == "hi"), None)
            if match is None:
                raise RuntimeError("English->Hindi package not found in Argos index.")
            argos_package.install_from_path(match.download())
            log.info("Argos English->Hindi package installed.")
        engines["argos_ready"] = True
    except Exception as exc:
        engines["error"] = (
            "Argos English->Hindi package is not ready. "
            "Run 'python setup_models.py' inside backend folder. "
            f"Details: {exc}"
        )
        log.exception("Argos setup failed")


def transcribe(audio: np.ndarray) -> str:
    model: WhisperModel = engines["model"]
    segments, _info = model.transcribe(
        audio,
        language="en",
        beam_size=1,
        vad_filter=True,
        condition_on_previous_text=False,
        no_speech_threshold=0.6,
        without_timestamps=True,
    )
    return " ".join(segment.text.strip() for segment in segments).strip()


def to_hindi(text: str) -> str:
    translated = argos_translate.translate(text, "en", "hi")
    return (translated or "").strip()


async def synthesize(text: str, voice: str, rate: str) -> bytes:
    communicate = edge_tts.Communicate(text, voice=voice, rate=rate)
    parts: list[bytes] = []
    async for chunk in communicate.stream():
        if chunk["type"] == "audio":
            parts.append(chunk["data"])
    return b"".join(parts)


class DubbingSession:
    """One WebSocket client. Supports captions-timed mode and audio fallback mode."""

    def __init__(self, ws: WebSocket):
        self.ws = ws
        self.voice = DEFAULT_VOICE
        self.rate = DEFAULT_RATE
        self.mode = "pending"  # pending -> captions | audio
        self.segmenter = SpeechSegmenter()
        self.segments: asyncio.Queue[np.ndarray] = asyncio.Queue()
        self.tts_queue: asyncio.Queue[tuple[int, str]] = asyncio.Queue()
        self.send_lock = asyncio.Lock()
        self.closed = False
        self.seq = 0

        # captions mode state
        self.lines: list[dict] = []
        self.line_cache: dict[int, dict] = {}
        self.video_ms = 0
        self.video_paused = True
        self.video_rate = 1.0
        # Pre-generate the first lines before the video starts so Hindi audio
        # begins immediately on play. Once playback has started, pausing stops
        # all further translation/TTS until resume.
        self.prefetch_paused = True

        self.worker = asyncio.create_task(self._process_loop())
        self.tts_worker = asyncio.create_task(self._tts_loop())
        self.caption_task = asyncio.create_task(self._caption_loop())
        self.mode_task = asyncio.create_task(self._mode_timeout())

    async def send(self, payload: dict):
        if self.closed:
            return
        async with self.send_lock:
            try:
                await self.ws.send_text(json.dumps(payload, ensure_ascii=False))
            except Exception:
                self.closed = True

    async def _mode_timeout(self):
        try:
            await asyncio.sleep(MODE_DECISION_TIMEOUT_S)
        except asyncio.CancelledError:
            return
        if self.mode == "pending":
            await self._set_mode("audio")

    async def _set_mode(self, mode: str):
        if self.mode == mode:
            return
        self.mode = mode
        if self.mode == "captions":
            self.segmenter = SpeechSegmenter()
            self._drain_segments()
        await self.send({"type": "mode", "mode": mode})
        log.info("Mode: %s", mode)

    def _drain_segments(self):
        while not self.segments.empty():
            try:
                self.segments.get_nowait()
                self.segments.task_done()
            except asyncio.QueueEmpty:
                break

    # ---------- incoming -----------------

    def handle_audio(self, data: bytes):
        if self.mode == "captions":
            return
        if not data or len(data) % 2:
            return
        pcm = np.frombuffer(data, dtype=np.int16)
        if pcm.size == 0:
            return
        samples = pcm.astype(np.float32) / 32768.0
        for segment in self.segmenter.feed(samples):
            self._enqueue_segment(segment)

    def _enqueue_segment(self, segment: np.ndarray):
        while self.segments.qsize() >= 1:
            try:
                self.segments.get_nowait()
                self.segments.task_done()
                log.info("Dropped a stale audio segment to keep latency low.")
            except asyncio.QueueEmpty:
                break
        self.segments.put_nowait(segment)

    async def handle_control(self, msg: dict):
        mtype = msg.get("type")
        if mtype == "config":
            voice = msg.get("voice")
            rate = msg.get("rate")
            changed = False
            if voice in VOICES.values() and voice != self.voice:
                self.voice = voice
                changed = True
            if isinstance(rate, str) and re.fullmatch(r"[+-]\d{1,3}%", rate) and rate != self.rate:
                self.rate = rate
                changed = True
            if changed:
                for idx, entry in self.line_cache.items():
                    line = self.lines[idx] if idx < len(self.lines) else None
                    if entry.get("audio_b64") and line and line["startMs"] >= self.video_ms - 500:
                        entry["audio_b64"] = None
            await self.send({"type": "config", "voice": self.voice, "rate": self.rate})

        elif mtype == "captions":
            events = msg.get("events")
            if isinstance(events, list):
                lines = merge_caption_events(events)
            else:
                lines = []
            if lines:
                self.lines = lines
                self.line_cache = {}
                self.seq = 0
                self.prefetch_paused = True
                await self.send({"type": "reset"})
                await self._set_mode("captions")
                log.info("Received %d caption lines (video %sms).", len(lines), msg.get("videoMs"))
            else:
                await self._set_mode("audio")

        elif mtype in ("captions-failed",):
            await self._set_mode("audio")

        elif mtype == "mode":
            mode = msg.get("mode")
            if mode in ("audio", "captions"):
                await self._set_mode(mode)

        elif mtype == "video-state":
            try:
                self.video_ms = int(msg.get("timeMs", self.video_ms))
            except (TypeError, ValueError):
                pass
            self.video_paused = bool(msg.get("paused", self.video_paused))
            if not self.video_paused:
                self.prefetch_paused = False
            try:
                self.video_rate = float(msg.get("rate", self.video_rate)) or 1.0
            except (TypeError, ValueError):
                self.video_rate = 1.0
            if self.mode == "audio" and (self.video_paused or msg.get("seeking")):
                self.segmenter = SpeechSegmenter()
                self._drain_segments()

        elif mtype == "flush":
            segment = self.segmenter.flush()
            if segment is not None:
                self._enqueue_segment(segment)

    # ---------- audio pipeline (fallback mode) -----------------

    async def _process_loop(self):
        while True:
            audio = await self.segments.get()
            try:
                if self.mode != "audio":
                    continue
                await self._handle_segment(audio)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.exception("Segment processing failed")
                await self.send({"type": "error", "message": f"Processing failed: {exc}"})
            finally:
                self.segments.task_done()

    async def _handle_segment(self, audio: np.ndarray):
        if audio.size < SAMPLE_RATE * 0.25:
            return
        self.seq += 1
        seg_id = self.seq
        started = time.perf_counter()
        english = await asyncio.to_thread(transcribe, audio)
        if self.mode != "audio":
            return
        if not english or len(english) < 2:
            return
        hindi = await asyncio.to_thread(to_hindi, english)
        if not hindi:
            return

        await self.send({"type": "segment", "id": seg_id, "en": english, "hi": hindi})
        log.info("EN: %s", english)
        log.info("HI: %s", hindi)
        log.info("Text segment %d ready in %.1fs; queued for voice.", seg_id, time.perf_counter() - started)

        while self.tts_queue.qsize() >= 2:
            try:
                dropped_id, _ = self.tts_queue.get_nowait()
                self.tts_queue.task_done()
                log.info("Dropped stale TTS segment %d.", dropped_id)
            except asyncio.QueueEmpty:
                break
        self.tts_queue.put_nowait((seg_id, hindi))

    async def _tts_loop(self):
        while True:
            seg_id, hindi = await self.tts_queue.get()
            try:
                if self.mode != "audio":
                    continue
                started = time.perf_counter()
                try:
                    audio_bytes = await asyncio.wait_for(
                        synthesize(hindi, self.voice, self.rate), timeout=20
                    )
                except asyncio.TimeoutError:
                    await self.send({"type": "error", "message": "Hindi voice generation timed out (check internet)."})
                    continue
                except Exception as exc:
                    await self.send({"type": "error", "message": f"Hindi voice failed: {exc}"})
                    continue

                if audio_bytes:
                    await self.send(
                        {
                            "type": "tts",
                            "id": seg_id,
                            "mime": "audio/mpeg",
                            "audio": base64.b64encode(audio_bytes).decode("ascii"),
                        }
                    )
                    log.info("TTS segment %d ready in %.1fs (%.1fKB)", seg_id, time.perf_counter() - started, len(audio_bytes) / 1024)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("TTS worker error")
            finally:
                self.tts_queue.task_done()

    # ---------- captions pipeline -----------------

    async def _caption_loop(self):
        while True:
            await asyncio.sleep(0.15)
            try:
                if self.mode != "captions" or not self.lines:
                    continue
                if self.video_paused and not self.prefetch_paused:
                    continue
                window_start = self.video_ms
                for idx, line in enumerate(self.lines):
                    if line["endMs"] < window_start - CAPTION_PAST_GRACE_MS:
                        continue
                    if line["startMs"] > window_start + CAPTION_LOOKAHEAD_MS:
                        break
                    entry = self.line_cache.get(idx)
                    if entry is None:
                        entry = {"en": line["en"], "hi": None, "audio_b64": None}
                        self.line_cache[idx] = entry

                    if entry["hi"] is None:
                        hi = await asyncio.to_thread(to_hindi, line["en"])
                        entry["hi"] = hi or ""
                        await self.send(
                            {
                                "type": "line",
                                "id": idx,
                                "startMs": line["startMs"],
                                "endMs": line["endMs"],
                                "en": line["en"],
                                "hi": entry["hi"],
                            }
                        )
                        if entry["hi"]:
                            log.info("C%d [%.1f-%.1fs] EN: %s", idx, line["startMs"] / 1000, line["endMs"] / 1000, line["en"])
                            log.info("C%d HI: %s", idx, entry["hi"])

                    if entry["hi"] and entry["audio_b64"] is None:
                        started = time.perf_counter()
                        try:
                            audio_bytes = await asyncio.wait_for(
                                synthesize(entry["hi"], self.voice, self.rate), timeout=20
                            )
                        except asyncio.TimeoutError:
                            await self.send({"type": "error", "message": "Hindi voice generation timed out (check internet)."})
                            await asyncio.sleep(1.0)
                            continue
                        except Exception as exc:
                            await self.send({"type": "error", "message": f"Hindi voice failed: {exc}"})
                            await asyncio.sleep(1.0)
                            continue
                        if audio_bytes:
                            entry["audio_b64"] = base64.b64encode(audio_bytes).decode("ascii")
                            await self.send(
                                {
                                    "type": "tts",
                                    "id": idx,
                                    "mime": "audio/mpeg",
                                    "audio": entry["audio_b64"],
                                }
                            )
                            log.info("C%d voice ready in %.1fs (%.1fKB)", idx, time.perf_counter() - started, len(audio_bytes) / 1024)

                    # Video seeked far while we were generating: re-evaluate window.
                    if abs(self.video_ms - window_start) > 4000:
                        break

                # Long videos (hours): keep memory bounded by dropping cached
                # audio for lines well in the past. It is re-synthesized if the
                # user seeks back.
                for old_idx, old_entry in self.line_cache.items():
                    if old_entry.get("audio_b64") and self.lines[old_idx]["endMs"] < self.video_ms - 30000:
                        old_entry["audio_b64"] = None
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("Caption loop error")
                await asyncio.sleep(0.5)

    async def aclose(self):
        self.closed = True
        tasks = (self.worker, self.tts_worker, self.caption_task, self.mode_task)
        for task in tasks:
            task.cancel()
        for task in tasks:
            with suppress(asyncio.CancelledError):
                await task


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await asyncio.to_thread(load_engines)
    yield


app = FastAPI(title="Hindi Dubber Backend", lifespan=lifespan)


@app.get("/health")
async def health():
    return {
        "ready": engines["model"] is not None and bool(engines["argos_ready"]),
        "whisper": engines["model"] is not None,
        "argos": bool(engines["argos_ready"]),
        "error": engines["error"],
        "model": MODEL_SIZE,
        "voices": VOICES,
    }


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    if engines["model"] is None or not engines["argos_ready"]:
        await ws.send_text(json.dumps({"type": "error", "message": engines["error"] or "Backend not ready."}))
        await ws.close(code=1011)
        return

    session = DubbingSession(ws)
    log.info("Client connected.")
    await session.send({"type": "ready", "voices": VOICES, "voice": session.voice, "model": MODEL_SIZE})
    try:
        while True:
            message = await ws.receive()
            if message["type"] == "websocket.disconnect":
                break
            if message.get("bytes") is not None:
                session.handle_audio(message["bytes"])
            elif message.get("text") is not None:
                try:
                    payload = json.loads(message["text"])
                except json.JSONDecodeError:
                    continue
                if isinstance(payload, dict):
                    await session.handle_control(payload)
    except WebSocketDisconnect:
        pass
    finally:
        await session.aclose()
        log.info("Client disconnected.")


if __name__ == "__main__":
    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
