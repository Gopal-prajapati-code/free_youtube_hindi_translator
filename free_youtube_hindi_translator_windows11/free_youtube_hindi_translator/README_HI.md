# Free YouTube English-to-Hindi Live Audio Translator (Windows 11)

यह शुरुआती MVP है। यह YouTube के audio को VB-CABLE के जरिए capture करता है, English speech को Whisper से text में बदलता है, Argos Translate से Hindi करता है और Edge TTS से Hindi आवाज चलाता है।

## जरूरी बातें
- Windows 11 और Python 3.11 (64-bit) चाहिए।
- 8 GB RAM पर `base.en` मॉडल से शुरू करें। पहली बार मॉडल डाउनलोड होगा।
- Speech recognition और translation आपके Laptop पर चलते हैं।
- Hindi voice के लिए Edge TTS इंटरनेट इस्तेमाल करता है। API key नहीं चाहिए, लेकिन यह पूरी तरह offline नहीं है।
- यह low-latency prototype है, professional real-time dubbing नहीं। 8-second chunks और CPU processing के कारण Hindi आवाज original से पीछे चलेगी।
- केवल वही content translate करें जिसे देखने/record/process करने का अधिकार आपके पास है और YouTube की शर्तों का पालन करें।

## Step 1: Python install करें
Python 3.11 x64 install करें: https://www.python.org/downloads/release/python-3119/
Installer में **Add Python to PATH** tick करें।

## Step 2: VB-AUDIO Virtual Cable install करें
https://vb-audio.com/Cable/
VB-CABLE install करें और Windows को restart करें।
यह virtual audio cable YouTube audio को app तक पहुंचाती है, जबकि Hindi voice आपके normal speakers में चलती है।

## Step 3: Project setup
ZIP extract करें। Extract किए folder में `install.bat` पर double-click करें।
यह virtual environment, Python packages और English-to-Hindi Argos language package install करेगा।
पहली installation में internet और कुछ समय चाहिए।

## Step 4: YouTube audio को cable पर भेजें
1. YouTube को Chrome/Edge में खोलें और वीडियो play करें।
2. Windows Settings > System > Sound > Volume mixer खोलें।
3. Browser (Chrome/Edge) का Output device **CABLE Input (VB-Audio Virtual Cable)** चुनें।
4. Windows का सामान्य output device अपने speakers/headphones पर ही रखें।
5. App को capture device **CABLE Output** से audio मिलेगा। Hindi आवाज सामान्य speakers पर आएगी।

Windows में नाम उल्टे लग सकते हैं: Playback device = **CABLE Input**; Recording device = **CABLE Output**.

## Step 5: Run
`run.bat` पर double-click करें।
यदि app recording device नहीं ढूंढता, तो यह available input devices की सूची दिखाएगा। उसमें `CABLE Output` का number डालें।
अब YouTube वीडियो चलाएं। Terminal में English और Hindi text दिखेगा और Hindi speech सुनाई देगी।
बंद करने के लिए Ctrl+C दबाएं।

## Troubleshooting
- **CABLE Output नहीं दिखता:** VB-CABLE reinstall करें और restart करें।
- **आवाज नहीं आती:** Volume mixer में browser का output CABLE Input है और speakers default output हैं, यह जांचें।
- **Hindi voice error:** Internet connection जांचें। Edge TTS online है।
- **धीमा चल रहा है:** दूसरे apps बंद करें। `main.py` में `MODEL_SIZE = "base.en"` रखें; `small.en` न चुनें।
- **Audio device error:** Windows Sound settings में sample rate 16 kHz उपलब्ध न हो तो device properties जांचें। कुछ devices में 48 kHz-only support हो सकता है; इस prototype को resampling के साथ update करना होगा।
- **YouTube और Hindi आवाज एक साथ सुनाई दे रही है:** यह अपेक्षित है—browser audio cable पर route होता है और Hindi voice speakers पर। YouTube browser का volume कम या mute न करें; cable route बनाए रखें।

## Project files
- `main.py` — audio capture, transcription, translation और speech playback
- `requirements.txt` — Python dependencies
- `install.bat` — setup script
- `run.bat` — launcher

## सीमाएं
यह prototype subtitles/audio को exact word-level sync नहीं करता। यह 8-second audio chunks process करता है, इसलिए कुछ seconds या उससे अधिक delay होगा। YouTube player के अंदर audio track को replace नहीं करता; translated Hindi अलग से speakers पर सुनाई देती है।
