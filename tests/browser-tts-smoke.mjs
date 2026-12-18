import { chromium } from 'playwright';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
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
    const player = new Audio(URL.createObjectURL(blob));
    player.muted = true;
    await player.play();
    await new Promise(resolve => { player.onended = resolve; player.onerror = resolve; setTimeout(resolve, Math.min(2500, decoded.duration * 1000 + 300)); });
    player.pause();
    URL.revokeObjectURL(player.src);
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
    worker.postMessage({ type: 'dispose' });
    worker.terminate();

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
    const thai = await withTimeout(thaiTts.synthesize('สวัสดีค่ะ นี่คือการทดสอบเสียงภาษาไทย'), 180000, 'Thai TTS synthesis');
    await withTimeout(validateWav(thai.blob, 'Thai MakHam'), 60000, 'Thai WAV validation');
    try { await thaiTts.session.release(); } catch (_) {}
    window.__ttsResult = result;
    say('PASS: both voice models generated and browser-decoded real audio');
  } catch (error) {
    result.errors.push(error && error.stack || String(error));
    window.__ttsResult = result;
  }
  </script></body></html>`
}));

try {
  const response = await page.goto('http://127.0.0.1:4173/tts-smoke-test.html', { waitUntil: 'domcontentloaded' });
  if (!response || response.status() !== 200) throw new Error('Voice test page did not load successfully. HTTP ' + (response && response.status()));
  await page.waitForFunction(() => window.__ttsResult?.errors?.length || window.__ttsResult?.tests?.some(x => x.startsWith('PASS:')), null, { timeout: 600000 });
  const result = await page.evaluate(() => window.__ttsResult);
  console.log(JSON.stringify({ result, browserErrors: errors }, null, 2));
  if (result.errors.length || !result.tests.some(x => x.startsWith('PASS:')) || errors.some(x => x.startsWith('pageerror:'))) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
