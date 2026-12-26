#!/usr/bin/env node
/**
 * 实时耳返 · 端到端验证（Chrome DevTools Protocol，无第三方 npm 依赖）
 *
 * 需要 Node.js 22+ 与本机安装的 Edge / Chrome。测试会启动一个独立的临时浏览器配置和
 * 本地静态服务器，绝不会读取或修改你日常浏览器里的数据、设置或麦克风录音。
 *
 * 可覆盖的环境变量：
 *   BROWSER_PATH   指定 Edge / Chrome 可执行文件
 *   RTM_BASE_URL   使用已经启动的服务地址（默认由测试脚本自行启动 server.mjs）
 *   RTM_HEADFUL=1  以有界面模式运行（默认无头）
 *   RTM_KEEP_PROFILE=1 测试结束后保留临时浏览器配置（仅排查用）
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DOCS_DIR = path.join(ROOT, 'docs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const candidates = [];
  if (process.env.BROWSER_PATH) candidates.push(process.env.BROWSER_PATH);

  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      localAppData && path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium',
    );
  }

  return candidates.find((candidate) => candidate && existsSync(candidate));
}

async function getFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForHttp(url, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch (error) {
      lastError = error;
    }
    await sleep(120);
  }
  throw new Error(`等待服务 ${url} 超时：${lastError ? lastError.message : '无响应'}`);
}

/**
 * Chromium 自带的假麦克风只发出周期性短蜂鸣，且底层采样率可能是 192 kHz。
 * 应用每 100 ms 用 512 个采样计算 dBFS，短促的蜂鸣恰逢静音间隙时读数就是 −∞。
 * 为了把“产品是否有信号”和“瞬时 RMS 是否碰巧采到波谷”分开，端到端测试改为给
 * 浏览器的假麦克风喂一段持续的单频正弦波，而不是放宽或删除电平断言。
 */
function createFakeMicTone(directory) {
  const sampleRate = 48000;
  const frequency = 440;
  const durationSeconds = 4;
  const amplitude = 0.3;
  const sampleCount = sampleRate * durationSeconds;
  const dataBytes = sampleCount * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.round(amplitude * 32767 * Math.sin((2 * Math.PI * frequency * index) / sampleRate));
    wav.writeInt16LE(sample, 44 + index * 2);
  }
  const destination = path.join(directory, 'fake-mic-440hz.wav');
  writeFileSync(destination, wav);
  return destination;
}

/** 极简 CDP 客户端：Node.js 自带的 WebSocket + fetch，无其他依赖。 */
class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        this.ws.removeEventListener('error', onError);
        resolve();
      };
      const onError = (event) => reject(new Error(`CDP WebSocket 连接失败：${event.message || '未知错误'}`));
      this.ws.addEventListener('open', onOpen, { once: true });
      this.ws.addEventListener('error', onError, { once: true });
    });

    this.ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      } catch {
        return;
      }
      if (message.id) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) {
          entry.reject(new Error(`${message.error.message} (${JSON.stringify(message.error.data || '')})`));
        } else {
          entry.resolve(message.result || {});
        }
        return;
      }
      for (const listener of this.listeners.get(message.method) || []) listener(message.params || {});
    });

    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const entry of this.pending.values()) entry.reject(new Error('CDP 连接已关闭'));
      this.pending.clear();
    });
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(listener);
  }

  close() {
    if (this.closed) return;
    try { this.ws.close(); } catch { /* 已关闭 */ }
    this.closed = true;
  }
}

const results = [];
async function step(name, fn) {
  const startedAt = Date.now();
  try {
    const value = await fn();
    results.push({ name, ok: true, ms: Date.now() - startedAt });
    console.log(`[PASS] ${name}`);
    return value;
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - startedAt });
    console.error(`[FAIL] ${name}\n${error && error.stack ? error.stack : error}`);
    throw error;
  }
}

let browserProcess = null;
let serverProcess = null;
let cdp = null;
let profileDir = null;
let baseUrl = process.env.RTM_BASE_URL || '';

const pageErrors = [];
const consoleErrors = [];
const pageWarnings = [];
const networkRequests = [];
let currentStep = 'setup';

async function evaluate(expression) {
  const response = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (response.exceptionDetails) {
    const details = response.exceptionDetails;
    throw new Error(`页面脚本执行失败：${details.exception?.description || details.text}`);
  }
  return response.result ? response.result.value : undefined;
}

async function diagnostics() {
  return evaluate(`(async () => {
    const module = await import('/app.js');
    return module.getDiagnostics();
  })()`);
}

async function observeAudio(duration = 2400, interval = 40) {
  return evaluate(`(async () => {
    const module = await import('/app.js');
    let samples = 0;
    let maxPeakBin = 0;
    let maxPeakBar = 0;
    let numericLevelSamples = 0;
    let maxPeakBinAt = 0;
    const levels = new Set();
    const startedAt = performance.now();
    while (performance.now() - startedAt < ${Number(duration)}) {
      const snapshot = module.getDiagnostics();
      if (snapshot.nodes) {
        const peakBin = Math.max(...snapshot.nodes.frequencyData);
        const peakBar = Math.max(...snapshot.heights);
        const elapsed = Math.round(performance.now() - startedAt);
        if (peakBin > maxPeakBin) {
          maxPeakBin = peakBin;
          maxPeakBinAt = elapsed;
        }
        if (peakBar > maxPeakBar) maxPeakBar = peakBar;
        if (/^−\\d+$/.test(snapshot.levelText)) numericLevelSamples += 1;
        levels.add(snapshot.levelText);
      }
      samples += 1;
      await new Promise((resolve) => setTimeout(resolve, ${Number(interval)}));
    }
    return {
      samples,
      maxPeakBin,
      maxPeakBar: Number(maxPeakBar.toFixed(3)),
      maxPeakBinAt,
      numericLevelSamples,
      levels: [...levels],
    };
  })()`);
}

async function reloadApp(label = '页面重载完成') {
  await evaluate('window.__rtmBeforeReload = true');
  await cdp.send('Page.reload', { ignoreCache: true });
  return waitFor(label, async () => {
    const state = await evaluate(`({
      sameDocument: window.__rtmBeforeReload === true,
      ready: document.readyState === 'complete' && Boolean(document.querySelector('#startBtn')),
    })`);
    if (state.sameDocument || !state.ready) return false;
    const snapshot = await diagnostics();
    return snapshot.heights.length === 64 && (snapshot.status === 'idle' || snapshot.status === 'error')
      ? snapshot
      : false;
  }, { timeout: 15000, interval: 120 });
}

