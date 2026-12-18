# Thai Bridge

PeerJS video calling with an experimental, fully local English and Thai voice interpreter.

## Interpreter design

- Each participant's microphone is processed on their own device.
- Whisper Tiny recognizes English or Thai locally.
- M2M100 translates locally in both directions.
- Thai speech is generated with MakHamTTS Paradee INT8 ONNX.
- English speech is generated with Piper TTS using the public-domain LJSpeech medium voice. Piper runs in a dedicated browser Web Worker using @realtimex/piper-tts-web 1.1.1 (MIT). It uses ONNX Runtime Web 1.22.0, the published @diffusionstudio/piper-wasm eSpeak NG WASM/data assets, and stores the downloaded voice model in browser OPFS where supported.
- The generated WAV audio is sent in ordered, small chunks over the existing PeerJS data connection. The receiving device rebuilds the WAV and plays it through the Web Audio API. The call unlocks audio output from the initial call-start gesture to reduce mobile autoplay blocks.
- The call does not display translation subtitles or conversation history.

No paid inference API, API key, subscription or usage-credit service is used. Public model and runtime files are downloaded directly from their open repositories/CDNs.

## Model and library licenses

| Component | Model/runtime | License |
|---|---|---|
| Speech recognition | Xenova Whisper Tiny | Apache-2.0 |
| Translation | M2M100 418M, Transformers.js ONNX | MIT model family, Apache-2.0 runtime |
| Thai speech | PyThaiNLP MakHamTTS Paradee INT8 | Apache-2.0 model; dataset attribution under CC-BY-4.0 |
| English speech | Piper en_US-ljspeech-medium | Public-domain voice data; MIT Piper runtime; eSpeak NG phonemizer GPL-3.0-or-later |
| Call transport | PeerJS | MIT |

The official Piper Thai TSync2 voice is not used because its training data license is CC BY-NC-SA 3.0, which is non-commercial. MakHamTTS is used for Thai speech instead because its model is Apache-2.0. Piper's English LJSpeech voice model is about 63.5 MB. The Thai MakHam ONNX model is about 8.46 MB, with an additional 3.2 MB pronunciation dictionary. Piper also needs the eSpeak data bundle (about 18 MB) and ONNX/eSpeak WASM runtime files. The browser runtime uses the public OPFS storage API for model persistence; if OPFS is unavailable, the voice download still has to be fetched again on a later visit. The Piper browser phonemizer includes eSpeak NG under GPL-3.0-or-later, so the corresponding source and license must remain available with any distribution.

## Device limits

The selected M2M100 q8 browser model uses roughly 344 MB for its quantized decoder and 288 MB for its quantized encoder (about 632 MB combined), before tokenizer files, Whisper, TTS and runtime memory. The interpreter therefore blocks automatic model loading on iPhone/iPad Safari and on devices reporting less than 8 GB memory. Safari desktop without a device-memory report is also blocked rather than risking a browser crash. Video calling remains available on those devices.

The models are downloaded on first use and cached where browser storage permits. Storage can be evicted by the browser. Offline operation is not guaranteed.

## Verification

On a compatible device, startup self-tests load both voice engines, synthesize short English and Thai samples, run Whisper against those generated samples, and test both translation directions. GitHub Actions launches Chromium and downloads the actual English and Thai TTS, Whisper Tiny and M2M100 q8 models. It generates both voices, recognizes the generated English and Thai speech, tests both translation directions, sends both WAV files in opposite directions over two real PeerJS data connections, rebuilds them and tests Web Audio playback. These are model and transport smoke tests using generated speech, not a substitute for testing natural human microphone speech. Live video calls, actual microphone speech on two devices and mobile browser compatibility still require real browser/device tests.

## Attribution

- Whisper: OpenAI Whisper model family.
- M2M100: Meta AI.
- MakHamTTS and its Thai speech dataset: PyThaiNLP, Apache-2.0 model and CC-BY-4.0 dataset attribution.
- Piper TTS: Piper contributors, MIT runtime. English LJSpeech voice data is public domain. The bundled eSpeak NG phonemizer is GPL-3.0-or-later: https://github.com/espeak-ng/espeak-ng.
- Transformers.js: Hugging Face, Apache-2.0.
- ONNX Runtime Web: Microsoft, MIT.
