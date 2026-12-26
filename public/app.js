/**
 * 实时耳返 · 本地版
 *
 * 声音只在当前标签页内处理：
 *   麦克风 → 干声直通 / SoundTouch 实时变调 → 延迟补偿 → 输出音量 → 频谱 → 耳机
 *
 * 不录音，不上传。停止监听或离开页面时会释放麦克风与 AudioContext。
 */

const STORAGE_KEY = 'realtime-monitor:settings:v1';
const BAND_COUNT = 64;
const MIN_BAND_FREQUENCY = 40;
const MAX_BAND_FREQUENCY = 16000;
const SOUNDTOUCH_PROCESSOR_URL = new URL('./vendor/soundtouch/soundtouch-processor.js', import.meta.url).href;

const DEFAULTS = Object.freeze({
  volume: 50,
  delay: 0,
  pitch: 0,
  noiseReduction: false,
  deviceId: '',
});

const STATE_LABELS = Object.freeze({
  idle: '待机中',
  starting: '正在启动',
  running: '运行中',
  stopping: '正在停止',
  error: '需要检查',
});

const EMPTY_COPY = Object.freeze({
  idle: '启动后，在这里看见你的声音',
  starting: '正在准备声场…',
  running: '',
  stopping: '正在释放麦克风…',
  error: '耳返尚未启动',
});

const VIRTUAL_DEVICE_IDS = new Set(['default', 'communications']);
const BUSY_STATES = new Set(['starting', 'stopping']);
const LOCKED_STATES = new Set(['starting', 'running', 'stopping']);

const els = {
  statusBadge: document.getElementById('statusBadge'),
  statusText: document.getElementById('statusText'),
  scope: document.getElementById('scope'),
  levelValue: document.getElementById('levelValue'),
  visualizer: document.getElementById('visualizer'),
  scopeEmptyText: document.getElementById('scopeEmptyText'),
  startBtn: document.getElementById('startBtn'),
  startLabel: document.getElementById('startLabel'),
  stopBtn: document.getElementById('stopBtn'),
  stopLabel: document.getElementById('stopLabel'),
  transportHint: document.getElementById('transportHint'),
  notice: document.getElementById('notice'),
  noticeTitle: document.getElementById('noticeTitle'),
  noticeText: document.getElementById('noticeText'),
  micSelect: document.getElementById('micSelect'),
  deviceHint: document.getElementById('deviceHint'),
  refreshBtn: document.getElementById('refreshBtn'),
  volume: document.getElementById('volume'),
  volumeValue: document.getElementById('volumeValue'),
  delay: document.getElementById('delay'),
  delayValue: document.getElementById('delayValue'),
  pitch: document.getElementById('pitch'),
  pitchValue: document.getElementById('pitchValue'),
  noiseReduction: document.getElementById('noiseReduction'),
  noiseHint: document.getElementById('noiseHint'),
  resetBtn: document.getElementById('resetBtn'),
  sampleRateValue: document.getElementById('sampleRateValue'),
  toast: document.getElementById('toast'),
  liveRegion: document.getElementById('liveRegion'),
};

const state = {
  status: 'idle',
  ctx: null,
  stream: null,
  nodes: null,
  runId: 0,
  refreshing: false,
  canMonitor: false,
  audioWorkletSupported: false,
  pitchEngineAvailable: false,
  envIssue: null,
  deviceList: [],
  settings: { ...DEFAULTS },
  noticeSource: null,
  frequencyData: null,
  timeData: null,
  bands: [],
  heights: new Float32Array(BAND_COUNT),
  peaks: new Float32Array(BAND_COUNT),
  rafId: 0,
  lastLevelUpdate: 0,
  lastLevelText: '−∞',
  toastTimer: 0,
  noiseRequestSeq: 0,
  noiseQueue: Promise.resolve(),
  canvas2d: null,
  canvasDpr: 1,
  resizeObserver: null,
  deviceChangeTimer: 0,
};

/* -------------------------------------------------------------------------- */
/* Utilities                                                                  */
/* -------------------------------------------------------------------------- */

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function toInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return clamp(Math.round(number), min, max);
}

function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    volume: toInteger(source.volume, 0, 100, DEFAULTS.volume),
    delay: toInteger(source.delay, 0, 100, DEFAULTS.delay),
    pitch: toInteger(source.pitch, -12, 12, DEFAULTS.pitch),
    noiseReduction: typeof source.noiseReduction === 'boolean'
      ? source.noiseReduction
      : DEFAULTS.noiseReduction,
    deviceId: typeof source.deviceId === 'string' ? source.deviceId.slice(0, 512) : DEFAULTS.deviceId,
  };
}

function loadStoredSettings() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) return normalizeSettings(JSON.parse(raw));
  } catch (error) {
    // 隐私模式或存储被禁用时，静默使用默认值。
  }
  return { ...DEFAULTS };
}

function readSettingsFromForm() {
  return normalizeSettings({
    volume: els.volume.value,
    delay: els.delay.value,
    pitch: els.pitch.value,
    noiseReduction: els.noiseReduction.checked,
    deviceId: els.micSelect.value,
  });
}

function persistSettings() {
  state.settings = readSettingsFromForm();
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings));
  } catch (error) {
    // 存储不可用时仍可正常使用，设置仅在本次页面会话内有效。
  }
}

function formatPitch(pitch) {
  if (pitch === 0) return '原始';
  return `${pitch > 0 ? '+' : '−'}${Math.abs(pitch)} 半音`;
}

function formatPitchSpoken(pitch) {
  if (pitch === 0) return '原始音高';
  return pitch > 0 ? `升高 ${pitch} 个半音` : `降低 ${Math.abs(pitch)} 个半音`;
}

function formatSampleRate(sampleRate) {
  return `${(sampleRate / 1000).toFixed(1)} kHz`;
}

function makeNamedError(name, message) {
  try {
    return new DOMException(message, name);
  } catch (error) {
    const fallback = new Error(message);
    fallback.name = name;
    return fallback;
  }
}

function stopStreamTracks(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch (error) {
      // 已结束的轨道无需再次处理。
    }
  }
}

