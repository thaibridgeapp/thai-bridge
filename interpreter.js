/* Thai Bridge local interpreter.
 * Speech recognition, translation and TTS run on each participant's device.
 * Only generated WAV audio is sent through the existing PeerJS data connection.
 */
(function () {
  'use strict';

  const ASR_MODEL = 'Xenova/whisper-base';
  const MT_MODEL = 'Xenova/m2m100_418M';
  const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2';
  const MAKHAM_BASE = 'https://cdn.jsdelivr.net/gh/wannaphong/MakHamTTS@237958fb966f46caecd1de423a366be6903e60eb/webdemo/';
  const ORT_SCRIPT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.js';
  const ENGLISH_VOICE = 'en_US-ljspeech-medium';
  const MIN_MEMORY_GB = 8;
  const MIN_FREE_STORAGE_BYTES = 1.5 * 1024 * 1024 * 1024;
  const SILENCE_MS = 850;
  const MAX_UTTERANCE_MS = 10000;
  const MIN_UTTERANCE_MS = 550;
  const VAD_THRESHOLD = 0.012;
  const AUDIO_CHUNK_BYTES = 8 * 1024;
  const MODEL_CACHE_NAME = 'thai-bridge-local-voice-models-v1';

  let running = false;
  let starting = false;
  let generation = 0;
  let asr = null;
  let TensorClass = null;
  let translate = null;
  let transformersRuntime = null;
  let detectedSourceLanguage = null;
  let languageDetectionCount = 0;
  let thaiTts = null;
  let englishTts = null;
  let piperWorker = null;
  let piperInitCancel = null;
  let context = null;
  let processor = null;
  let source = null;
  let muteGain = null;
  let sendMessage = null;
  let report = null;
  let speaking = false;
  let remotePlayback = false;
  let playbackConfirmed = false;
  let utteranceParts = [];
  let utteranceSamples = 0;
  let silenceSamples = 0;
  let lastSentText = '';
  let lastSentAt = 0;
  let inferenceQueue = Promise.resolve();
  let audioTransfers = new Map();
  let pendingAudio = [];
  let audioQueue = [];
  let currentAudio = null;
  let thaiModelObjectUrls = [];

  async function cachedObjectUrl(url) {
    let response;
    if ('caches' in window) {
      const cache = await caches.open(MODEL_CACHE_NAME);
      response = await cache.match(url);
      if (!response) {
        response = await fetch(url);
        if (!response.ok) throw new Error('Model download failed: ' + response.status + ' ' + url);
        try { await cache.put(url, response.clone()); } catch (_) {}
      }
    } else {
      response = await fetch(url);
      if (!response.ok) throw new Error('Model download failed: ' + response.status + ' ' + url);
    }
    const objectUrl = URL.createObjectURL(await response.blob());
    thaiModelObjectUrls.push(objectUrl);
    return objectUrl;
  }


  function status(message) {
    if (typeof report === 'function') report(message);
  }

  function isIOS() {
    return /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function canRunLargeTranslationModel() {
    if (isIOS()) {
      return { ok: false, reason: 'iPhone and iPad Safari are not enabled for the current offline translation model. The q8 encoder and decoder files together are about 632 MB, before Whisper, speech models and runtime memory. This risks Safari tab termination. Video calling remains available.' };
    }
    const memory = Number(navigator.deviceMemory || 0);
    if (!memory && /Safari/i.test(navigator.userAgent) && !/Chrome|Chromium|CriOS|Edg/i.test(navigator.userAgent)) {
      return { ok: false, reason: 'This Safari browser does not report available device memory. The selected q8 translation model has about 632 MB of encoder and decoder weights before other model files and runtime memory. Automatic loading is blocked to avoid freezing the browser. Try desktop Chrome with at least 8 GB reported memory.' };
    }
    if (memory && memory < MIN_MEMORY_GB) {
      return { ok: false, reason: 'This device reports ' + memory + ' GB of memory. The current bidirectional offline translation model needs a device with at least 8 GB reported memory. Video calling remains available.' };
    }
    if (!window.WebAssembly || !(window.AudioContext || window.webkitAudioContext)) {
      return { ok: false, reason: 'This browser is missing WebAssembly or the Web Audio API required for local AI.' };
    }
    return { ok: true };
  }

  function loadScript(url) {
    return new Promise((resolve, reject) => {
      if (window.ort) return resolve();
      const existing = document.querySelector('script[data-tb-ort="1"]');
      if (existing) {
        existing.addEventListener('load', resolve, { once: true });
        existing.addEventListener('error', () => reject(new Error('Could not load ONNX Runtime Web.')), { once: true });
        return;
      }
      const script = document.createElement('script');
      script.src = url;
      script.async = true;
      script.dataset.tbOrt = '1';
      script.onload = resolve;
      script.onerror = () => reject(new Error('Could not load ONNX Runtime Web from the public CDN.'));
      document.head.appendChild(script);
    });
  }

  function send(type, payload) {
    if (typeof sendMessage === 'function') {
      try { return sendMessage({ type, ...(payload || {}) }); }
      catch (error) { status('Peer audio message failed: ' + (error && error.message || error)); }
    }
    return false;
  }


  function createPiperWorker(token) {
    return new Promise((resolve, reject) => {
      const worker = new Worker('./piper-tts-worker.js', { type: 'module' });
      piperWorker = worker;
      const pending = new Map();
      let requestId = 0;
      let settled = false;
      let initTimer = null;
      const client = {
        generate(text, voice, speaker) {
          return new Promise((res, rej) => {
            const id = ++requestId;
            pending.set(id, { resolve: res, reject: rej });
            worker.postMessage({ type: 'generate', id, text, voice, speaker });
          });
        },
        destroy() {
          clearTimeout(initTimer);
          for (const item of pending.values()) item.reject(new Error('Piper worker stopped.'));
          pending.clear();
          try { worker.postMessage({ type: 'dispose' }); } catch (_) {}
          worker.terminate();
          if (piperWorker === worker) piperWorker = null;
        }
      };
      initTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          client.destroy();
          reject(new Error('Piper Web Worker did not finish initializing within 3 minutes.'));
        }
      }, 180000);
      worker.onmessage = event => {
        const message = event.data || {};
        if (token !== generation) {
          clearTimeout(initTimer);
          if (!settled) { settled = true; reject(new Error('Call ended while Piper was loading.')); }
          client.destroy();
          return;
        }
        if (message.type === 'status') {
          status(message.message || 'Piper voice engine is working…');
          return;
        }
        if (message.type === 'ready') {
          clearTimeout(initTimer);
          settled = true;
          piperInitCancel = null;
          resolve(client);
          return;
        }
        if (message.type === 'init-error') {
          clearTimeout(initTimer);
          settled = true;
          piperInitCancel = null;
          client.destroy();
          reject(new Error('Piper worker initialization failed: ' + message.error));
          return;
        }
        const item = pending.get(message.id);
        if (!item) return;
        pending.delete(message.id);
        if (message.type === 'generated') item.resolve({ file: message.file, duration: message.duration });
        else if (message.type === 'request-error') item.reject(new Error(message.error || 'Piper speech generation failed.'));
      };
      piperInitCancel = () => {
        if (!settled) { settled = true; reject(new Error('Call ended while Piper was loading.')); }
        client.destroy();
      };
      worker.onerror = event => {
        clearTimeout(initTimer);
        piperInitCancel = null;
        const error = new Error(event.message || 'Piper Web Worker crashed.');
        for (const item of pending.values()) item.reject(error);
        pending.clear();
        if (!settled) reject(error);
        client.destroy();
      };
      worker.postMessage({ type: 'init' });
    });
  }

  async function initializeTts(token) {
    status('Loading Thai TTS runtime and 8.46 MB Apache-2.0 voice model…');
    await loadScript(ORT_SCRIPT);
    if (token !== generation) return;

    const { ParadeeTTS } = await import(MAKHAM_BASE + 'tts.js');
    if (token !== generation) return;
    thaiTts = new ParadeeTTS();
    const [thaiModelUrl, thaiConfigUrl, thaiDictUrl] = await Promise.all([
      cachedObjectUrl(MAKHAM_BASE + 'paradee_thai_int8.onnx'),
      cachedObjectUrl(MAKHAM_BASE + 'config.json'),
      cachedObjectUrl(MAKHAM_BASE + 'dict.json')
    ]);
    if (token !== generation) return;
    await thaiTts.init({
      modelPath: thaiModelUrl,
      configPath: thaiConfigUrl,
      dictPath: thaiDictUrl,
      backend: 'wasm',
      onProgress: p => {
        if (p && p.status === 'loading_config') status('Loading Thai pronunciation dictionary…');
        if (p && p.status === 'loading_model') status('Loading Thai ONNX voice model…');
      }
    });
    if (token !== generation) return;
    const thaiCheck = await thaiTts.synthesize('สวัสดีค่ะ คุณสบายดีไหมคะ วันนี้ฉันอยากคุยกับคุณเป็นภาษาไทย');
    if (token !== generation) return;
    if (!thaiCheck.blob || thaiCheck.blob.size < 44) {
      throw new Error('Thai TTS model loaded but did not generate a valid WAV file.');
    }

    status('Starting Piper runtime and eSpeak phonemizer in a separate Web Worker…');
    englishTts = await createPiperWorker(token);
    if (token !== generation) return;
    status('Downloading the 63.5 MB English LJSpeech voice and its configuration…');
    const englishCheck = await englishTts.generate('Hello. This is a voice test.', ENGLISH_VOICE, 0);
    if (!englishCheck || !englishCheck.file || englishCheck.file.size < 44) {
      throw new Error('English Piper worker loaded but did not generate a valid WAV file.');
    }
    if (token !== generation) return;
    status('Thai and English local voice generation tests passed.');
    return { thaiCheck, englishCheck };
  }


  async function decodeWavBlob(blob) {
    const buffer = await blob.arrayBuffer();
    const view = new DataView(buffer);
    let offset = 12;
    let sampleRate = 0;
    let channels = 0;
    let bitsPerSample = 0;
    let dataOffset = -1;
    let dataLength = 0;
    while (offset + 8 <= buffer.byteLength) {
      const id = String.fromCharCode(
        view.getUint8(offset), view.getUint8(offset + 1),
        view.getUint8(offset + 2), view.getUint8(offset + 3)
      );
      const size = view.getUint32(offset + 4, true);
      if (id === 'fmt ') {
        channels = view.getUint16(offset + 10, true);
        sampleRate = view.getUint32(offset + 12, true);
        bitsPerSample = view.getUint16(offset + 22, true);
      } else if (id === 'data') {
        dataOffset = offset + 8;
        dataLength = size;
        break;
      }
      offset += 8 + size + (size % 2);
    }
    if (dataOffset < 0 || bitsPerSample !== 16 || channels !== 1 || !sampleRate) {
      throw new Error('The English TTS self-test did not produce a supported mono 16-bit WAV file.');
    }
    const samples = new Float32Array(Math.floor(dataLength / 2));
    for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(dataOffset + i * 2, true) / 32768;
    return { samples, sampleRate };
  }

  async function detectWhisperLanguage(samples) {
    if (!asr || !transformersRuntime) throw new Error('Whisper language detector is not ready.');
    const features = await asr.processor(samples);
    const generationConfig = asr.model.generation_config;
    if (!features || !features.input_features || !generationConfig ||
        !generationConfig.lang_to_id || !generationConfig.decoder_start_token_id) {
      throw new Error('Whisper language detection metadata is unavailable.');
    }
    const decoderInputIds = new transformersRuntime.Tensor(
      'int64',
      BigInt64Array.from([BigInt(generationConfig.decoder_start_token_id)]),
      [1, 1]
    );
    const output = await asr.model.forward({
      input_features: features.input_features,
      decoder_input_ids: decoderInputIds
    });
    const logits = output.logits[0][0].to('float32').data;
    let bestScore = -Infinity;
    let bestLanguage = null;
    for (const [token, tokenId] of Object.entries(generationConfig.lang_to_id)) {
      const score = logits[Number(tokenId)];
      if (score > bestScore) {
        bestScore = score;
        bestLanguage = token.slice(2, -2);
      }
    }
    if (bestLanguage !== 'en' && bestLanguage !== 'th') {
      throw new Error('Whisper detected an unsupported language (' + bestLanguage + '). Speak English or Thai.');
    }
    return bestLanguage;
  }

  function detectLanguage(text) {
    return /[\u0E00-\u0E7F]/.test(text) ? 'th' : 'en';
  }

  function resample(input, inputRate, outputRate) {
    if (inputRate === outputRate) return input;
    const length = Math.round(input.length * outputRate / inputRate);
    const output = new Float32Array(length);
    const ratio = inputRate / outputRate;
    for (let i = 0; i < length; i++) {
      const pos = i * ratio;
      const left = Math.floor(pos);
      const right = Math.min(left + 1, input.length - 1);
      const frac = pos - left;
      output[i] = input[left] * (1 - frac) + input[right] * frac;
    }
    return output;
  }

  async function synthesizeAndSend(text, targetLang, token) {
    status('Generating ' + (targetLang === 'th' ? 'Thai' : 'English') + ' speech locally…');
    let blob;
    if (targetLang === 'th') {
      const result = await thaiTts.synthesize(text, { speed: 1.0 });
      blob = result.blob;
    } else {
      const result = await englishTts.generate(text, ENGLISH_VOICE, 0);
      blob = result.file;
    }
    if (token !== generation || !running) return;
    if (!(blob instanceof Blob) || blob.size < 44 || blob.size > 3 * 1024 * 1024) {
      throw new Error('TTS returned an invalid or unexpectedly large WAV audio file.');
    }
    await sendAudioBlob(blob, token);
    if (token === generation && running) status('Interpreter ready. Translated audio sent to the other participant.');
  }

  async function sendAudioBlob(blob, token) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
    const total = Math.ceil(bytes.length / AUDIO_CHUNK_BYTES);
    if (send('tb:audio-start', { id, total, mime: 'audio/wav' }) === false) throw new Error('PeerJS audio data connection is not open.');
    for (let index = 0; index < total; index++) {
      if (token !== generation || !running) return;
      const part = bytes.subarray(index * AUDIO_CHUNK_BYTES, Math.min(bytes.length, (index + 1) * AUDIO_CHUNK_BYTES));
      let binary = '';
      for (let i = 0; i < part.length; i++) binary += String.fromCharCode(part[i]);
      if (send('tb:audio-chunk', { id, index, data: btoa(binary) }) === false) throw new Error('PeerJS audio transfer was interrupted.');
      await new Promise(resolve => setTimeout(resolve, 4));
    }
    if (token === generation && running) send('tb:audio-end', { id });
  }

  function playbackError(message) {
    playbackConfirmed = false;
    send('tb:playback-error', { reason: message });
    status('Interpreter processing error: ' + message);
  }

  function queueAudio(blob) {
    if (!(blob instanceof Blob) || blob.size < 44) return;
    if (!running) {
      pendingAudio.push(blob);
      if (pendingAudio.length > 5) pendingAudio.shift();
      return;
    }
    audioQueue.push(blob);
    if (audioQueue.length > 5) audioQueue.shift();
    playNextAudio();
  }

  function playNextAudio() {
    if (!running || speaking || remotePlayback || !audioQueue.length) return;
    const blob = audioQueue.shift();
    let finished = false;
    let sourceNode = null;
    currentAudio = null;
    speaking = true;
    send('tb:playback', { active: true });
    const finish = () => {
      if (finished) return;
      finished = true;
      speaking = false;
      if (currentAudio === sourceNode) currentAudio = null;
      try { if (sourceNode) sourceNode.disconnect(); } catch (_) {}
      send('tb:playback', { active: false });
      playNextAudio();
    };
    (async () => {
      try {
        if (!context || context.state === 'closed') throw new Error('The call audio context is not available.');
        if (context.state === 'suspended') await context.resume();
        const buffer = await context.decodeAudioData(await blob.arrayBuffer());
        if (!running) return finish();
        sourceNode = context.createBufferSource();
        sourceNode.buffer = buffer;
        sourceNode.connect(context.destination);
        sourceNode.onended = finish;
        currentAudio = sourceNode;
        sourceNode.start(0);
        if (!playbackConfirmed) {
          playbackConfirmed = true;
          status('Translated audio playback confirmed.');
        }
      } catch (error) {
        playbackError('The receiving browser could not decode or play translated speech: ' + (error && error.message || error));
        finish();
      }
    })();
  }

  function receiveAudioMessage(message) {
    if (message.type === 'tb:audio-start') {
      if (!message.id || !Number.isInteger(message.total) || message.total < 1 || message.total > 500) return;
      audioTransfers.set(message.id, { total: message.total, mime: message.mime || 'audio/wav', chunks: new Array(message.total), received: 0 });
      return;
    }
    const transfer = audioTransfers.get(message.id);
    if (!transfer) return;
    if (message.type === 'tb:audio-chunk') {
      if (!Number.isInteger(message.index) || message.index < 0 || message.index >= transfer.total || typeof message.data !== 'string') return;
      if (!transfer.chunks[message.index]) transfer.received++;
      transfer.chunks[message.index] = message.data;
      return;
    }
    if (message.type === 'tb:audio-end') {
      audioTransfers.delete(message.id);
      if (transfer.received !== transfer.total || transfer.chunks.some(chunk => !chunk)) {
        playbackError('A translated audio transfer was incomplete and has been discarded.');
        return;
      }
      try {
        const decodedChunks = transfer.chunks.map(encoded => {
          const binary = atob(encoded);
          const chunk = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) chunk[i] = binary.charCodeAt(i);
          return chunk;
        });
        const byteLength = decodedChunks.reduce((sum, chunk) => sum + chunk.length, 0);
        const bytes = new Uint8Array(byteLength);
        let offset = 0;
        for (const chunk of decodedChunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        queueAudio(new Blob([bytes], { type: transfer.mime }));
      } catch (error) {
        playbackError('Could not rebuild received audio: ' + (error && error.message || error));
      }
    }
  }

  function enqueueUtterance(samples) {
    const token = generation;
    const sampleRate = context ? context.sampleRate : 48000;
    if (!running || samples.length / sampleRate * 1000 < MIN_UTTERANCE_MS) return;
    inferenceQueue = inferenceQueue.then(async () => {
      if (!running || token !== generation || !asr || !translate) return;
      status('Detecting spoken language locally…');
      const audio = resample(samples, sampleRate, 16000);
      if (!detectedSourceLanguage || languageDetectionCount >= 10) {
        detectedSourceLanguage = await detectWhisperLanguage(audio);
        languageDetectionCount = 0;
      }
      if (!running || token !== generation) return;
      const sourceLang = detectedSourceLanguage;
      languageDetectionCount++;
      status('Recognizing ' + (sourceLang === 'th' ? 'Thai' : 'English') + ' speech locally…');
      const result = await asr(audio, {
        sampling_rate: 16000,
        task: 'transcribe',
        language: sourceLang === 'th' ? 'thai' : 'english'
      });
      if (!running || token !== generation) return;
      const text = String(result && result.text || '').trim().replace(/\s+/g, ' ');
      if (!text || text.length < 2) return;
      const normalized = text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
      const now = Date.now();
      if (normalized === lastSentText && now - lastSentAt < 9000) return;
      lastSentText = normalized;
      lastSentAt = now;
      const targetLang = sourceLang === 'en' ? 'th' : 'en';
      status('Translating ' + (sourceLang === 'en' ? 'English to Thai' : 'Thai to English') + ' locally…');
      const resultTranslation = await translate(text, {
        src_lang: sourceLang,
        tgt_lang: targetLang,
        max_new_tokens: 128
      });
      if (!running || token !== generation) return;
      const translated = String(resultTranslation && resultTranslation[0] &&
        (resultTranslation[0].translation_text || resultTranslation[0].generated_text) || '').trim();
      if (!translated) throw new Error('The translation model returned an empty result.');
      await synthesizeAndSend(translated, targetLang, token);
    }).catch(error => {
      if (token === generation && running) status('Interpreter processing error: ' + (error && error.message || error));
    });
  }

  function flushUtterance() {
    if (!utteranceParts.length) return;
    const merged = new Float32Array(utteranceSamples);
    let offset = 0;
    for (const part of utteranceParts) { merged.set(part, offset); offset += part.length; }
    utteranceParts = [];
    utteranceSamples = 0;
    silenceSamples = 0;
    enqueueUtterance(merged);
  }

  function onAudio(event) {
    if (!running || speaking || remotePlayback || !event.inputBuffer.numberOfChannels) return;
    const input = event.inputBuffer.getChannelData(0);
    let sum = 0;
    for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
    const rms = Math.sqrt(sum / input.length);
    const active = rms > VAD_THRESHOLD;
    if (active) {
      if (!utteranceParts.length) {
        utteranceParts = [];
        utteranceSamples = 0;
        silenceSamples = 0;
      }
      utteranceParts.push(new Float32Array(input));
      utteranceSamples += input.length;
      silenceSamples = 0;
      if (utteranceSamples / context.sampleRate * 1000 >= MAX_UTTERANCE_MS) flushUtterance();
    } else if (utteranceParts.length) {
      utteranceParts.push(new Float32Array(input));
      utteranceSamples += input.length;
      silenceSamples += input.length;
      if (silenceSamples / context.sampleRate * 1000 >= SILENCE_MS ||
          utteranceSamples / context.sampleRate * 1000 >= MAX_UTTERANCE_MS) flushUtterance();
    }
  }

  async function start(options) {
    if (running || starting) return;
    starting = true;
    const token = ++generation;
    sendMessage = options.send;
    report = options.onStatus;
    try {
      const capability = canRunLargeTranslationModel();
      if (!capability.ok) throw new Error(capability.reason);
      if (!options.stream || !options.stream.getAudioTracks().some(track => track.enabled)) {
        throw new Error('The microphone is not enabled.');
      }
      if (navigator.storage && navigator.storage.estimate) {
        const estimate = await navigator.storage.estimate();
        const free = Number(estimate.quota || 0) - Number(estimate.usage || 0);
        if (free > 0 && free < MIN_FREE_STORAGE_BYTES) {
          throw new Error('Browser storage reports only ' + (free / (1024 * 1024)).toFixed(0) + ' MB free. Allow at least 1.5 GB for the local models and browser runtime, then rejoin.');
        }
      }
      if (token !== generation) return;
      status('Loading local multilingual Whisper Base speech recognition…');
      const transformers = await import(TRANSFORMERS_URL);
      transformersRuntime = transformers;
      transformers.env.allowLocalModels = false;
      transformers.env.useBrowserCache = true;
      transformers.env.useFS = false;
      TensorClass = transformers.Tensor;
      asr = await transformers.pipeline('automatic-speech-recognition', ASR_MODEL, {
        dtype: 'q8',
        progress_callback: p => {
          if (p.status === 'progress' && p.total) {
            status('Downloading speech model: ' + Math.round((p.loaded / p.total) * 100) + '%');
          }
        }
      });
      if (token !== generation) return;
      status('Loading local bidirectional English and Thai translation model…');
      translate = await transformers.pipeline('translation', MT_MODEL, {
        dtype: 'q8',
        progress_callback: p => {
          if (p.status === 'progress' && p.total) {
            status('Downloading translation model: ' + Math.round((p.loaded / p.total) * 100) + '%');
          }
        }
      });
      if (token !== generation) return;
      const ttsChecks = await initializeTts(token);
      if (token !== generation) return;
      status('Testing English and Thai speech recognition locally…');
      const thaiSamples = resample(ttsChecks.thaiCheck.audio, ttsChecks.thaiCheck.sampleRate, 16000);
      const thaiDetectedLanguage = await detectWhisperLanguage(thaiSamples);
      if (thaiDetectedLanguage !== 'th') {
        throw new Error('Whisper did not automatically identify the Thai test audio.');
      }
      const thaiAsrCheck = await asr(thaiSamples, {
        sampling_rate: 16000, task: 'transcribe', language: 'thai'
      });
      if (!/[\u0E00-\u0E7F]/.test(String(thaiAsrCheck && thaiAsrCheck.text || ''))) {
        throw new Error('The Thai speech recognition self-test did not return Thai text.');
      }
      const englishWav = await decodeWavBlob(ttsChecks.englishCheck.file);
      const englishSamples = resample(englishWav.samples, englishWav.sampleRate, 16000);
      const englishDetectedLanguage = await detectWhisperLanguage(englishSamples);
      if (englishDetectedLanguage !== 'en') {
        throw new Error('Whisper did not automatically identify the English test audio.');
      }
      const englishAsrCheck = await asr(englishSamples, {
        sampling_rate: 16000, task: 'transcribe', language: 'english'
      });
      if (!String(englishAsrCheck && englishAsrCheck.text || '').trim() ||
          /[\u0E00-\u0E7F]/.test(String(englishAsrCheck.text || ''))) {
        throw new Error('The English speech recognition self-test did not return English text.');
      }
      status('English and Thai speech recognition self-tests passed.');
      status('Testing both translation directions locally…');
      const enToTh = await translate('Hello, how are you?', { src_lang: 'en', tgt_lang: 'th', max_new_tokens: 48 });
      const thaiTranslation = String(enToTh && enToTh[0] && enToTh[0].translation_text || '').trim();
      if (!/[\u0E00-\u0E7F]/.test(thaiTranslation)) {
        throw new Error('The English-to-Thai translation self-test failed.');
      }
      const thToEn = await translate('สวัสดี คุณสบายดีไหม', { src_lang: 'th', tgt_lang: 'en', max_new_tokens: 48 });
      const englishTranslation = String(thToEn && thToEn[0] && thToEn[0].translation_text || '').trim();
      if (!englishTranslation || /[\u0E00-\u0E7F]/.test(englishTranslation)) {
        throw new Error('The Thai-to-English translation self-test failed.');
      }
      status('Both translation directions passed local self-tests.');
      status('Testing speech generation from both translated phrases…');
      const translatedThaiAudio = await thaiTts.synthesize(thaiTranslation);
      const translatedEnglishAudio = await englishTts.generate(englishTranslation, ENGLISH_VOICE, 0);
      if (!translatedThaiAudio || !(translatedThaiAudio.blob instanceof Blob) ||
          translatedThaiAudio.blob.size < 44 || !translatedEnglishAudio ||
          !(translatedEnglishAudio.file instanceof Blob) || translatedEnglishAudio.file.size < 44) {
        throw new Error('The TTS engines could not generate audio from the translated phrases.');
      }
      const translatedThaiWav = await decodeWavBlob(translatedThaiAudio.blob);
      const translatedEnglishWav = await decodeWavBlob(translatedEnglishAudio.file);
      if (!translatedThaiWav.samples.length || !translatedEnglishWav.samples.length) {
        throw new Error('A translated phrase produced an empty WAV audio stream.');
      }
      status('Both translated phrases generated valid English and Thai WAV audio.');
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      context = window.__tbAudioContext && window.__tbAudioContext.state !== 'closed'
        ? window.__tbAudioContext : new AudioContextClass();
      window.__tbAudioContext = context;
      if (context.state === 'suspended') await context.resume();
      source = context.createMediaStreamSource(options.stream);
      processor = context.createScriptProcessor(4096, 1, 1);
      muteGain = context.createGain();
      muteGain.gain.value = 0;
      processor.onaudioprocess = onAudio;
      source.connect(processor);
      processor.connect(muteGain);
      muteGain.connect(context.destination);
      running = true;
      status('Interpreter ready. Speak naturally in English or Thai.');
      const queued = pendingAudio;
      pendingAudio = [];
      queued.forEach(queueAudio);
    } catch (error) {
      stop();
      status('Interpreter unavailable: ' + (error && error.message || error));
    } finally {
      starting = false;
    }
  }

  function receive(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'tb:playback-error' ||
        (message.type === 'tb:interpreter-status' && !message.ready)) {
      playbackConfirmed = false;
      return;
    }
    if (message.type === 'tb:playback') {
      remotePlayback = !!message.active;
      if (remotePlayback) {
        utteranceParts = [];
        utteranceSamples = 0;
        silenceSamples = 0;
      } else {
        playNextAudio();
      }
      return;
    }
    if (message.type === 'tb:audio-start' || message.type === 'tb:audio-chunk' || message.type === 'tb:audio-end') {
      receiveAudioMessage(message);
    }
  }

  function stop() {
    generation++;
    running = false;
    starting = false;
    speaking = false;
    remotePlayback = false;
    playbackConfirmed = false;
    detectedSourceLanguage = null;
    languageDetectionCount = 0;
    utteranceParts = [];
    utteranceSamples = 0;
    silenceSamples = 0;
    pendingAudio = [];
    audioQueue = [];
    audioTransfers.clear();
    try { if (currentAudio) { currentAudio.onended = null; currentAudio.stop(); currentAudio.disconnect(); } } catch (_) {}
    currentAudio = null;
    try { if (processor) { processor.disconnect(); processor.onaudioprocess = null; } } catch (_) {}
    try { if (source) source.disconnect(); } catch (_) {}
    try { if (muteGain) muteGain.disconnect(); } catch (_) {}
    try { if (context && context.state !== 'closed') context.close(); } catch (_) {}
    if (window.__tbAudioContext === context) window.__tbAudioContext = null;
    try { if (englishTts) englishTts.destroy(); } catch (_) {}
    if (piperInitCancel) { piperInitCancel(); piperInitCancel = null; }
    else if (piperWorker) { try { piperWorker.terminate(); } catch (_) {} piperWorker = null; }
    try { if (thaiTts && thaiTts.session && thaiTts.session.release) thaiTts.session.release(); } catch (_) {}
    thaiModelObjectUrls.forEach(url => URL.revokeObjectURL(url));
    thaiModelObjectUrls = [];
    processor = source = muteGain = context = null;
    asr = translate = thaiTts = englishTts = null;
    TensorClass = null;
    transformersRuntime = null;
    inferenceQueue = Promise.resolve();
  }

  window.ThaiBridgeInterpreter = {
    start, receive, stop,
    resetPlaybackConfirmation() { playbackConfirmed = false; }
  };
})();
