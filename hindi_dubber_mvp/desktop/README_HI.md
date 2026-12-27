# Hindi Dubber — Desktop Setup (Chrome/Edge Extension + Local Python Backend)

> यह `desktop/` folder का setup है. Mobile (Android Edge + Termux) के लिए अलग folder `mobile/` देखें.

कोई भी browser tab (YouTube, Udemy, Coursera आदि) चलाते समय उसका English audio capture करके live Hindi आवाज में बदलकर सुनाने वाला MVP.

## Architecture

```
Tab audio (Chrome)
  -> Extension offscreen: tabCapture + AudioWorklet (16 kHz PCM)
  -> WebSocket ws://127.0.0.1:8765/ws
  -> Backend: VAD segmentation -> faster-whisper base.en INT8
             -> Argos Translate (en -> hi) -> Edge TTS (Hindi MP3)
  -> WebSocket वापस -> Browser AudioContext -> Hindi audio playback
```

- Original English audio capture होने पर mute रहता है (tabCapture stream को speakers पर route नहीं किया जाता), इसलिए केवल Hindi सुनाई देता है।
- Speech recognition और translation पूरी तरह local (offline) हैं। केवल Hindi voice (Edge TTS) को internet चाहिए — कोई API key नहीं।
- Model: `faster-whisper` `base.en` INT8, 4 CPU threads (8 GB RAM के लिए)।

## Folder structure

```
hindi_dubber_mvp/
  desktop/
    backend/
      server.py          FastAPI + WebSocket server (port 8765)
      setup_models.py    Whisper model + Argos en->hi package download
      requirements.txt
      install.bat        venv + packages + models (पहली बार)
      run.bat            backend चलाएं
    extension/
      manifest.json      MV3 permissions (tabCapture, offscreen, activeTab)
      background.js      service worker (orchestration)
      offscreen.html/js  audio capture, WebSocket, Hindi playback
      pcm-worklet.js     audio downsampling to 16 kHz PCM16
      content-main.js    YouTube captions + video timing (MAIN world, no UI)
      content-bridge.js  timing bridge से background तक
      popup.html/js/css  Start/Stop, voice, delay, auto-mode, transcript
    README_HI.md
  mobile/                  (Android Edge + Termux — अलग setup, mobile/README_HI.md)
```

## Setup (एक बार)

1. `backend\install.bat` पर double-click करें। यह Python 3.11 venv बनाएगा, packages install करेगा, Whisper `base.en` model और Argos en→hi package download करेगा। (Internet चाहिए, कुछ मिनट लगेंगे।)
2. Chrome खोलें → `chrome://extensions` → **Developer mode** ON → **Load unpacked** → `extension` folder चुनें।

## Run

1. `backend\run.bat` चलाएं और "Listening"/startup messages का इंतज़ार करें (Whisper load होने में कुछ सेकंड)।
2. Chrome में कोई video (जैसे YouTube) खोलें और **play** करें।
3. Extension icon पर click → voice चुनें → **Start Hindi Dubbing**।
4. अब original English audio बंद हो जाएगा और कुछ seconds के delay से Hindi आवाज़ आएगी; popup में English/Hindi transcript दिखेगा।
5. रोकने के लिए **Stop** दबाएं (या tab बंद कर दें)।

## Captions-synced mode (YouTube)

- YouTube video page पर timing-only content script (कोई visible panel नहीं) English captions + video play/pause/seek/rate भेजता है।
- Backend captions को sentences में merge करके translation + Hindi TTS **video time से पहले** (10s lookahead) तैयार करता है; audio उसी caption के timestamp पर बजता है।
- बेहतरीन 0-second start: video **play करने से पहले** Start दबाएँ — पहली lines pre-generate हो जाती हैं, फिर play करते ही Hindi audio तुरंत शुरू।
- Video play शुरू होने के बाद pause करने पर translation/TTS रुक जाता है; resume पर वहीं से चलता है। Seek/speed video के साथ follow होते हैं।
- Popup में mode दिखता है (`Dubbing live (Captions/Audio)`), Audio delay slider (−1s…+3s), और चालू line highlight होती है।
- **Auto mode** (popup में checkbox, default ON): YouTube video play करते ही extension खुद start हो जाता है; video pause → status `Paused (video)` और Hindi रुक जाती है; फिर play → वहीं से resume। Chrome नियम के कारण हर नए YouTube tab/page reload पर एक बार extension icon पर click करना ज़रूरी है (activeTab permission), उसके बाद auto-start काम करता है।
- Captions न मिलें तो अपने-आप पुराना audio pipeline (Whisper) fallback चलता है।

## Limitations (MVP)

- यह **delayed live dubbing** है, word-level sync नहीं। Video चालू होने के बाद पहला Hindi audio ~2–3 सेकंड बाद आता है (VAD silence + whisper + translation + Edge TTS network) — बिना सुनना असंभव है, इसलिए यह minimum delay है।
- Latency कम रखने के लिए speech के 4-second chunks, 400ms silence endpoint, parallel TTS, +12% speech rate और stale segment/backlog dropping लगाए गए हैं। Video pause/stop होने पर Hindi आवाज़ ~1–2 सेकंड में बंद हो जाती है।
- Music/background noise ज़्यादा हो तो VAD गलत segment trigger कर सकता है।
- Pause/seek/speed controls और audio delay adjustment अभी नहीं हैं; video seek करने पर Hindi कुछ seconds पुरानी चल सकती है।
- Hindi voice के लिए internet ज़रूरी है (Edge TTS)। Offline Piper voice future phase में।
- Speaker detection, multi-language, export, history अभी शामिल नहीं।

## Troubleshooting

- **"Cannot connect to local backend"** → `backend\run.bat` चालू है या नहीं जांचें; port 8765 किसी और app द्वारा used न हो।
- **Argos / Whisper error** → `backend` folder में `.venv\Scripts\python.exe setup_models.py` चलाएं।
- **आवाज़ नहीं आ रही** → video play में है या नहीं, popup में status "Dubbing live" है या नहीं, और backend terminal में EN/HI logs देखें।
- **"Hindi voice failed"** → internet connection जांचें (Edge TTS online है)।
- **धीमा / बहुत delay** → अन्य heavy tabs/apps बंद करें; CPU threads कम/ज़्यादा करने के लिए `server.py` में `CPU_THREADS` बदलें।
- **Legal** → केवल वही content process करें जिसे देखने/translate करने का अधिकार आपके पास हो; YouTube की Terms of Service का पालन करें। यह extension content download नहीं करता, केवल tab audio capture करता है।