function describeMediaError(error) {
  const name = error && error.name ? error.name : 'Error';

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return {
      title: '未获得麦克风权限',
      text: '请在浏览器地址栏的网站设置中允许使用麦克风，然后点击“重新启动”。如果刚刚关闭了授权提示，也可以直接重试。',
    };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return {
      title: '没有找到麦克风',
      text: '请连接麦克风，点击“刷新输入设备”，确认已选中可用的输入设备后再试一次。',
    };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return {
      title: '麦克风暂时无法使用',
      text: '麦克风可能正被其他应用占用，或设备连接已中断。请关闭占用麦克风的应用、检查设备后重试。',
    };
  }
  if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
    return {
      title: '所选麦克风当前不可用',
      text: '这台设备可能已断开连接。请点击“刷新输入设备”，重新选择麦克风，然后启动耳返。',
    };
  }
  if (name === 'AudioResumeError') {
    return {
      title: '浏览器阻止了音频播放',
      text: '请确认这个标签页没有被静音，然后再次点击启动。如果仍然无法启动，请刷新页面后重试。',
    };
  }
  if (name === 'NotSupportedError') {
    return {
      title: '当前浏览器不支持此功能',
      text: '请使用新版 Chrome、Edge、Firefox 或 Safari，并通过本地服务器地址打开本应用。',
    };
  }
  return {
    title: '暂时无法启动耳返',
    text: `发生了未预期的错误（${name}）。请刷新页面后重试；如果问题仍然存在，请检查麦克风连接或更换浏览器。`,
  };
}

/* -------------------------------------------------------------------------- */
/* Inline notice, toast and announcements                                     */
/* -------------------------------------------------------------------------- */

function showNotice(source, title, text) {
  state.noticeSource = source;
  els.noticeTitle.textContent = title;
  els.noticeText.textContent = text;
  els.notice.hidden = false;
}

function clearNotice(source) {
  if (source && state.noticeSource !== source) return;
  els.notice.hidden = true;
  state.noticeSource = null;
}

function showToast(message) {
  window.clearTimeout(state.toastTimer);
  els.toast.textContent = message;
  els.toast.classList.add('is-visible');
  state.toastTimer = window.setTimeout(() => {
    els.toast.classList.remove('is-visible');
  }, 2600);
}

function announce(message) {
  els.liveRegion.textContent = '';
  window.setTimeout(() => {
    els.liveRegion.textContent = message;
  }, 30);
}

/* -------------------------------------------------------------------------- */
/* Controls                                                                   */
/* -------------------------------------------------------------------------- */

function setRangeFill(input, startPercent, endPercent) {
  input.style.setProperty('--fill-start', `${clamp(startPercent, 0, 100)}%`);
  input.style.setProperty('--fill-end', `${clamp(endPercent, 0, 100)}%`);
}

function syncControlUI() {
  const volume = toInteger(els.volume.value, 0, 100, DEFAULTS.volume);
  const delay = toInteger(els.delay.value, 0, 100, DEFAULTS.delay);
  const pitch = toInteger(els.pitch.value, -12, 12, DEFAULTS.pitch);
  const noise = els.noiseReduction.checked;

  els.volumeValue.textContent = `${volume}%`;
  els.volume.setAttribute('aria-valuetext', `${volume}%`);
  setRangeFill(els.volume, 0, volume);

  els.delayValue.textContent = `${delay} ms`;
  els.delay.setAttribute('aria-valuetext', `${delay} 毫秒`);
  setRangeFill(els.delay, 0, delay);

  const pitchText = formatPitch(pitch);
  els.pitchValue.textContent = pitchText;
  els.pitchValue.classList.toggle('is-long', pitchText.length > 4);
  els.pitch.setAttribute('aria-valuetext', formatPitchSpoken(pitch));
  const pitchPercent = ((pitch + 12) / 24) * 100;
  setRangeFill(els.pitch, Math.min(50, pitchPercent), Math.max(50, pitchPercent));

  els.noiseHint.textContent = noise
    ? '已开启。浏览器正在抑制持续底噪。'
    : '已关闭。启用后由浏览器压制持续底噪。';
  els.noiseHint.classList.toggle('is-on', noise);
}

function setFormValues(settings) {
  els.volume.value = String(toInteger(settings.volume, 0, 100, DEFAULTS.volume));
  els.delay.value = String(toInteger(settings.delay, 0, 100, DEFAULTS.delay));
  els.pitch.value = String(toInteger(settings.pitch, -12, 12, DEFAULTS.pitch));
  els.noiseReduction.checked = Boolean(settings.noiseReduction);
  els.micSelect.value = '';
  syncControlUI();
}

function resetPitchToOriginal() {
  if (els.pitch.value === '0' && els.pitchValue.textContent === '原始') return;
  els.pitch.value = '0';
  syncControlUI();
  persistSettings();
}

function updateDeviceHint() {
  if (!state.canMonitor) {
    els.deviceHint.textContent = '当前环境无法读取输入设备。';
    return;
  }
  if (state.status === 'running' || state.status === 'starting') {
    els.deviceHint.textContent = '监听中，如需切换麦克风，请先停止耳返。';
    return;
  }
  if (state.status === 'stopping') {
    els.deviceHint.textContent = '正在释放麦克风…';
    return;
  }
  const chosen = els.micSelect.options[els.micSelect.selectedIndex];
  const selectableCount = Math.max(0, els.micSelect.options.length - 1);
  if (chosen && chosen.dataset && chosen.dataset.named === 'false' && chosen.value) {
    els.deviceHint.textContent = '已保留上次选择的设备，点击右侧刷新可显示名称。';
  } else if (selectableCount > 0) {
    els.deviceHint.textContent = `已发现 ${selectableCount} 个可选输入，可在上方切换。`;
  } else if (chosen && chosen.dataset && chosen.dataset.named === 'true') {
    els.deviceHint.textContent = '已发现输入设备，可在上方切换。';
  } else {
    els.deviceHint.textContent = '如需选择其他设备，点击右侧刷新。';
  }
}

