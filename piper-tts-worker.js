/* Thai Bridge English TTS worker.
 * Uses the maintained RealTimeX Piper browser API and official Piper voice files.
 * Model inference and phonemization stay off the main UI thread.
 */
'use strict';

const PIPER_MODULE = 'https://esm.sh/@realtimex/piper-tts-web@1.1.1';
const ONNX_WASM_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const PHONEMIZER_BASE = 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/';
const VOICE_ID = 'en_US-ljspeech-medium';

let session = null;
let initPromise = null;

function postStatus(message) {
  self.postMessage({ type: 'status', message: String(message) });
}

async function initialize() {
  if (session) return session;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    postStatus('Loading the maintained Piper browser runtime…');
    const piper = await import(PIPER_MODULE);
    postStatus('Loading Piper phonemizer and ONNX runtime files…');
    session = await piper.TtsSession.create({
      voiceId: VOICE_ID,
      wasmPaths: {
        onnxWasm: ONNX_WASM_BASE,
        piperData: PHONEMIZER_BASE + 'piper_phonemize.data',
        piperWasm: PHONEMIZER_BASE + 'piper_phonemize.wasm'
      },
      allowLocalModels: true,
      fallbackStrategy: 'cdn',
      progress: progress => {
        if (progress && progress.total) {
          postStatus('Downloading English voice: ' +
            Math.round(progress.loaded / progress.total * 100) + '%');
        }
      },
      logger: postStatus
    });
    postStatus('Piper English voice model loaded.');
    return session;
  })();
  try {
    return await initPromise;
  } catch (error) {
    session = null;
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
      self.postMessage({
        type: 'init-error',
        error: error && error.stack || error && error.message || String(error)
      });
    }
    return;
  }
  if (message.type === 'generate') {
    try {
      const active = await initialize();
      if (typeof message.text !== 'string' || !message.text.trim()) {
        throw new Error('No English text was provided to Piper.');
      }
      postStatus('Generating English speech locally…');
      const file = await active.predict(message.text);
      if (!(file instanceof Blob) || file.size < 44) {
        throw new Error('Piper did not return a valid WAV file.');
      }
      self.postMessage({ type: 'generated', id: message.id, file });
    } catch (error) {
      self.postMessage({
        type: 'request-error',
        id: message.id,
        error: error && error.stack || error && error.message || String(error)
      });
    }
    return;
  }
  if (message.type === 'dispose') {
    session = null;
    initPromise = null;
    self.close();
  }
};
