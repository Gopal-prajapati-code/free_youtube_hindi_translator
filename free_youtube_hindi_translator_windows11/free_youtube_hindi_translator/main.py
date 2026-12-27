import asyncio
import os
import queue
import re
import threading
import time
from math import gcd
from pathlib import Path

import numpy as np
import sounddevice as sd
from scipy.signal import resample_poly
import edge_tts
import pygame
from faster_whisper import WhisperModel
from argostranslate import translate as argos_translate

SAMPLE_RATE = 16000
CHUNK_SECONDS = 8
MODEL_SIZE = "base.en"
OUTPUT_DIR = Path("output")
OUTPUT_DIR.mkdir(exist_ok=True)

audio_queue = queue.Queue()
speech_queue = queue.Queue()
stop_event = threading.Event()
current_device_rate = [48000]


def list_input_devices():
    print("\nAvailable recording devices:")
    for i, device in enumerate(sd.query_devices()):
        if device["max_input_channels"] > 0:
            print(f"  [{i}] {device['name']} (inputs: {device['max_input_channels']})")


def choose_input_device():
    devices = sd.query_devices()
    for i, device in enumerate(devices):
        if device["max_input_channels"] > 0 and "CABLE Output" in device["name"]:
            print(f"\nUsing VB-CABLE capture device: {device['name']}")
            return i

    list_input_devices()
    while True:
        try:
            index = int(input("\nEnter the device number for 'CABLE Output': ").strip())
            if devices[index]["max_input_channels"] > 0:
                return index
        except (ValueError, IndexError):
            pass
        print("Invalid device number. Try again.")


def audio_callback(indata, frames, time_info, status):
    if status:
        print(f"\nAudio status: {status}")
    source_rate = int(current_device_rate[0])
    divisor = gcd(source_rate, SAMPLE_RATE)
    converted = resample_poly(indata[:, 0], SAMPLE_RATE // divisor, source_rate // divisor)
    audio_queue.put(converted.astype(np.float32, copy=False))


def translate_to_hindi(text):
    try:
        return argos_translate.translate(text, "en", "hi")
    except Exception as exc:
        print(f"\nTranslation error: {exc}")
        return ""


async def make_hindi_speech(text, filename):
    # Online Microsoft Edge TTS; no API key, but internet is required.
    communicate = edge_tts.Communicate(text, voice="hi-IN-SwaraNeural", rate="+0%")
    await communicate.save(str(filename))


def speech_worker():
    pygame.mixer.init()
    while not stop_event.is_set() or not speech_queue.empty():
        try:
            text = speech_queue.get(timeout=0.5)
        except queue.Empty:
            continue

        safe_text = re.sub(r"\s+", " ", text).strip()
        try:
            if safe_text:
                filename = OUTPUT_DIR / f"hindi_{int(time.time() * 1000)}.mp3"
                asyncio.run(make_hindi_speech(safe_text, filename))
                pygame.mixer.music.load(str(filename))
                pygame.mixer.music.play()
                while pygame.mixer.music.get_busy() and not stop_event.is_set():
                    time.sleep(0.1)
                pygame.mixer.music.unload()
                try:
                    filename.unlink(missing_ok=True)
                except OSError:
                    pass
        except Exception as exc:
            print(f"\nHindi voice error: {exc}")
        finally:
            speech_queue.task_done()


def main():
    print("=" * 62)
    print(" FREE LIVE YOUTUBE ENGLISH -> HINDI AUDIO TRANSLATOR")
    print("=" * 62)
    print("Route YouTube/browser audio to VB-CABLE.")
    print("Hindi speech plays through your normal speaker/headphones.")
    print("Press Ctrl+C to stop.\n")

    device_index = choose_input_device()
    current_device_rate[0] = int(sd.query_devices(device_index)["default_samplerate"])

    print("\nLoading Whisper model (first run downloads it)...")
    model = WhisperModel(MODEL_SIZE, device="cpu", compute_type="int8")
    print("Whisper model loaded.")

    threading.Thread(target=speech_worker, daemon=True).start()

    samples_needed = SAMPLE_RATE * CHUNK_SECONDS
    buffer = np.zeros(0, dtype=np.float32)

    try:
        with sd.InputStream(
            device=device_index,
            samplerate=current_device_rate[0],
            channels=1,
            dtype="float32",
            callback=audio_callback,
            blocksize=int(current_device_rate[0] * 0.1),
        ):
            print("\nListening to YouTube audio... Start an English YouTube video.\n")
            while True:
                try:
                    block = audio_queue.get(timeout=1)
                except queue.Empty:
                    continue

                buffer = np.concatenate((buffer, block))
                if len(buffer) < samples_needed:
                    continue

                chunk = buffer[:samples_needed]
                buffer = buffer[samples_needed:]

                if float(np.sqrt(np.mean(chunk ** 2))) < 0.004:
                    continue

                segments, _ = model.transcribe(
                    chunk,
                    language="en",
                    beam_size=1,
                    vad_filter=True,
                    condition_on_previous_text=False,
                )
                english_text = " ".join(segment.text.strip() for segment in segments).strip()
                if not english_text:
                    continue

                hindi_text = translate_to_hindi(english_text)
                if hindi_text:
                    print(f"\nEN: {english_text}")
                    print(f"HI: {hindi_text}")
                    speech_queue.put(hindi_text)

    except KeyboardInterrupt:
        print("\nStopping... waiting for queued Hindi speech.")
    finally:
        stop_event.set()
        speech_queue.join()
        print("Stopped.")


if __name__ == "__main__":
    main()