function renderState() {
  const status = state.status;
  const locked = LOCKED_STATES.has(status);
  const busy = BUSY_STATES.has(status);

  els.statusBadge.dataset.state = status;
  els.statusText.textContent = state.canMonitor ? STATE_LABELS[status] : '不可用';
  els.scope.dataset.state = status;
  els.scopeEmptyText.textContent = EMPTY_COPY[status] || '';

  els.startBtn.disabled = !state.canMonitor || busy || status === 'running' || state.refreshing;
  els.startBtn.setAttribute('aria-busy', String(status === 'starting'));
  els.startLabel.textContent = status === 'starting'
    ? '正在启动…'
    : (status === 'error' && state.canMonitor ? '重新启动' : '启动耳返');

  els.stopBtn.disabled = status !== 'running';
  els.stopBtn.setAttribute('aria-busy', String(status === 'stopping'));
  els.stopLabel.textContent = status === 'stopping' ? '正在停止…' : '停止';

  els.micSelect.disabled = locked || state.refreshing;
  els.refreshBtn.disabled = !state.canMonitor || locked || state.refreshing;
  els.refreshBtn.setAttribute('aria-busy', String(state.refreshing));
  els.refreshBtn.setAttribute('aria-label', state.refreshing ? '正在刷新输入设备' : '刷新输入设备');
  els.refreshBtn.title = state.refreshing ? '正在刷新…' : '刷新输入设备';

  els.pitch.disabled = !state.pitchEngineAvailable;

  els.sampleRateValue.textContent = status === 'running' && state.ctx
    ? formatSampleRate(state.ctx.sampleRate)
    : '待启动';

  els.transportHint.classList.toggle('is-active', status === 'running');
  if (status === 'running' && state.ctx) {
    els.transportHint.textContent = `正在监听 · ${formatSampleRate(state.ctx.sampleRate)} · 仅在本机`;
  } else if (status === 'starting') {
    els.transportHint.textContent = '正在请求麦克风权限并准备音频…';
  } else if (status === 'stopping') {
    els.transportHint.textContent = '正在释放麦克风…';
  } else if (status === 'error') {
    els.transportHint.textContent = state.canMonitor ? '请查看提示后重新启动。' : '当前环境无法使用麦克风。';
  } else {
    els.transportHint.textContent = '戴上耳机，再点击启动。';
  }

  updateDeviceHint();
}

function setStatus(status) {
  state.status = status;
  renderState();
}

/* -------------------------------------------------------------------------- */
/* Microphone discovery                                                       */
/* -------------------------------------------------------------------------- */

function getAudioInputs(devices) {
  return devices.filter((device) => device && device.kind === 'audioinput' && device.deviceId);
}

function hasNamedInputs(inputs) {
  return inputs.some((device) => (
    !VIRTUAL_DEVICE_IDS.has(device.deviceId)
    && typeof device.label === 'string'
    && device.label.trim().length > 0
  ));
}

function getSelectableInputs(inputs) {
  const seen = new Set();
  const selectable = [];
  for (const device of inputs) {
    if (!device || !device.deviceId || VIRTUAL_DEVICE_IDS.has(device.deviceId) || seen.has(device.deviceId)) {
      continue;
    }
    seen.add(device.deviceId);
    selectable.push(device);
  }
  return selectable;
}

function populateDeviceOptions(inputs, preferredId) {
  const selectable = getSelectableInputs(inputs);
  const namedAvailable = hasNamedInputs(inputs);
  const fragment = document.createDocumentFragment();

  const defaultOption = document.createElement('option');
  defaultOption.value = '';
  defaultOption.textContent = '系统默认麦克风';
  defaultOption.dataset.named = 'true';
  fragment.append(defaultOption);

  selectable.forEach((device, index) => {
    const option = document.createElement('option');
    const label = typeof device.label === 'string' ? device.label.trim() : '';
    option.value = device.deviceId;
    option.textContent = label || `麦克风 ${index + 1}`;
    option.dataset.named = String(Boolean(label));
    fragment.append(option);
  });

  const currentId = typeof preferredId === 'string' ? preferredId : els.micSelect.value;
  const exists = selectable.some((device) => device.deviceId === currentId);
  if (currentId && !exists && !namedAvailable) {
    // 权限尚未授予时，浏览器可能暂时只暴露默认设备。
    // 保留上次选中的 deviceId，避免用户的设备偏好在这一刻被覆盖。
    const savedOption = document.createElement('option');
    savedOption.value = currentId;
    savedOption.textContent = '上次选择的麦克风（刷新后显示）';
    savedOption.dataset.named = 'false';
    fragment.append(savedOption);
  }

  els.micSelect.replaceChildren(fragment);
  if (currentId && Array.from(els.micSelect.options).some((option) => option.value === currentId)) {
    els.micSelect.value = currentId;
  } else {
    els.micSelect.value = '';
  }

  if (state.settings.deviceId !== els.micSelect.value) {
    persistSettings();
  }
  updateDeviceHint();
}

async function enumerateAudioInputs() {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
    throw makeNamedError('NotSupportedError', 'enumerateDevices is not supported');
  }
  const devices = await navigator.mediaDevices.enumerateDevices();
  return getAudioInputs(devices);
}

/**
 * 无权限请求的刷新只读取系统当前暴露的设备列表。
 * 用户主动点击“刷新输入设备”时，才临时请求一次麦克风以解锁设备名称，然后立即释放。
 */
async function refreshDeviceList({ requestAccess = false, preferredId } = {}) {
  const preferred = typeof preferredId === 'string' ? preferredId : els.micSelect.value;
  let inputs = await enumerateAudioInputs();

  if (requestAccess && !hasNamedInputs(inputs)) {
    let permissionStream = null;
    try {
      permissionStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: { ideal: 1 },
        },
        video: false,
      });
    } finally {
      stopStreamTracks(permissionStream);
    }
    inputs = await enumerateAudioInputs();
  }

  state.deviceList = inputs;
  populateDeviceOptions(inputs, preferred);
  return inputs;
}

