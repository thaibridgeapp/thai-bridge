/* Thai Bridge Piper TTS worker.
 * The browser-compatible Piper engine and ONNX inference run off the UI thread.
 */
'use strict';

const PIPER_MODULE = 'https://esm.sh/@realtimex/piper-tts-web@1.1.1';
const ENGLISH_VOICE = 'en_US-ljspeech-medium';

let session = null;
let initPromise = null;
let lastProgressPercent = -5;

function postStatus(message) {
  self.postMessage({ type: 'status', message });
}

async function initialize() {
  if (session && session.ready) return session;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    postStatus('Loading the Piper browser TTS runtime in a Web Worker…');
    try { Object.defineProperty(navigator, 'hardwareConcurrency', { configurable: true, value: 1 }); } catch (_) {}
    const piper = await import(PIPER_MODULE);
    if (typeof piper.TtsSession !== 'function') {
      throw new Error('The Piper TTS package did not expose its TtsSession browser runtime.');
    }
    lastProgressPercent = -5;
    session = await piper.TtsSession.create({
      voiceId: ENGLISH_VOICE,
      allowLocalModels: true,
      fallbackStrategy: 'cdn',
      progress: progress => {
        if (progress && progress.total > 0) {
          const percent = Math.min(100, Math.floor(progress.loaded * 100 / progress.total));
          if (percent === 100 || percent >= lastProgressPercent + 5) {
            lastProgressPercent = percent;
            postStatus('Downloading Piper English voice: ' + percent + '%');
          }
        }
      },
      logger: message => postStatus('Piper: ' + message)
    });
    if (!session.ready) throw new Error('Piper TTS session did not become ready.');
    postStatus('Piper English voice model and ONNX runtime are ready.');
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
      self.postMessage({ type: 'init-error', error: error && error.message || String(error) });
    }
    return;
  }
  if (message.type === 'generate') {
    try {
      const active = await initialize();
      if (typeof message.text !== 'string' || !message.text.trim()) {
        throw new Error('No English text was provided to Piper.');
      }
      postStatus('Generating English speech in the Piper Web Worker…');
      const file = await active.predict(message.text);
      if (!(file instanceof Blob) || file.size < 44) {
        throw new Error('Piper did not return a valid WAV file.');
      }
      self.postMessage({ type: 'generated', id: message.id, file });
    } catch (error) {
      self.postMessage({ type: 'request-error', id: message.id, error: error && error.message || String(error) });
    }
    return;
  }
  if (message.type === 'dispose') {
    session = null;
    initPromise = null;
    self.close();
  }
};
