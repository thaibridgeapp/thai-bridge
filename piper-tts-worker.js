/* Thai Bridge Piper TTS worker.
 * The English Piper inference engine and eSpeak phonemizer run off the UI thread.
 */
'use strict';

const PIPER_MODULE = 'https://esm.sh/piper-tts-web@1.1.2';
const PIPER_ONNX_BASE = 'https://cdn.jsdelivr.net/npm/piper-tts-web@1.1.2/dist/onnx/';
const PIPER_WASM_BASE = 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/';
const PIPER_VOICE_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/';
const CACHE_NAME = 'thai-bridge-piper-assets-v2';

let engine = null;
let provider = null;
let phonemeProvider = null;
let initPromise = null;
const requests = new Map();

function postStatus(message) {
  self.postMessage({ type: 'status', message });
}

class CachedFetchProvider {
  constructor(label) {
    this.label = label;
    this.urls = [];
    this.values = new Map();
  }
  async fetch(url) {
    if (this.values.has(url)) return this.values.get(url);
    let response;
    if ('caches' in self) {
      const cache = await caches.open(CACHE_NAME);
      response = await cache.match(url);
      if (!response) {
        postStatus('Downloading Piper ' + this.label + ': ' + url.split('/').pop());
        response = await fetch(url);
        if (!response.ok) throw new Error('Piper asset download failed (' + response.status + '): ' + url);
        try { await cache.put(url, response.clone()); } catch (_) {}
      }
    } else {
      response = await fetch(url);
      if (!response.ok) throw new Error('Piper asset download failed (' + response.status + '): ' + url);
    }
    let value;
    if (url.endsWith('.json')) value = await response.json();
    else {
      value = URL.createObjectURL(await response.blob());
      this.urls.push(value);
    }
    this.values.set(url, value);
    return value;
  }
  destroy() {
    this.urls.forEach(url => URL.revokeObjectURL(url));
    this.urls = [];
    this.values.clear();
  }
}

async function initialize() {
  if (engine) return;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    postStatus('Starting Piper browser TTS runtime in a Web Worker…');
    const piper = await import(PIPER_MODULE);
    provider = new CachedFetchProvider('voice');
    phonemeProvider = new CachedFetchProvider('phonemizer');
    engine = new piper.PiperWebEngine({
      onnxRuntime: new piper.OnnxWebRuntime({
        basePath: PIPER_ONNX_BASE,
        numThreads: 1
      }),
      phonemizeRuntime: new piper.PhonemizeWebRuntime({
        basePath: PIPER_WASM_BASE,
        provider: phonemeProvider
      }),
      voiceProvider: new piper.HuggingFaceVoiceProvider({
        provider,
        baseUrl: PIPER_VOICE_BASE
      })
    });
    postStatus('Piper runtime loaded. The English voice will download on first use.');
  })();
  try {
    await initPromise;
  } catch (error) {
    initPromise = null;
    throw error;
  }
}

self.onmessage = async event => {
  const message = event.data || {};
  if (message.type === 'init') {
    try {
      await initialize();
      self.postMessage({ type: 'ready' });
    } catch (error) {
      self.postMessage({ type: 'init-error', error: error && error.message || String(error) });
    }
    return;
  }
  if (message.type === 'generate') {
    const id = message.id;
    try {
      await initialize();
      if (typeof message.text !== 'string' || !message.text.trim()) throw new Error('No English text was provided to Piper.');
      postStatus('Generating English speech in the Piper Web Worker…');
      const result = await engine.generate(message.text, message.voice || 'en_US-ljspeech-medium', 0);
      if (!result || !(result.file instanceof Blob) || result.file.size < 44) {
        throw new Error('Piper did not return a valid WAV file.');
      }
      self.postMessage({ type: 'generated', id, file: result.file, duration: result.duration });
    } catch (error) {
      self.postMessage({ type: 'request-error', id, error: error && error.message || String(error) });
    }
    return;
  }
  if (message.type === 'dispose') {
    try { if (engine) engine.destroy(); } catch (_) {}
    try { if (provider) provider.destroy(); } catch (_) {}
    try { if (phonemeProvider) phonemeProvider.destroy(); } catch (_) {}
    engine = provider = phonemeProvider = null;
    initPromise = null;
    self.close();
  }
};
