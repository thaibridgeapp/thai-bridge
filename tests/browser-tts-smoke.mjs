import { chromium } from 'playwright';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  const file = pathname === '/' ? 'index.html' : pathname.slice(1);
  try {
    const body = await readFile(path.join(root, file));
    res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});
await new Promise(resolve => server.listen(4173, '127.0.0.1', resolve));

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required']
});
const page = await browser.newPage();
page.setDefaultTimeout(600000);
const errors = [];
page.on('pageerror', error => {
  errors.push('pageerror: ' + error.message);
  page.evaluate(message => {
    const result = window.__ttsResult || { tests: [], errors: [] };
    result.errors.push(message);
    window.__ttsResult = result;
  }, error.message).catch(() => {});
});
page.on('console', message => {
  if (message.type() === 'error') errors.push('console: ' + message.text());
  if (message.type() === 'log') console.log(message.text());
});
page.on('requestfailed', request => errors.push('requestfailed: ' + request.url() + ' ' + (request.failure()?.errorText || '')));

await page.route('**/tts-smoke-test.html', route => route.fulfill({
  status: 200,
  contentType: 'text/html',
  body: `<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module">
  const result = { tests: [], errors: [] };
  const say = message => { result.tests.push(message); window.__ttsResult = result; console.log('[voice-test] ' + message); };
  async function withTimeout(promise, ms, label) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' timed out after ' + ms + ' ms')), ms);
      })]);
    } finally { clearTimeout(timer); }
  }
  const assert = (condition, message) => { if (!condition) throw new Error(message); say(message); };
  async function validateWav(blob, label) {
    assert(blob instanceof Blob && blob.size > 44, label + ': generated a non-empty WAV blob');
    const bytes = await blob.arrayBuffer();
    const view = new DataView(bytes);
    assert(view.getUint32(0, false) === 0x52494646 && view.getUint32(8, false) === 0x57415645, label + ': RIFF/WAVE header is valid');
    const audioContext = new AudioContext();
    const decoded = await audioContext.decodeAudioData(bytes.slice(0));
    assert(decoded.duration > 0.05 && decoded.sampleRate > 0, label + ': browser decoded the generated audio');
    await audioContext.resume();
    const source = audioContext.createBufferSource();
    source.buffer = decoded;
    source.connect(audioContext.destination);
    await new Promise(resolve => {
      source.onended = resolve;
      setTimeout(resolve, Math.min(5000, decoded.duration * 1000 + 300));
      source.start(0);
    });
    try { source.disconnect(); } catch (_) {}
    await audioContext.close();
  }
  try {
    say('Piper worker: starting');
    const worker = new Worker('/piper-tts-worker.js', { type: 'module' });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Piper worker startup timed out')), 180000);
      worker.onmessage = event => {
        const msg = event.data || {};
        if (msg.type === 'status') say(msg.message);
        if (msg.type === 'ready') { clearTimeout(timer); resolve(); }
        if (msg.type === 'init-error') { clearTimeout(timer); reject(new Error(msg.error)); }
      };
      worker.onerror = event => { clearTimeout(timer); reject(new Error(event.message || 'Piper worker error')); };
    });
    worker.postMessage({ type: 'init' });
    await ready;
    assert(true, 'Piper runtime initialized in a dedicated Web Worker');
    const english = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('English Piper generation timed out')), 300000);
      const id = 1;
      const handler = event => {
        const msg = event.data || {};
        if (msg.type === 'status') say(msg.message);
        if (msg.id !== id) return;
        if (msg.type === 'generated') { clearTimeout(timer); worker.removeEventListener('message', handler); resolve(msg.file); }
        if (msg.type === 'request-error') { clearTimeout(timer); worker.removeEventListener('message', handler); reject(new Error(msg.error)); }
      };
      worker.addEventListener('message', handler);
      worker.postMessage({ type: 'generate', id, text: 'Hello. This is an English voice generation test.', voice: 'en_US-ljspeech-medium', speaker: 0 });
    });
    await withTimeout(validateWav(english, 'English Piper'), 60000, 'English WAV validation');
    say('MakHam Thai: loading ONNX Runtime Web');
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('Could not load ONNX Runtime Web for Thai TTS'));
      document.head.appendChild(script);
    });
    window.ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
    const base = 'https://cdn.jsdelivr.net/gh/wannaphong/MakHamTTS@237958fb966f46caecd1de423a366be6903e60eb/webdemo/';
    const { ParadeeTTS } = await import(base + 'tts.js');
    const thaiTts = new ParadeeTTS();
    await withTimeout(thaiTts.init({
      modelPath: base + 'paradee_thai_int8.onnx',
      configPath: base + 'config.json',
      dictPath: base + 'dict.json',
      backend: 'wasm'
    }), 180000, 'Thai TTS model initialization');
    say('Thai MakHam model initialized');
    const thai = await withTimeout(thaiTts.synthesize('สวัสดีค่ะ คุณสบายดีไหมคะ วันนี้ฉันอยากคุยกับคุณเป็นภาษาไทย'), 180000, 'Thai TTS synthesis');
    await withTimeout(validateWav(thai.blob, 'Thai MakHam'), 60000, 'Thai WAV validation');

    say('PeerJS: loading the same data channel library used by the application');
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('Could not load PeerJS for the two-peer audio transfer test'));
      document.head.appendChild(script);
    });
    const peerA = new Peer(undefined, { debug: 0 });
    const peerB = new Peer(undefined, { debug: 0 });
    const waitOpen = peer => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('PeerJS signaling connection timed out')), 30000);
      peer.once('open', id => { clearTimeout(timer); resolve(id); });
      peer.once('error', error => { clearTimeout(timer); reject(error); });
    });
    try {
      const [idA, idB] = await Promise.all([waitOpen(peerA), waitOpen(peerB)]);
      const incoming = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('PeerJS incoming data connection timed out')), 30000);
        peerB.once('connection', conn => { clearTimeout(timer); resolve(conn); });
      });
      const connA = peerA.connect(idB, { reliable: true, serialization: 'json' });
      const connB = await incoming;
      const waitConnection = conn => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('PeerJS data channel did not open')), 30000);
        conn.once('open', () => { clearTimeout(timer); resolve(); });
        conn.once('error', error => { clearTimeout(timer); reject(error); });
      });
      await Promise.all([waitConnection(connA), waitConnection(connB)]);
      assert(!!idA && !!idB, 'Two PeerJS peers connected through the public signaling service');

      function receiveWav(conn, label) {
        return new Promise((resolve, reject) => {
          const transfers = new Map();
          const timer = setTimeout(() => reject(new Error(label + ' PeerJS audio transfer timed out')), 45000);
          conn.on('data', message => {
            if (!message || typeof message !== 'object') return;
            if (message.type === 'tb:audio-start') {
              transfers.set(message.id, { total: message.total, mime: message.mime, chunks: new Array(message.total), received: 0 });
            } else if (message.type === 'tb:audio-chunk') {
              const transfer = transfers.get(message.id);
              if (!transfer || !Number.isInteger(message.index) || message.index < 0 || message.index >= transfer.total) return;
              if (typeof message.data !== 'string') {
                clearTimeout(timer);
                reject(new Error(label + ' PeerJS chunk payload was ' + typeof message.data + ', expected base64 text'));
                return;
              }
              if (!transfer.chunks[message.index]) transfer.received++;
              transfer.chunks[message.index] = message.data;
            } else if (message.type === 'tb:audio-end') {
              const transfer = transfers.get(message.id);
              transfers.delete(message.id);
              if (!transfer || transfer.received !== transfer.total || transfer.chunks.some(chunk => !chunk)) {
                clearTimeout(timer);
                reject(new Error(label + ' PeerJS transfer was incomplete'));
                return;
              }
              try {
                const decodedChunks = transfer.chunks.map(encoded => {
                  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
                    throw new Error(label + ' PeerJS transfer contained invalid base64 chunk data.');
                  }
                  const binary = atob(encoded);
                  const bytes = new Uint8Array(binary.length);
                  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                  return bytes;
                });
                const byteLength = decodedChunks.reduce((sum, chunk) => sum + chunk.length, 0);
                const bytes = new Uint8Array(byteLength);
                let offset = 0;
                for (const chunk of decodedChunks) {
                  bytes.set(chunk, offset);
                  offset += chunk.length;
                }
                clearTimeout(timer);
                resolve(new Blob([bytes], { type: transfer.mime || 'audio/wav' }));
              } catch (error) {
                clearTimeout(timer);
                reject(error);
              }
            }
          });
        });
      }
      async function sendWav(conn, blob, id) {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const chunkSize = 8 * 1024;
        const total = Math.ceil(bytes.length / chunkSize);
        conn.send({ type: 'tb:audio-start', id, total, mime: 'audio/wav' });
        for (let index = 0; index < total; index++) {
          const part = bytes.subarray(index * chunkSize, Math.min(bytes.length, (index + 1) * chunkSize));
          let binary = '';
          for (let i = 0; i < part.length; i++) binary += String.fromCharCode(part[i]);
          conn.send({ type: 'tb:audio-chunk', id, index, data: btoa(binary) });
          await new Promise(resolve => setTimeout(resolve, 4));
        }
        conn.send({ type: 'tb:audio-end', id });
      }
      const englishReceived = receiveWav(connB, 'English');
      const thaiReceived = receiveWav(connA, 'Thai');
      await Promise.all([
        sendWav(connA, english, 'english-roundtrip'),
        sendWav(connB, thai.blob, 'thai-roundtrip')
      ]);
      const [englishRoundtrip, thaiRoundtrip] = await Promise.all([englishReceived, thaiReceived]);
      await validateWav(englishRoundtrip, 'PeerJS received English WAV');
      await validateWav(thaiRoundtrip, 'PeerJS received Thai WAV');
      say('PASS: PeerJS transferred both WAV files in opposite directions, rebuilt them, and browser playback succeeded');
    } finally {
      peerA.destroy();
      peerB.destroy();
    }
    say('Whisper Base: loading the real multilingual speech recognition model');
    const transformers = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2');
    transformers.env.allowLocalModels = false;
    transformers.env.useBrowserCache = true;
    transformers.env.useFS = false;
    let whisperProgress = -10;
    const asr = await withTimeout(transformers.pipeline('automatic-speech-recognition', 'Xenova/whisper-base', {
      dtype: 'q8',
      progress_callback: progress => {
        if (progress && progress.status === 'progress' && progress.total) {
          const percent = Math.floor(progress.loaded / progress.total * 100);
          if (percent === 100 || percent >= whisperProgress + 10) {
            whisperProgress = percent;
            say('Downloading Whisper Tiny: ' + percent + '%');
          }
        }
      }
    }), 600000, 'Whisper Base model loading');
    say('Whisper runtime metadata: ' + JSON.stringify({
      modelKeys: Object.keys(asr.model || {}),
      prototypeMethods: Object.getOwnPropertyNames(Object.getPrototypeOf(asr.model || {})),
      sessions: Object.fromEntries(Object.entries(asr.model && asr.model.sessions || {}).map(([name, session]) => [
        name, { inputNames: session.inputNames, outputNames: session.outputNames }
      ])),
      generationConfig: {
        decoderStart: asr.model && asr.model.generation_config && asr.model.generation_config.decoder_start_token_id,
        languageCount: Object.keys(asr.model && asr.model.generation_config && asr.model.generation_config.lang_to_id || {}).length
      }
    }));
    async function wavTo16k(blob) {
      const context = new AudioContext();
      try {
        const decoded = await context.decodeAudioData(await blob.arrayBuffer());
        const input = decoded.getChannelData(0);
        const output = new Float32Array(Math.floor(input.length * 16000 / decoded.sampleRate));
        const ratio = decoded.sampleRate / 16000;
        for (let i = 0; i < output.length; i++) {
          const position = i * ratio;
          const left = Math.floor(position);
          const right = Math.min(left + 1, input.length - 1);
          const fraction = position - left;
          output[i] = input[left] * (1 - fraction) + input[right] * fraction;
        }
        return output;
      } finally {
        await context.close();
      }
    }
    async function detectWhisperLanguage(audioSamples) {
      const features = await asr.processor(audioSamples);
      const generationConfig = asr.model.generation_config;
      const decoderInputIds = new transformers.Tensor(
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
      for (const [token, tokenId] of Object.entries(generationConfig.lang_to_id || {})) {
        const score = logits[Number(tokenId)];
        if (score > bestScore) {
          bestScore = score;
          bestLanguage = token.slice(2, -2);
        }
      }
      return bestLanguage;
    }
    const englishSamples = await wavTo16k(english);
    const thaiSamples = await wavTo16k(thai.blob);
    const detectedEnglish = await withTimeout(detectWhisperLanguage(englishSamples), 120000, 'English Whisper language detection');
    const detectedThai = await withTimeout(detectWhisperLanguage(thaiSamples), 120000, 'Thai Whisper language detection');
    say('Whisper acoustic language detection: English=' + detectedEnglish + ', Thai=' + detectedThai);
    assert(detectedEnglish === 'en' && detectedThai === 'th',
      'Whisper detected English and Thai from audio without manual language selection');
    const englishAsr = await withTimeout(asr(englishSamples, {
      sampling_rate: 16000, task: 'transcribe', language: 'english'
    }), 120000, 'English Whisper recognition');
    assert(!!String(englishAsr.text || '').trim() && !/[\u0E00-\u0E7F]/.test(String(englishAsr.text || '')),
      'Whisper recognized generated English speech as English');
    const thaiAsr = await withTimeout(asr(thaiSamples, {
      sampling_rate: 16000, task: 'transcribe', language: 'thai'
    }), 120000, 'Thai Whisper recognition');
    assert(/[\u0E00-\u0E7F]/.test(String(thaiAsr.text || '')),
      'Whisper recognized generated Thai speech as Thai');

    say('M2M100: loading the actual bidirectional translation model');
    let translationProgress = -10;
    const translator = await withTimeout(transformers.pipeline('translation', 'Xenova/m2m100_418M', {
      dtype: 'q8',
      progress_callback: progress => {
        if (progress && progress.status === 'progress' && progress.total) {
          const percent = Math.floor(progress.loaded / progress.total * 100);
          if (percent === 100 || percent >= translationProgress + 10) {
            translationProgress = percent;
            say('Downloading M2M100: ' + percent + '%');
          }
        }
      }
    }), 900000, 'M2M100 translation model loading');
    const enToTh = await withTimeout(translator('Hello, how are you?', {
      src_lang: 'en', tgt_lang: 'th', max_new_tokens: 48
    }), 120000, 'English-to-Thai translation');
    assert(/[\u0E00-\u0E7F]/.test(String(enToTh[0]?.translation_text || '')),
      'M2M100 translated English to Thai');
    const thToEn = await withTimeout(translator('สวัสดี คุณสบายดีไหม', {
      src_lang: 'th', tgt_lang: 'en', max_new_tokens: 48
    }), 120000, 'Thai-to-English translation');
    assert(!!String(thToEn[0]?.translation_text || '').trim() &&
      !/[\u0E00-\u0E7F]/.test(String(thToEn[0]?.translation_text || '')),
      'M2M100 translated Thai to English');
    say('TTS from translated text: generating actual English and Thai output');
    const translatedThaiText = String(enToTh[0]?.translation_text || '').trim();
    const translatedEnglishText = String(thToEn[0]?.translation_text || '').trim();
    const translatedThaiAudio = await withTimeout(thaiTts.synthesize(translatedThaiText), 180000, 'Translated Thai speech generation');
    await withTimeout(validateWav(translatedThaiAudio.blob, 'Translated Thai TTS'), 60000, 'Translated Thai WAV validation');
    const translatedEnglishAudio = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Translated English Piper generation timed out')), 180000);
      const id = 2;
      const handler = event => {
        const msg = event.data || {};
        if (msg.type === 'status') say(msg.message);
        if (msg.id !== id) return;
        if (msg.type === 'generated') { clearTimeout(timer); worker.removeEventListener('message', handler); resolve(msg.file); }
        if (msg.type === 'request-error') { clearTimeout(timer); worker.removeEventListener('message', handler); reject(new Error(msg.error)); }
      };
      worker.addEventListener('message', handler);
      worker.postMessage({ type: 'generate', id, text: translatedEnglishText });
    });
    await withTimeout(validateWav(translatedEnglishAudio, 'Translated English Piper'), 60000, 'Translated English WAV validation');
    say('Both translated phrases generated and played through their target-language TTS engines');
    worker.postMessage({ type: 'dispose' });
    worker.terminate();
    try { await thaiTts.session.release(); } catch (_) {}
    window.__ttsResult = result;
    say('PASS: English and Thai TTS, Whisper ASR, M2M100 translation, translated-phrase TTS, and bidirectional PeerJS audio passed');
  } catch (error) {
    result.errors.push(error && error.stack || String(error));
    window.__ttsResult = result;
  }
  </script></body></html>`
}));

try {
  const response = await page.goto('http://127.0.0.1:4173/tts-smoke-test.html', { waitUntil: 'domcontentloaded' });
  if (!response || response.status() !== 200) throw new Error('Voice test page did not load successfully. HTTP ' + (response && response.status()));
  await page.waitForFunction(() => window.__ttsResult?.errors?.length || window.__ttsResult?.tests?.some(x => x.startsWith('PASS: English and Thai TTS, Whisper ASR')), null, { timeout: 1800000 });
  const result = await page.evaluate(() => window.__ttsResult);
  console.log(JSON.stringify({ result, browserErrors: errors }, null, 2));
  if (result.errors.length || !result.tests.some(x => x.startsWith('PASS: English and Thai TTS, Whisper ASR')) || errors.some(x => x.startsWith('pageerror:'))) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
