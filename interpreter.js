/* Thai Bridge local interpreter.
 * ASR and translation run in the browser. The receiving device speaks the
 * translated text with its installed OS voice. No speech or translation API.
 */
(function () {
  'use strict';

  const ASR_MODEL = 'Xenova/whisper-tiny';
  const MT_MODEL = 'Xenova/m2m100_418M';
  const RUNTIME_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2';
  const MIN_MEMORY_GB = 8;
  const MIN_FREE_STORAGE_BYTES = 1.2 * 1024 * 1024 * 1024;
  const SILENCE_MS = 850;
  const MAX_UTTERANCE_MS = 10000;
  const MIN_UTTERANCE_MS = 550;
  const VAD_THRESHOLD = 0.012;

  let running = false;
  let starting = false;
  let generation = 0;
  let asr = null;
  let translate = null;
  let context = null;
  let processor = null;
  let source = null;
  let muteGain = null;
  let sendMessage = null;
  let report = null;
  let speaking = false;
  let remotePlayback = false;
  let utteranceParts = [];
  let utteranceSamples = 0;
  let silenceSamples = 0;
  let lastSentText = '';
  let lastSentAt = 0;
  let inferenceQueue = Promise.resolve();
  let voices = [];
  let pendingMessages = [];
  let playbackId = 0;

  function status(message) {
    if (typeof report === 'function') report(message);
  }

  function isIOS() {
    return /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function canRunLargeTranslationModel() {
    if (isIOS()) return { ok: false, reason: 'iPhone and iPad Safari are not enabled for the current offline translation model. Its quantized decoder alone is about 860 MB, before the encoder, tokenizer and runtime memory, which risks Safari tab termination. Video calling remains available.' };
    const memory = Number(navigator.deviceMemory || 0);
    if (!memory && /Safari/i.test(navigator.userAgent) && !/Chrome|Chromium|CriOS|Edg/i.test(navigator.userAgent)) {
      return { ok: false, reason: 'This Safari browser does not report available device memory. The selected translation model has an approximately 860 MB decoder file before other model files and runtime memory, so automatic loading is blocked to avoid freezing or closing the browser. Try a supported desktop Chrome device with at least 8 GB reported memory.' };
    }
    if (memory && memory < MIN_MEMORY_GB) {
      return { ok: false, reason: 'This device reports ' + memory + ' GB of memory. The current bidirectional offline translation model needs a device with at least 8 GB reported memory. Video calling remains available.' };
    }
    if (!window.WebAssembly || !(window.AudioContext || window.webkitAudioContext)) {
      return { ok: false, reason: 'This browser is missing required local AI runtime or audio features.' };
    }
    return { ok: true };
  }

  async function loadVoices() {
    if (!('speechSynthesis' in window) || !('SpeechSynthesisUtterance' in window)) {
      throw new Error('This browser does not provide device speech generation.');
    }
    const synth = window.speechSynthesis;
    voices = synth.getVoices();
    if (!voices.length) {
      await new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        synth.addEventListener('voiceschanged', finish, { once: true });
        setTimeout(finish, 1800);
      });
      voices = synth.getVoices();
    }
    const en = voices.find(v => /^en([-_]|$)/i.test(v.lang));
    const th = voices.find(v => /^th([-_]|$)/i.test(v.lang));
    if (!en || !th) {
      throw new Error('A device voice is missing. English voice: ' + (en ? 'available' : 'not found') + '. Thai voice: ' + (th ? 'available' : 'not found') + '. Install the missing language voice in device settings, then rejoin the call.');
    }
    return { en, th };
  }

  function send(type, payload) {
    if (typeof sendMessage === 'function') sendMessage({ type, ...(payload || {}) });
  }

  function speakTranslated(message) {
    if (!message || typeof message.text !== 'string' || message.text.length > 1200) return;
    if (!running) { pendingMessages.push(message); if (pendingMessages.length > 5) pendingMessages.shift(); return; }
    const text = message.text.trim();
    if (!text) return;
    const lang = message.lang === 'th' ? 'th' : 'en';
    const voice = voices.find(v => lang === 'th' ? /^th([-_]|$)/i.test(v.lang) : /^en([-_]|$)/i.test(v.lang));
    if (!voice) {
      status('Translated text arrived, but the receiving device has no ' + (lang === 'th' ? 'Thai' : 'English') + ' speech voice.');
      return;
    }
    window.speechSynthesis.cancel();
    speaking = true;
    send('tb:playback', { active: true });
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = lang === 'th' ? 'th-TH' : 'en-US';
    utterance.voice = voice;
    utterance.rate = 1;
    utterance.pitch = 1;
    const finish = () => {
      speaking = false;
      send('tb:playback', { active: false });
    };
    utterance.onend = finish;
    utterance.onerror = finish;
    window.speechSynthesis.speak(utterance);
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

  function enqueueUtterance(samples) {
    const token = generation;
    const sampleRate = context ? context.sampleRate : 48000;
    if (!running || samples.length / sampleRate * 1000 < MIN_UTTERANCE_MS) return;
    inferenceQueue = inferenceQueue.then(async () => {
      if (!running || token !== generation || !asr || !translate) return;
      status('Recognizing speech locally…');
      const audio = resample(samples, sampleRate, 16000);
      const result = await asr(audio, { sampling_rate: 16000, task: 'transcribe' });
      if (!running || token !== generation) return;
      const text = String(result && result.text || '').trim().replace(/\s+/g, ' ');
      if (!text || text.length < 2) return;
      const normalized = text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
      const now = Date.now();
      if (normalized === lastSentText && now - lastSentAt < 9000) return;
      lastSentText = normalized;
      lastSentAt = now;
      const sourceLang = detectLanguage(text);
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
      send('tb:translated-text', { text: translated, lang: targetLang, id: now });
      status('Interpreter ready. Last speech translated and sent.');
    }).catch(error => {
      status('Interpreter processing error: ' + (error && error.message || error));
    });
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
    } else if (utteranceParts.length) {
      utteranceParts.push(new Float32Array(input));
      utteranceSamples += input.length;
      silenceSamples += input.length;
      if (silenceSamples / context.sampleRate * 1000 >= SILENCE_MS ||
          utteranceSamples / context.sampleRate * 1000 >= MAX_UTTERANCE_MS) {
        const merged = new Float32Array(utteranceSamples);
        let offset = 0;
        for (const part of utteranceParts) { merged.set(part, offset); offset += part.length; }
        utteranceParts = [];
        utteranceSamples = 0;
        silenceSamples = 0;
        enqueueUtterance(merged);
      }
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
          throw new Error('Browser storage reports only ' + (free / (1024 * 1024)).toFixed(0) + ' MB free. Allow at least 1.2 GB for the local models and browser runtime, then rejoin.');
        }
      }
      if (token !== generation) return;
      status('Checking installed English and Thai speech voices…');
      await loadVoices();
      if (token !== generation) return;
      status('Loading local speech recognition model (Whisper Tiny)…');
      const transformers = await import(RUNTIME_URL);
      transformers.env.allowLocalModels = false;
      transformers.env.useBrowserCache = true;
      transformers.env.useFS = false;
      asr = await transformers.pipeline('automatic-speech-recognition', ASR_MODEL, {
        dtype: 'q8',
        progress_callback: p => {
          if (p.status === 'progress' && p.total) {
            status('Downloading speech model: ' + Math.round((p.loaded / p.total) * 100) + '%');
          }
        }
      });
      if (token !== generation) return;
      status('Loading local bidirectional translation model. This download is large and may take several minutes…');
      translate = await transformers.pipeline('translation', MT_MODEL, {
        dtype: 'q8',
        progress_callback: p => {
          if (p.status === 'progress' && p.total) {
            status('Downloading translation model: ' + Math.round((p.loaded / p.total) * 100) + '%');
          }
        }
      });
      if (token !== generation) return;
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      context = new AudioContextClass();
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
      const queued = pendingMessages;
      pendingMessages = [];
      queued.forEach(speakTranslated);
    } catch (error) {
      stop();
      status('Interpreter unavailable: ' + (error && error.message || error));
    } finally {
      starting = false;
    }
  }

  function receive(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'tb:translated-text') speakTranslated(message);
    if (message.type === 'tb:playback') {
      remotePlayback = !!message.active;
      if (remotePlayback) { utteranceParts = []; utteranceSamples = 0; silenceSamples = 0; }
    }
  }

  function stop() {
    generation++;
    running = false;
    starting = false;
    speaking = false;
    remotePlayback = false;
    utteranceParts = [];
    pendingMessages = [];
    utteranceSamples = 0;
    silenceSamples = 0;
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    try { if (processor) { processor.disconnect(); processor.onaudioprocess = null; } } catch (_) {}
    try { if (source) source.disconnect(); } catch (_) {}
    try { if (muteGain) muteGain.disconnect(); } catch (_) {}
    try { if (context && context.state !== 'closed') context.close(); } catch (_) {}
    processor = source = muteGain = context = null;
    asr = translate = null;
    inferenceQueue = Promise.resolve();
  }

  window.ThaiBridgeInterpreter = { start, receive, stop };
})();
