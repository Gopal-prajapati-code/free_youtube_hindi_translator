# Hindi Dubber — Mobile Setup (Android Edge + Termux)

यह mobile-only setup है. Desktop setup अलग folder `desktop/` में है. Mobile में **captions mode** चलता है:
- Backend (`yt-dlp`) YouTube से **English captions + timings** लाता है (`GET /captions?v=VIDEO_ID`) — browser का timedtext अक्सर खाली/429 देता है, इसलिए यह ज़रूरी है
- हर line का Hindi अनुवाद backend करता है (`POST /translate`, Google का free endpoint, कोई API key नहीं)
- Hindi voice Edge TTS से बनती है (`POST /tts`); कोई Whisper/Argos नहीं, इसलिए phone पर हल्का चलता है

## Requirements
- Android phone (Termux सिर्फ Android पर है)
- Termux app (F-Droid से install करें, Play Store वाला पुराना है)
- Microsoft Edge Android (latest)
- Internet (Edge TTS के लिए) — captions videos ही चलेंगी

## Quick Deploy (एक command में Termux setup)

Termux खोलकर यह एक command चलाएँ — repo clone, Python packages install, auto-start boot script और backend start सब हो जाएगा:

```bash
pkg install -y git && git clone --depth 1 https://github.com/Gopal-prajapati-code/free_youtube_hindi_translator.git ~/hindi_dubber_repo && bash ~/hindi_dubber_repo/hindi_dubber_mvp/mobile/deploy_termux.sh
```

- Script: `mobile/deploy_termux.sh`
- Backend background में चालू होगा, logs: `~/hindi-dubber.log`
- Band करना हो: `pkill -f "python server.py"`
- **पहले से install है? Update करने के लिए वही deploy command दुबारा चलाएँ** — यह `git pull` करके नए packages (जैसे `yt-dlp`) install करके backend restart करता है:
  `bash ~/hindi_dubber_repo/hindi_dubber_mvp/mobile/deploy_termux.sh`
- Userscript panel के header में version दिखता है (latest: **Hindi Dubber v0.3**); Tampermonkey में script update करने पर यह बदल जाएगा
- Userscript URL (Tampermonkey में सीधे add कर सकते हैं):
  `https://raw.githubusercontent.com/Gopal-prajapati-code/free_youtube_hindi_translator/main/hindi_dubber_mvp/mobile/userscript/hindi-dubber.user.js`

नीचे manual steps भी हैं (अगर quick deploy में कोई दिक्कत आए).

## Step 1: Termux में backend install करें

Termux खोलें और यह चलाएँ:

```bash
termux-setup-storage
pkg install -y git
```

अब इस project का `mobile/backend` folder phone में लाएँ (project zip phone में copy करके unzip करें, या Termux में file path use करें). फिर:

```bash
cd /sdcard/hindi_dubber_mvp/mobile/backend    # अपना actual path डालें
bash install.sh
bash run.sh
```

- `run.sh` चलने पर backend `http://127.0.0.1:8765` पर चालू होगा
- Phone browser में `http://127.0.0.1:8765/health` खोलकर जाँचें → `{"ready":true,...}` दिखना चाहिए
- Termux को बंद/background में मत मारें; चलता रहने दें (notification में "Acquire wakelock" ON करें)

Optional (auto-start on boot): F-Droid से **Termux:Boot** install करें और `~/.termux/boot/` में यह script रखें:

```bash
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
cd /sdcard/hindi_dubber_mvp/mobile/backend && bash run.sh &
```

## Step 2: Edge में Tampermonkey install करें

1. Edge Android update करें
2. Edge menu (☰) → **Extensions** → search में **Tampermonkey** खोजें → **Get/Add**
3. अगर Extensions menu नहीं दिखता या Tampermonkey नहीं मिलता → आपका Edge build/region catalog support नहीं कर रहा; मुझे बताएँ

## Step 3: Userscript add करें

1. Termux/file manager से `mobile/userscript/hindi-dubber.user.js` खोलें (या copy करें)
2. Tampermonkey → **Add new script** → पुराना content हटाकर पूरा `hindi-dubber.user.js` paste करें → **Save**
   - या Tampermonkey Dashboard → Utilities → Import from file
3. Script enabled है यह confirm करें (`www.youtube.com` और `m.youtube.com` दोनों match करता है)

## Step 4: YouTube पर चलाएँ

1. यह ज़रूरी है कि **Termux backend चालू हो** (`bash run.sh`)
2. Edge में YouTube video खोलें (captions वाला English video; ज़रूरत पड़े तो menu → **Desktop site** ON करें)
3. Screen पर नीचे-दाईं तरफ **Hindi Dubber** panel दिखेगा
4. Voice चुनें (Swara/Madhur) → **Start** दबाएँ → captions load होंगी ("Ready. Play the video.")
5. Video **Play** करें → Hindi audio साथ चलेगी (original video mute रहेगा), panel में current EN/HI line दिखेगी
6. Pause/seek/speed video के साथ follow होंगे; **Delay** slider से sync fine-tune करें; **Stop** से बंद करें

## Panel के बारे में
- **Start**: backend health check → captions load → prefetch → ready
- **Stop**: Hindi audio बंद, video का original audio वापस
- **Delay** (−1s…+3s): Hindi audio को आगे/पीछे करें
- **−/+**: panel collapse/expand

## Limitations
- सिर्फ **captioned videos** (English captions ज़रूरी); बिना captions Hindi नहीं बनेगी (mobile पर audio capture possible नहीं)
- Hindi text YouTube की translated captions से आता है; कुछ videos में Hindi captions न हों तो English text Hindi voice में पढ़ा जाएगा (panel note दिखेगा)
- iPhone/iOS पर Termux नहीं चलता → यह setup सिर्फ Android
- Edge TTS के लिए internet चाहिए; Termux backend बंद हो तो panel "backend not reachable" दिखाएगा
- YouTube player/page layout बदलने पर userscript update की ज़रूरत पड़ सकती है
- Personal use; content rights और YouTube terms का पालन करें

## Troubleshooting
- **"Backend not reachable (…)"** → Termux में `bash run.sh` चालू है? Phone browser में `http://127.0.0.1:8765/health` खोलकर देखें. Userscript (v0.2.0+) पहले सीधा fetch करता है (backend CORS + Private-Network header भेजता है), फिर `GM_xmlhttpRequest` fallback — panel पर bracket में असली error दिखता है, उसे भेजें
- **"No English captions found"** → video में English captions नहीं हैं; दूसरी video पर try करें
- **"Could not load English captions" / captions fetch failed** → `m.youtube.com` पर पेज fetch cross-origin block हो सकता है; Edge menu → **Desktop site** ON करके refresh करें (www.youtube.com पर सब same-origin हो जाता है)
- **Panel नहीं दिख रहा** → Tampermonkey में script enabled है? page refresh करें; Tampermonkey settings में userscripts allowed हैं? YouTube पर Tampermonkey icon/menu में script active दिखता है?
- **आवाज़ नहीं आई** → phone media volume, Start के बाद video play किया?, panel status "Ready/Live" देखें; पहली बार play tap करते ही audio resume होती है
- **captions load नहीं हुए** → internet, या video को desktop site mode में खोलें
- **Edge Extensions menu नहीं** → Edge Play Store से update करें; न मिले तो बताइए (alternative: Quetta/Lemur browser, या desktop setup)
- **Debug logs** → Edge remote debug नहीं है तो panel के error text/note को screenshot करके भेजें (हर error में असली कारण bracket में होता है)