async function selectDevice(deviceId) {
  await evaluate(`(() => {
    const select = document.getElementById('micSelect');
    select.value = ${JSON.stringify(deviceId)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function waitFor(label, predicate, { timeout = 12000, interval = 100 } = {}) {
  const deadline = Date.now() + timeout;
  let lastValue;
  let lastError;
  while (Date.now() < deadline) {
    try {
      lastValue = await predicate();
      if (lastValue) return lastValue;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  let snapshot = '';
  try { snapshot = JSON.stringify(await diagnostics()).slice(0, 1200); } catch { /* 忽略 */ }
  throw new Error(`等待「${label}」超时${lastError ? `（${lastError.message}）` : ''}。最近状态：${snapshot}`);
}

async function screenshot(filename, { fullPage = false } = {}) {
  mkdirSync(DOCS_DIR, { recursive: true });
  const params = { format: 'png', fromSurface: true, captureBeyondViewport: fullPage };
  if (fullPage) {
    const metrics = await cdp.send('Page.getLayoutMetrics');
    const size = metrics.cssContentSize || metrics.contentSize;
    params.clip = { x: 0, y: 0, width: Math.min(size.width, 1440), height: Math.ceil(size.height), scale: 1 };
  }
  const response = await cdp.send('Page.captureScreenshot', params);
  const destination = path.join(DOCS_DIR, filename);
  writeFileSync(destination, Buffer.from(response.data, 'base64'));
  console.log(`       截图：${path.relative(ROOT, destination)}`);
}

async function setRange(id, value) {
  await evaluate(`(() => {
    const input = document.getElementById(${JSON.stringify(id)});
    input.value = ${JSON.stringify(String(value))};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
}

async function setNoise(enabled) {
  await evaluate(`(() => {
    const input = document.getElementById('noiseReduction');
    input.checked = ${enabled ? 'true' : 'false'};
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function clickButton(id) {
  await evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
}

async function waitForRunning(timeout = 18000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await diagnostics();
    if (last.status === 'running') return last;
    if (last.status === 'error') {
      throw new Error(`启动进入错误状态：${JSON.stringify(last.notice)}；按钮=${last.ui.startLabel}`);
    }
    await sleep(120);
  }
  throw new Error(`启动超时，最后状态：${JSON.stringify(last && { status: last.status, notice: last.notice })}`);
}

async function near(actual, expected, tolerance, label) {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label} 期望在 ${expected} ± ${tolerance}，实际为 ${actual}`,
  );
}

async function installTestHooks() {
  const installed = await evaluate(`(() => {
    if (window.__rtmTestHooked) return true;
    const mediaDevices = navigator.mediaDevices;
    const original = mediaDevices.getUserMedia.bind(mediaDevices);
    window.__rtmTestTracks = [];
    window.__rtmTestCalls = [];
    try {
      mediaDevices.getUserMedia = async (constraints) => {
        window.__rtmTestCalls.push(JSON.parse(JSON.stringify(constraints)));
        const stream = await original(constraints);
        window.__rtmTestTracks.push(...stream.getTracks());
        return stream;
      };
    } catch (error) {
      window.__rtmHookError = String(error);
      return false;
    }
    // AudioWorklet 的模块请求运行在独立的全局作用域，不会出现在窗口的 Resource Timing
    // 或页面的 Network 事件中。记录真正交给 addModule 的地址，再结合已运行的 SoundTouch
    // 节点（构造成功才会进入 running），确认加载的是本地处理器。
    if (!window.__rtmTestWorkletHooked && window.AudioWorklet?.prototype
      && typeof window.AudioWorklet.prototype.addModule === 'function') {
      const originalAddModule = window.AudioWorklet.prototype.addModule;
      window.__rtmTestWorkletModules = [];
      window.AudioWorklet.prototype.addModule = function (url, options) {
        window.__rtmTestWorkletModules.push(String(url));
        return originalAddModule.call(this, url, options);
      };
      window.__rtmTestWorkletHooked = true;
    }
    window.__rtmTestHooked = true;
    return true;
  })()`);
  assert.equal(installed, true, '无法安装 getUserMedia 测试钩子');
}

async function main() {
  assert.ok(typeof WebSocket === 'function', '端到端测试需要 Node.js 22+（内置 WebSocket）');
  const browserPath = findBrowser();
  assert.ok(browserPath, '没有找到 Edge 或 Chrome，请设置 BROWSER_PATH');
  console.log(`浏览器：${browserPath}`);

  if (!baseUrl) {
    const serverPort = await getFreePort();
    baseUrl = `http://127.0.0.1:${serverPort}/`;
    serverProcess = spawn(process.execPath, ['server.mjs', `--port=${serverPort}`], {
      cwd: ROOT,
      stdio: 'ignore',
      windowsHide: true,
    });
  }
  baseUrl = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  await waitForHttp(baseUrl);
  console.log(`本地服务：${baseUrl}`);

  profileDir = mkdtempSync(path.join(tmpdir(), 'realtime-monitor-e2e-'));
  const fakeMicTone = createFakeMicTone(profileDir);
  const debugPort = await getFreePort();
  const browserArgs = [
    `--remote-debugging-port=${debugPort}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-component-update',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-features=msEdgeFirstRunExperience,Translate,msEdgeTranslate',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${fakeMicTone}`,
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--no-sandbox',
    '--window-size=1440,1100',
    'about:blank',
  ];
  if (process.env.RTM_HEADFUL !== '1') browserArgs.unshift('--headless=new');

  browserProcess = spawn(browserPath, browserArgs, {
    stdio: 'ignore',
    windowsHide: true,
  });
  browserProcess.once('error', (error) => {
    pageErrors.push(`浏览器进程启动失败：${error.message}`);
  });

  let pageTarget;
  const targetDeadline = Date.now() + 15000;
  while (Date.now() < targetDeadline && !pageTarget) {
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const targets = await response.json();
      pageTarget = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
    } catch { /* 浏览器仍在启动 */ }
    if (!pageTarget) await sleep(150);
  }
  assert.ok(pageTarget, '浏览器调试端口未就绪');
  cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();

  cdp.on('Network.requestWillBeSent', ({ request }) => {
    if (request?.url) networkRequests.push(request.url);
  });
  cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
    const description = exceptionDetails.exception?.description || exceptionDetails.text || '未知异常';
    pageErrors.push(`[${currentStep}] ${description}`);
  });
  cdp.on('Runtime.consoleAPICalled', ({ type, args }) => {
    if (type !== 'error' && type !== 'warning' && type !== 'assert') return;
    const text = (args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
    if (type === 'warning') pageWarnings.push(`[${currentStep}] ${text}`);
    else consoleErrors.push(`[${currentStep}] ${text}`);
  });
  cdp.on('Log.entryAdded', ({ entry }) => {
    if (entry.level === 'error') consoleErrors.push(`[${currentStep}] ${entry.text}`);
    if (entry.level === 'warning') pageWarnings.push(`[${currentStep}] ${entry.text}`);
  });

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Network.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const baselineConsoleErrors = 0;
  currentStep = '首次加载与待机界面';
  await cdp.send('Page.navigate', { url: baseUrl });
  await waitFor('首次加载完成', async () => {
    const ready = await evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('#startBtn'))`);
    if (!ready) return false;
    const d = await diagnostics();
    return d.status === 'idle' && d.heights.length === 64;
  });

  await step('首次加载：中文标题、待机状态与可访问的基础界面', async () => {
    const info = await evaluate(`({
      title: document.title,
      lang: document.documentElement.lang,
      h1: document.querySelector('h1')?.textContent.trim(),
      skip: document.querySelector('.skip-link')?.getAttribute('href'),
      noscript: Boolean(document.querySelector('noscript')),
      horizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    })`);
    assert.equal(info.title, '实时耳返 · 本地监听台');
    assert.equal(info.lang, 'zh-CN');
    assert.ok(info.h1 && info.h1.length > 0);
    assert.equal(info.skip, '#console');
    assert.equal(info.horizontalOverflow, false);
    const d = await diagnostics();
    assert.equal(d.status, 'idle');
    assert.equal(d.canMonitor, true);
    assert.equal(d.audioWorkletSupported, true);
    assert.equal(d.pitchEngineAvailable, true);
    assert.equal(d.notice, null);
    assert.equal(d.ui.startDisabled, false);
    assert.equal(d.ui.stopDisabled, true);
    assert.equal(d.ui.pitchDisabled, false);
    assert.equal(d.ui.startLabel, '启动耳返');
    assert.equal(d.ui.volumeLabel, '50%');
    assert.equal(d.ui.delayLabel, '0 ms');
    assert.equal(d.ui.pitchLabel, '原始');
    assert.equal(d.nodes, null);
    assert.deepEqual(d.settings, { volume: 50, delay: 0, pitch: 0, noiseReduction: false, deviceId: '' });
    assert.deepEqual(d.ui.rangeFills.volume, ['0%', '50%']);
    assert.deepEqual(d.ui.rangeFills.pitch, ['50%', '50%']);
    assert.ok(d.ui.canvasWidth > 0 && d.ui.canvasHeight > 0);
    assert.equal(d.ui.sampleRateLabel, '待启动');
    assert.match(d.ui.transportHint, /戴上耳机/);
  });

  await step('首次渲染截图（桌面待机）', async () => {
    await sleep(450);
    await screenshot('screenshot-idle.png', { fullPage: true });
  });

  currentStep = '启动耳返与默认音频图';
  await step('安装无侵入媒体流观察钩子，记录实际采集轨道（仅用于验证释放行为）', async () => {
    await installTestHooks();
    const d = await diagnostics();
    assert.ok(d.deviceOptions.length >= 3, `应发现模拟输入设备，实际为 ${JSON.stringify(d.deviceOptions)}`);
    assert.ok(d.deviceOptions.some((option) => option.label.includes('Fake Audio Input')));
  });

  await step('点击启动：获得模拟麦克风，建立完整 Web Audio 图并进入运行状态', async () => {
    await evaluate('window.__rtmTestTracks = []; window.__rtmTestCalls = [];');
    await clickButton('startBtn');
    let d = await waitForRunning();
    d = await waitFor('主音量淡入完成', async () => {
      const snapshot = await diagnostics();
      return snapshot.nodes && snapshot.nodes.masterGain > 0.49 ? snapshot : false;
    }, { timeout: 2000, interval: 60 });
    assert.equal(d.status, 'running');
    assert.equal(d.statusText, '运行中');
    assert.equal(d.canMonitor, true);
    assert.equal(d.pitchEngineAvailable, true, `变调引擎应可用；notice=${JSON.stringify(d.notice)}`);
    assert.equal(d.hasContext, true);
    assert.equal(d.contextState, 'running');
    assert.ok(d.sampleRate >= 8000, `采样率应为有效值，实际 ${d.sampleRate}`);
    assert.equal(d.trackState, 'live');
    assert.equal(d.nodes.hasPitchNode, true);
    assert.ok(d.nodes.analyserFftSize === 512);
    assert.ok(d.nodes.analyserFrequencyBins === 256);
    assert.equal(d.nodes.bandCount, 64);
    assert.equal(d.nodes.analyserFftSize, 512);
    await near(d.nodes.pitchSemitones, 0, 0.01, '原始音高对应 pitchSemitones');
    await near(d.nodes.dryGain, 1, 0.02, '原始音高干声增益');
    await near(d.nodes.wetGain, 0, 0.02, '原始音高湿声增益');
    await near(d.nodes.masterGain, 0.5, 0.03, '默认主音量');
    await near(d.nodes.delaySeconds, 0, 0.002, '默认延迟');
    assert.equal(d.ui.startDisabled, true);
    assert.equal(d.ui.stopDisabled, false);
    assert.equal(d.ui.micDisabled, true);
    assert.equal(d.ui.refreshDisabled, true);
    assert.equal(d.ui.pitchDisabled, false);
    assert.equal(d.ui.startLabel, '启动耳返');
    assert.equal(d.ui.sampleRateLabel, `${(d.sampleRate / 1000).toFixed(1)} kHz`);
    assert.match(d.ui.transportHint, /正在监听/);
    assert.equal(d.notice, null);
    const calls = await evaluate('window.__rtmTestCalls');
    assert.ok(calls.length >= 1, '应至少调用一次 getUserMedia');
    const lastConstraints = calls[calls.length - 1];
    assert.equal(lastConstraints.audio.echoCancellation, false);
    assert.equal(lastConstraints.audio.noiseSuppression, false);
    assert.equal(lastConstraints.audio.autoGainControl, false);
    assert.equal(lastConstraints.video, false);
    const liveTracks = await evaluate('window.__rtmTestTracks.filter(t => t.readyState === "live").length');
    assert.ok(liveTracks >= 1, '启动后应有一条活跃的麦克风轨道');
    console.log(`       采样率 ${d.sampleRate} Hz，设备标签 ${JSON.stringify(d.trackLabel)}`);
  });

  await step('实时音频处理：模拟麦克风信号进入分析器，出现非零频谱与负 dBFS 电平', async () => {
    // Chromium 的模拟麦克风周期性地发出短促提示音，分析器和电平读数并非每一帧都有信号；
    // 因此在页面内连续采样一段时间，验证信号确实抵达分析器并及时绘制到界面。
    const observed = await observeAudio(2600);
    assert.ok(observed.samples >= 30, `应完成足够的信号采样，实际 ${observed.samples}`);
    assert.ok(observed.maxPeakBin > 20, `频率数据应出现明显峰值，实际 ${observed.maxPeakBin}`);
    assert.ok(observed.maxPeakBar > 0.25, `频谱柱应随输入信号抬升，实际 ${observed.maxPeakBar}`);
    assert.ok(observed.numericLevelSamples > 0, `应在输入提示音期间读到负 dBFS 电平，实际只看到 ${observed.levels.join('、')}`);
    console.log(`       连续采样 ${observed.samples} 次：频率峰值 bin=${observed.maxPeakBin}，频谱柱峰值=${observed.maxPeakBar}，电平读数=${observed.levels.join('/')} dBFS`);
  });

  await step('运行中调整输出音量：主增益平滑跟随，读数与滑杆填充同步', async () => {
    await setRange('volume', 30);
    await waitFor('主增益调整到 0.30', async () => {
      const d = await diagnostics();
      return Math.abs(d.nodes.masterGain - 0.30) < 0.015 ? d : false;
    }, { timeout: 3000 });
    const d = await diagnostics();
    assert.equal(d.controlValues.volume, 30);
    assert.equal(d.ui.volumeLabel, '30%');
    assert.equal(d.settings.volume, 30);
    assert.deepEqual(d.ui.rangeFills.volume, ['0%', '30%']);
    assert.equal(await evaluate('document.getElementById("volume").getAttribute("aria-valuetext")'), '30%');
  });

  await step('运行中调整延迟补偿：延迟节点精确到毫秒并实时生效', async () => {
    await setRange('delay', 40);
    await waitFor('延迟节点调整到 40 ms', async () => {
      const d = await diagnostics();
      return Math.abs(d.nodes.delaySeconds - 0.04) < 0.0015 ? d : false;
    }, { timeout: 3000 });
    const d = await diagnostics();
    assert.equal(d.controlValues.delay, 40);
    assert.equal(d.ui.delayLabel, '40 ms');
    assert.equal(d.settings.delay, 40);
    assert.deepEqual(d.ui.rangeFills.delay, ['0%', '40%']);
    assert.equal(await evaluate('document.getElementById("delay").getAttribute("aria-valuetext")'), '40 毫秒');
  });

  currentStep = '音高处理与实时参数';
  await step('运行中升高 7 半音：SoundTouch 参数达到 +7，干声切到湿声并保持有信号频谱', async () => {
    await setRange('pitch', 7);
    const d = await waitFor('湿声变调通路生效', async () => {
      const snapshot = await diagnostics();
      if (!snapshot.nodes) return false;
      const ready = Math.abs(snapshot.nodes.pitchSemitones - 7) < 0.08
        && snapshot.nodes.wetGain > 0.97 && snapshot.nodes.dryGain < 0.03;
      return ready ? snapshot : false;
    }, { timeout: 4000, interval: 80 });
    assert.equal(d.controlValues.pitch, 7);
    assert.equal(d.ui.pitchLabel, '+7 半音');
    assert.equal(d.settings.pitch, 7);
    assert.equal(await evaluate('document.getElementById("pitch").getAttribute("aria-valuetext")'), '升高 7 个半音');
    assert.equal(d.ui.rangeFills.pitch[0], '50%');
    await near(parseFloat(d.ui.rangeFills.pitch[1]), ((7 + 12) / 24) * 100, 0.1, '音高滑杆填充终点');
    await sleep(700);
    const afterPitch = await diagnostics();
    console.log(`       变调稳定后：频率峰值 bin=${Math.max(...afterPitch.nodes.frequencyData)}，频谱柱峰值=${Math.max(...afterPitch.heights).toFixed(2)}，电平=${afterPitch.levelText}，提示=${JSON.stringify(afterPitch.notice)}`);
    const signal = await observeAudio(2800);
    console.log(`       变调湿声采样：${JSON.stringify(signal)}`);
    assert.ok(signal.maxPeakBin > 20, `变调后频率数据仍应有明显峰值，实际 ${signal.maxPeakBin}`);
    assert.ok(signal.maxPeakBar > 0.15, `变调后频谱柱仍应随输入抬升，实际 ${signal.maxPeakBar}`);
    assert.ok(signal.numericLevelSamples > 0, `变调后仍应读到负 dBFS 电平，实际只看到 ${signal.levels.join('、')}`);
    const dAfterPitch = await diagnostics();
    assert.equal(dAfterPitch.notice, null, '正常变调不应出现错误提示');
  });

  await step('运行中降到 −5 半音：反向音高按同一湿声通路处理，双极滑杆向左填充', async () => {
    await setRange('pitch', -5);
    const d = await waitFor('负半音变调通路生效', async () => {
      const snapshot = await diagnostics();
      return snapshot.nodes
        && Math.abs(snapshot.nodes.pitchSemitones + 5) < 0.06
        && snapshot.nodes.wetGain > 0.97 && snapshot.nodes.dryGain < 0.03
        ? snapshot : false;
    }, { timeout: 4000, interval: 80 });
    assert.equal(d.ui.pitchLabel, '−5 半音');
    assert.equal(await evaluate('document.getElementById("pitch").getAttribute("aria-valuetext")'), '降低 5 个半音');
    assert.equal(d.ui.rangeFills.pitch[1], '50%');
    await near(parseFloat(d.ui.rangeFills.pitch[0]), ((-5 + 12) / 24) * 100, 0.1, '音高滑杆填充起点');
    assert.equal(d.settings.pitch, -5);
  });

  await step('运行中回到原始音高：零半音自动切回干声直通，湿声归零', async () => {
    await setRange('pitch', 0);
    const d = await waitFor('干声直通恢复', async () => {
      const snapshot = await diagnostics();
      return snapshot.nodes
        && Math.abs(snapshot.nodes.pitchSemitones) < 0.02
        && snapshot.nodes.dryGain > 0.98 && snapshot.nodes.wetGain < 0.02
        ? snapshot : false;
    }, { timeout: 4000, interval: 80 });
    assert.equal(d.ui.pitchLabel, '原始');
    assert.deepEqual(d.ui.rangeFills.pitch, ['50%', '50%']);
    assert.equal(d.settings.pitch, 0);
    assert.equal(d.notice, null);
  });

  currentStep = '降噪运行中切换';
  await step('开启降噪：对活跃麦克风轨道应用 noiseSuppression 约束', async () => {
    await setNoise(true);
    const d = await waitFor('降噪开关与界面更新', async () => {
      const snapshot = await diagnostics();
      if (!snapshot.nodes) return false;
      if (snapshot.notice && snapshot.notice.source === 'noise') return snapshot;
      return snapshot.controlValues.noiseReduction === true
        && snapshot.ui.noiseHintOn === true
        && snapshot.trackConstraints
        && snapshot.trackConstraints.noiseSuppression === true
        ? snapshot : false;
    }, { timeout: 4000, interval: 100 });
    assert.equal(d.controlValues.noiseReduction, true);
    assert.equal(d.ui.noiseHintOn, true);
    assert.match(d.ui.noiseLabel, /已开启/);
    assert.equal(d.settings.noiseReduction, true);
    if (d.notice && d.notice.source === 'noise') {
      console.log(`       [注意] 当前浏览器不支持下运行中切换降噪：${d.notice.title}（下次启动生效）`);
    } else {
      assert.equal(d.trackConstraints.noiseSuppression, true);
      assert.equal(d.notice, null);
      console.log('       浏览器已即时应用 noiseSuppression=true');
    }
  });

  await step('关闭降噪：恢复 noiseSuppression=false，不残留运行中提示', async () => {
    await setNoise(false);
    const d = await waitFor('降噪关闭与界面更新', async () => {
      const snapshot = await diagnostics();
      if (!snapshot.nodes) return false;
      return snapshot.controlValues.noiseReduction === false
        && snapshot.ui.noiseHintOn === false
        && snapshot.trackConstraints
        && snapshot.trackConstraints.noiseSuppression === false
        ? snapshot : false;
    }, { timeout: 4000, interval: 100 });
    assert.match(d.ui.noiseLabel, /已关闭/);
    assert.equal(d.settings.noiseReduction, false);
    assert.equal(d.trackConstraints.noiseSuppression, false);
    console.log('       浏览器已即时恢复 noiseSuppression=false');
  });

  currentStep = '运行态声场、本地资源与停止释放';
  let chosenDeviceId = '';
  await step('运行态截图：全部控制实时生效，频谱可见，资源全部来自本地', async () => {
    await setRange('volume', 42);
    await setRange('delay', 26);
    await setRange('pitch', 4);
    await setNoise(true);
    const d = await waitFor('运行态参数稳定且全部生效', async () => {
      const snapshot = await diagnostics();
      if (!snapshot.nodes || snapshot.notice) return false;
      return snapshot.controlValues.volume === 42
        && snapshot.controlValues.delay === 26
        && snapshot.controlValues.pitch === 4
        && snapshot.controlValues.noiseReduction === true
        && Math.abs(snapshot.nodes.masterGain - 0.42) < 0.012
        && Math.abs(snapshot.nodes.delaySeconds - 0.026) < 0.001
        && Math.abs(snapshot.nodes.pitchSemitones - 4) < 0.08
        && snapshot.nodes.wetGain > 0.97
        && snapshot.nodes.dryGain < 0.03
        && snapshot.trackConstraints?.noiseSuppression === true
        ? snapshot : false;
    }, { timeout: 6000, interval: 80 });
    assert.equal(d.status, 'running');
    assert.equal(d.settings.noiseReduction, true);
    await waitFor('运行态频谱柱随模拟麦克风抬升', async () => {
      const snapshot = await diagnostics();
      return snapshot.nodes && Math.max(...snapshot.heights) > 0.12 ? snapshot : false;
    }, { timeout: 5000, interval: 25 });
    await screenshot('screenshot-running.png', { fullPage: true });

    const resources = await evaluate(`performance.getEntriesByType('resource').map((entry) => entry.name)`);
    const pageOrigin = await evaluate('location.origin');
    const browserResources = [...new Set([...resources, ...networkRequests])];
    const outside = browserResources.filter((name) => {
      try { return new URL(name).origin !== pageOrigin; } catch { return true; }
    });
    assert.deepEqual(outside, [], `不应请求任何外部资源，实际为 ${JSON.stringify(outside)}`);
    assert.ok(resources.some((url) => url.endsWith('/vendor/soundtouch/SoundTouchNode.js')), '应加载本地 SoundTouchNode 模块');
    const workletModules = await evaluate('window.__rtmTestWorkletModules || []');
    assert.deepEqual(workletModules, [`${pageOrigin}/vendor/soundtouch/soundtouch-processor.js`], '应只加载本地 SoundTouch 音频处理器');
    assert.equal(d.nodes.hasPitchNode, true, 'SoundTouch 音频节点应确实实例化并接入图');
    const notices = await evaluate(`document.getElementById('notice').hidden`);
    assert.equal(notices, true, '正常运行时不应显示错误提示');
    console.log(`       本地资源 ${browserResources.length} 项，无跨域请求；已保存音量 42%、延迟 26 ms、音高 +4、降噪开`);
  });

  await step('点击停止：释放麦克风轨道与 AudioContext，画面清空并恢复待机控制', async () => {
    await clickButton('stopBtn');
    const d = await waitFor('停止后回到可再次启动的待机状态', async () => {
      const snapshot = await diagnostics();
      return snapshot.status === 'idle'
        && snapshot.hasContext === false
        && snapshot.nodes === null
        && snapshot.ui.refreshDisabled === false
        && snapshot.ui.transportHint.includes('戴上耳机')
        ? snapshot : false;
    }, { timeout: 5000, interval: 80 });
    assert.equal(d.statusText, '待机中');
    assert.equal(d.contextState, null);
    assert.equal(d.sampleRate, null);
    assert.equal(d.trackState, null);
    assert.equal(d.nodes, null);
    assert.equal(d.levelText, '−∞');
    assert.ok(d.heights.every((value) => value === 0), '停止后频谱柱应全部归零');
    assert.ok(d.peaks.every((value) => value === 0), '停止后频谱峰值应全部归零');
    assert.equal(d.ui.startDisabled, false);
    assert.equal(d.ui.stopDisabled, true);
    assert.equal(d.ui.startBusy, 'false');
    assert.equal(d.ui.micDisabled, false);
    assert.equal(d.ui.refreshDisabled, false);
    assert.equal(d.ui.startLabel, '启动耳返');
    assert.equal(d.ui.sampleRateLabel, '待启动');
    assert.equal(d.notice, null);
    const domState = await evaluate(`({
      badge: document.getElementById('statusBadge').dataset.state,
      scope: document.getElementById('scope').dataset.state,
      hintActive: document.getElementById('transportHint').classList.contains('is-active'),
    })`);
    assert.deepEqual(domState, { badge: 'idle', scope: 'idle', hintActive: false });
    const ended = await evaluate(`window.__rtmTestTracks.length > 0 && window.__rtmTestTracks.every((track) => track.readyState === 'ended')`);
    assert.equal(ended, true, '停止后所有已获取的麦克风轨道都应结束');
    const frozen = await evaluate(`(() => {
      const canvas = document.getElementById('visualizer');
      const before = canvas.toDataURL();
      return new Promise((resolve) => setTimeout(() => resolve(before === canvas.toDataURL()), 220));
    })()`);
    assert.equal(frozen, true, '停止后画布应保持静止，不再持续重绘');
    console.log('       麦克风轨道 ended、AudioContext 已关闭、频谱画布静止，设置值仍保留在界面中');
  });

  currentStep = '设置持久化、设备偏好与恢复默认';
  await step('待机下选择具体输入设备：选择值立即保存到偏好设置', async () => {
    const d = await diagnostics();
    const option = d.deviceOptions.find((item) => item.value && item.label.includes('Fake Audio Input'));
    assert.ok(option, `没有找到可选择的模拟输入设备：${JSON.stringify(d.deviceOptions)}`);
    chosenDeviceId = option.value;
    await selectDevice(chosenDeviceId);
    const saved = await waitFor('设备偏好写入设置', async () => {
      const snapshot = await diagnostics();
      return snapshot.settings.deviceId === chosenDeviceId && snapshot.controlValues.deviceId === chosenDeviceId
        ? snapshot : false;
    }, { timeout: 2000, interval: 50 });
    assert.equal(saved.settings.volume, 42);
    assert.equal(saved.settings.delay, 26);
    assert.equal(saved.settings.pitch, 4);
    assert.equal(saved.settings.noiseReduction, true);
    console.log(`       已选择输入设备：${option.label}`);
  });

  await step('刷新输入设备：待机时可刷新列表，保留当前设备并显示结果提示', async () => {
    await clickButton('refreshBtn');
    const d = await waitFor('设备刷新完成', async () => {
      const snapshot = await diagnostics();
      return snapshot.toastText.includes('已刷新')
        && snapshot.ui.refreshDisabled === false
        && snapshot.ui.refreshBusy === 'false'
        ? snapshot : false;
    }, { timeout: 4000, interval: 80 });
    assert.equal(d.notice, null);
    assert.match(d.toastText, /^已刷新，找到 \d+ 个输入设备$/);
    assert.ok(d.deviceOptions.length >= 3);
    assert.equal(d.controlValues.deviceId, chosenDeviceId);
    assert.equal(d.settings.deviceId, chosenDeviceId);
    console.log(`       ${d.toastText}，仍选中已保存的输入设备`);
  });

  await step('重载页面：音量、延迟、音高、降噪与输入设备偏好全部恢复，且不会自动监听', async () => {
    const loaded = await reloadApp('重载并恢复设置');
    const d = await waitFor('设备列表和已保存的输入偏好恢复', async () => {
      const snapshot = await diagnostics();
      return snapshot.deviceOptions.some((option) => option.value === chosenDeviceId)
        && snapshot.controlValues.deviceId === chosenDeviceId
        && snapshot.ui.refreshDisabled === false
        ? snapshot : false;
    }, { timeout: 6000, interval: 80 });
    const expected = {
      volume: 42,
      delay: 26,
      pitch: 4,
      noiseReduction: true,
      deviceId: chosenDeviceId,
    };
    assert.deepEqual(loaded.settings, expected);
    assert.deepEqual(d.settings, expected);
    assert.deepEqual(d.controlValues, expected);
    assert.equal(d.status, 'idle');
    assert.equal(d.hasContext, false);
    assert.equal(d.nodes, null);
    assert.equal(d.ui.volumeLabel, '42%');
    assert.equal(d.ui.delayLabel, '26 ms');
    assert.equal(d.ui.pitchLabel, '+4 半音');
    assert.match(d.ui.noiseLabel, /已开启/);
    assert.equal(d.ui.noiseHintOn, true);
    assert.deepEqual(d.ui.rangeFills.volume, ['0%', '42%']);
    assert.deepEqual(d.ui.rangeFills.delay, ['0%', '26%']);
    assert.equal(d.ui.rangeFills.pitch[0], '50%');
    await near(parseFloat(d.ui.rangeFills.pitch[1]), ((4 + 12) / 24) * 100, 0.1, '重载后音高填充终点');
    assert.equal(d.ui.pitchDisabled, false);
    console.log('       重载后 42% / 26 ms / +4 半音 / 降噪开 / 指定设备均已恢复，状态保持待机');
  });

  await step('用恢复的参数与指定设备再次启动：音频图、约束和实时频谱均正确', async () => {
    await installTestHooks();
    await evaluate('window.__rtmTestTracks = []; window.__rtmTestCalls = [];');
    await clickButton('startBtn');
    let d = await waitForRunning();
    d = await waitFor('恢复的参数应用到音频图', async () => {
      const snapshot = await diagnostics();
      if (!snapshot.nodes) return false;
      return Math.abs(snapshot.nodes.masterGain - 0.42) < 0.015
        && Math.abs(snapshot.nodes.delaySeconds - 0.026) < 0.001
        && Math.abs(snapshot.nodes.pitchSemitones - 4) < 0.08
        && snapshot.nodes.dryGain < 0.03
        && snapshot.nodes.wetGain > 0.97
        && snapshot.trackConstraints?.noiseSuppression === true
        ? snapshot : false;
    }, { timeout: 6000, interval: 80 });
    assert.equal(d.status, 'running');
    assert.equal(d.notice, null);
    assert.equal(d.pitchEngineAvailable, true);
    assert.equal(d.nodes.hasPitchNode, true);
    assert.equal(d.hasContext, true);
    assert.equal(d.contextState, 'running');
    assert.equal(d.trackState, 'live');
    assert.equal(d.trackSettings.deviceId, chosenDeviceId, '应实际采集已保存的输入设备');
    const calls = await evaluate('window.__rtmTestCalls');
    const constraints = calls[calls.length - 1];
    assert.deepEqual(constraints.audio.deviceId, { exact: chosenDeviceId });
    assert.equal(constraints.audio.noiseSuppression, true);
    assert.equal(constraints.audio.echoCancellation, false);
    assert.equal(constraints.audio.autoGainControl, false);
    assert.equal(constraints.video, false);
    const signal = await observeAudio(2200);
    assert.ok(signal.maxPeakBar > 0.12, `恢复设置后频谱柱应抬升，实际 ${signal.maxPeakBar}`);
    assert.ok(signal.numericLevelSamples > 0, `恢复设置后应出现负 dBFS 电平，实际 ${signal.levels.join('、')}`);
    console.log(`       指定设备 ${JSON.stringify(d.trackLabel)}、降噪约束 true、湿声 +4 半音，采样峰值 ${signal.maxPeakBar}`);
  });

  await step('运行中恢复默认参数：音量 50%、延迟 0、原声、降噪关即时生效并保留设备选择', async () => {
    await clickButton('resetBtn');
    const d = await waitFor('默认声音参数即时生效', async () => {
      const snapshot = await diagnostics();
      if (!snapshot.nodes) return false;
      return snapshot.controlValues.volume === 50
        && snapshot.controlValues.delay === 0
        && snapshot.controlValues.pitch === 0
        && snapshot.controlValues.noiseReduction === false
        && snapshot.settings.volume === 50
        && snapshot.settings.delay === 0
        && snapshot.settings.pitch === 0
        && snapshot.settings.noiseReduction === false
        && Math.abs(snapshot.nodes.masterGain - 0.5) < 0.015
        && Math.abs(snapshot.nodes.delaySeconds) < 0.002
        && Math.abs(snapshot.nodes.pitchSemitones) < 0.03
        && snapshot.nodes.dryGain > 0.98
        && snapshot.nodes.wetGain < 0.02
        && snapshot.trackConstraints?.noiseSuppression === false
        ? snapshot : false;
    }, { timeout: 7000, interval: 80 });
    assert.equal(d.settings.deviceId, chosenDeviceId, '恢复默认声音参数不应清除输入设备选择');
    assert.equal(d.controlValues.deviceId, chosenDeviceId);
    assert.equal(d.ui.volumeLabel, '50%');
    assert.equal(d.ui.delayLabel, '0 ms');
    assert.equal(d.ui.pitchLabel, '原始');
    assert.match(d.ui.noiseLabel, /已关闭/);
    assert.equal(d.ui.noiseHintOn, false);
    assert.deepEqual(d.ui.rangeFills.volume, ['0%', '50%']);
    assert.deepEqual(d.ui.rangeFills.delay, ['0%', '0%']);
    assert.deepEqual(d.ui.rangeFills.pitch, ['50%', '50%']);
    assert.equal(d.toastText, '已恢复默认声音参数');
    assert.equal(await evaluate(`document.getElementById('toast').classList.contains('is-visible')`), true);
    assert.equal(d.notice, null);
    console.log('       默认音量、零延迟、原声直通、降噪关闭均即时生效，设备偏好保留');
  });

  await step('停止恢复后的会话：再次完整释放音频与采集资源', async () => {
    await clickButton('stopBtn');
    const d = await waitFor('第二次停止完成', async () => {
      const snapshot = await diagnostics();
      return snapshot.status === 'idle'
        && snapshot.hasContext === false
        && snapshot.nodes === null
        && snapshot.ui.refreshDisabled === false
        ? snapshot : false;
    }, { timeout: 5000, interval: 80 });
    assert.equal(d.notice, null);
    assert.equal(d.trackState, null);
    assert.equal(d.levelText, '−∞');
    const ended = await evaluate(`window.__rtmTestTracks.length > 0 && window.__rtmTestTracks.every((track) => track.readyState === 'ended')`);
    assert.equal(ended, true);
    assert.equal(d.settings.deviceId, chosenDeviceId);
  });

  currentStep = '权限拒绝与重试恢复';
  let expectedConsoleErrors = baselineConsoleErrors;
  await step('麦克风权限被拒绝：显示明确错误与重试指引，不残留音频上下文', async () => {
    await evaluate(`(() => {
      window.__rtmAllowedGetUserMedia = navigator.mediaDevices.getUserMedia;
      navigator.mediaDevices.getUserMedia = async () => {
        throw new DOMException('自动化测试：模拟用户拒绝麦克风授权', 'NotAllowedError');
      };
    })()`);
    const errorsBefore = consoleErrors.length;
    await clickButton('startBtn');
    const d = await waitFor('权限拒绝后进入可重试的错误状态', async () => {
      const snapshot = await diagnostics();
      return snapshot.status === 'error' ? snapshot : false;
    }, { timeout: 5000, interval: 80 });
    assert.equal(d.statusText, '需要检查');
    assert.equal(d.ui.startLabel, '重新启动');
    assert.equal(d.ui.startDisabled, false);
    assert.equal(d.ui.stopDisabled, true);
    assert.equal(d.hasContext, false);
    assert.equal(d.nodes, null);
    assert.equal(d.contextState, null);
    assert.equal(d.trackState, null);
    assert.equal(d.levelText, '−∞');
    assert.equal(d.notice?.source, 'start');
    assert.equal(d.notice.title, '未获得麦克风权限');
    assert.match(d.notice.text, /允许使用麦克风/);
    assert.match(d.notice.text, /重试/);
    await waitFor('记录预期的权限失败控制台日志', async () => consoleErrors.length > errorsBefore, { timeout: 1500, interval: 30 });
    expectedConsoleErrors = consoleErrors.length;
    assert.ok(consoleErrors.slice(errorsBefore).some((line) => line.includes('启动失败')), '权限失败应留下便于排查的控制台错误');
    console.log(`       已显示「${d.notice.title}」和可重试按钮；允许 1 条预期控制台错误日志`);
  });

  await step('在同一页面恢复权限并重试：无需刷新即可进入运行状态', async () => {
    await evaluate(`navigator.mediaDevices.getUserMedia = window.__rtmAllowedGetUserMedia;
      window.__rtmTestTracks = [];
      window.__rtmTestCalls = [];`);
    await clickButton('startBtn');
    let d = await waitForRunning();
    d = await waitFor('重试启动完成主音量淡入', async () => {
      const snapshot = await diagnostics();
      return snapshot.nodes && snapshot.nodes.masterGain > 0.49 ? snapshot : false;
    }, { timeout: 2500, interval: 60 });
    assert.equal(d.notice, null);
    assert.equal(d.hasContext, true);
    assert.equal(d.trackState, 'live');
    assert.equal(d.nodes.hasPitchNode, true);
    const calls = await evaluate('window.__rtmTestCalls');
    assert.ok(calls.length >= 1);
    const live = await evaluate('window.__rtmTestTracks.filter((track) => track.readyState === "live").length');
    assert.ok(live >= 1);
    assert.equal(d.settings.noiseReduction, false);
    console.log('       恢复权限后重试成功，错误提示消失并重新获得活跃麦克风');
  });

  await step('停止权限恢复后的会话：释放资源并回到待机', async () => {
    await clickButton('stopBtn');
    const d = await waitFor('权限恢复会话停止完成', async () => {
      const snapshot = await diagnostics();
      return snapshot.status === 'idle' && snapshot.nodes === null && snapshot.hasContext === false
        ? snapshot : false;
    }, { timeout: 5000, interval: 80 });
    const ended = await evaluate('window.__rtmTestTracks.length > 0 && window.__rtmTestTracks.every((track) => track.readyState === "ended")');
    assert.equal(ended, true);
    assert.equal(d.notice, null);
  });

  currentStep = 'AudioWorklet 不可用时的原声降级';
  let fallbackScriptId = null;
  await step('禁用 AudioWorklet 并保存非零音高后重载：音高强制归零，变调控件禁用并说明降级', async () => {
    await setRange('pitch', 5);
    assert.equal((await diagnostics()).settings.pitch, 5);
    const script = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `Object.defineProperty(window, 'AudioWorkletNode', { configurable: true, writable: true, value: undefined });`,
    });
    fallbackScriptId = script.identifier;
    const d = await reloadApp('禁用 AudioWorklet 后重载');
    assert.equal(d.canMonitor, true);
    assert.equal(d.audioWorkletSupported, false);
    assert.equal(d.pitchEngineAvailable, false);
    assert.equal(d.status, 'idle');
    assert.equal(d.settings.pitch, 0, '无法使用变调时应将保存的请求音高归零');
    assert.equal(d.controlValues.pitch, 0);
    assert.equal(d.ui.pitchLabel, '原始');
    assert.equal(d.ui.pitchDisabled, true);
    assert.equal(d.notice?.source, 'pitch');
    assert.equal(d.notice.title, '实时变调不可用');
    assert.match(d.notice.text, /原声/);
    assert.equal(d.ui.startDisabled, false);
    console.log('       不可用环境下已归零音高、禁用音高滑杆，并给出原声降级说明');
  });

  await step('无 AudioWorklet 时启动：不创建变调节点，原声通路仍有真实频谱', async () => {
    await installTestHooks();
    await evaluate('window.__rtmTestTracks = []; window.__rtmTestCalls = [];');
    await clickButton('startBtn');
    const d = await waitFor('原声降级模式进入运行状态', async () => {
      const snapshot = await diagnostics();
      return snapshot.status === 'running'
        && snapshot.nodes
        && snapshot.nodes.masterGain > 0.49
        ? snapshot : false;
    }, { timeout: 12000, interval: 80 });
    assert.equal(d.audioWorkletSupported, false);
    assert.equal(d.pitchEngineAvailable, false);
    assert.equal(d.nodes.hasPitchNode, false);
    assert.equal(d.nodes.pitchSemitones, null);
    assert.ok(d.nodes.dryGain > 0.98);
    assert.ok(d.nodes.wetGain < 0.02);
    assert.equal(d.notice?.source, 'pitch');
    assert.equal(d.notice.title, '实时变调不可用');
    assert.match(d.notice.text, /原声运行/);
    assert.equal(d.ui.pitchDisabled, true);
    const signal = await observeAudio(2400);
    assert.ok(signal.maxPeakBar > 0.25, `原声降级模式仍应显示频谱，实际 ${signal.maxPeakBar}`);
    assert.ok(signal.numericLevelSamples > 0, `原声降级模式仍应显示电平，实际 ${signal.levels.join('、')}`);
    console.log(`       无变调节点仍正常监听原声，频谱柱采样峰值 ${signal.maxPeakBar}，界面明确说明限制`);
  });

  await step('停止降级模式下的会话并恢复 AudioWorklet 能力', async () => {
    await clickButton('stopBtn');
    const stopped = await waitFor('降级模式停止完成', async () => {
      const snapshot = await diagnostics();
      return snapshot.status === 'idle' && snapshot.nodes === null && snapshot.ui.refreshDisabled === false
        ? snapshot : false;
    }, { timeout: 5000, interval: 80 });
    assert.equal(stopped.hasContext, false);
    assert.equal(stopped.notice, null);
    assert.ok(fallbackScriptId, '缺少测试注入脚本标识');
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: fallbackScriptId });
    fallbackScriptId = null;
    const normal = await reloadApp('恢复 AudioWorklet 后重载');
    assert.equal(normal.audioWorkletSupported, true);
    assert.equal(normal.pitchEngineAvailable, true);
    assert.equal(normal.ui.pitchDisabled, false);
    assert.equal(normal.notice, null, '重新具备 AudioWorklet 后不应残留降级提示');
    console.log('       重载后恢复完整 AudioWorklet / SoundTouch 变调能力，降级提示消失');
  });

  currentStep = '页面隐藏时的采集释放';
  await step('运行中触发 pagehide：不依赖停止按钮，立即释放麦克风并回到安全待机状态', async () => {
    await installTestHooks();
    await evaluate('window.__rtmTestTracks = []; window.__rtmTestCalls = [];');
    await clickButton('startBtn');
    const running = await waitForRunning();
    assert.equal(running.status, 'running');
    const liveBefore = await evaluate('window.__rtmTestTracks.filter((track) => track.readyState === "live").length');
    assert.ok(liveBefore >= 1, '触发 pagehide 前麦克风轨道应处于采集状态');
    await evaluate(`window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))`);
    const d = await waitFor('页面隐藏后立即回到安全待机状态', async () => {
      const snapshot = await diagnostics();
      return snapshot.status === 'idle' && snapshot.nodes === null && snapshot.hasContext === false
        ? snapshot : false;
    }, { timeout: 3000, interval: 50 });
    const ended = await evaluate('window.__rtmTestTracks.length > 0 && window.__rtmTestTracks.every((track) => track.readyState === "ended")');
    assert.equal(ended, true, '页面隐藏后所有麦克风轨道都应结束');
    assert.equal(d.sampleRate, null);
    assert.equal(d.trackState, null);
    assert.equal(d.ui.stopDisabled, true);
    assert.equal(d.ui.startDisabled, false);
    // 返回往返缓存时文档可能被原样恢复；此时界面和资源必须已经处于待机状态。
    await evaluate(`window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`);
    const restored = await diagnostics();
    assert.equal(restored.status, 'idle');
    assert.equal(restored.nodes, null);
    console.log('       pagehide 已同步释放轨道与 AudioContext，恢复显示时保持待机');
  });

  currentStep = '移动端布局与最终健康检查';
  await step('390px 手机视口：无横向溢出，关键控件可用，生成移动端待机截图', async () => {
    await evaluate('window.localStorage.clear()');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
      screenWidth: 390,
      screenHeight: 844,
    });
    const d = await reloadApp('手机视口重载');
    const ready = await waitFor('手机视口设备列表就绪', async () => {
      const snapshot = await diagnostics();
      return snapshot.status === 'idle'
        && snapshot.controlValues.volume === 50
        && snapshot.deviceOptions.length >= 3
        ? snapshot : false;
    }, { timeout: 6000, interval: 80 });
    assert.equal(ready.settings.deviceId, '', '清空本地存储后应回到默认设备');
    assert.equal(ready.settings.volume, 50);
    assert.equal(d.ui.startDisabled, false);
    const layout = await evaluate(`(() => {
      const root = document.documentElement;
      const rect = (id) => {
        const box = document.getElementById(id).getBoundingClientRect();
        return { left: Math.round(box.left), right: Math.round(box.right), width: Math.round(box.width) };
      };
      return {
        innerWidth: window.innerWidth,
        clientWidth: root.clientWidth,
        scrollWidth: root.scrollWidth,
        scrollHeight: root.scrollHeight,
        bodyScrollWidth: document.body.scrollWidth,
        overflowX: root.scrollWidth > root.clientWidth,
        startButton: rect('startBtn'),
        stopButton: rect('stopBtn'),
        micSelect: rect('micSelect'),
        visualizer: rect('visualizer'),
        controlsMinFont: Math.min(...Array.from(document.querySelectorAll('button, input, select')).map((element) => parseFloat(getComputedStyle(element).fontSize))),
      };
    })()`);
    assert.equal(layout.innerWidth, 390);
    assert.equal(layout.overflowX, false, `手机视口不应出现横向滚动：${JSON.stringify(layout)}`);
    assert.ok(layout.scrollWidth <= layout.clientWidth, `页面宽度超出视口：${JSON.stringify(layout)}`);
    for (const key of ['startButton', 'stopButton', 'micSelect', 'visualizer']) {
      assert.ok(layout[key].left >= 0 && layout[key].right <= layout.innerWidth, `${key} 不应超出手机视口：${JSON.stringify(layout[key])}`);
      assert.ok(layout[key].width > 0, `${key} 应具有可见尺寸`);
    }
    await sleep(420);
    await screenshot('screenshot-mobile.png', { fullPage: true });
    console.log(`       390px 视口无横向溢出，页面高 ${layout.scrollHeight}px，画布宽 ${layout.visualizer.width}px`);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
  });

  console.log(`\n页面异常 ${pageErrors.length}，控制台错误 ${consoleErrors.length}，警告 ${pageWarnings.length}`);
  if (pageErrors.length) console.error(pageErrors.join('\n'));
  if (consoleErrors.length) console.error(consoleErrors.join('\n'));
  if (pageWarnings.length) console.warn(pageWarnings.join('\n'));
  assert.equal(pageErrors.length, 0, '不应出现未捕获的页面异常');
  assert.equal(consoleErrors.length, expectedConsoleErrors, '除权限拒绝场景的一条预期日志外，不应出现控制台错误');
  assert.equal(pageWarnings.length, 0, '正常流程及受控异常流程均不应出现控制台警告');
}

let exitCode = 0;
try {
  await main();
} catch (error) {
  exitCode = 1;
  if (!/\[FAIL\]/.test(String(error && error.stack))) {
    console.error(`\n[FAIL] ${currentStep}\n${error && error.stack ? error.stack : error}`);
  }
} finally {
  if (cdp) {
    try { await cdp.send('Browser.close'); } catch { /* 可能已关闭 */ }
    cdp.close();
  }
  if (browserProcess) {
    await Promise.race([
      new Promise((resolve) => browserProcess.once('exit', resolve)),
      sleep(1200),
    ]);
    try { browserProcess.kill(); } catch { /* 已退出 */ }
  }
  if (serverProcess) {
    try { serverProcess.kill(); } catch { /* 已退出 */ }
  }
  if (profileDir && process.env.RTM_KEEP_PROFILE !== '1') {
    // Edge 子进程退出后文件句柄通常立刻释放；稍等再删除，失败不影响测试结论。
    await sleep(250);
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  }
  console.log(exitCode === 0 ? '\n全部端到端检查通过。' : '\n端到端检查未通过。');
  process.exit(exitCode);
}