async function handleRefreshClick() {
  if (state.refreshing || !state.canMonitor || LOCKED_STATES.has(state.status)) return;
  state.refreshing = true;
  renderState();
  try {
    await refreshDeviceList({ requestAccess: true });
    clearNotice('device');
    const selectableCount = Math.max(0, els.micSelect.options.length - 1);
    showToast(selectableCount > 0 ? `已刷新，找到 ${selectableCount} 个输入设备` : '已刷新输入设备');
  } catch (error) {
    if (error && (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError')) {
      showNotice(
        'device',
        '未能读取输入设备名称',
        '需要麦克风权限才能显示设备名称。允许权限后再次点击刷新；也可以直接使用系统默认麦克风。',
      );
    } else {
      const info = describeMediaError(error);
      showNotice('device', info.title, info.text);
    }
  } finally {
    state.refreshing = false;
    renderState();
  }
}

function handleDeviceChange() {
  window.clearTimeout(state.deviceChangeTimer);
  state.deviceChangeTimer = window.setTimeout(() => {
    if (!state.canMonitor || state.refreshing || LOCKED_STATES.has(state.status)) return;
    void refreshDeviceList({ requestAccess: false })
      .then(() => clearNotice('device'))
      .catch((error) => {
        console.warn('[实时耳返] 更新输入设备列表失败：', error);
      });
  }, 280);
}

/* -------------------------------------------------------------------------- */
/* Audio graph                                                                */
/* -------------------------------------------------------------------------- */

function getAudioContextConstructor() {
  return window.AudioContext || window.webkitAudioContext;
}

function buildAudioConstraints(deviceId, noiseReduction) {
  const audio = {
    echoCancellation: false,
    noiseSuppression: Boolean(noiseReduction),
    autoGainControl: false,
    channelCount: { ideal: 1 },
  };
  if (deviceId) audio.deviceId = { exact: deviceId };
  return { audio, video: false };
}

function targetVolumeGain(volumePercent) {
  return clamp(Number(volumePercent) / 100, 0, 1);
}

function holdParam(param, now) {
  try {
    if (typeof param.cancelAndHoldAtTime === 'function') {
      param.cancelAndHoldAtTime(now);
      return;
    }
  } catch (error) {
    // 个别实现不支持 cancelAndHoldAtTime，退回为取消未完成的自动化。
  }
  try {
    param.cancelScheduledValues(now);
  } catch (error) {
    // AudioParam 已随上下文关闭时无需继续处理。
  }
}

function applyVolumeLive() {
  if (state.status !== 'running' || !state.ctx || !state.nodes) return;
  const now = state.ctx.currentTime;
  const gain = state.nodes.masterGain.gain;
  holdParam(gain, now);
  gain.setTargetAtTime(targetVolumeGain(els.volume.value), now, 0.02);
}

function applyDelayLive() {
  if (state.status !== 'running' || !state.ctx || !state.nodes) return;
  const now = state.ctx.currentTime;
  const delayTime = state.nodes.delayNode.delayTime;
  holdParam(delayTime, now);
  delayTime.setTargetAtTime(clamp(Number(els.delay.value) / 1000, 0, 0.1), now, 0.015);
}

function applyPitchLive() {
  if (state.status !== 'running' || !state.ctx || !state.nodes || !state.nodes.pitchNode) return;
  const now = state.ctx.currentTime;
  const semitones = clamp(Number(els.pitch.value), -12, 12);
  const useWet = semitones !== 0;

  const pitchParam = state.nodes.pitchNode.pitchSemitones;
  holdParam(pitchParam, now);
  pitchParam.setTargetAtTime(semitones, now, 0.015);

  holdParam(state.nodes.dryGain.gain, now);
  state.nodes.dryGain.gain.setTargetAtTime(useWet ? 0 : 1, now, 0.012);

  holdParam(state.nodes.wetGain.gain, now);
  state.nodes.wetGain.gain.setTargetAtTime(useWet ? 1 : 0, now, 0.012);
}

function applyNoiseReductionLive() {
  if (state.status !== 'running' || !state.ctx || !state.nodes) return;
  const track = state.nodes.track;
  if (!track || track.readyState !== 'live') return;

  const wanted = Boolean(els.noiseReduction.checked);
  const requestId = ++state.noiseRequestSeq;

  state.noiseQueue = Promise.resolve(state.noiseQueue)
    .catch(() => {})
    .then(async () => {
      if (requestId !== state.noiseRequestSeq) return;
      if (state.status !== 'running' || !state.nodes || state.nodes.track !== track) return;
      await track.applyConstraints({
        noiseSuppression: wanted,
        echoCancellation: false,
        autoGainControl: false,
      });
      if (requestId === state.noiseRequestSeq && state.status === 'running') {
        clearNotice('noise');
      }
    })
    .catch((error) => {
      console.warn('[实时耳返] 监听中切换降噪失败：', error);
      if (requestId === state.noiseRequestSeq && state.status === 'running') {
        showNotice(
          'noise',
          '降噪设置未立即生效',
          '当前浏览器或麦克风不支持在监听过程中切换降噪。你的选择已保存，将在下次启动时生效。',
        );
      }
    });
}

/* -------------------------------------------------------------------------- */
/* Visualizer                                                                 */
/* -------------------------------------------------------------------------- */

function buildBands(sampleRate, fftSize, count = BAND_COUNT) {
  const binCount = fftSize / 2;
  const hzPerBin = sampleRate / fftSize;
  const topFrequency = Math.min(MAX_BAND_FREQUENCY, sampleRate / 2);
  const ratio = topFrequency / MIN_BAND_FREQUENCY;
  const bands = [];

  for (let index = 0; index < count; index += 1) {
    const low = MIN_BAND_FREQUENCY * Math.pow(ratio, index / count);
    const high = MIN_BAND_FREQUENCY * Math.pow(ratio, (index + 1) / count);
    let start = Math.floor(low / hzPerBin);
    let end = Math.ceil(high / hzPerBin) - 1;
    start = clamp(start, 1, binCount - 1);
    end = clamp(end, start, binCount - 1);
    bands.push({ start, end });
  }
  return bands;
}

function resizeCanvas() {
  const canvas = els.visualizer;
  const rect = canvas.getBoundingClientRect();
  const cssWidth = Math.max(1, rect.width);
  const cssHeight = Math.max(1, rect.height);
  const dpr = clamp(window.devicePixelRatio || 1, 1, 2);
  const width = Math.max(1, Math.round(cssWidth * dpr));
  const height = Math.max(1, Math.round(cssHeight * dpr));

  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  state.canvasDpr = dpr;
}

function roundedBar(ctx, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.arcTo(x + width, y, x + width, y + r, r);
  ctx.lineTo(x + width, y + height - r);
  ctx.arcTo(x + width, y + height, x + width - r, y + height, r);
  ctx.lineTo(x + r, y + height);
  ctx.arcTo(x, y + height, x, y + height - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

function drawSpectrum(live) {
  const ctx = state.canvas2d;
  const canvas = els.visualizer;
  const width = canvas.width;
  const height = canvas.height;
  if (!ctx || width < 1 || height < 1) return;

  const dpr = state.canvasDpr;
  ctx.clearRect(0, 0, width, height);

  const sidePadding = dpr;
  const gap = Math.max(2 * dpr, width * 0.0043);
  const barWidth = (width - sidePadding * 2 - gap * (BAND_COUNT - 1)) / BAND_COUNT;
  if (barWidth <= 0) return;

  const baseline = height - Math.max(4 * dpr, height * 0.018);
  const topPadding = 7 * dpr;
  const usableHeight = Math.max(1, baseline - topPadding);
  const minBarHeight = 3 * dpr;
  const cornerRadius = Math.min(barWidth / 2, 3 * dpr);

  const gradient = ctx.createLinearGradient(0, topPadding, 0, baseline);
  gradient.addColorStop(0, '#d6f8a8');
  gradient.addColorStop(0.42, '#8ae2b3');
  gradient.addColorStop(1, '#1d9d89');

  ctx.fillStyle = gradient;
  ctx.globalAlpha = live ? 1 : 0.58;

  for (let index = 0; index < BAND_COUNT; index += 1) {
    const weight = live ? clamp(state.heights[index], 0, 1) : 0;
    const barHeight = Math.max(minBarHeight, weight * usableHeight);
    const x = sidePadding + index * (barWidth + gap);
    const y = baseline - barHeight;
    roundedBar(ctx, x, y, barWidth, barHeight, cornerRadius);
    ctx.fill();

    if (live) {
      const peak = clamp(state.peaks[index], 0, 1);
      if (peak > 0.035) {
        const peakY = baseline - Math.max(minBarHeight, peak * usableHeight) - 4 * dpr;
        ctx.globalAlpha = 0.7;
        ctx.fillStyle = 'rgba(224, 250, 184, 0.9)';
        roundedBar(ctx, x, peakY, barWidth, Math.max(1.5 * dpr, 2 * dpr), dpr);
        ctx.fill();
        ctx.fillStyle = gradient;
        ctx.globalAlpha = 1;
      }
    }
  }
  ctx.globalAlpha = 1;
}

function resetLevelReadout() {
  state.lastLevelText = '−∞';
  els.levelValue.textContent = '−∞';
}

function startVisualizer() {
  if (state.rafId) return;
  state.lastLevelUpdate = 0;
  state.rafId = window.requestAnimationFrame(drawFrame);
}

function stopVisualizer() {
  if (state.rafId) {
    window.cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }
  state.frequencyData = null;
  state.timeData = null;
  state.bands = [];
  state.heights.fill(0);
  state.peaks.fill(0);
  resetLevelReadout();
}

function drawFrame(now) {
  if (state.status !== 'running' || !state.nodes) {
    state.rafId = 0;
    return;
  }
  state.rafId = window.requestAnimationFrame(drawFrame);
  const analyser = state.nodes.analyser;

  if (!state.frequencyData || state.frequencyData.length !== analyser.frequencyBinCount) {
    state.frequencyData = new Uint8Array(analyser.frequencyBinCount);
  }
  if (!state.timeData || state.timeData.length !== analyser.fftSize) {
    state.timeData = new Float32Array(analyser.fftSize);
  }
  if (!state.bands.length) {
    state.bands = buildBands(state.ctx.sampleRate, analyser.fftSize, BAND_COUNT);
  }

  analyser.getByteFrequencyData(state.frequencyData);
  const data = state.frequencyData;

  for (let index = 0; index < state.bands.length; index += 1) {
    const band = state.bands[index];
    let highest = 0;
    for (let bin = band.start; bin <= band.end; bin += 1) {
      if (data[bin] > highest) highest = data[bin];
    }

    // 将分析仪的字节值还原为可用动态范围，并去掉最底部的极弱底噪。
    const normalized = clamp(highest / 255, 0, 1);
    const aboveFloor = clamp((normalized - 0.18) / 0.82, 0, 1);
    const target = Math.pow(aboveFloor, 1.8);
    const previous = state.heights[index];
    const next = previous + (target - previous) * (target > previous ? 0.55 : 0.14);
    state.heights[index] = next;

    if (next > state.peaks[index]) {
      state.peaks[index] = next;
    } else {
      state.peaks[index] = Math.max(next, state.peaks[index] - 0.012);
    }
  }

  drawSpectrum(true);

  if (now - state.lastLevelUpdate >= 100) {
    state.lastLevelUpdate = now;
    analyser.getFloatTimeDomainData(state.timeData);
    let sum = 0;
    for (let index = 0; index < state.timeData.length; index += 1) {
      const sample = state.timeData[index];
      sum += sample * sample;
    }
    const rms = Math.sqrt(sum / state.timeData.length);
    const decibels = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
    let text;
    if (!Number.isFinite(decibels) || decibels <= -75) {
      text = '−∞';
    } else {
      const rounded = Math.min(0, Math.round(decibels));
      text = rounded === 0 ? '0' : `−${Math.abs(rounded)}`;
    }
    if (text !== state.lastLevelText) {
      state.lastLevelText = text;
      els.levelValue.textContent = text;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Lifecycle                                                                  */
/* -------------------------------------------------------------------------- */

function cleanupAudioResources() {
  state.noiseRequestSeq += 1;
  const { ctx, stream, nodes } = state;
  state.ctx = null;
  state.stream = null;
  state.nodes = null;

  stopVisualizer();

  if (nodes) {
    try { nodes.track.removeEventListener('ended', nodes.onEnded); } catch (error) { /* noop */ }
    try { nodes.pitchNode?.removeEventListener('processorerror', nodes.onProcessorError); } catch (error) { /* noop */ }
    if (nodes.pitchNode) {
      try { nodes.pitchNode.port.onmessage = null; } catch (error) { /* noop */ }
    }
    try { nodes.source.disconnect(); } catch (error) { /* noop */ }
    try { nodes.dryGain.disconnect(); } catch (error) { /* noop */ }
    try { nodes.wetGain.disconnect(); } catch (error) { /* noop */ }
    try { nodes.pitchNode?.disconnect(); } catch (error) { /* noop */ }
    try { nodes.delayNode.disconnect(); } catch (error) { /* noop */ }
    try { nodes.masterGain.disconnect(); } catch (error) { /* noop */ }
    try { nodes.analyser.disconnect(); } catch (error) { /* noop */ }
    try { nodes.pitchNode?.port.close(); } catch (error) { /* noop */ }
  }

  stopStreamTracks(stream);

  if (ctx) {
    try {
      if (ctx.state !== 'closed') {
        const closing = ctx.close();
        if (closing && typeof closing.catch === 'function') closing.catch(() => {});
      }
    } catch (error) {
      // 上下文已关闭。
    }
  }

  state.pitchEngineAvailable = state.audioWorkletSupported;
  drawSpectrum(false);
}

async function startMonitoring() {
  if (!state.canMonitor || state.refreshing || LOCKED_STATES.has(state.status)) return;

  const runId = ++state.runId;
  state.pitchEngineAvailable = state.audioWorkletSupported;
  clearNotice();
  setStatus('starting');

  try {
    const AudioCtor = getAudioContextConstructor();
    if (!AudioCtor) throw makeNamedError('NotSupportedError', 'AudioContext is not available');

    let ctx;
    try {
      ctx = new AudioCtor({ latencyHint: 'interactive' });
    } catch (error) {
      ctx = new AudioCtor();
    }
    state.ctx = ctx;

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw makeNamedError('NotSupportedError', 'getUserMedia is not available');
    }

    const requestedDeviceId = els.micSelect.value;
    const noiseOn = els.noiseReduction.checked;
    let acquiredStream;
    try {
      acquiredStream = await navigator.mediaDevices.getUserMedia(buildAudioConstraints(requestedDeviceId, noiseOn));
    } catch (error) {
      throw error;
    }

    if (runId !== state.runId) {
      stopStreamTracks(acquiredStream);
      return;
    }

    state.stream = acquiredStream;
    const track = acquiredStream.getAudioTracks()[0];
    if (!track) throw makeNamedError('NotFoundError', 'The microphone stream has no audio track');
    if (track.readyState !== 'live') throw makeNamedError('NotReadableError', 'The microphone track is not live');

    // 授权成功后立刻刷新设备显示名；若这一步失败也不影响已获得的音频。
    try {
      await refreshDeviceList({ requestAccess: false, preferredId: requestedDeviceId });
    } catch (error) {
      console.warn('[实时耳返] 授权后刷新设备名称失败：', error);
    }
    if (runId !== state.runId) return;

    // 按需加载本地打包的 SoundTouch AudioWorklet。加载失败时保持原声可用。
    let pitchNode = null;
    if (state.audioWorkletSupported) {
      try {
        const module = await import('./vendor/soundtouch/SoundTouchNode.js');
        if (runId !== state.runId) return;
        await module.SoundTouchNode.register(ctx, SOUNDTOUCH_PROCESSOR_URL);
        if (runId !== state.runId) return;
        pitchNode = new module.SoundTouchNode({ context: ctx, outputChannelCount: 1 });
        state.pitchEngineAvailable = true;
      } catch (error) {
        console.warn('[实时耳返] 无法加载本地变调引擎，将以原声运行：', error);
        pitchNode = null;
        state.pitchEngineAvailable = false;
        resetPitchToOriginal();
      }
    }

    if (runId !== state.runId) {
      try { pitchNode?.disconnect(); } catch (error) { /* noop */ }
      return;
    }

    const source = ctx.createMediaStreamSource(acquiredStream);
    const dryGain = ctx.createGain();
    const wetGain = ctx.createGain();
    const delayNode = ctx.createDelay(1);
    const masterGain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.78;
    analyser.minDecibels = -90;
    analyser.maxDecibels = -10;

    const delaySeconds = clamp(Number(els.delay.value), 0, 100) / 1000;
    const pitchSemitones = pitchNode ? clamp(Number(els.pitch.value), -12, 12) : 0;
    const useWet = Boolean(pitchNode) && pitchSemitones !== 0;

    dryGain.gain.value = useWet ? 0 : 1;
    wetGain.gain.value = useWet ? 1 : 0;
    delayNode.delayTime.value = delaySeconds;
    masterGain.gain.value = 0;

    if (pitchNode) {
      pitchNode.pitchSemitones.value = pitchSemitones;
      pitchNode.playbackRate.value = 1;
      pitchNode.pitch.value = 1;
    }

    source.connect(dryGain);
    dryGain.connect(delayNode);
    if (pitchNode) {
      source.connect(pitchNode);
      pitchNode.connect(wetGain);
      wetGain.connect(delayNode);
    }
    delayNode.connect(masterGain);
    masterGain.connect(analyser);
    analyser.connect(ctx.destination);

    const onEnded = () => {
      if (state.runId === runId && state.status === 'running') {
        void stopMonitoring({ unexpected: true });
      }
    };
    const onProcessorError = () => {
      handlePitchProcessorError(runId, pitchNode);
    };
    track.addEventListener('ended', onEnded, { once: true });
    if (pitchNode) pitchNode.addEventListener('processorerror', onProcessorError);

    state.nodes = {
      source,
      dryGain,
      wetGain,
      pitchNode,
      delayNode,
      masterGain,
      analyser,
      track,
      onEnded,
      onProcessorError,
    };

    try {
      await ctx.resume();
    } catch (error) {
      throw makeNamedError('AudioResumeError', error && error.message ? error.message : 'AudioContext resume failed');
    }

    if (runId !== state.runId) return;
    if (track.readyState !== 'live') throw makeNamedError('NotReadableError', 'The microphone disconnected');
    if (!state.ctx || state.ctx !== ctx || ctx.state === 'closed') {
      throw makeNamedError('NotReadableError', 'The audio context was closed');
    }

    const now = ctx.currentTime;
    masterGain.gain.cancelScheduledValues(now);
    masterGain.gain.setValueAtTime(0, now);
    masterGain.gain.linearRampToValueAtTime(targetVolumeGain(els.volume.value), now + 0.16);

    state.frequencyData = new Uint8Array(analyser.frequencyBinCount);
    state.timeData = new Float32Array(analyser.fftSize);
    state.bands = buildBands(ctx.sampleRate, analyser.fftSize, BAND_COUNT);
    state.heights.fill(0);
    state.peaks.fill(0);
    resetLevelReadout();
    resizeCanvas();

    state.status = 'running';
    renderState();
    startVisualizer();

    if (!state.audioWorkletSupported) {
      showNotice(
        'pitch',
        '实时变调不可用',
        '当前浏览器未启用 AudioWorklet，耳返以原声运行，音高保持原始。',
      );
    } else if (!state.pitchEngineAvailable) {
      showNotice(
        'pitch',
        '已切换为原声监听',
        '本地变调处理没有加载成功，耳返仍可使用，但音高暂时固定在原始音高。',
      );
    }
    announce('耳返已启动，正在接收麦克风声音。');
  } catch (error) {
    if (runId !== state.runId) return;
    console.error('[实时耳返] 启动失败：', error);
    cleanupAudioResources();
    setStatus('error');
    const info = describeMediaError(error);
    showNotice('start', info.title, info.text);
    announce(`启动失败：${info.title}`);
  }
}

async function stopMonitoring({ unexpected = false } = {}) {
  if (state.status !== 'running') return;

  state.runId += 1;
  const closingContext = state.ctx;
  const closingNodes = state.nodes;
  setStatus('stopping');

  if (closingContext && closingNodes) {
    try {
      const now = closingContext.currentTime;
      const gain = closingNodes.masterGain.gain;
      holdParam(gain, now);
      gain.setTargetAtTime(0, now, 0.012);
    } catch (error) {
      // 上下文可能已失效，继续清理即可。
    }
    await new Promise((resolve) => window.setTimeout(resolve, 42));
  }

  // 如果页面已经卸载并清理了资源，不要覆盖更新后的状态。
  if (state.ctx !== closingContext) return;

  cleanupAudioResources();

  if (unexpected) {
    setStatus('error');
    showNotice(
      'input-ended',
      '麦克风输入已中断',
      '检测到麦克风已断开，或系统收回了麦克风权限。请检查设备后重新启动耳返。',
    );
    announce('麦克风输入已中断。');
  } else {
    setStatus('idle');
    clearNotice();
    announce('耳返已停止，麦克风已释放。');
    void refreshDeviceList({ requestAccess: false, preferredId: els.micSelect.value }).catch((error) => {
      console.warn('[实时耳返] 停止后刷新设备列表失败：', error);
    });
  }
}

function handlePitchProcessorError(runId, node) {
  if (runId !== state.runId || state.status !== 'running' || !state.nodes || state.nodes.pitchNode !== node) return;
  console.warn('[实时耳返] 变调处理器出错，已自动切回原声。');
  state.pitchEngineAvailable = false;
  resetPitchToOriginal();

  if (state.ctx && state.nodes) {
    try {
      const now = state.ctx.currentTime;
      holdParam(state.nodes.dryGain.gain, now);
      state.nodes.dryGain.gain.setTargetAtTime(1, now, 0.012);
      holdParam(state.nodes.wetGain.gain, now);
      state.nodes.wetGain.gain.setTargetAtTime(0, now, 0.012);
    } catch (error) {
      // 上下文已失效，稍后的停止操作会完成清理。
    }
  }

  renderState();
  showNotice(
    'pitch-engine',
    '变调引擎已停止',
    '已自动切回原始音高，耳返仍在运行。停止后重新启动可再次尝试变调。',
  );
}

function releaseForPageHide() {
  state.runId += 1;
  state.noiseRequestSeq += 1;
  if (state.deviceChangeTimer) {
    window.clearTimeout(state.deviceChangeTimer);
    state.deviceChangeTimer = 0;
  }
  if (state.toastTimer) {
    window.clearTimeout(state.toastTimer);
    state.toastTimer = 0;
  }
  // 同步释放麦克风并回到安全的待机界面，这样从往返缓存恢复页面时也不会残留监听状态。
  cleanupAudioResources();
  if (state.canMonitor) state.status = 'idle';
  renderState();
}

/* -------------------------------------------------------------------------- */
/* Reset, events, boot                                                        */
/* -------------------------------------------------------------------------- */

function resetToDefaults() {
  const wasNoiseEnabled = els.noiseReduction.checked;
  els.volume.value = String(DEFAULTS.volume);
  els.delay.value = String(DEFAULTS.delay);
  els.pitch.value = String(DEFAULTS.pitch);
  els.noiseReduction.checked = DEFAULTS.noiseReduction;
  syncControlUI();
  persistSettings();

  applyVolumeLive();
  applyDelayLive();
  applyPitchLive();
  if (wasNoiseEnabled !== DEFAULTS.noiseReduction) applyNoiseReductionLive();

  showToast('已恢复默认声音参数');
}

function bindEvents() {
  els.volume.addEventListener('input', () => {
    syncControlUI();
    persistSettings();
    applyVolumeLive();
  });

  els.delay.addEventListener('input', () => {
    syncControlUI();
    persistSettings();
    applyDelayLive();
  });

  els.pitch.addEventListener('input', () => {
    syncControlUI();
    persistSettings();
    applyPitchLive();
  });

  els.noiseReduction.addEventListener('change', () => {
    syncControlUI();
    persistSettings();
    applyNoiseReductionLive();
  });

  els.micSelect.addEventListener('change', () => {
    persistSettings();
    updateDeviceHint();
  });

  els.startBtn.addEventListener('click', () => {
    void startMonitoring();
  });

  els.stopBtn.addEventListener('click', () => {
    void stopMonitoring();
  });

  els.refreshBtn.addEventListener('click', () => {
    void handleRefreshClick();
  });

  els.resetBtn.addEventListener('click', resetToDefaults);

  window.addEventListener('pagehide', releaseForPageHide);

  if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
    navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange);
  }
}

function detectEnvironment() {
  state.envIssue = null;
  state.canMonitor = false;
  state.audioWorkletSupported = false;
  state.pitchEngineAvailable = false;

  if (window.location.protocol === 'file:') {
    state.envIssue = {
      title: '请通过本地服务器打开',
      text: '不要直接双击 HTML 文件。请回到项目文件夹，双击 start.bat，再打开浏览器中出现的本地地址。',
    };
    return;
  }

  if (!window.isSecureContext) {
    state.envIssue = {
      title: '需要安全环境才能使用麦克风',
      text: '请通过 http://127.0.0.1:4173 或 HTTPS 地址打开本应用，然后点击“启动耳返”。',
    };
    return;
  }

  const AudioCtor = getAudioContextConstructor();
  const hasAudio = typeof AudioCtor === 'function';
  const hasMedia = Boolean(
    navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function',
  );

  if (!hasAudio || !hasMedia) {
    state.envIssue = {
      title: '当前浏览器无法使用麦克风',
      text: '请使用新版 Chrome、Edge、Firefox 或 Safari 打开本应用，并确认页面是通过本地服务器地址访问的。',
    };
    return;
  }

  state.canMonitor = true;
  state.audioWorkletSupported = Boolean(
    hasAudio
    && typeof window.AudioWorkletNode === 'function'
    && window.AudioContext
    && 'audioWorklet' in window.AudioContext.prototype,
  );
  state.pitchEngineAvailable = state.audioWorkletSupported;
}

function setupVisualizer() {
  state.canvas2d = els.visualizer.getContext('2d');
  if (typeof window.ResizeObserver === 'function') {
    state.resizeObserver = new ResizeObserver(() => {
      resizeCanvas();
      if (state.status !== 'running') drawSpectrum(false);
    });
    state.resizeObserver.observe(els.visualizer);
  }
  window.addEventListener('resize', () => {
    resizeCanvas();
    if (state.status !== 'running') drawSpectrum(false);
  });

  resizeCanvas();
  drawSpectrum(false);
}

function initialize() {
  state.settings = loadStoredSettings();
  detectEnvironment();
  setFormValues(state.settings);

  if (!state.audioWorkletSupported) {
    resetPitchToOriginal();
  }

  bindEvents();
  setupVisualizer();

  if (!state.canMonitor) {
    state.status = 'error';
    renderState();
    showNotice('environment', state.envIssue.title, state.envIssue.text);
    return;
  }

  renderState();

  if (!state.audioWorkletSupported) {
    showNotice(
      'pitch',
      '实时变调不可用',
      '当前浏览器未启用 AudioWorklet，耳返仍可监听原声，但音高保持原始。',
    );
  }

  void refreshDeviceList({ requestAccess: false, preferredId: state.settings.deviceId })
    .catch((error) => {
      console.warn('[实时耳返] 初始读取输入设备失败：', error);
      if (state.canMonitor) els.deviceHint.textContent = '未能读取输入设备，可点击右侧刷新重试。';
    });
}

/**
 * 只读诊断快照：供本地自动化测试与问题排查使用，不改变任何音频状态。
 */
export function getDiagnostics() {
  const nodes = state.nodes;
  const ctx = state.ctx;
  const track = nodes ? nodes.track : null;
  let trackSettings = null;
  let trackConstraints = null;

  if (track) {
    try { trackSettings = { ...track.getSettings() }; } catch (error) { trackSettings = null; }
    try { trackConstraints = { ...track.getConstraints() }; } catch (error) { trackConstraints = null; }
  }

  return {
    status: state.status,
    statusText: els.statusText.textContent,
    canMonitor: state.canMonitor,
    audioWorkletSupported: state.audioWorkletSupported,
    pitchEngineAvailable: state.pitchEngineAvailable,
    settings: { ...state.settings },
    controlValues: {
      volume: Number(els.volume.value),
      delay: Number(els.delay.value),
      pitch: Number(els.pitch.value),
      noiseReduction: els.noiseReduction.checked,
      deviceId: els.micSelect.value,
    },
    deviceOptions: Array.from(els.micSelect.options).map((option) => ({
      value: option.value,
      label: option.textContent,
    })),
    hasContext: Boolean(ctx),
    contextState: ctx ? ctx.state : null,
    sampleRate: ctx ? ctx.sampleRate : null,
    trackState: track ? track.readyState : null,
    trackLabel: track ? track.label : null,
    trackSettings,
    trackConstraints,
    nodes: nodes ? {
      dryGain: nodes.dryGain.gain.value,
      wetGain: nodes.wetGain.gain.value,
      masterGain: nodes.masterGain.gain.value,
      delaySeconds: nodes.delayNode.delayTime.value,
      pitchSemitones: nodes.pitchNode ? nodes.pitchNode.pitchSemitones.value : null,
      hasPitchNode: Boolean(nodes.pitchNode),
      analyserFftSize: nodes.analyser.fftSize,
      analyserFrequencyBins: nodes.analyser.frequencyBinCount,
      bandCount: state.bands.length,
      frequencyData: state.frequencyData ? Array.from(state.frequencyData) : null,
    } : null,
    heights: Array.from(state.heights),
    peaks: Array.from(state.peaks),
    levelText: els.levelValue.textContent,
    toastText: els.toast.textContent,
    notice: els.notice.hidden ? null : {
      source: state.noticeSource,
      title: els.noticeTitle.textContent,
      text: els.noticeText.textContent,
    },
    ui: {
      startDisabled: els.startBtn.disabled,
      startLabel: els.startLabel.textContent,
      stopDisabled: els.stopBtn.disabled,
      micDisabled: els.micSelect.disabled,
      refreshDisabled: els.refreshBtn.disabled,
      pitchDisabled: els.pitch.disabled,
      startBusy: els.startBtn.getAttribute('aria-busy'),
      refreshBusy: els.refreshBtn.getAttribute('aria-busy'),
      volumeLabel: els.volumeValue.textContent,
      delayLabel: els.delayValue.textContent,
      pitchLabel: els.pitchValue.textContent,
      noiseLabel: els.noiseHint.textContent,
      noiseHintOn: els.noiseHint.classList.contains('is-on'),
      sampleRateLabel: els.sampleRateValue.textContent,
      transportHint: els.transportHint.textContent,
      canvasWidth: els.visualizer.width,
      canvasHeight: els.visualizer.height,
      rangeFills: {
        volume: [els.volume.style.getPropertyValue('--fill-start'), els.volume.style.getPropertyValue('--fill-end')],
        delay: [els.delay.style.getPropertyValue('--fill-start'), els.delay.style.getPropertyValue('--fill-end')],
        pitch: [els.pitch.style.getPropertyValue('--fill-start'), els.pitch.style.getPropertyValue('--fill-end')],
      },
    },
  };
}

// 在浏览器中作为模块加载时启动。
if (typeof window !== 'undefined' && typeof document !== 'undefined' && els.visualizer) {
  initialize();
}
