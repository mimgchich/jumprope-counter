import {
  analyzeJumpSequence,
  countScoreFromEvents,
  accuracyStats,
  parseSensitivityText,
  DEFAULT_SENSITIVITY,
  JUDGE,
  slimTimelineEvents,
  recordingHasSavedTimeline,
  computeReplayOverlayFromEvents,
  markerDomSlotForAnatomicalFoot,
  numberToZh,
  examResultAnnounceText,
  buildPreCountdownSubtitleTimeline,
  buildRecordingSubtitleTimeline,
  buildInferredExamSubtitleTimeline,
  subtitleAtTime,
  recordingHasSavedSubtitles,
  recordingHasSavedAnkleTrajectory,
  getObjectContainLayout,
  normLandmarkToContainPercent,
  buildAnkleTrajectoryFromFrames,
  anklePointAtTime,
  nearestAnklePointInFrames,
  soleFromLandmarks,
  footMarkerOutsideClassForFoot,
  FOOT_MARKER_OUTSIDE_CLASSES,
  applyFootMarkerToElement,
  VIDEO_SAMPLE_PLAYBACK_RATE,
  VIDEO_SAMPLE_SLOW_NOTICE,
  videoSampleTargetFrameCount,
  videoSampleStallTimeoutMs,
  videoSampleStallBumpTimeoutMs,
  formatVideoSampleProgressStatus,
  EXAM_POST_RECORD_PHASE,
  overlayStateForUiDisplay,
  FRAME_JUDGMENT_STATE,
  MUSE_JUDGMENT_STATE,
  resolveFrameJudgmentState,
  formatTripleJudgmentDisplay,
  canTriggerFrameJudgment,
  resolveTripleJudgmentPersistRight,
  buildMuseDiagnosticPayload,
  buildMuseRevisionPayload,
  assessJudgmentDiscrepancy,
  formatJudgmentDiscrepancyNotice,
  ONE_CLICK_ANALYSIS_ENTRY,
  shouldAutoStartVideoAnalysisOnFileSelected,
  canRunOneClickExamFrameAnalysis,
  resolveOneClickExamPrimaryButtonLabel,
  formatSavedRecordingLabel,
  formatSavedRecordingAnalyzeStatusLine,
  renderSavedRecordingsListHtml,
} from './judge.js?v=20261228-2';

const STORAGE_SENS = 'jumprope-sensitivity-v1';
const STORAGE_RECORDS = 'jumprope-records-v1';
const STORAGE_CAMERA_FACING = 'jumprope-camera-facing-v1';

const RECORDING_DB_NAME = 'jumprope-recordings-v1';
const RECORDING_STORE_NAME = 'recordings';
const MAX_SAVED_RECORDINGS = 5;
const RECORDING_IDB_UNAVAILABLE_MSG =
  '此瀏覽器無法使用 IndexedDB 保留錄影，僅能在本次工作階段回放；計數結果不受影響。';
const REPLAY_NO_TIMELINE_MSG =
  '此錄影為舊版，未保存次數時間軸，無法同步顯示次數。';
const REPLAY_NO_SUBTITLES_MSG =
  '此錄影未保存語音字幕時間軸，無法同步字幕（次數回放不受影響）。';
const REPLAY_NO_ANKLE_TRAJECTORY_MSG =
  '此錄影為舊版，未保存腳踝軌跡；次數標記固定在畫面下方。';

let recordingDbPromise = null;
const recordingStorage = {
  mode: 'unknown',
  savedList: [],
  previewUrls: new Map(),
};

/** @type {Map<number, { analyzing: boolean, failed: boolean, frameRight: number|null, instantRight: number|null, events: any[], statusLine: string, progressPct: number, museHint: string }>} */
const savedRecordingAnalysisById = new Map();

const SAVED_RECORDING_MUSE_STATIC_NOTICE =
  '此為靜態網頁，無法直接上傳到 Muse 對話；請手動開啟 Muse 並附上已下載的影片與 JSON 檔案。';

const POSE_NOSE = 0;

const POSE_CONNECTIONS = [
  [11, 12],
  [11, 13],
  [13, 15],
  [12, 14],
  [14, 16],
  [11, 23],
  [12, 24],
  [23, 24],
  [23, 25],
  [25, 27],
  [24, 26],
  [26, 28],
];

const EXAM_PREVIEW_DETECT_MS = 1000 / 15;

const EXAM_PHASE = {
  IDLE: 'idle',
  POSITIONING: 'positioning',
  PRE_COUNTDOWN: 'pre_countdown',
  COUNTING: 'counting',
};

const POSITION_STABLE_MS = 1750;
const POSITION_TIMEOUT_MS = 60_000;
const FULL_BODY_FRAME_MARGIN = 0.05;
const FULL_BODY_LANDMARKS = [0, 11, 12, 15, 16, 23, 24, 27, 28];

let examPreviewRaf = null;
let examCounting = false;
let examPhase = EXAM_PHASE.IDLE;
/** @type {null | { id: number, cancelled: boolean, timers: number[], stableSince: number | null, manualBypass: boolean, voiceWarned: boolean, endCountSpoken: Set<number>, inLastFive: boolean, pendingLiveCount: number | null, liveCountSpeaking: boolean, lastHudRightCount: number, lastAnnouncedLiveMilestone: number }} */
let examSession = null;
let examStartMedia = 0;
let examOffscreenCanvas = null;
let lastExamOverlayLandmarks = null;
let lastExamPreviewDetect = 0;

const VIDEO_DETECT_TS_FRAME_MS = 1000 / 30;
const VIDEO_DETECT_TS_ROUND_GAP_MS = 1000;

const videoDetectTsState = { last: -1 };

function allocVideoDetectTimestamp(hintMs) {
  const hint = Number.isFinite(hintMs) ? hintMs : 0;
  const next = Math.max(videoDetectTsState.last + 1, hint);
  videoDetectTsState.last = next;
  return next;
}

function allocVideoDetectFrameTimestamp() {
  if (videoDetectTsState.last < 0) {
    return allocVideoDetectTimestamp(performance.now());
  }
  return allocVideoDetectTimestamp(videoDetectTsState.last + VIDEO_DETECT_TS_FRAME_MS);
}

function beginVideoAnalysisTimestampRound() {
  const minNext = Math.max(
    videoDetectTsState.last + VIDEO_DETECT_TS_ROUND_GAP_MS,
    performance.now()
  );
  if (videoDetectTsState.last < 0) {
    allocVideoDetectTimestamp(minNext);
  } else {
    videoDetectTsState.last = minNext - VIDEO_DETECT_TS_FRAME_MS;
  }
}

function errorTextBlob(err) {
  return `${err?.message || ''} ${err?.stack || ''} ${String(err)}`.toLowerCase();
}

function isTimestampMismatchError(err) {
  const blob = errorTextBlob(err);
  return blob.includes('timestamp') && blob.includes('mismatch');
}

function friendlyAnalyzeError(err) {
  if (isTimestampMismatchError(err)) {
    return '分析失敗：姿勢辨識時間戳異常，已自動重試仍失敗，請重新整理頁面再試一次。';
  }
  const raw = err?.message || String(err);
  const msg = raw.split('\n')[0].trim();
  if (msg.includes('無法播放影片')) {
    return `分析失敗：${msg}。請確認影片格式，或改用其他瀏覽器／裝置再試。`;
  }
  if (msg.includes('逾時') || msg.includes('卡住') || msg.includes('備援取樣')) {
    return `分析失敗：${msg}。請縮短影片或稍後重試；若持續失敗可重新整理頁面。`;
  }
  if (msg.includes('模型') || msg.includes('重建')) {
    return `分析失敗：${msg}。請檢查網路後重試載入模型。`;
  }
  if (
    !msg ||
    /^error\b/i.test(msg) ||
    /runtimeerror|abort\(/i.test(msg) ||
    /^at\s+/i.test(msg) ||
    /\(native code\)/i.test(msg)
  ) {
    return '分析失敗：姿勢辨識執行異常。請重新整理頁面或換一支影片再試。';
  }
  const short = msg.length > 120 ? `${msg.slice(0, 117)}…` : msg;
  if (/[a-z]{4,}/i.test(short) && !/[\u4e00-\u9fff]/.test(short)) {
    return '分析失敗：姿勢辨識執行異常。請重新整理頁面或換一支影片再試。';
  }
  return `分析失敗：${short}。請重新整理頁面或換一支影片再試。`;
}

function runDetectForVideo(landmarker, source, { frameStep = false, hintMs } = {}) {
  const ts = frameStep
    ? allocVideoDetectFrameTimestamp()
    : allocVideoDetectTimestamp(hintMs ?? performance.now());
  try {
    return landmarker.detectForVideo(source, ts);
  } catch (e) {
    if (isTimestampMismatchError(e)) {
      throw new Error('姿勢辨識時間戳異常');
    }
    throw e;
  }
}

let mpVision = null;
let mpResolver = null;

const state = {
  durationSec: 30,
  studentName: '',
  sensitivity: { ...DEFAULT_SENSITIVITY },
  poseLandmarker: null,
  poseLandmarkerImage: null,
  modelLoadStart: 0,
  modelReady: false,
  modelError: null,
  lastAnalyzeMeta: null,
  stream: null,
  cameraFacing: 'environment',
  mediaRecorder: null,
  recorderChunks: [],
  examRecordingBlob: null,
  examRecordingUrl: null,
  examRecordingMime: null,
  examRecordingTimeline: null,
  examRecordingAnkleTrajectory: null,
  examRecordingSubtitles: null,
  examRecordingCameraFacing: null,
  lastAnalyzeAnkleTrajectory: null,
  lastAnalyzeRotation: 0,
  lastAnalyzeMediaStartAt: 0,
  recordingError: null,
  examRecordingStopPromise: null,
  examCountingStopSec: null,
  examPostRecordPhase: EXAM_POST_RECORD_PHASE.INSTANT,
  examPostRecordAnalyzing: false,
  lastExamSavedRecordingId: null,
  instantJudgmentRight: 0,
  frameJudgmentRight: null,
  examMuseState: MUSE_JUDGMENT_STATE.PENDING,
  examMuseRight: null,
  videoFrameJudgmentRight: null,
  videoMuseState: MUSE_JUDGMENT_STATE.PENDING,
  videoMuseRight: null,
  examRunning: false,
  landmarkBuffer: [],
  events: [],
  lastResult: null,
  videoFile: null,
  videoAnalyzeInFlight: false,
  analyzeVideoObjectUrl: null,
  rotation: 'auto',
  detectedRotation: 0,
  autoRotationLocked: false,
};

const $ = (id) => document.getElementById(id);

const VERSION_BAR_PANELS = new Set(['quiz', 'exam']);

function readAppVersionFromRoot(rootEl) {
  const el = rootEl || document.documentElement;
  return {
    version: el.getAttribute('data-app-version') || '',
    label: el.getAttribute('data-app-version-label') || '',
    updated: el.getAttribute('data-app-updated') || '',
  };
}

function formatCurrentVersionLine() {
  const { label, updated } = readAppVersionFromRoot();
  return `目前版本：${label}・更新時間 ${updated}`;
}

function parseVersionFromIndexHtml(htmlText) {
  const doc = new DOMParser().parseFromString(htmlText, 'text/html');
  const root = doc.documentElement;
  return {
    version: root.getAttribute('data-app-version') || '',
    label: root.getAttribute('data-app-version-label') || '',
  };
}

function syncVersionBarVisibility(panelName) {
  const bar = $('appVersionBar');
  if (!bar) return;
  bar.classList.toggle('hidden', !VERSION_BAR_PANELS.has(panelName));
}

async function checkForAppUpdate() {
  const btn = $('btnCheckUpdate');
  const statusEl = $('appVersionStatus');
  if (!btn || !statusEl) return;

  btn.disabled = true;
  statusEl.textContent = '檢查更新中…';

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10_000);
  let navigating = false;

  try {
    const res = await fetch(`index.html?check=${Date.now()}`, {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) throw new Error('bad response');
    const html = await res.text();
    const remote = parseVersionFromIndexHtml(html);
    if (!remote.version) throw new Error('no version');

    const current = readAppVersionFromRoot().version;
    if (remote.version !== current) {
      navigating = true;
      const showLabel = remote.label || remote.version;
      statusEl.textContent = `有新版（${showLabel}），正在更新…`;
      const url = new URL(window.location.href);
      url.searchParams.set('v', remote.version);
      location.replace(url.toString());
      return;
    }

    const { label } = readAppVersionFromRoot();
    statusEl.textContent = `已是最新版（${label}）`;
  } catch {
    statusEl.textContent = '檢查更新失敗，請確認網路後再試';
  } finally {
    clearTimeout(timeoutId);
    if (!navigating) btn.disabled = false;
  }
}

function initAppVersionUi() {
  const line = $('appVersionLine');
  if (line) line.textContent = formatCurrentVersionLine();
  const btn = $('btnCheckUpdate');
  if (btn) btn.addEventListener('click', checkForAppUpdate);
  syncVersionBarVisibility('quiz');
}

function showPanel(name) {
  document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
  const panel = $(`panel-${name}`);
  if (panel) panel.classList.add('active');
  document.querySelectorAll('nav.bottom-nav button').forEach((b) => {
    b.classList.toggle('active', b.dataset.panel === name);
  });
  syncVersionBarVisibility(name);
  if (name === 'records') renderRecords();
}

function migrateStoredSensitivity(sens) {
  const s = { ...DEFAULT_SENSITIVITY, ...sens };
  if (s.liftThresholdPct > 0.2) s.liftThresholdPct /= 100;
  return s;
}

function loadSensitivity() {
  try {
    const raw = localStorage.getItem(STORAGE_SENS);
    if (raw) {
      const parsed = JSON.parse(raw);
      const migrated = migrateStoredSensitivity(parsed);
      state.sensitivity = migrated;
      if (
        migrated.liftThresholdPct !== parsed.liftThresholdPct ||
        migrated.wristToleranceSec !== parsed.wristToleranceSec
      ) {
        saveSensitivity();
      }
    }
  } catch {
  }
  syncSensSlidersFromState();
}

function resetSensitivityToDefault() {
  state.sensitivity = { ...DEFAULT_SENSITIVITY };
  saveSensitivity();
  syncSensSlidersFromState();
}

function saveSensitivity() {
  localStorage.setItem(STORAGE_SENS, JSON.stringify(state.sensitivity));
}

function syncSensSlidersFromState() {
  $('liftThreshold').value = state.sensitivity.liftThresholdPct * 100;
  $('wristTolerance').value = state.sensitivity.wristToleranceSec * 100;
  $('minConfidence').value = Math.round(state.sensitivity.minConfidence * 100);
  updateSensLabels();
}

function updateSensLabels() {
  $('liftVal').textContent = `${(state.sensitivity.liftThresholdPct * 100).toFixed(1)}%`;
  $('wristVal').textContent = `${state.sensitivity.wristToleranceSec.toFixed(2)} 秒`;
  $('confVal').textContent = `${Math.round(state.sensitivity.minConfidence * 100)}%`;
}

function readSensFromUi() {
  state.sensitivity = {
    liftThresholdPct: Number($('liftThreshold').value) / 100,
    wristToleranceSec: Number($('wristTolerance').value) / 100,
    minConfidence: Number($('minConfidence').value) / 100,
  };
  saveSensitivity();
  updateSensLabels();
}

function beep(freq = 880, duration = 0.12) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.connect(g);
    g.connect(ctx.destination);
    o.frequency.value = freq;
    g.gain.value = 0.2;
    o.start();
    setTimeout(() => {
      o.stop();
      ctx.close();
    }, duration * 1000);
  } catch {
  }
}

const PRE_COUNTDOWN_DIGITS = ['5', '4', '3', '2', '1'];
const PRE_COUNTDOWN_SPEAK = ['五', '四', '三', '二', '一'];
const END_COUNTDOWN_SPEAK = { 5: '五', 4: '四', 3: '三', 2: '二', 1: '一' };

/** 倒數與每五下報數共用語音參數（須完全一致） */
const ZH_TW_SPEECH = {
  lang: 'zh-TW',
  rate: 1.05,
  pitch: 1,
};

let speechVoicesCache = [];
let speechVoicesListenerReady = false;

function refreshSpeechVoices() {
  try {
    const voices = window.speechSynthesis?.getVoices();
    if (voices?.length) speechVoicesCache = voices;
  } catch {
  }
}

function ensureSpeechVoicesListener() {
  if (speechVoicesListenerReady) return;
  speechVoicesListenerReady = true;
  const synth = window.speechSynthesis;
  if (!synth) return;
  synth.addEventListener('voiceschanged', refreshSpeechVoices);
  refreshSpeechVoices();
}

function pickZhTwVoice() {
  const voices =
    speechVoicesCache.length > 0
      ? speechVoicesCache
      : window.speechSynthesis?.getVoices() || [];
  const match = (fn) => voices.find(fn);
  return (
    match((v) => v.lang === 'zh-TW' || v.lang?.toLowerCase().startsWith('zh-tw')) ||
    match((v) => v.lang === 'zh-Hant' || v.lang?.toLowerCase().startsWith('zh-hant')) ||
    match((v) => v.lang === 'zh-CN' || v.lang?.toLowerCase().startsWith('zh-cn')) ||
    match((v) => v.lang === 'zh' || v.lang?.toLowerCase().startsWith('zh')) ||
    null
  );
}

/** iOS Safari：須在使用者手勢當下解鎖 speechSynthesis */
function unlockSpeechSynthesis() {
  try {
    ensureSpeechVoicesListener();
    const synth = window.speechSynthesis;
    if (!synth) return;
    synth.resume();
    refreshSpeechVoices();
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0;
    u.rate = 2;
    u.lang = 'zh-TW';
    const voice = pickZhTwVoice();
    if (voice) u.voice = voice;
    synth.speak(u);
    synth.resume();
  } catch {
  }
}

function showVoiceFallbackHint() {
  const el = $('examVoiceHint');
  if (!el) return;
  el.textContent = '語音無法播放，畫面倒數仍會進行';
  el.classList.remove('hidden');
}

function hideVoiceFallbackHint() {
  const el = $('examVoiceHint');
  if (!el) return;
  el.textContent = '';
  el.classList.add('hidden');
}

function speakZhTw(
  text,
  { interrupt = false, session = examSession, onend, rate = ZH_TW_SPEECH.rate } = {}
) {
  let backupId = null;
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    if (backupId != null) {
      clearTimeout(backupId);
      backupId = null;
    }
    onend?.();
  };
  try {
    ensureSpeechVoicesListener();
    const synth = window.speechSynthesis;
    if (!synth) throw new Error('no speech');
    if (interrupt) synth.cancel();
    synth.resume();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = ZH_TW_SPEECH.lang;
    const voice = pickZhTwVoice();
    if (voice) u.voice = voice;
    u.rate = rate;
    u.pitch = ZH_TW_SPEECH.pitch;
    u.onend = finish;
    u.onerror = () => {
      if (session && !session.voiceWarned) {
        session.voiceWarned = true;
        showVoiceFallbackHint();
      }
      finish();
    };
    const backupMs = Math.min(12000, Math.max(2000, String(text).length * 380));
    backupId = window.setTimeout(finish, backupMs);
    synth.speak(u);
    synth.resume();
  } catch {
    if (session && !session?.voiceWarned) {
      session.voiceWarned = true;
      showVoiceFallbackHint();
    }
    finish();
  }
}

function clearLiveCountSpeech() {
  if (!examSession) return;
  examSession.pendingLiveCount = null;
  examSession.liveCountSpeaking = false;
}

function drainLiveCountSpeech() {
  if (!examSession || examSession.cancelled || examPhase !== EXAM_PHASE.COUNTING) {
    clearLiveCountSpeech();
    return;
  }
  if (examSession.finalizing || examSession.inLastFive) {
    clearLiveCountSpeech();
    return;
  }
  const n = examSession.pendingLiveCount;
  if (n == null) {
    examSession.liveCountSpeaking = false;
    return;
  }
  examSession.pendingLiveCount = null;
  examSession.liveCountSpeaking = true;
  examSession.lastAnnouncedLiveMilestone = Math.max(
    examSession.lastAnnouncedLiveMilestone,
    n
  );
  speakZhTw(numberToZh(n), {
    interrupt: true,
    session: examSession,
    onend: () => {
      if (!examSession) return;
      examSession.liveCountSpeaking = false;
      drainLiveCountSpeech();
    },
  });
}

/** 右腳成功次數對應應播報的最大 5 的倍數（例：6→5、10→10）；不足 5 則 null */
function liveCountMilestoneFor(rightCount) {
  if (rightCount < 5) return null;
  return Math.floor(rightCount / 5) * 5;
}

function announceLiveRightCount(count) {
  if (!examSession || examSession.cancelled || examPhase !== EXAM_PHASE.COUNTING) return;
  if (examSession.finalizing || examSession.inLastFive) return;
  const milestone = liveCountMilestoneFor(count);
  if (milestone == null) return;
  if (milestone <= examSession.lastAnnouncedLiveMilestone) return;
  examSession.pendingLiveCount = milestone;
  if (examSession.liveCountSpeaking) return;
  drainLiveCountSpeech();
}

function setCountdownScreenText(text, { overlayTone } = {}) {
  const display = $('countdownDisplay');
  if (display) display.textContent = text;
  const wrap = display?.closest('.exam-hud');
  if (wrap) {
    const long = String(text).length > 4;
    wrap.classList.toggle('countdown-text-long', long);
  }
  if (overlayTone !== false) {
    const tone =
      overlayTone === 'ok' || overlayTone === 'warn' ? overlayTone : 'default';
    setExamPhaseOverlay(text, tone);
  }
}

function registerExamTimer(fn, ms) {
  if (!examSession) return null;
  const id = window.setTimeout(fn, ms);
  examSession.timers.push(id);
  return id;
}

function registerExamInterval(fn, ms) {
  if (!examSession) return null;
  const id = window.setInterval(fn, ms);
  examSession.timers.push(id);
  return id;
}

function clearExamSessionTimers() {
  if (!examSession) return;
  for (const id of examSession.timers) {
    clearTimeout(id);
    clearInterval(id);
  }
  examSession.timers = [];
}

function setExamPhaseOverlay(message, tone = 'default') {
  const overlay = $('examPhaseOverlay');
  const text = $('examPhaseText');
  if (!overlay || !text) return;
  if (!message) {
    overlay.classList.add('hidden');
    text.textContent = '';
    overlay.classList.remove('phase-ok', 'phase-warn');
    return;
  }
  text.textContent = message;
  overlay.classList.remove('hidden', 'phase-ok', 'phase-warn');
  if (tone === 'ok') overlay.classList.add('phase-ok');
  if (tone === 'warn') overlay.classList.add('phase-warn');
}

function lmVisibility(p) {
  return p?.visibility ?? p?.presence ?? 0;
}

function landmarkInFrame(p, margin = FULL_BODY_FRAME_MARGIN) {
  if (!p) return false;
  return (
    p.x >= margin &&
    p.x <= 1 - margin &&
    p.y >= margin &&
    p.y <= 1 - margin
  );
}

function isFullBodyInFrame(landmarks) {
  if (!landmarks?.length) return false;
  const minConf = state.sensitivity.minConfidence;
  for (const idx of FULL_BODY_LANDMARKS) {
    const p = landmarks[idx];
    if (!p || lmVisibility(p) < minConf) return false;
    if (!landmarkInFrame(p)) return false;
  }
  return true;
}

function syncExamActionButtons() {
  const stopBtn = $('btnStopExam');
  const manualBtn = $('btnManualStartCountdown');
  const startBtn = $('btnStartExam');
  if (!stopBtn || !manualBtn || !startBtn) return;
  startBtn.classList.add('hidden');
  if (!state.examRunning || examPhase === EXAM_PHASE.IDLE) {
    stopBtn.classList.add('hidden');
    manualBtn.classList.add('hidden');
    return;
  }
  stopBtn.classList.remove('hidden');
  if (examPhase === EXAM_PHASE.COUNTING) {
    stopBtn.textContent = '提早結束';
  } else {
    stopBtn.textContent = '取消測驗';
  }
  if (
    examPhase === EXAM_PHASE.POSITIONING &&
    examSession?.manualBypass === false &&
    manualBtn.classList.contains('visible-timeout')
  ) {
    manualBtn.classList.remove('hidden');
  } else if (examPhase !== EXAM_PHASE.POSITIONING) {
    manualBtn.classList.add('hidden');
    manualBtn.classList.remove('visible-timeout');
  }
}

function newExamSession() {
  examSession = {
    id: Date.now(),
    cancelled: false,
    timers: [],
    stableSince: null,
    manualBypass: false,
    voiceWarned: false,
    endCountSpoken: new Set(),
    countdownStarted: false,
    lastHudRightCount: 0,
    lastAnnouncedLiveMilestone: 0,
    inLastFive: false,
    pendingLiveCount: null,
    liveCountSpeaking: false,
    finalizing: false,
    positionTimeoutId: null,
    preCountdownAnchorMs: null,
    countingAnchorMs: null,
    countingStopSec: null,
    recordingStopRequested: false,
    liveSubtitleEntries: null,
  };
  return examSession;
}

function removeExamTimer(id) {
  if (id == null) return;
  clearTimeout(id);
  clearInterval(id);
  if (examSession) {
    examSession.timers = examSession.timers.filter((t) => t !== id);
  }
}

function resetExamFlowUi() {
  examPhase = EXAM_PHASE.IDLE;
  examCounting = false;
  clearExamSessionTimers();
  examSession = null;
  if (examTimer) {
    clearInterval(examTimer);
    examTimer = null;
  }
  try {
    window.speechSynthesis?.cancel();
  } catch {
  }
  hideVoiceFallbackHint();
  setExamPhaseOverlay('');
  $('countdownDisplay').textContent = '—';
  $('rightCountDisplay').textContent = '0';
  $('lastJudgeDisplay').textContent = '—';
  resetExamPreviewOverlays();
  setLiveExamSubtitle(null);
  const manualBtn = $('btnManualStartCountdown');
  manualBtn?.classList.add('hidden');
  manualBtn?.classList.remove('visible-timeout');
  syncExamActionButtons();
}

function setLiveExamSubtitle(text, { hint = false } = {}) {
  const el = $('examVoiceSubtitle');
  if (!el) return;
  el.classList.toggle('subtitle-hint', hint);
  if (text) {
    el.textContent = text;
    el.classList.remove('hidden');
  } else {
    el.textContent = '';
    el.classList.add('hidden');
  }
}

function updateLiveExamSubtitleFromClock() {
  if (!examSession || examSession.cancelled) {
    setLiveExamSubtitle(null);
    return;
  }
  if (examPhase === EXAM_PHASE.PRE_COUNTDOWN && examSession.preCountdownAnchorMs != null) {
    const t = (performance.now() - examSession.preCountdownAnchorMs) / 1000;
    setLiveExamSubtitle(subtitleAtTime(buildPreCountdownSubtitleTimeline(), t));
    return;
  }
  if (
    (examPhase === EXAM_PHASE.COUNTING || examSession.finalizing) &&
    examSession.countingAnchorMs != null &&
    examSession.liveSubtitleEntries?.length
  ) {
    const t = (performance.now() - examSession.countingAnchorMs) / 1000;
    setLiveExamSubtitle(subtitleAtTime(examSession.liveSubtitleEntries, t));
    return;
  }
  if (examPhase === EXAM_PHASE.POSITIONING) {
    setLiveExamSubtitle(null);
  }
}

function examCountingWindowEndSec() {
  if (state.examCountingStopSec != null) return state.examCountingStopSec;
  if (examSession?.countingStopSec != null) return examSession.countingStopSec;
  return state.durationSec;
}

function refreshExamLiveSubtitleEntries(elapsedSec) {
  if (!examSession) return;
  const stopSec = examCountingWindowEndSec();
  const filtered = state.landmarkBuffer.filter((f) => f.t <= stopSec);
  let windowElapsed = elapsedSec;
  if (
    examPhase === EXAM_PHASE.COUNTING &&
    examSession.countingAnchorMs != null &&
    Number.isFinite(elapsedSec)
  ) {
    const wallElapsed =
      (performance.now() - examSession.countingAnchorMs) / 1000;
    windowElapsed = Math.min(
      stopSec,
      Math.max(elapsedSec, wallElapsed)
    );
  }
  const partial = analyzeBufferWithoutState(filtered, {
    testStartTime: 0,
    windowEndSec: stopSec,
  });
  examSession.liveSubtitleEntries = buildRecordingSubtitleTimeline({
    durationSec: state.durationSec,
    events: partial.events,
    rightCount: partial.rightSuccessCount,
    elapsedSec: windowElapsed,
  });
}

function sealExamCountingStopAndStopRecording() {
  if (!examSession || examSession.recordingStopRequested) {
    if (!state.examRecordingStopPromise && state.mediaRecorder?.state === 'recording') {
      state.examRecordingStopPromise = stopExamRecording();
    }
    return state.examRecordingStopPromise;
  }
  examSession.recordingStopRequested = true;
  const stopSec =
    examSession.countingStopSec != null
      ? examSession.countingStopSec
      : Math.min(
          state.durationSec,
          examSession.countingAnchorMs != null
            ? Math.max(
                0,
                (performance.now() - examSession.countingAnchorMs) / 1000
              )
            : state.durationSec
        );
  examSession.countingStopSec = stopSec;
  state.examCountingStopSec = stopSec;
  refreshExamLiveSubtitleEntries(stopSec);
  setLiveExamSubtitle('停');
  if (!state.examRecordingStopPromise) {
    state.examRecordingStopPromise = stopExamRecording();
  }
  return state.examRecordingStopPromise;
}

function countingElapsedFromBuffer(buffer) {
  if (!buffer?.length) return 0;
  return Math.max(...buffer.map((f) => f.t));
}

function resetExamPreviewOverlays() {
  const top = $('examLiveTopCounts');
  top?.classList.add('hidden');
  setLiveExamSubtitle(null);
  const topRight = $('examTopRightCount');
  if (topRight) topRight.textContent = '右腳 0';
  applyTopCountFootColorClass(topRight);
  $('examFootMarkers')?.classList.add('hidden');
  setFootMarkersLayoutMode($('examFootMarkers'), false);
  clearLeftFootMarkerSlot($('examFootMarkers'));
  applyFootMarkerToElement($('examFootMarkerScreenRight'), { kind: 'empty' });
}

function applyTopCountFootColorClass(rightEl) {
  if (!rightEl) return;
  rightEl.classList.add('top-count-foot-right');
  rightEl.classList.remove('top-count-foot-left');
}

function clearLeftFootMarkerSlot(markersWrap) {
  const leftEl = markersWrap?.querySelector('[data-role="marker-screen-left"]');
  if (leftEl) applyFootMarkerToElement(leftEl, { kind: 'empty' });
}

function applyRightFootOverlayMarkers(markersWrap, overlayState, mirror) {
  const ui = overlayStateForUiDisplay(overlayState);
  clearLeftFootMarkerSlot(markersWrap);
  const rightEl = footMarkerElInContainer(markersWrap, 'right', mirror);
  if (rightEl) applyFootMarkerToElement(rightEl, ui.markers.right, 'right');
  return ui;
}

function footMarkerElInContainer(container, foot, mirrorPreviewX) {
  if (!container) return null;
  const leftEl = container.querySelector('[data-role="marker-screen-left"]');
  const rightEl = container.querySelector('[data-role="marker-screen-right"]');
  if (!leftEl || !rightEl) return null;
  const slot = markerDomSlotForAnatomicalFoot(foot, mirrorPreviewX);
  return slot === 'screenRight' ? rightEl : leftEl;
}

function examFootMarkerElForAnatomicalFoot(foot) {
  const wrap = $('examFootMarkers');
  return footMarkerElInContainer(wrap, foot, examPreviewMirrorX());
}

const replaySyncByVideo = new WeakMap();

function replayOverlayRootForVideo(video) {
  return video?.closest('.video-wrap')?.querySelector('[data-replay-overlay]') || null;
}

function resetReplayOverlayDom(video) {
  const overlay = replayOverlayRootForVideo(video);
  if (!overlay) return;
  overlay.querySelector('[data-role="replay-top"]')?.classList.add('hidden');
  overlay.querySelector('[data-role="replay-foot-markers"]')?.classList.add('hidden');
  const topRight = overlay.querySelector('[data-role="replay-top-right"]');
  if (topRight) topRight.textContent = '右腳 0';
  applyTopCountFootColorClass(topRight);
  const markersWrap = overlay.querySelector('[data-role="replay-foot-markers"]');
  setFootMarkersLayoutMode(markersWrap, false);
  clearLeftFootMarkerSlot(markersWrap);
  const rightSlot = markersWrap?.querySelector('[data-role="marker-screen-right"]');
  if (rightSlot) applyFootMarkerToElement(rightSlot, { kind: 'empty' });
  const notice = overlay.querySelector('[data-role="no-timeline"]');
  if (notice) {
    notice.textContent = '';
    notice.classList.add('hidden');
  }
  applyReplaySubtitleToDom(overlay, null);
}

function applyReplaySubtitleToDom(overlay, text, { hint = false } = {}) {
  const el = overlay?.querySelector('[data-role="replay-subtitle"]');
  if (!el) return;
  el.classList.toggle('subtitle-hint', hint);
  if (text) {
    el.textContent = text;
    el.classList.remove('hidden');
  } else {
    el.textContent = '';
    el.classList.add('hidden');
  }
}

function detachReplayTimelineSync(video) {
  const ctrl = replaySyncByVideo.get(video);
  if (!ctrl) return;
  for (const [evt, fn] of ctrl.handlers) {
    video.removeEventListener(evt, fn);
  }
  replaySyncByVideo.delete(video);
  resetReplayOverlayDom(video);
}

function replayMirrorPreviewX(cameraFacing) {
  return cameraFacing === 'user';
}

function applyReplayOverlayToDom(overlay, overlayState, cameraFacing, positioning = {}) {
  if (!overlay || !overlayState) return;
  const mirror = replayMirrorPreviewX(cameraFacing);
  const top = overlay.querySelector('[data-role="replay-top"]');
  const markersWrap = overlay.querySelector('[data-role="replay-foot-markers"]');
  top?.classList.remove('hidden');
  markersWrap?.classList.remove('hidden');
  const topRight = overlay.querySelector('[data-role="replay-top-right"]');
  const ui = applyRightFootOverlayMarkers(markersWrap, overlayState, mirror);
  if (topRight) {
    topRight.textContent = ui.topLine;
    applyTopCountFootColorClass(topRight);
  }
  const video = overlay.closest('.video-wrap')?.querySelector('video');
  const metrics = video ? videoWrapContainMetrics(video) : null;
  applyFootMarkerPositions(markersWrap, ui, mirror, metrics, {
    ankleTrajectory: positioning.ankleTrajectory,
    frameBuffer: positioning.frameBuffer,
    timeSec: positioning.timeSec ?? 0,
    followAnkles: positioning.followAnkles !== false,
    legacyFixed: positioning.legacyFixed === true,
    rotationDeg: positioning.rotationDeg ?? 0,
  });
}

function attachReplayTimelineSync(
  video,
  {
    timeline,
    subtitles,
    cameraFacing,
    hasTimeline,
    hasSubtitles,
    mediaStartAt = 0,
    ankleTrajectory = null,
    hasAnkleTrajectory,
    rotationDeg = 0,
    analyzeFrameBuffer = null,
  }
) {
  if (!video) return;
  detachReplayTimelineSync(video);
  const overlay = replayOverlayRootForVideo(video);
  if (!overlay) return;

  const notice = overlay.querySelector('[data-role="no-timeline"]');
  const startAt = Math.max(0, Number(mediaStartAt) || 0);
  const savedSubtitles = Array.isArray(subtitles) ? subtitles : null;
  const subtitlesOk =
    hasSubtitles === true || recordingHasSavedSubtitles(subtitles);

  if (!hasTimeline) {
    overlay.querySelector('[data-role="replay-top"]')?.classList.add('hidden');
    overlay.querySelector('[data-role="replay-foot-markers"]')?.classList.add('hidden');
    applyReplaySubtitleToDom(overlay, null);
    if (notice) {
      notice.textContent = REPLAY_NO_TIMELINE_MSG;
      notice.classList.remove('hidden');
    }
    return;
  }

  if (notice) {
    notice.textContent = '';
    notice.classList.add('hidden');
  }

  const facing =
    cameraFacing === 'user' || cameraFacing === 'environment'
      ? cameraFacing
      : 'environment';

  const savedTimeline = Array.isArray(timeline) ? timeline : [];
  const trajOk =
    hasAnkleTrajectory === true || recordingHasSavedAnkleTrajectory(ankleTrajectory);
  const savedTraj = trajOk && Array.isArray(ankleTrajectory) ? ankleTrajectory : null;
  const oldRecordingNoTraj = hasTimeline && !trajOk;
  const canFollowAnkles =
    hasTimeline &&
    (savedTraj?.length > 0 || analyzeFrameBuffer?.length > 0);

  const update = () => {
    const rel = Math.max(0, video.currentTime - startAt);
    const stateUi = computeReplayOverlayFromEvents(savedTimeline, rel);
    applyReplayOverlayToDom(overlay, stateUi, facing, {
      ankleTrajectory: savedTraj,
      frameBuffer: analyzeFrameBuffer,
      timeSec: rel,
      followAnkles: canFollowAnkles,
      legacyFixed: hasTimeline && !canFollowAnkles,
      rotationDeg,
    });
    if (subtitlesOk && savedSubtitles) {
      applyReplaySubtitleToDom(overlay, subtitleAtTime(savedSubtitles, rel));
    } else {
      applyReplaySubtitleToDom(overlay, REPLAY_NO_SUBTITLES_MSG, { hint: true });
    }
    if (oldRecordingNoTraj && notice) {
      notice.textContent = REPLAY_NO_ANKLE_TRAJECTORY_MSG;
      notice.classList.remove('hidden');
    } else if (notice && hasTimeline && !oldRecordingNoTraj) {
      notice.textContent = '';
      notice.classList.add('hidden');
    }
  };

  const handlers = [
    ['timeupdate', update],
    ['seeked', update],
    ['play', update],
    ['pause', update],
    ['ended', update],
    ['loadedmetadata', update],
  ];
  for (const [evt, fn] of handlers) {
    video.addEventListener(evt, fn);
  }
  replaySyncByVideo.set(video, {
    handlers,
    timeline: savedTimeline,
    cameraFacing: facing,
    ankleTrajectory: savedTraj,
    rotationDeg,
  });
  update();
}

function updateExamPreviewOverlays(result) {
  if (examPhase !== EXAM_PHASE.COUNTING) return;

  const events = result.events ?? [];
  const overlayState = computeReplayOverlayFromEvents(events, Number.POSITIVE_INFINITY);

  const top = $('examLiveTopCounts');
  const topRight = $('examTopRightCount');
  if (top && topRight) {
    top.classList.remove('hidden');
    const ui = overlayStateForUiDisplay(overlayState);
    topRight.textContent = ui.topLine;
    applyTopCountFootColorClass(topRight);
  }

  const markersWrap = $('examFootMarkers');
  if (markersWrap) {
    markersWrap.classList.remove('hidden');
    const mirror = examPreviewMirrorX();
    applyRightFootOverlayMarkers(markersWrap, overlayState, mirror);
  }

  positionLiveExamFootMarkers(lastExamOverlayLandmarks);
}

function positionLiveExamFootMarkers(landmarks) {
  if (examPhase !== EXAM_PHASE.COUNTING || !landmarks?.length) return;
  const markersWrap = $('examFootMarkers');
  const metrics = examPreviewContainMetrics();
  const partial = state.lastResult;
  if (!markersWrap || !metrics || !partial) return;
  const mirror = examPreviewMirrorX();
  const t = state.landmarkBuffer.length
    ? state.landmarkBuffer[state.landmarkBuffer.length - 1].t
    : 0;
  const overlayState = overlayStateForUiDisplay(
    computeReplayOverlayFromEvents(partial.events, t + 0.001)
  );
  setFootMarkersLayoutMode(markersWrap, false);
  const soles = soleFromLandmarks(landmarks, 0.35);
  const el = footMarkerElInContainer(markersWrap, 'right', mirror);
  const m = overlayState.markers.right;
  if (el && m && m.kind !== 'empty') {
    const p = soles.right;
    if (p) {
      positionFootMarkerEl(el, 'right', p.x, p.y, metrics.layout, metrics.cw, metrics.ch, mirror, soles);
    }
  }
  clearLeftFootMarkerSlot(markersWrap);
  clampFootMarkersInWrap(markersWrap);
}

function showExamPreviewOverlaysForCounting() {
  $('examLiveTopCounts')?.classList.remove('hidden');
  $('examFootMarkers')?.classList.remove('hidden');
  const topRight = $('examTopRightCount');
  if (topRight) topRight.textContent = '右腳 0';
  applyTopCountFootColorClass(topRight);
  clearLeftFootMarkerSlot($('examFootMarkers'));
  applyFootMarkerToElement($('examFootMarkerScreenRight'), { kind: 'empty' });
}

const MODEL_FULL_URL =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task';
const MODEL_LOAD_TIMEOUT_MS = 120000;
const ORIENTATION_DETECT_TIMEOUT_MS = 15000;
const SEEK_VIDEO_TIMEOUT_MS = 3000;
const VIDEO_METADATA_TIMEOUT_MS = 10000;
const VIDEO_LOADEDDATA_TIMEOUT_MS = 10000;

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

async function createPoseLandmarker(resolver, PoseLandmarker, { mode, delegate }) {
  return PoseLandmarker.createFromOptions(resolver, {
    baseOptions: {
      modelAssetPath: MODEL_FULL_URL,
      delegate,
    },
    runningMode: mode,
    numPoses: 1,
  });
}

async function ensureVisionResolver() {
  if (mpResolver) return mpResolver;
  mpVision = await import(
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs'
  );
  const wasm =
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
  mpResolver = await mpVision.FilesetResolver.forVisionTasks(wasm);
  return mpResolver;
}

async function createVideoPoseLandmarkerInstance(statusEl) {
  const resolver = await ensureVisionResolver();
  const { PoseLandmarker } = mpVision;
  try {
    return await withTimeout(
      createPoseLandmarker(resolver, PoseLandmarker, {
        mode: 'VIDEO',
        delegate: 'GPU',
      }),
      MODEL_LOAD_TIMEOUT_MS,
      'GPU 姿勢模型建立逾時'
    );
  } catch (gpuErr) {
    if (statusEl) {
      statusEl.textContent = `GPU 載入失敗（${gpuErr.message || gpuErr}），改試 CPU…`;
    }
    return withTimeout(
      createPoseLandmarker(resolver, PoseLandmarker, {
        mode: 'VIDEO',
        delegate: 'CPU',
      }),
      MODEL_LOAD_TIMEOUT_MS,
      'CPU 姿勢模型建立逾時，請檢查網路後重試'
    );
  }
}

async function rebuildVideoPoseLandmarker(statusEl) {
  if (state.poseLandmarker?.close) {
    try {
      state.poseLandmarker.close();
    } catch {
    }
  }
  state.poseLandmarker = await createVideoPoseLandmarkerInstance(statusEl);
}

async function loadPoseModel() {
  if (state.poseLandmarker || state.modelError) return;
  state.modelLoadStart = Date.now();
  const statusEl = $('modelStatus');
  const tick = setInterval(() => {
    const s = ((Date.now() - state.modelLoadStart) / 1000).toFixed(1);
    statusEl.textContent = `姿勢模型（full）載入中… ${s} 秒`;
  }, 200);
  try {
    const resolver = await ensureVisionResolver();
    const { PoseLandmarker } = mpVision;

    const videoLm = await createVideoPoseLandmarkerInstance(statusEl);
    state.poseLandmarker = videoLm;

    try {
      state.poseLandmarkerImage = await withTimeout(
        createPoseLandmarker(resolver, PoseLandmarker, {
          mode: 'IMAGE',
          delegate: 'CPU',
        }),
        MODEL_LOAD_TIMEOUT_MS,
        '方向探測模型建立逾時'
      );
    } catch {
      state.poseLandmarkerImage = null;
    }

    state.modelReady = true;
    statusEl.textContent = '姿勢模型（full）已就緒';
    statusEl.classList.add('ok');
    tryStartExamPositioning();
  } catch (e) {
    state.modelError = e;
    statusEl.textContent = `模型載入失敗：${e.message || e}。請檢查網路後點「重試載入模型」。`;
    statusEl.classList.add('error');
    const retry = document.createElement('button');
    retry.className = 'btn btn-secondary';
    retry.textContent = '重試載入模型';
    retry.onclick = () => {
      state.modelError = null;
      state.poseLandmarker = null;
      state.poseLandmarkerImage = null;
      retry.remove();
      loadPoseModel();
    };
    statusEl.appendChild(document.createElement('br'));
    statusEl.appendChild(retry);
  } finally {
    clearInterval(tick);
  }
}

function getExamContainLayout(video, cw, ch) {
  return getObjectContainLayout(cw, ch, video.videoWidth, video.videoHeight);
}

function videoWrapContainMetrics(video) {
  const wrap = video?.closest('.video-wrap');
  if (!wrap || !video) return null;
  const cw = Math.max(1, wrap.clientWidth);
  const ch = Math.max(1, wrap.clientHeight);
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const layout =
    vw && vh
      ? getObjectContainLayout(cw, ch, vw, vh)
      : getObjectContainLayout(cw, ch, cw, ch);
  return { layout, cw, ch, vw, vh };
}

function examPreviewContainMetrics() {
  const video = $('examVideo');
  const wrap = $('examPreviewWrap');
  if (!video || !wrap) return null;
  const cw = Math.max(1, wrap.clientWidth);
  const ch = Math.max(1, wrap.clientHeight);
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const layout =
    vw && vh
      ? getObjectContainLayout(cw, ch, vw, vh)
      : getObjectContainLayout(cw, ch, cw, ch);
  return { layout, cw, ch, vw, vh };
}

function setFootMarkersLayoutMode(markersWrap, legacyFixed) {
  if (!markersWrap) return;
  markersWrap.classList.toggle('foot-markers-legacy-fixed', !!legacyFixed);
  for (const el of markersWrap.querySelectorAll('[data-role="marker-screen-left"], [data-role="marker-screen-right"]')) {
    el.style.left = '';
    el.style.top = '';
    el.style.setProperty('--marker-shift-x', '0px');
    el.classList.remove(...FOOT_MARKER_OUTSIDE_CLASSES);
  }
}

function footMarkerElHasContent(el) {
  return !!(el?.querySelector('.foot-marker-symbol') || el?.textContent?.trim());
}

function shiftFootMarkerElX(el, dxPx) {
  if (!el || !dxPx) return;
  const cur = parseFloat(el.style.getPropertyValue('--marker-shift-x')) || 0;
  el.style.setProperty('--marker-shift-x', `${cur + dxPx}px`);
}

function clampFootMarkerElToContainer(el, wrapRect, padPx = 6) {
  if (!el || !footMarkerElHasContent(el)) return;
  const box = el.getBoundingClientRect();
  let dx = 0;
  if (box.left < wrapRect.left + padPx) {
    dx += wrapRect.left + padPx - box.left;
  }
  if (box.right > wrapRect.right - padPx) {
    dx -= box.right - (wrapRect.right - padPx);
  }
  shiftFootMarkerElX(el, dx);
}

function separateFootMarkerPair(elA, elB, minGapPx = 8) {
  if (!footMarkerElHasContent(elA) || !footMarkerElHasContent(elB)) return;
  const ra = elA.getBoundingClientRect();
  const rb = elB.getBoundingClientRect();
  const overlap = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
  if (overlap >= -minGapPx) return;
  const half = (-overlap + minGapPx) / 2;
  const ca = (ra.left + ra.right) / 2;
  const cb = (rb.left + rb.right) / 2;
  if (ca <= cb) {
    shiftFootMarkerElX(elA, -half);
    shiftFootMarkerElX(elB, half);
  } else {
    shiftFootMarkerElX(elA, half);
    shiftFootMarkerElX(elB, -half);
  }
}

function clampFootMarkersInWrap(markersWrap) {
  if (!markersWrap || markersWrap.classList.contains('foot-markers-legacy-fixed')) return;
  const leftEl = markersWrap.querySelector('[data-role="marker-screen-left"]');
  const rightEl = markersWrap.querySelector('[data-role="marker-screen-right"]');
  for (const el of [leftEl, rightEl]) {
    el?.style.setProperty('--marker-shift-x', '0px');
  }
  const wrapRect = markersWrap.getBoundingClientRect();
  const visible = [leftEl, rightEl].filter((el) => footMarkerElHasContent(el));
  for (const el of visible) {
    clampFootMarkerElToContainer(el, wrapRect);
  }
  if (visible.length === 2) {
    separateFootMarkerPair(visible[0], visible[1]);
    for (const el of visible) {
      clampFootMarkerElToContainer(el, wrapRect);
    }
  }
}

function positionFootMarkerEl(
  el,
  foot,
  normX,
  normY,
  layout,
  containerW,
  containerH,
  mirrorX,
  soles = null
) {
  if (!el || !layout) return;
  el.style.setProperty('--marker-shift-x', '0px');
  const { leftPct, topPct } = normLandmarkToContainPercent(
    normX,
    normY,
    layout,
    containerW,
    containerH,
    { mirrorX }
  );
  el.style.left = `${leftPct}%`;
  el.style.top = `${topPct}%`;
  el.classList.remove(...FOOT_MARKER_OUTSIDE_CLASSES);
  el.classList.add(
    footMarkerOutsideClassForFoot(foot, { mirrorX, soles: soles ?? { [foot]: { x: normX } } })
  );
}

function resolveAnklePointForFoot({
  foot,
  timeSec,
  ankleTrajectory,
  frameBuffer,
  rotationDeg,
  videoW,
  videoH,
}) {
  if (ankleTrajectory?.length) {
    return anklePointAtTime(ankleTrajectory, timeSec, foot);
  }
  if (frameBuffer?.length) {
    return nearestAnklePointInFrames(frameBuffer, timeSec, foot, {
      rotationDeg,
      videoW,
      videoH,
    });
  }
  return null;
}

function applyFootMarkerPositions(
  markersWrap,
  overlayState,
  mirrorX,
  metrics,
  {
    ankleTrajectory = null,
    frameBuffer = null,
    timeSec = 0,
    followAnkles = true,
    legacyFixed = false,
    rotationDeg = 0,
  } = {}
) {
  if (!markersWrap) return;
  const useFollow = followAnkles && !legacyFixed && metrics?.layout;
  setFootMarkersLayoutMode(markersWrap, !useFollow);
  if (!useFollow) return;

  const { layout, cw, ch, vw, vh } = metrics;
  const soles = {};
  for (const foot of ['left', 'right']) {
    const pt = resolveAnklePointForFoot({
      foot,
      timeSec,
      ankleTrajectory,
      frameBuffer,
      rotationDeg,
      videoW: vw,
      videoH: vh,
    });
    if (pt) soles[foot] = pt;
  }
  for (const foot of ['left', 'right']) {
    const el = footMarkerElInContainer(markersWrap, foot, mirrorX);
    if (!el) continue;
    const m = overlayState.markers[foot];
    if (!m || m.kind === 'empty') {
      continue;
    }
    const pt = soles[foot];
    if (!pt) continue;
    positionFootMarkerEl(el, foot, pt.x, pt.y, layout, cw, ch, mirrorX, soles);
  }
  clampFootMarkersInWrap(markersWrap);
}

function syncExamCanvasSize(canvas) {
  const wrap = canvas.parentElement;
  if (!wrap) return { cw: 0, ch: 0 };
  const cw = Math.max(1, wrap.clientWidth);
  const ch = Math.max(1, wrap.clientHeight);
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  return { cw, ch };
}

function examPreviewMirrorX() {
  return state.cameraFacing === 'user';
}

function lmPointOnExamCanvas(lm, layout, mirrorX = false) {
  const nx = mirrorX ? 1 - lm.x : lm.x;
  return {
    x: layout.dx + nx * layout.dw,
    y: layout.dy + lm.y * layout.dh,
  };
}

function drawExamPoseOverlay(ctx, landmarks, layout) {
  const mirrorX = examPreviewMirrorX();
  const vis = (p) => p?.visibility ?? p?.presence ?? 0;
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  if (!landmarks?.length) return;

  ctx.lineWidth = Math.max(2, layout.scale * 2);
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
  ctx.beginPath();
  for (const [a, b] of POSE_CONNECTIONS) {
    const pa = landmarks[a];
    const pb = landmarks[b];
    if (!pa || !pb || vis(pa) < 0.35 || vis(pb) < 0.35) continue;
    const p1 = lmPointOnExamCanvas(pa, layout, mirrorX);
    const p2 = lmPointOnExamCanvas(pb, layout, mirrorX);
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
  }
  ctx.stroke();

  const r = Math.max(5, layout.scale * 6);
  const markers = [
    { idx: 28, color: '#ffc04d', label: '右腳' },
    { idx: 16, color: '#a78bfa', label: '右手' },
    { idx: 15, color: '#f472b6', label: '左手' },
  ];
  const fontSize = Math.max(11, Math.round(layout.scale * 14));
  ctx.font = `700 ${fontSize}px "Noto Sans TC", sans-serif`;
  for (const m of markers) {
    const p = landmarks[m.idx];
    if (!p || vis(p) < 0.35) continue;
    const { x, y } = lmPointOnExamCanvas(p, layout, mirrorX);
    ctx.fillStyle = m.color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#0f1419';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#f0f4f8';
    ctx.fillText(m.label, x + r + 3, y + fontSize * 0.35);
  }
}

function detectPoseOnVideoFrameForPreview(video) {
  const imageLm = state.poseLandmarkerImage;
  if (!imageLm) return null;
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  if (!examOffscreenCanvas) examOffscreenCanvas = document.createElement('canvas');
  const oc = examOffscreenCanvas;
  oc.width = vw;
  oc.height = vh;
  const octx = oc.getContext('2d');
  octx.drawImage(video, 0, 0, vw, vh);
  const res = imageLm.detect(oc);
  return res?.landmarks?.[0] || null;
}

function stopExamPreviewLoop() {
  if (examPreviewRaf) cancelAnimationFrame(examPreviewRaf);
  examPreviewRaf = null;
}

function startExamPreviewLoop() {
  stopExamPreviewLoop();
  const video = $('examVideo');
  const canvas = $('examCanvas');
  if (!video || !canvas) return;
  const ctx = canvas.getContext('2d');

  const loop = () => {
    if (!state.stream) {
      examPreviewRaf = null;
      return;
    }
    updateLiveExamSubtitleFromClock();
    const { cw, ch } = syncExamCanvasSize(canvas);
    const layout = getExamContainLayout(video, cw, ch);
    let landmarks = null;

    if (video.readyState >= 2 && state.poseLandmarker) {
      if (examCounting && state.examRunning) {
        try {
          const res = runDetectForVideo(state.poseLandmarker, video, {
            hintMs: performance.now(),
          });
          landmarks = res?.landmarks?.[0] || null;
          if (landmarks) {
            const t = Math.max(0, video.currentTime - examStartMedia);
            if (t <= state.durationSec) {
              state.landmarkBuffer.push({
                t,
                landmarks,
              });
              if (state.landmarkBuffer.length % 3 === 0) {
                const filtered = state.landmarkBuffer.filter(
                  (f) => f.t <= state.durationSec
                );
                const hudResult = runAnalysisOnBuffer(filtered);
                if (
                  examSession &&
                  hudResult.rightSuccessCount > examSession.lastHudRightCount
                ) {
                  examSession.lastHudRightCount = hudResult.rightSuccessCount;
                  announceLiveRightCount(hudResult.rightSuccessCount);
                }
                updateExamHud(hudResult);
                refreshExamLiveSubtitleEntries(
                  Math.min(state.durationSec, countingElapsedFromBuffer(state.landmarkBuffer))
                );
                updateLiveExamSubtitleFromClock();
              }
            }
          }
        } catch (e) {
          const camStatus = $('cameraStatus');
          camStatus.textContent = friendlyAnalyzeError(e).replace(
            /^分析失敗：/,
            '測驗中斷：'
          );
          camStatus.classList.add('error');
          if (examPhase === EXAM_PHASE.COUNTING) {
            endCountingPhase('early');
          } else {
            cancelExamSession(friendlyAnalyzeError(e).replace(/^分析失敗：/, '測驗中斷：'));
          }
          examPreviewRaf = null;
          return;
        }
      } else {
        const now = performance.now();
        if (
          state.poseLandmarkerImage &&
          now - lastExamPreviewDetect >= EXAM_PREVIEW_DETECT_MS
        ) {
          lastExamPreviewDetect = now;
          landmarks = detectPoseOnVideoFrameForPreview(video);
        } else {
          landmarks = lastExamOverlayLandmarks;
        }
        if (examPhase === EXAM_PHASE.POSITIONING && landmarks) {
          handlePositioningFrame(landmarks, now);
        }
      }
    }

    if (landmarks) {
      lastExamOverlayLandmarks = landmarks;
      drawExamPoseOverlay(ctx, landmarks, layout);
      if (examPhase === EXAM_PHASE.COUNTING && state.examRunning) {
        positionLiveExamFootMarkers(landmarks);
      }
    } else {
      lastExamOverlayLandmarks = null;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }

    examPreviewRaf = requestAnimationFrame(loop);
  };
  examPreviewRaf = requestAnimationFrame(loop);
}

function loadCameraFacing() {
  try {
    const raw = localStorage.getItem(STORAGE_CAMERA_FACING);
    state.cameraFacing = raw === 'user' ? 'user' : 'environment';
  } catch {
    state.cameraFacing = 'environment';
  }
}

function saveCameraFacing() {
  localStorage.setItem(STORAGE_CAMERA_FACING, state.cameraFacing);
}

function applyExamPreviewMirror() {
  $('examPreviewWrap')?.classList.toggle('mirror-preview', examPreviewMirrorX());
  const showHint = examPreviewMirrorX();
  $('cameraMirrorHint')?.classList.toggle('hidden', !showHint);
  $('examCameraMirrorHint')?.classList.toggle('hidden', !showHint);
}

function syncCameraFacingChips() {
  document.querySelectorAll('.facing-chip').forEach((chip) => {
    chip.classList.toggle('selected', chip.dataset.facing === state.cameraFacing);
  });
  applyExamPreviewMirror();
}

function getExamVideoConstraints() {
  return {
    video: { facingMode: { ideal: state.cameraFacing }, width: { ideal: 1280 } },
    audio: false,
  };
}

function pickExamRecorderMimeType() {
  const candidates = ['video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
  if (typeof MediaRecorder === 'undefined') return '';
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

function extensionForRecordingMime(mime) {
  if ((mime || '').includes('mp4')) return 'mp4';
  return 'webm';
}

function formatExamRecordingFilename(durationSec, rightCount, mime) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}${pad(d.getMinutes())}`;
  const ext = extensionForRecordingMime(mime);
  return `jumprope-${date}-${time}-${durationSec}s-right${rightCount}.${ext}`;
}

function openRecordingDb() {
  if (!('indexedDB' in globalThis)) return Promise.resolve(null);
  if (!recordingDbPromise) {
    recordingDbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(RECORDING_DB_NAME, 1);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
        req.onupgradeneeded = (ev) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains(RECORDING_STORE_NAME)) {
            const store = db.createObjectStore(RECORDING_STORE_NAME, { keyPath: 'id' });
            store.createIndex('createdAt', 'createdAt', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
      } catch {
        resolve(null);
      }
    });
  }
  return recordingDbPromise;
}

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function idbTxComplete(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

async function initRecordingStorage() {
  const db = await openRecordingDb();
  if (!db) {
    recordingStorage.mode = 'unavailable';
    return false;
  }
  recordingStorage.mode = 'idb';
  return true;
}

async function listRecordingsFromIdb() {
  const db = await openRecordingDb();
  if (!db) return [];
  const tx = db.transaction(RECORDING_STORE_NAME, 'readonly');
  const raw = await idbRequest(tx.objectStore(RECORDING_STORE_NAME).getAll());
  return raw
    .map(({ id, createdAt, durationSec, rightCount, leftCount, filename, mime, timeline, cameraFacing }) => ({
      id,
      createdAt,
      durationSec,
      rightCount,
      leftCount,
      filename,
      mime,
      hasTimeline: recordingHasSavedTimeline(timeline),
      cameraFacing:
        cameraFacing === 'user' || cameraFacing === 'environment'
          ? cameraFacing
          : 'environment',
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

async function pruneRecordingsInIdb(db) {
  const tx = db.transaction(RECORDING_STORE_NAME, 'readwrite');
  const store = tx.objectStore(RECORDING_STORE_NAME);
  const all = await idbRequest(store.getAll());
  if (all.length <= MAX_SAVED_RECORDINGS) {
    await idbTxComplete(tx);
    return;
  }
  all.sort((a, b) => a.createdAt - b.createdAt);
  const excess = all.length - MAX_SAVED_RECORDINGS;
  for (let i = 0; i < excess; i++) {
    store.delete(all[i].id);
  }
  await idbTxComplete(tx);
}

async function saveExamRecordingToIdb(blob, result, ankleTrajectory) {
  if (recordingStorage.mode !== 'idb' || !blob?.size) return null;
  const mime = state.examRecordingMime || blob.type || 'video/webm';
  const entry = {
    id: Date.now(),
    createdAt: Date.now(),
    durationSec: state.durationSec,
    rightCount: result.rightSuccessCount,
    leftCount: result.leftReferenceCount,
    cameraFacing: state.cameraFacing,
    timeline: slimTimelineEvents(result.events),
    ankleTrajectory: Array.isArray(ankleTrajectory) ? ankleTrajectory : [],
    subtitles: buildRecordingSubtitleTimeline({
      durationSec: state.durationSec,
      events: result.events,
      rightCount: result.rightSuccessCount,
      elapsedSec: state.examCountingStopSec ?? state.durationSec,
    }),
    mime,
    filename: formatExamRecordingFilename(
      state.durationSec,
      result.rightSuccessCount,
      mime
    ),
    blob,
  };
  const db = await openRecordingDb();
  if (!db) {
    recordingStorage.mode = 'unavailable';
    return null;
  }
  try {
    const tx = db.transaction(RECORDING_STORE_NAME, 'readwrite');
    tx.objectStore(RECORDING_STORE_NAME).put(entry);
    await idbTxComplete(tx);
    await pruneRecordingsInIdb(db);
    return entry.id;
  } catch {
    recordingStorage.mode = 'unavailable';
    return null;
  }
}

async function updateExamRecordingAnalysisInIdb(
  id,
  result,
  ankleTrajectory,
  elapsedSec,
  durationSec = state.durationSec
) {
  if (recordingStorage.mode !== 'idb' || id == null) return false;
  const row = await getRecordingRowFromIdb(id);
  if (!row) return false;
  const windowDuration = durationSec ?? row.durationSec ?? state.durationSec;
  row.rightCount = result.rightSuccessCount;
  row.leftCount = result.leftReferenceCount;
  row.timeline = slimTimelineEvents(result.events);
  row.ankleTrajectory = Array.isArray(ankleTrajectory) ? ankleTrajectory : [];
  row.subtitles = buildRecordingSubtitleTimeline({
    durationSec: windowDuration,
    events: result.events,
    rightCount: result.rightSuccessCount,
    elapsedSec: elapsedSec ?? row.durationSec ?? state.examCountingStopSec ?? state.durationSec,
    includeResultSubtitle: true,
  });
  row.filename = formatExamRecordingFilename(
    windowDuration,
    result.rightSuccessCount,
    row.mime || state.examRecordingMime
  );
  const db = await openRecordingDb();
  if (!db) return false;
  try {
    const tx = db.transaction(RECORDING_STORE_NAME, 'readwrite');
    tx.objectStore(RECORDING_STORE_NAME).put(row);
    await idbTxComplete(tx);
    return true;
  } catch {
    return false;
  }
}

function examHasRecordingBlob() {
  return !!(state.examRecordingBlob?.size && state.examRecordingUrl);
}

function getExamFrameJudgmentState() {
  const analyzing =
    state.examPostRecordAnalyzing ||
    state.examPostRecordPhase === EXAM_POST_RECORD_PHASE.ANALYZING;
  const failed = state.examPostRecordPhase === EXAM_POST_RECORD_PHASE.FAILED;
  return resolveFrameJudgmentState({
    hasRecording: examHasRecordingBlob(),
    analyzing,
    failed,
    frameRight: state.frameJudgmentRight,
  });
}

function applyExamTripleJudgmentUi() {
  const frameState = getExamFrameJudgmentState();
  const lines = formatTripleJudgmentDisplay({
    instantRight: state.instantJudgmentRight,
    frameState,
    frameRight: state.frameJudgmentRight,
    museState: state.examMuseState,
    museRight: state.examMuseRight,
    context: 'exam',
  });
  const instantEl = $('examInstantJudgment');
  if (instantEl) instantEl.textContent = lines.instantHeadline;
  $('examFrameJudgment') && ($('examFrameJudgment').textContent = lines.frameText);
  $('examMuseJudgment') && ($('examMuseJudgment').textContent = lines.museText);

  const persistRight = resolveTripleJudgmentPersistRight({
    instantRight: state.instantJudgmentRight,
    frameRight: state.frameJudgmentRight,
  });
  const hiddenResult = $('resultRight');
  if (hiddenResult) hiddenResult.textContent = String(persistRight);

  const oneClickBtn = $('btnExamOneClickAnalysis');
  const oneClickHint = $('examOneClickHint');
  const frameBtn = $('btnExamFrameJudgment');
  const frameHint = $('examFrameJudgmentHint');
  const analyzing = frameState === FRAME_JUDGMENT_STATE.ANALYZING;
  const canRun = canRunOneClickExamFrameAnalysis({
    hasRecording: examHasRecordingBlob(),
    frameState,
    analyzing: state.examPostRecordAnalyzing,
  });
  if (oneClickBtn) {
    oneClickBtn.disabled = !canRun || analyzing;
    oneClickBtn.textContent = resolveOneClickExamPrimaryButtonLabel({
      frameState,
      analyzing,
    });
  }
  if (oneClickHint) {
    if (!examHasRecordingBlob()) {
      oneClickHint.textContent =
        '目前無錄影檔，無法一鍵分析。若 MediaRecorder 不支援，仍可看即時判定結果。';
    } else if (analyzing) {
      oneClickHint.textContent = '一鍵分析進行中，請勿離開頁面…';
    } else {
      oneClickHint.textContent =
        '測驗結束且保留錄影後可按；自動慢速 30fps 取樣，只算右腳。';
    }
  }
  if (frameBtn) {
    frameBtn.disabled = !canRun || analyzing;
    frameBtn.textContent =
      frameState === FRAME_JUDGMENT_STATE.DONE ? '重新逐格判定' : '逐格判定（同上方一鍵分析）';
  }
  if (frameHint) {
    if (!examHasRecordingBlob()) {
      frameHint.textContent =
        '與一鍵分析相同流程；無錄影時無法使用。';
    } else if (analyzing) {
      frameHint.textContent = '逐格分析進行中，請勿離開頁面…';
    } else {
      frameHint.textContent =
        '與上方一鍵分析相同。以慢速 30fps 取樣，30 秒影片約需 1 分鐘。';
    }
  }

  const analyzeNotice = $('examFrameAnalyzeNotice');
  const analyzeProgWrap = $('examFrameAnalyzeProgressWrap');
  const analyzeStatus = $('examFrameAnalyzeStatus');
  if (analyzing) {
    analyzeNotice?.classList.remove('hidden');
    analyzeProgWrap?.classList.remove('hidden');
    analyzeStatus?.classList.remove('hidden');
  } else if (frameState !== FRAME_JUDGMENT_STATE.FAILED) {
    analyzeNotice?.classList.add('hidden');
    analyzeProgWrap?.classList.add('hidden');
    analyzeStatus?.classList.add('hidden');
  }
  applyExamJudgmentDiscrepancyRevisionUi();
}

function parseOptionalManualRightInput(inputId) {
  const raw = $(inputId)?.value;
  if (raw === '' || raw == null) return null;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

function applyJudgmentDiscrepancyRevisionUi({
  context,
  instantRight,
  frameRight,
  museRight,
  museState,
  noticeId,
  revisionBtnId,
  revisionHintId,
  canRevision,
}) {
  const assessment = assessJudgmentDiscrepancy({
    instantRight,
    frameRight,
    museRight,
    museState,
    context,
  });
  const notice = formatJudgmentDiscrepancyNotice(assessment, { context });
  const noticeEl = $(noticeId);
  if (noticeEl) {
    noticeEl.textContent = notice.text;
    noticeEl.classList.remove(
      'judgment-discrepancy-warn',
      'judgment-discrepancy-ok',
      'judgment-discrepancy-info'
    );
    noticeEl.classList.add(
      notice.level === 'warn'
        ? 'judgment-discrepancy-warn'
        : notice.level === 'ok'
          ? 'judgment-discrepancy-ok'
          : 'judgment-discrepancy-info'
    );
  }
  const revisionBtn = $(revisionBtnId);
  if (revisionBtn) {
    revisionBtn.disabled = !canRevision;
    revisionBtn.classList.toggle(
      'btn-muse-revision-prominent',
      canRevision && assessment.large
    );
  }
  const revisionHint = $(revisionHintId);
  if (revisionHint) {
    revisionHint.textContent = assessment.large
      ? '差距較大：按下後下載修訂用 JSON、說明文字與影片，一併傳至 Muse 請修訂 judge.js 規則。'
      : '三種次數差異大或覺得不準時可按；會打包影片、診斷與三種次數請 Muse 修訂規則（約 5–10 分鐘）。';
  }
}

function applyExamJudgmentDiscrepancyRevisionUi() {
  const frameState = getExamFrameJudgmentState();
  const canRevision =
    examHasRecordingBlob() || (state.events?.length ?? 0) > 0;
  applyJudgmentDiscrepancyRevisionUi({
    context: 'exam',
    instantRight: state.instantJudgmentRight,
    frameRight: state.frameJudgmentRight,
    museRight: state.examMuseRight,
    museState: state.examMuseState,
    noticeId: 'examJudgmentDiscrepancyNotice',
    revisionBtnId: 'btnExamMuseRevision',
    revisionHintId: 'examMuseRevisionHint',
    canRevision,
  });
  const museRevisionBtn = $('btnExamMuseRevision');
  if (museRevisionBtn && frameState === FRAME_JUDGMENT_STATE.ANALYZING) {
    museRevisionBtn.disabled = true;
  }
}

function getVideoFrameJudgmentState() {
  const hasVideo = !!state.videoFile;
  const frameRight = state.videoFrameJudgmentRight;
  return resolveFrameJudgmentState({
    hasRecording: hasVideo,
    analyzing: false,
    failed: false,
    frameRight,
  });
}

function applyVideoTripleJudgmentUi() {
  const frameState = getVideoFrameJudgmentState();
  const lines = formatTripleJudgmentDisplay({
    instantRight: null,
    frameState,
    frameRight: state.videoFrameJudgmentRight,
    museState: state.videoMuseState,
    museRight: state.videoMuseRight,
    context: 'video',
  });
  $('videoInstantJudgment') && ($('videoInstantJudgment').textContent = lines.instantText);
  $('videoFrameJudgment') && ($('videoFrameJudgment').textContent = lines.frameText);
  $('videoMuseJudgment') && ($('videoMuseJudgment').textContent = lines.museText);
  const hiddenResult = $('resultRight');
  if (hiddenResult && state.videoFrameJudgmentRight != null) {
    hiddenResult.textContent = String(state.videoFrameJudgmentRight);
  }
  const oneClickBtn = $('btnVideoOneClickAnalyze');
  const frameBtn = $('btnVideoFrameJudgment');
  const museBtn = $('btnVideoMuseJudgment');
  const analyzeBtn = $('btnAnalyzeVideo');
  const hasVideo = !!state.videoFile;
  const busy = state.videoAnalyzeInFlight;
  if (oneClickBtn) {
    oneClickBtn.disabled = !hasVideo || busy;
    oneClickBtn.textContent = busy
      ? '一鍵分析進行中…'
      : state.videoFrameJudgmentRight != null
        ? '重新一鍵分析：逐格判定右腳'
        : '一鍵分析：開始逐格判定右腳';
  }
  if (analyzeBtn) analyzeBtn.disabled = !hasVideo || busy;
  if (frameBtn) frameBtn.disabled = !hasVideo || busy;
  if (museBtn) museBtn.disabled = !hasVideo || state.videoFrameJudgmentRight == null;
  const museHint = $('videoMuseJudgmentHint');
  if (museHint && state.videoFrameJudgmentRight == null && hasVideo) {
    museHint.textContent =
      '請先完成一鍵分析／逐格判定後，再下載診斷檔傳至 Muse。約 5–10 分鐘回覆。';
  } else if (museHint) {
    museHint.textContent =
      '按下後下載影片與診斷檔，傳到 Muse 對話即可判定，約 5–10 分鐘回覆。';
  }
  applyVideoJudgmentDiscrepancyRevisionUi();
}

function applyVideoJudgmentDiscrepancyRevisionUi() {
  const hasVideo = !!state.videoFile;
  const canRevision = hasVideo && state.videoFrameJudgmentRight != null;
  applyJudgmentDiscrepancyRevisionUi({
    context: 'video',
    instantRight: null,
    frameRight: state.videoFrameJudgmentRight,
    museRight: state.videoMuseRight,
    museState: state.videoMuseState,
    noticeId: 'videoJudgmentDiscrepancyNotice',
    revisionBtnId: 'btnVideoMuseRevision',
    revisionHintId: 'videoMuseRevisionHint',
    canRevision,
  });
}

async function shareOrDownloadVideoBlob(blob, filename, shareText) {
  if (!blob?.size) return false;
  if (typeof navigator.share === 'function') {
    try {
      const type = blob.type || 'video/mp4';
      const file = new File([blob], filename, { type });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: '跳繩測驗影片',
          text: shareText || '請一併附上診斷 JSON 至 Muse 對話',
        });
        return true;
      }
    } catch {
      /* 退回下載 */
    }
  }
  downloadBlob(blob, filename);
  return false;
}

async function runMuseJudgmentPrepare(context) {
  const appMeta = readAppVersionFromRoot();
  const guideId = context === 'exam' ? 'examMuseGuide' : 'videoMuseGuide';
  const isExam = context === 'exam';

  let videoBlob;
  let videoName;
  let instantRight;
  let frameRight;
  let events = state.events;
  let analyzeMeta = state.lastAnalyzeMeta;

  if (isExam) {
    if (!examHasRecordingBlob() && !state.events?.length) {
      alert('尚無錄影或診斷資料，請先完成測驗。');
      return;
    }
    videoBlob = state.examRecordingBlob;
    videoName =
      $('btnDownloadExamRecording')?.dataset?.filename ||
      formatExamRecordingFilename(
        state.durationSec,
        state.instantJudgmentRight,
        state.examRecordingMime
      );
    instantRight = state.instantJudgmentRight;
    frameRight = state.frameJudgmentRight;
    analyzeMeta = null;
  } else {
    if (!state.videoFile) {
      alert('請先選擇影片並完成分析。');
      return;
    }
    if (state.videoFrameJudgmentRight == null) {
      alert('請先完成逐格分析，再準備 Muse 判定檔案。');
      return;
    }
    videoBlob = state.videoFile;
    videoName = state.videoFile.name || 'jumprope-upload.mp4';
    instantRight = null;
    frameRight = state.videoFrameJudgmentRight;
  }

  const payload = buildMuseDiagnosticPayload({
    appVersion: appMeta.version,
    appVersionLabel: appMeta.label,
    durationSec: state.durationSec,
    sensitivity: state.sensitivity,
    instantRight,
    frameRight,
    events,
    analyzeMeta,
    source: isExam ? 'exam' : 'video',
  });
  const jsonName = `jumprope-muse-diagnostic-${Date.now()}.json`;
  downloadBlob(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
    jsonName
  );

  if (videoBlob?.size) {
    await shareOrDownloadVideoBlob(videoBlob, videoName);
  }

  if (isExam) {
    state.examMuseState = MUSE_JUDGMENT_STATE.PREPARED;
    applyExamTripleJudgmentUi();
  } else {
    state.videoMuseState = MUSE_JUDGMENT_STATE.PREPARED;
    applyVideoTripleJudgmentUi();
  }
  $(guideId)?.classList.remove('hidden');
}

async function runMuseRevisionPrepare(context) {
  const appMeta = readAppVersionFromRoot();
  const guideId = context === 'exam' ? 'examMuseRevisionGuide' : 'videoMuseRevisionGuide';
  const isExam = context === 'exam';

  let videoBlob;
  let videoName;
  let instantRight;
  let frameRight;
  let museRight;
  let museState;
  let manualRight;
  let events = state.events;
  let analyzeMeta = state.lastAnalyzeMeta;

  if (isExam) {
    if (!examHasRecordingBlob() && !state.events?.length) {
      alert('尚無錄影或診斷資料，請先完成測驗。');
      return;
    }
    videoBlob = state.examRecordingBlob;
    videoName =
      $('btnDownloadExamRecording')?.dataset?.filename ||
      formatExamRecordingFilename(
        state.durationSec,
        state.instantJudgmentRight,
        state.examRecordingMime
      );
    instantRight = state.instantJudgmentRight;
    frameRight = state.frameJudgmentRight;
    museRight = state.examMuseRight;
    museState = state.examMuseState;
    manualRight = parseOptionalManualRightInput('examRevisionManualRight');
    analyzeMeta = null;
  } else {
    if (!state.videoFile) {
      alert('請先選擇影片並完成分析。');
      return;
    }
    if (state.videoFrameJudgmentRight == null) {
      alert('請先完成逐格分析，再準備 Muse 修訂檔案。');
      return;
    }
    videoBlob = state.videoFile;
    videoName = state.videoFile.name || 'jumprope-upload.mp4';
    instantRight = null;
    frameRight = state.videoFrameJudgmentRight;
    museRight = state.videoMuseRight;
    museState = state.videoMuseState;
    manualRight = parseOptionalManualRightInput('videoRevisionManualRight');
  }

  const payload = buildMuseRevisionPayload({
    appVersion: appMeta.version,
    appVersionLabel: appMeta.label,
    durationSec: state.durationSec,
    sensitivity: state.sensitivity,
    instantRight,
    frameRight,
    museRight,
    museState,
    manualRight,
    events,
    analyzeMeta,
    source: isExam ? 'exam' : 'video',
    context: isExam ? 'exam' : 'video',
  });
  const stamp = Date.now();
  const jsonName = `jumprope-muse-revision-${stamp}.json`;
  const txtName = `jumprope-muse-revision-${stamp}.txt`;
  downloadBlob(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
    jsonName
  );
  const txtBody = [
    payload.request.intent,
    '',
    payload.request.scoresSummary,
    '',
    payload.request.instruction,
    '',
    `診斷 JSON 檔名：${jsonName}`,
  ].join('\n');
  downloadBlob(new Blob([txtBody], { type: 'text/plain;charset=utf-8' }), txtName);

  if (videoBlob?.size) {
    await shareOrDownloadVideoBlob(
      videoBlob,
      videoName,
      '請 Muse 修訂判定規則，並一併附上修訂 JSON 與說明文字'
    );
  }

  $(guideId)?.classList.remove('hidden');
  if (isExam) {
    applyExamJudgmentDiscrepancyRevisionUi();
  } else {
    applyVideoJudgmentDiscrepancyRevisionUi();
  }
}

function scheduleExamRepositioningAfterAnalysis(mode = 'complete') {
  const camStatus = $('cameraStatus');
  if (camStatus) {
    camStatus.textContent =
      mode === 'early'
        ? '測驗已提早結束。可查看下方結果與錄影；若要再測一次請稍候自動重新就定位。'
        : '測驗已結束。預覽保留供確認站位；可查看下方結果與錄影回放。';
    camStatus.classList.add('ok');
  }
  setTimeout(() => {
    if (
      state.stream &&
      state.modelReady &&
      !state.examRunning &&
      !state.examPostRecordAnalyzing
    ) {
      beginPositioningPhase();
    }
  }, 1500);
  requestAnimationFrame(() => {
    $('examResultCard')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
}

async function getRecordingBlobFromIdb(id) {
  const row = await getRecordingRowFromIdb(id);
  return row?.blob || null;
}

async function getRecordingRowFromIdb(id) {
  const db = await openRecordingDb();
  if (!db) return null;
  try {
    const tx = db.transaction(RECORDING_STORE_NAME, 'readonly');
    return (await idbRequest(tx.objectStore(RECORDING_STORE_NAME).get(id))) || null;
  } catch {
    return null;
  }
}

async function clearAllSavedRecordingsInIdb() {
  const db = await openRecordingDb();
  if (!db) return false;
  try {
    const tx = db.transaction(RECORDING_STORE_NAME, 'readwrite');
    tx.objectStore(RECORDING_STORE_NAME).clear();
    await idbTxComplete(tx);
    return true;
  } catch {
    return false;
  }
}

async function deleteRecordingFromIdb(id) {
  const db = await openRecordingDb();
  if (!db) return false;
  try {
    const tx = db.transaction(RECORDING_STORE_NAME, 'readwrite');
    tx.objectStore(RECORDING_STORE_NAME).delete(id);
    await idbTxComplete(tx);
    return true;
  } catch {
    return false;
  }
}

function revokeSavedPreviewForId(id) {
  const prev = recordingStorage.previewUrls.get(id);
  if (prev) {
    try {
      URL.revokeObjectURL(prev);
    } catch {
    }
    recordingStorage.previewUrls.delete(id);
  }
  const idStr = String(id);
  document.querySelectorAll('.saved-recordings-card [data-role="preview"]').forEach((v) => {
    if (v.dataset.savedRecordingId !== idStr) return;
    detachReplayTimelineSync(v);
    v.pause();
    v.removeAttribute('src');
    v.load();
    delete v.dataset.savedRecordingId;
    v.closest('[data-role="preview-wrap"]')?.classList.add('hidden');
  });
}

function revokeSavedPreviewUrls() {
  for (const url of recordingStorage.previewUrls.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {
    }
  }
  recordingStorage.previewUrls.clear();
  document.querySelectorAll('.saved-recordings-card [data-role="preview"]').forEach((v) => {
    detachReplayTimelineSync(v);
    v.removeAttribute('src');
    v.load();
  });
  document.querySelectorAll('.saved-recordings-card [data-role="preview-wrap"]').forEach((w) => {
    w.classList.add('hidden');
  });
}

function syncSavedRecordingsIdbNotice() {
  const show =
    recordingStorage.mode === 'unavailable' ? RECORDING_IDB_UNAVAILABLE_MSG : '';
  document.querySelectorAll('.saved-recordings-card [data-role="idb-notice"]').forEach((el) => {
    if (show) {
      el.textContent = show;
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  });
}

function getSavedRecordingAnalysisUi(id) {
  return savedRecordingAnalysisById.get(id) || null;
}

function setSavedRecordingAnalysisUi(id, patch) {
  const prev = savedRecordingAnalysisById.get(id) || {
    analyzing: false,
    failed: false,
    frameRight: null,
    instantRight: null,
    events: [],
    statusLine: '',
    progressPct: 0,
    museHint: '',
  };
  const next = { ...prev, ...patch };
  savedRecordingAnalysisById.set(id, next);
  patchSavedRecordingItemDom(id);
  return next;
}

function patchSavedRecordingItemDom(id) {
  const ui = savedRecordingAnalysisById.get(id);
  document.querySelectorAll(`.saved-recording-item[data-id="${id}"]`).forEach((item) => {
    const statusEl = item.querySelector('[data-role="analyze-status"]');
    const analyzeBtn = item.querySelector('.btn-saved-analyze');
    const line = ui
      ? formatSavedRecordingAnalyzeStatusLine(ui)
      : '';
    if (statusEl) {
      if (line) {
        statusEl.textContent = line;
        statusEl.classList.remove('hidden');
      } else {
        statusEl.textContent = '';
        statusEl.classList.add('hidden');
      }
    }
    if (analyzeBtn) {
      if (ui?.analyzing) {
        analyzeBtn.disabled = true;
        analyzeBtn.textContent = '逐格分析中…';
      } else {
        analyzeBtn.disabled = false;
        analyzeBtn.textContent =
          ui?.frameRight != null && Number.isFinite(ui.frameRight)
            ? '重新逐格分析'
            : '一鍵逐格分析';
      }
    }
    let museHintEl = item.querySelector('[data-role="muse-hint"]');
    if (ui?.museHint) {
      if (!museHintEl) {
        museHintEl = document.createElement('p');
        museHintEl.className = 'saved-recording-muse-hint muted';
        museHintEl.dataset.role = 'muse-hint';
        const actions = item.querySelector('.saved-recording-actions');
        actions?.parentElement?.insertBefore(museHintEl, actions);
      }
      museHintEl.textContent = ui.museHint;
    } else if (museHintEl) {
      museHintEl.remove();
    }
  });
}

async function ensureSavedRecordingVideoSrc(id, cardEl, blob) {
  const wrap = cardEl?.querySelector('[data-role="preview-wrap"]');
  const video = cardEl?.querySelector('[data-role="preview"]');
  if (!wrap || !video || !blob?.size) return null;
  const curId = video.dataset.savedRecordingId;
  if (curId !== String(id) || !video.src) {
    revokeSavedPreviewForId(id);
    const url = URL.createObjectURL(blob);
    recordingStorage.previewUrls.set(id, url);
    detachReplayTimelineSync(video);
    video.dataset.savedRecordingId = String(id);
    video.src = url;
    video.load();
  }
  wrap.classList.remove('hidden');
  return video;
}

async function resolveSavedRecordingMuseContext(id) {
  const meta = recordingStorage.savedList.find((m) => m.id === id);
  const row = await getRecordingRowFromIdb(id);
  if (!meta || !row?.blob?.size) return null;
  const analysis = savedRecordingAnalysisById.get(id);
  const instantRight =
    analysis?.instantRight != null ? analysis.instantRight : meta.rightCount;
  const frameRight = analysis?.frameRight ?? null;
  const events =
    analysis?.events?.length ? analysis.events : row.timeline || [];
  return {
    meta,
    row,
    videoBlob: row.blob,
    videoName: row.filename || meta.filename || `jumprope-recording-${id}.webm`,
    durationSec: meta.durationSec ?? row.durationSec ?? state.durationSec,
    instantRight,
    frameRight,
    events,
    cameraFacing: row.cameraFacing || meta.cameraFacing || 'environment',
  };
}

async function runSavedRecordingMuseJudgment(id) {
  const ctx = await resolveSavedRecordingMuseContext(id);
  if (!ctx) {
    alert('找不到保留錄影資料。');
    return;
  }
  const appMeta = readAppVersionFromRoot();
  const payload = buildMuseDiagnosticPayload({
    appVersion: appMeta.version,
    appVersionLabel: appMeta.label,
    durationSec: ctx.durationSec,
    sensitivity: state.sensitivity,
    instantRight: ctx.instantRight,
    frameRight: ctx.frameRight,
    events: ctx.events,
    source: 'exam',
  });
  const jsonName = `jumprope-muse-diagnostic-${Date.now()}.json`;
  downloadBlob(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
    jsonName
  );
  await shareOrDownloadVideoBlob(ctx.videoBlob, ctx.videoName);
  setSavedRecordingAnalysisUi(id, {
    museHint: `${SAVED_RECORDING_MUSE_STATIC_NOTICE} 已下載診斷 JSON 與影片，請一併傳至 Muse 請求判定右腳次數。`,
  });
}

async function runSavedRecordingMuseRevision(id) {
  const ctx = await resolveSavedRecordingMuseContext(id);
  if (!ctx) {
    alert('找不到保留錄影資料。');
    return;
  }
  if (ctx.frameRight == null) {
    alert('請先在本卡片按「一鍵逐格分析」，再準備 Muse 修訂檔案。');
    return;
  }
  const appMeta = readAppVersionFromRoot();
  const payload = buildMuseRevisionPayload({
    appVersion: appMeta.version,
    appVersionLabel: appMeta.label,
    durationSec: ctx.durationSec,
    sensitivity: state.sensitivity,
    instantRight: ctx.instantRight,
    frameRight: ctx.frameRight,
    museRight: null,
    museState: MUSE_JUDGMENT_STATE.PENDING,
    manualRight: null,
    events: ctx.events,
    source: 'exam',
    context: 'exam',
  });
  const stamp = Date.now();
  const jsonName = `jumprope-muse-revision-${stamp}.json`;
  const txtName = `jumprope-muse-revision-${stamp}.txt`;
  downloadBlob(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
    jsonName
  );
  const txtBody = [
    payload.request.intent,
    '',
    payload.request.scoresSummary,
    '',
    payload.request.instruction,
    '',
    `診斷 JSON 檔名：${jsonName}`,
  ].join('\n');
  downloadBlob(new Blob([txtBody], { type: 'text/plain;charset=utf-8' }), txtName);
  await shareOrDownloadVideoBlob(
    ctx.videoBlob,
    ctx.videoName,
    '請 Muse 修訂判定規則，並一併附上修訂 JSON 與說明文字'
  );
  setSavedRecordingAnalysisUi(id, {
    museHint: `${SAVED_RECORDING_MUSE_STATIC_NOTICE} 已下載修訂 JSON、說明文字與影片，請傳至 Muse 請求修訂規則（僅右腳）。`,
  });
}

async function runOfficialFrameAnalysisOnVideoElement(video, {
  windowSec,
  durationSec,
  cameraFacing,
  onStatusLine,
  onProgressPct,
  overlayUpdater,
}) {
  if (!video) throw new Error('影片預覽未就緒');
  video.pause();
  const statusSink = onStatusLine
    ? {
        set textContent(msg) {
          onStatusLine(msg);
        },
      }
    : null;
  await prepareAnalyzeVideoPreview(video, statusSink);
  if (onStatusLine) onStatusLine('逐格分析中…準備取樣');

  const startAt = 0;
  const endAt = Math.min(video.duration || windowSec, windowSec);
  const rotation = 0;

  overlayUpdater?.reset();
  const sampleHooks = overlayUpdater
    ? {
        afterFrame: ({ buffer, mediaTime, sampleCount }) => {
          overlayUpdater.tick(buffer, mediaTime, sampleCount);
        },
      }
    : undefined;

  const onProgress = (n, total, success, methodLabel, extra) => {
    const pct = Math.min(100, Math.round((n / Math.max(1, total)) * 100));
    onProgressPct?.(pct, { n, total, success, methodLabel, extra });
    const line = `逐格分析中…${pct}% · ${formatVideoSampleProgressStatus({
      methodLabel,
      sampleCount: n,
      targetFrames: total,
      successCount: success,
      pct,
      etaSec: extra?.etaSec,
    })}`;
    onStatusLine?.(line);
  };

  const sampled = await sampleVideoForAnalysis(video, state.poseLandmarker, {
    startAt,
    endAt,
    rotation,
    onProgress,
    sampleHooks,
    onFallbackStatus: (msg) => onStatusLine?.(msg),
  });

  const official = runAnalysisOnBuffer(sampled.buffer, {
    testStartTime: 0,
    windowEndSec: windowSec,
  });
  const ankleTrajectory = buildAnkleTrajectoryFromFrames(sampled.buffer, {
    rotationDeg: rotation,
    videoW: video.videoWidth,
    videoH: video.videoHeight,
  });
  overlayUpdater?.applyFinal(official.events);

  return {
    official,
    ankleTrajectory,
    cameraFacing,
    windowSec,
    durationSec,
  };
}

async function runSavedRecordingFrameAnalysis(id, cardEl) {
  const meta = recordingStorage.savedList.find((m) => m.id === id);
  if (!meta) return;
  const existing = savedRecordingAnalysisById.get(id);
  if (existing?.analyzing) return;

  const row = await getRecordingRowFromIdb(id);
  const blob = row?.blob;
  if (!blob?.size) {
    alert('找不到錄影檔案。');
    return;
  }

  const instantRight = existing?.instantRight ?? meta.rightCount;
  setSavedRecordingAnalysisUi(id, {
    analyzing: true,
    failed: false,
    instantRight,
    frameRight: existing?.frameRight ?? null,
    events: existing?.events || [],
    statusLine: '逐格分析中…準備模型',
    progressPct: 0,
    museHint: '',
  });

  try {
    if (!state.modelReady) await loadPoseModel();
    if (!state.poseLandmarker) throw new Error('姿勢模型未就緒');

    const video = await ensureSavedRecordingVideoSrc(id, cardEl, blob);
    if (!video) throw new Error('無法載入預覽');

    const windowSec = meta.durationSec ?? row.durationSec ?? state.durationSec;
    const cameraFacing =
      row.cameraFacing || meta.cameraFacing || state.cameraFacing || 'environment';

    const overlayUpdater = createAnalyzeIncrementalOverlayUpdater(video, {
      startAt: 0,
      limitToTestWindow: true,
      durationSec: windowSec,
      rotationDeg: 0,
      cameraFacing,
    });

    const { official, ankleTrajectory } = await runOfficialFrameAnalysisOnVideoElement(
      video,
      {
        windowSec,
        durationSec: windowSec,
        cameraFacing,
        overlayUpdater,
        onStatusLine: (line) => {
          setSavedRecordingAnalysisUi(id, { statusLine: line });
        },
        onProgressPct: (pct) => {
          setSavedRecordingAnalysisUi(id, { progressPct: pct });
        },
      }
    );

    await updateExamRecordingAnalysisInIdb(
      id,
      official,
      ankleTrajectory,
      windowSec,
      windowSec
    );

    setSavedRecordingAnalysisUi(id, {
      analyzing: false,
      failed: false,
      frameRight: official.rightSuccessCount,
      events: official.events,
      statusLine: `逐格判定：右腳 ${official.rightSuccessCount} 下`,
      progressPct: 100,
    });

    const freshMeta = recordingStorage.savedList.find((m) => m.id === id);
    if (freshMeta) {
      freshMeta.rightCount = official.rightSuccessCount;
    }

    attachReplayTimelineSync(video, {
      timeline: slimTimelineEvents(official.events),
      subtitles: buildRecordingSubtitleTimeline({
        durationSec: windowSec,
        events: official.events,
        rightCount: official.rightSuccessCount,
        elapsedSec: windowSec,
        includeResultSubtitle: true,
      }),
      cameraFacing,
      hasTimeline: true,
      hasSubtitles: true,
      ankleTrajectory,
      hasAnkleTrajectory: recordingHasSavedAnkleTrajectory(ankleTrajectory),
    });

    await refreshSavedRecordingsUi();
    patchSavedRecordingItemDom(id);
  } catch (e) {
    const msg = (e?.message || String(e)).split('\n')[0];
    setSavedRecordingAnalysisUi(id, {
      analyzing: false,
      failed: true,
      statusLine: `逐格判定失敗（${msg}）`,
    });
  }
}

async function refreshSavedRecordingsUi() {
  if (recordingStorage.mode === 'idb') {
    recordingStorage.savedList = await listRecordingsFromIdb();
  } else {
    recordingStorage.savedList = [];
  }
  const html = renderSavedRecordingsListHtml(recordingStorage.savedList, (rid) =>
    getSavedRecordingAnalysisUi(rid)
  );
  document.querySelectorAll('.saved-recordings-card [data-role="list"]').forEach((el) => {
    el.innerHTML = html;
  });
  syncSavedRecordingsIdbNotice();
}

async function playSavedRecording(id, cardEl) {
  const meta = recordingStorage.savedList.find((m) => m.id === id);
  if (!meta) return;
  const row = await getRecordingRowFromIdb(id);
  const blob = row?.blob;
  if (!blob) return;
  const prev = recordingStorage.previewUrls.get(id);
  if (prev) {
    URL.revokeObjectURL(prev);
    recordingStorage.previewUrls.delete(id);
  }
  const url = URL.createObjectURL(blob);
  recordingStorage.previewUrls.set(id, url);
  const wrap = cardEl?.querySelector('[data-role="preview-wrap"]');
  const video = cardEl?.querySelector('[data-role="preview"]');
  if (!wrap || !video) return;
  detachReplayTimelineSync(video);
  video.dataset.savedRecordingId = String(id);
  video.src = url;
  wrap.classList.remove('hidden');
  const timeline = Array.isArray(row.timeline) ? row.timeline : null;
  attachReplayTimelineSync(video, {
    timeline,
    subtitles: row.subtitles,
    cameraFacing: row.cameraFacing || meta.cameraFacing || 'environment',
    hasTimeline: recordingHasSavedTimeline(row.timeline),
    hasSubtitles: recordingHasSavedSubtitles(row.subtitles),
    ankleTrajectory: row.ankleTrajectory,
    hasAnkleTrajectory: recordingHasSavedAnkleTrajectory(row.ankleTrajectory),
  });
  video.play().catch(() => {});
}

async function downloadSavedRecording(id) {
  const meta = recordingStorage.savedList.find((m) => m.id === id);
  if (!meta) return;
  const blob = await getRecordingBlobFromIdb(id);
  if (!blob) return;
  downloadBlob(blob, meta.filename || `jumprope-recording-${id}.webm`);
}

async function deleteSavedRecordingWithConfirm(id) {
  const meta = recordingStorage.savedList.find((m) => m.id === id);
  if (!meta) return;
  const detail = formatSavedRecordingLabel(meta);
  if (
    !confirm(
      `確定要刪除這支保留錄影嗎？\n${detail}\n此動作無法復原。`
    )
  ) {
    return;
  }
  revokeSavedPreviewForId(id);
  savedRecordingAnalysisById.delete(id);
  if (recordingStorage.mode === 'idb') {
    await deleteRecordingFromIdb(id);
  }
  await refreshSavedRecordingsUi();
}

async function clearSavedRecordingsWithConfirm() {
  if (
    !confirm(
      '確定要清除本機保留的全部測驗錄影嗎？此動作無法復原（不影響成績紀錄與靈敏度設定）。'
    )
  ) {
    return;
  }
  revokeSavedPreviewUrls();
  savedRecordingAnalysisById.clear();
  if (recordingStorage.mode === 'idb') {
    await clearAllSavedRecordingsInIdb();
  }
  await refreshSavedRecordingsUi();
}

function bindSavedRecordingsUi() {
  document.querySelectorAll('.saved-recordings-card').forEach((card) => {
    const list = card.querySelector('[data-role="list"]');
    const clearBtn = card.querySelector('[data-role="clear"]');
    if (list) {
      list.addEventListener('click', async (e) => {
        const analyzeBtn = e.target.closest('.btn-saved-analyze');
        const playBtn = e.target.closest('.btn-saved-play');
        const dlBtn = e.target.closest('.btn-saved-download');
        const museBtn = e.target.closest('.btn-saved-muse-judgment');
        const museRevBtn = e.target.closest('.btn-saved-muse-revision');
        const delBtn = e.target.closest('.btn-saved-delete');
        if (analyzeBtn?.dataset.id && !analyzeBtn.disabled) {
          await runSavedRecordingFrameAnalysis(Number(analyzeBtn.dataset.id), card);
        } else if (playBtn?.dataset.id) {
          await playSavedRecording(Number(playBtn.dataset.id), card);
        } else if (dlBtn?.dataset.id) {
          await downloadSavedRecording(Number(dlBtn.dataset.id));
        } else if (museBtn?.dataset.id) {
          await runSavedRecordingMuseJudgment(Number(museBtn.dataset.id));
        } else if (museRevBtn?.dataset.id) {
          await runSavedRecordingMuseRevision(Number(museRevBtn.dataset.id));
        } else if (delBtn?.dataset.id) {
          await deleteSavedRecordingWithConfirm(Number(delBtn.dataset.id));
        }
      });
    }
    if (clearBtn) {
      clearBtn.onclick = () => clearSavedRecordingsWithConfirm();
    }
  });
}

function releaseExamRecording() {
  if (state.examRecordingUrl) {
    URL.revokeObjectURL(state.examRecordingUrl);
    state.examRecordingUrl = null;
  }
  state.examRecordingBlob = null;
  state.examRecordingMime = null;
  state.examRecordingTimeline = null;
  state.examRecordingAnkleTrajectory = null;
  state.examRecordingSubtitles = null;
  state.examRecordingCameraFacing = null;
  state.recordingError = null;
  state.examRecordingStopPromise = null;
  state.examCountingStopSec = null;
  state.recorderChunks = [];
  if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
    try {
      state.mediaRecorder.stop();
    } catch {
    }
  }
  state.mediaRecorder = null;
  const replay = $('examReplayVideo');
  if (replay) {
    detachReplayTimelineSync(replay);
    replay.removeAttribute('src');
    replay.load();
  }
}

function startExamRecording() {
  state.recordingError = null;
  state.examRecordingStopPromise = null;
  state.examCountingStopSec = null;
  state.recorderChunks = [];
  if (!state.stream) return;
  if (typeof MediaRecorder === 'undefined') {
    state.recordingError = '此瀏覽器不支援 MediaRecorder 錄影，計數結果不受影響。';
    return;
  }
  const mime = pickExamRecorderMimeType();
  if (!mime) {
    state.recordingError =
      '此瀏覽器不支援 mp4／webm 錄影格式，計數結果不受影響。';
    return;
  }
  try {
    state.examRecordingMime = mime;
    state.mediaRecorder = new MediaRecorder(state.stream, { mimeType: mime });
    state.mediaRecorder.ondataavailable = (e) => {
      if (e.data?.size) state.recorderChunks.push(e.data);
    };
    state.mediaRecorder.onerror = () => {
      state.recordingError = '錄影過程發生錯誤，計數結果不受影響。';
    };
    state.mediaRecorder.start(1000);
  } catch {
    state.mediaRecorder = null;
    state.recordingError = '無法啟動錄影，計數結果不受影響。';
  }
}

function stopExamRecording() {
  return new Promise((resolve) => {
    const mr = state.mediaRecorder;
    if (!mr || mr.state === 'inactive') {
      resolve(state.examRecordingBlob || null);
      return;
    }
    const onStop = () => {
      const mime =
        state.examRecordingMime || mr.mimeType || 'video/webm';
      if (state.recorderChunks.length) {
        const blob = new Blob(state.recorderChunks, { type: mime });
        state.examRecordingBlob = blob;
        state.examRecordingMime = mime;
        if (state.examRecordingUrl) URL.revokeObjectURL(state.examRecordingUrl);
        state.examRecordingUrl = URL.createObjectURL(blob);
      }
      state.mediaRecorder = null;
      state.recorderChunks = [];
      resolve(state.examRecordingBlob || null);
    };
    mr.addEventListener('stop', onStop, { once: true });
    try {
      mr.stop();
    } catch {
      state.mediaRecorder = null;
      resolve(null);
    }
  });
}

function updateExamRecordingUi(result) {
  const notice = $('examRecordingNotice');
  const section = $('examRecordingSection');
  const replay = $('examReplayVideo');
  const dl = $('btnDownloadExamRecording');
  if (!notice || !section || !replay || !dl) return;

  if (state.recordingError) {
    detachReplayTimelineSync(replay);
    notice.textContent = state.recordingError;
    notice.classList.remove('hidden');
    section.classList.add('hidden');
    dl.classList.add('hidden');
    return;
  }
  if (state.examRecordingUrl && state.examRecordingBlob) {
    notice.classList.add('hidden');
    section.classList.remove('hidden');
    replay.src = state.examRecordingUrl;
    attachReplayTimelineSync(replay, {
      timeline: state.examRecordingTimeline,
      subtitles: state.examRecordingSubtitles,
      cameraFacing:
        state.examRecordingCameraFacing || state.cameraFacing || 'environment',
      hasTimeline: recordingHasSavedTimeline(state.examRecordingTimeline),
      hasSubtitles: recordingHasSavedSubtitles(state.examRecordingSubtitles),
      ankleTrajectory: state.examRecordingAnkleTrajectory,
      hasAnkleTrajectory: recordingHasSavedAnkleTrajectory(
        state.examRecordingAnkleTrajectory
      ),
    });
    dl.classList.remove('hidden');
    dl.dataset.filename = formatExamRecordingFilename(
      state.durationSec,
      result.rightSuccessCount,
      state.examRecordingMime
    );
  } else {
    detachReplayTimelineSync(replay);
    notice.textContent = '未取得錄影檔，計數結果不受影響。';
    notice.classList.remove('hidden');
    section.classList.add('hidden');
    dl.classList.add('hidden');
  }
}

async function setCameraFacing(facing) {
  if (facing !== 'user' && facing !== 'environment') return;
  if (facing === state.cameraFacing) return;
  state.cameraFacing = facing;
  saveCameraFacing();
  syncCameraFacingChips();
  if (!state.stream) return;
  const video = $('examVideo');
  const camStatus = $('cameraStatus');
  const recording = state.mediaRecorder?.state === 'recording';
  try {
    if (recording) await stopExamRecording();
    state.stream.getTracks().forEach((t) => t.stop());
    stopExamPreviewLoop();
    state.stream = await navigator.mediaDevices.getUserMedia(getExamVideoConstraints());
    video.srcObject = state.stream;
    await video.play();
    if (recording && state.examRunning) startExamRecording();
    camStatus.textContent =
      state.cameraFacing === 'user'
        ? '已切換前鏡頭（預覽鏡像）。請確認全身入鏡。'
        : '已切換後鏡頭。請確認全身入鏡。';
    camStatus.classList.add('ok');
    startExamPreviewLoop();
  } catch (e) {
    camStatus.textContent = cameraErrorMessage(e);
    camStatus.classList.add('error');
  }
}

function cameraErrorMessage(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError') {
    return '相機權限遭拒絕。請在瀏覽器設定中允許相機，或使用下方「錄影備援／上傳影片」分析。';
  }
  if (name === 'NotFoundError') {
    return '找不到相機裝置。請改用手機錄影後上傳分析。';
  }
  return `無法開啟相機：${err?.message || err}。可改用錄影備援。`;
}

async function openCamera() {
  showPanel('exam');
  $('examResultCard').classList.add('hidden');
  resetExamFlowUi();
  // 必須在 reset 的 cancel 之後、仍在點按手勢內解鎖，否則 iOS 會把解鎖句清掉
  unlockSpeechSynthesis();
  state.examRunning = false;
  examCounting = false;
  const video = $('examVideo');
  const camStatus = $('cameraStatus');
  camStatus.classList.remove('error', 'ok');
  camStatus.textContent = '正在請求相機…';
  loadPoseModel();
  try {
    if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
    stopExamPreviewLoop();
    state.stream = await navigator.mediaDevices.getUserMedia(getExamVideoConstraints());
    applyExamPreviewMirror();
    video.srcObject = state.stream;
    await video.play();
    camStatus.textContent = state.modelReady
      ? '攝影機已開啟。請全身入鏡站好，系統將自動就定位與倒數。'
      : '攝影機已開啟。姿勢模型載入中，完成後將自動進入就定位。';
    camStatus.classList.add('ok');
    startExamPreviewLoop();
    tryStartExamPositioning();
    requestAnimationFrame(() => {
      $('examPreviewWrap')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  } catch (e) {
    camStatus.textContent = cameraErrorMessage(e);
    camStatus.classList.add('error');
  }
}

function formatJudge(ev) {
  if (!ev) return '—';
  const foot = ev.foot === 'right' ? '右' : '左';
  return `${foot} ${ev.symbol || ''} ${ev.note || ev.judgment}`;
}

function videoAnalysisOptsFromState(opts = {}) {
  const analysisOpts = {
    sensitivity: state.sensitivity,
    allowFirstJumpWithoutWrist: true,
    ...opts,
  };
  if (analysisOpts.limitToTestWindow === false) {
    delete analysisOpts.windowEndSec;
    delete analysisOpts.testStartTime;
  } else if (analysisOpts.windowEndSec == null) {
    analysisOpts.windowEndSec = state.durationSec;
  }
  if (analysisOpts.testStartTime == null && analysisOpts.limitToTestWindow !== false) {
    analysisOpts.testStartTime = 0;
  }
  delete analysisOpts.limitToTestWindow;
  return analysisOpts;
}

function analyzeBufferWithoutState(buffer, opts = {}) {
  const frames = buffer.map((b) => ({
    t: b.t,
    landmarks: b.landmarks,
  }));
  return analyzeJumpSequence(frames, videoAnalysisOptsFromState(opts));
}

function runAnalysisOnBuffer(buffer, opts = {}) {
  const result = analyzeBufferWithoutState(buffer, opts);
  state.events = result.events;
  state.lastResult = result;
  return result;
}

const ANALYZE_OVERLAY_RECOMPUTE_EVERY_SAMPLES = 15;
const ANALYZE_OVERLAY_RECOMPUTE_EVERY_MEDIA_SEC = 0.5;
const ANALYZE_PLAYBACK_CAMERA_FACING = 'environment';

function createAnalyzeIncrementalOverlayUpdater(
  video,
  {
    startAt,
    limitToTestWindow,
    durationSec,
    rotationDeg = 0,
    cameraFacing = ANALYZE_PLAYBACK_CAMERA_FACING,
  }
) {
  let cachedTimeline = [];
  let cachedSubtitles = [];
  let lastRecomputeAtSample = 0;
  let lastRecomputeMediaT = -Infinity;
  let liveBuffer = [];

  const overlay = () => replayOverlayRootForVideo(video);

  const showZero = (relTimeSec, buffer = liveBuffer) => {
    const root = overlay();
    if (!root) return;
    root.querySelector('[data-role="replay-top"]')?.classList.remove('hidden');
    root.querySelector('[data-role="replay-foot-markers"]')?.classList.remove('hidden');
    const stateUi = computeReplayOverlayFromEvents(cachedTimeline, relTimeSec);
    const metrics = videoWrapContainMetrics(video);
    const markersWrap = root.querySelector('[data-role="replay-foot-markers"]');
    applyReplayOverlayToDom(root, stateUi, cameraFacing, {
      frameBuffer: buffer,
      timeSec: relTimeSec,
      followAnkles: !!buffer?.length,
      rotationDeg,
    });
    applyReplaySubtitleToDom(root, subtitleAtTime(cachedSubtitles, relTimeSec));
    if (markersWrap && buffer?.length && metrics) {
      setFootMarkersLayoutMode(markersWrap, false);
    }
  };

  const recomputeTimeline = (buffer) => {
    if (!buffer?.length) {
      cachedTimeline = [];
      cachedSubtitles = buildInferredExamSubtitleTimeline({
        durationSec,
        events: [],
        rightCount: 0,
      });
      return;
    }
    const partial = analyzeBufferWithoutState(buffer, { limitToTestWindow });
    cachedTimeline = slimTimelineEvents(partial.events);
    cachedSubtitles = buildInferredExamSubtitleTimeline({
      durationSec,
      events: partial.events,
      rightCount: partial.rightSuccessCount,
      elapsedSec: countingElapsedFromBuffer(buffer),
    });
  };

  return {
    reset() {
      cachedTimeline = [];
      cachedSubtitles = buildInferredExamSubtitleTimeline({
        durationSec,
        events: [],
        rightCount: 0,
      });
      lastRecomputeAtSample = 0;
      lastRecomputeMediaT = -Infinity;
      const root = overlay();
      if (root) {
        const notice = root.querySelector('[data-role="no-timeline"]');
        notice?.classList.add('hidden');
        notice && (notice.textContent = '');
      }
      showZero(0);
    },
    tick(buffer, mediaTime, sampleCount) {
      liveBuffer = buffer || [];
      const rel = Math.max(0, mediaTime - startAt);
      const shouldRecompute =
        !buffer?.length ||
        sampleCount - lastRecomputeAtSample >= ANALYZE_OVERLAY_RECOMPUTE_EVERY_SAMPLES ||
        mediaTime - lastRecomputeMediaT >= ANALYZE_OVERLAY_RECOMPUTE_EVERY_MEDIA_SEC;
      if (shouldRecompute) {
        lastRecomputeAtSample = sampleCount;
        lastRecomputeMediaT = mediaTime;
        recomputeTimeline(buffer);
      }
      showZero(rel, liveBuffer);
    },
    applyFinal(events) {
      cachedTimeline = slimTimelineEvents(events);
      const scores = countScoreFromEvents(events);
      const lastT =
        cachedTimeline.length > 0
          ? cachedTimeline[cachedTimeline.length - 1].time
          : 0;
      cachedSubtitles = buildInferredExamSubtitleTimeline({
        durationSec,
        events,
        rightCount: scores.rightSuccessCount,
        elapsedSec: lastT,
      });
      showZero(lastT + 0.001);
    },
    getSubtitles() {
      return cachedSubtitles;
    },
  };
}

function prepareAnalyzeVideoForNewRun(video) {
  detachReplayTimelineSync(video);
  video.controls = false;
  video.removeAttribute('controls');
}

function finishAnalyzeVideoWithReplaySync(
  video,
  events,
  { subtitles, mediaStartAt = 0, ankleTrajectory = null, rotationDeg = 0 } = {}
) {
  const timeline = slimTimelineEvents(events);
  const scores = countScoreFromEvents(events);
  const lastT = timeline.length ? timeline[timeline.length - 1].time : 0;
  const subtitleTrack =
    subtitles ??
    buildInferredExamSubtitleTimeline({
      durationSec: state.durationSec,
      events,
      rightCount: scores.rightSuccessCount,
      elapsedSec: lastT,
    });
  const traj =
    ankleTrajectory ??
    state.lastAnalyzeAnkleTrajectory ??
    buildAnkleTrajectoryFromFrames(state.landmarkBuffer, {
      rotationDeg: rotationDeg || state.lastAnalyzeRotation,
      videoW: video.videoWidth,
      videoH: video.videoHeight,
    });
  const overlay = replayOverlayRootForVideo(video);
  if (overlay) {
    applyReplayOverlayToDom(
      overlay,
      computeReplayOverlayFromEvents(timeline, lastT + 0.001),
      ANALYZE_PLAYBACK_CAMERA_FACING,
      {
        ankleTrajectory: traj,
        timeSec: lastT + 0.001,
        followAnkles: traj?.length > 0,
        legacyFixed: !traj?.length,
        rotationDeg: rotationDeg || state.lastAnalyzeRotation,
      }
    );
    applyReplaySubtitleToDom(
      overlay,
      subtitleAtTime(subtitleTrack, lastT + 0.001)
    );
  }
  video.controls = true;
  video.setAttribute('controls', '');
  attachReplayTimelineSync(video, {
    timeline,
    subtitles: subtitleTrack,
    cameraFacing: ANALYZE_PLAYBACK_CAMERA_FACING,
    hasTimeline: true,
    hasSubtitles: true,
    mediaStartAt,
    ankleTrajectory: traj,
    hasAnkleTrajectory: recordingHasSavedAnkleTrajectory(traj),
    rotationDeg: rotationDeg || state.lastAnalyzeRotation,
  });
}

function revokeAnalyzeVideoObjectUrl() {
  if (state.analyzeVideoObjectUrl) {
    URL.revokeObjectURL(state.analyzeVideoObjectUrl);
    state.analyzeVideoObjectUrl = null;
  }
}

function updateExamHud(result) {
  $('rightCountDisplay').textContent = String(result.rightSuccessCount);
  const last = result.events[result.events.length - 1];
  $('lastJudgeDisplay').textContent = formatJudge(last);
  updateExamPreviewOverlays(result);
}

let examTimer = null;

function tryStartExamPositioning() {
  if (!state.stream || !state.modelReady) return;
  const examPanel = $('panel-exam');
  if (!examPanel?.classList.contains('active')) return;
  if (state.examRunning) return;
  beginPositioningPhase();
}

function handlePositioningFrame(landmarks, nowMs) {
  if (!examSession || examSession.cancelled || examSession.manualBypass) return;
  if (isFullBodyInFrame(landmarks)) {
    if (examSession.stableSince == null) examSession.stableSince = nowMs;
    const stableMs = nowMs - examSession.stableSince;
    if (stableMs >= POSITION_STABLE_MS) {
      setExamPhaseOverlay('已就定位', 'ok');
      if (!examSession.countdownStarted) startPreCountdownSequence();
      return;
    }
    setExamPhaseOverlay('就定位中…');
  } else {
    examSession.stableSince = null;
    setExamPhaseOverlay('請站到全身入鏡');
  }
}

function beginPositioningPhase() {
  if (!state.modelReady || !state.stream) return;
  newExamSession();
  examPhase = EXAM_PHASE.POSITIONING;
  state.examRunning = true;
  examCounting = false;
  state.landmarkBuffer = [];
  lastExamOverlayLandmarks = null;
  $('examResultCard').classList.add('hidden');
  state.examPostRecordPhase = EXAM_POST_RECORD_PHASE.INSTANT;
  state.examPostRecordAnalyzing = false;
  state.lastExamSavedRecordingId = null;
  state.instantJudgmentRight = 0;
  state.frameJudgmentRight = null;
  state.examMuseState = MUSE_JUDGMENT_STATE.PENDING;
  state.examMuseRight = null;
  $('examMuseGuide')?.classList.add('hidden');
  $('examMuseRevisionGuide')?.classList.add('hidden');
  const examRevManual = $('examRevisionManualRight');
  if (examRevManual) examRevManual.value = '';
  $('examFrameAnalyzeStatus')?.classList.add('hidden');
  $('examFrameAnalyzeNotice')?.classList.add('hidden');
  $('examFrameAnalyzeProgressWrap')?.classList.add('hidden');
  releaseExamRecording();
  $('examRecordingNotice')?.classList.add('hidden');
  $('examRecordingSection')?.classList.add('hidden');
  $('btnDownloadExamRecording')?.classList.add('hidden');
  hideVoiceFallbackHint();
  $('countdownDisplay').textContent = '—';
  $('rightCountDisplay').textContent = '0';
  $('lastJudgeDisplay').textContent = '—';
  resetExamPreviewOverlays();
  const camStatus = $('cameraStatus');
  camStatus.textContent =
    '請在預覽中全身入鏡站好；偵測穩定後將自動語音倒數，「開始」後才計數與錄影。';
  camStatus.classList.add('ok');
  setExamPhaseOverlay('請站到全身入鏡');
  syncExamActionButtons();
  if (!examPreviewRaf) startExamPreviewLoop();
  examSession.positionTimeoutId = registerExamTimer(() => {
    if (examPhase !== EXAM_PHASE.POSITIONING || !examSession || examSession.cancelled) {
      return;
    }
    const manualBtn = $('btnManualStartCountdown');
    manualBtn?.classList.add('visible-timeout');
    manualBtn?.classList.remove('hidden');
    setExamPhaseOverlay('尚未偵測到全身入鏡，可改按「手動開始倒數」', 'warn');
    camStatus.textContent =
      '已等待 60 秒仍未就定位。請調整站位，或按「手動開始倒數」（風險自負）。';
    syncExamActionButtons();
  }, POSITION_TIMEOUT_MS);
}

function startPreCountdownSequence() {
  if (!examSession || examSession.cancelled || examSession.countdownStarted) return;
  if (examPhase !== EXAM_PHASE.POSITIONING) return;
  examSession.countdownStarted = true;
  removeExamTimer(examSession.positionTimeoutId);
  examSession.positionTimeoutId = null;
  examPhase = EXAM_PHASE.PRE_COUNTDOWN;
  examSession.stableSince = null;
  const manualBtn = $('btnManualStartCountdown');
  manualBtn?.classList.add('hidden');
  manualBtn?.classList.remove('visible-timeout');
  syncExamActionButtons();
  setExamPhaseOverlay('準備倒數');
  examSession.preCountdownAnchorMs = performance.now();
  setCountdownScreenText('定位完成');
  setLiveExamSubtitle('定位完成');
  speakZhTw('定位完成', { session: examSession });
  let tick = 0;
  registerExamInterval(() => {
    if (!examSession || examSession.cancelled || examPhase !== EXAM_PHASE.PRE_COUNTDOWN) {
      return;
    }
    tick += 1;
    if (tick <= PRE_COUNTDOWN_DIGITS.length) {
      const label = PRE_COUNTDOWN_DIGITS[tick - 1];
      setCountdownScreenText(label);
      speakZhTw(PRE_COUNTDOWN_SPEAK[tick - 1], { session: examSession });
      return;
    }
    if (tick === PRE_COUNTDOWN_DIGITS.length + 1) {
      setCountdownScreenText('開始', { overlayTone: 'ok' });
      speakZhTw('開始', { session: examSession });
      beep(1200, 0.18);
      beginCountingPhase();
    }
  }, 1000);
}

function beginCountingPhase() {
  if (!examSession || examSession.cancelled) return;
  clearExamSessionTimers();
  examPhase = EXAM_PHASE.COUNTING;
  examSession.endCountSpoken = new Set();
  examSession.inLastFive = false;
  examSession.lastHudRightCount = 0;
  examSession.lastAnnouncedLiveMilestone = 0;
  examSession.countingAnchorMs = performance.now();
  state.examCountingStopSec = null;
  examSession.countingStopSec = null;
  examSession.recordingStopRequested = false;
  state.examRecordingStopPromise = null;
  examSession.liveSubtitleEntries = buildRecordingSubtitleTimeline({
    durationSec: state.durationSec,
    events: [],
    rightCount: 0,
  });
  clearLiveCountSpeech();
  showExamPreviewOverlaysForCounting();
  setExamPhaseOverlay('');
  $('countdownDisplay')?.closest('.exam-hud')?.classList.remove('countdown-text-long');
  syncExamActionButtons();
  const video = $('examVideo');
  state.landmarkBuffer = [];
  beginVideoAnalysisTimestampRound();
  examStartMedia = video.currentTime || 0;
  examCounting = true;
  startExamRecording();
  const t0 = performance.now();
  if (examTimer) clearInterval(examTimer);
  examTimer = setInterval(() => {
    if (!examSession || examSession.cancelled || examPhase !== EXAM_PHASE.COUNTING) {
      return;
    }
    const elapsed = (performance.now() - t0) / 1000;
    const remain = Math.max(0, state.durationSec - elapsed);
    if (remain > 5.05) {
      examSession.inLastFive = false;
      const display = $('countdownDisplay');
      if (display) display.textContent = remain.toFixed(1);
      setExamPhaseOverlay('');
    } else {
      examSession.inLastFive = true;
      clearLiveCountSpeech();
      const sec = Math.min(5, Math.max(1, Math.ceil(remain - 0.001)));
      $('countdownDisplay').textContent = String(sec);
      setExamPhaseOverlay(String(sec), 'warn');
      if (!examSession.endCountSpoken.has(sec)) {
        examSession.endCountSpoken.add(sec);
        speakZhTw(END_COUNTDOWN_SPEAK[sec] || String(sec), {
          interrupt: true,
          session: examSession,
        });
      }
    }
    if (remain <= 0) {
      if (examSession.finalizing) return;
      examSession.finalizing = true;
      examSession.countingStopSec = state.durationSec;
      prepareExamCountingStop();
      setCountdownScreenText('停', { overlayTone: 'warn' });
      sealExamCountingStopAndStopRecording();
      clearLiveCountSpeech();
      try {
        window.speechSynthesis?.cancel();
      } catch {
      }
      speakZhTw('停', {
        interrupt: true,
        session: examSession,
        onend: () => speakExamResultAndFinalize('complete'),
      });
      beep(440, 0.25);
    }
  }, 100);
}

function prepareExamCountingStop() {
  state.examRunning = false;
  examCounting = false;
  examPhase = EXAM_PHASE.IDLE;
  if (examTimer) {
    clearInterval(examTimer);
    examTimer = null;
  }
  clearExamSessionTimers();
  syncExamActionButtons();
  setExamPhaseOverlay('');
}

function speakExamResultAndFinalize(mode) {
  const stopSec = examCountingWindowEndSec();
  const filtered = state.landmarkBuffer.filter((f) => f.t <= stopSec);
  const result = runAnalysisOnBuffer(filtered, {
    testStartTime: 0,
    windowEndSec: stopSec,
  });
  if (examSession) {
    examSession.liveSubtitleEntries = buildRecordingSubtitleTimeline({
      durationSec: state.durationSec,
      events: result.events,
      rightCount: result.rightSuccessCount,
      elapsedSec: stopSec,
      includeResultSubtitle: false,
    });
    updateLiveExamSubtitleFromClock();
  }
  updateExamHud(result);
  if (examSession) examSession.cancelled = true;
  state.instantJudgmentRight = result.rightSuccessCount;
  const resultText = examResultAnnounceText(
    state.durationSec,
    result.rightSuccessCount
  );
  speakZhTw(resultText, {
    interrupt: true,
    onend: () => void finalizeExamSession(mode, { instantResult: result }),
  });
}

function endCountingPhase(finalizeMode = 'early') {
  if (examSession?.finalizing) return;
  if (examSession) examSession.finalizing = true;
  prepareExamCountingStop();
  setCountdownScreenText('停', { overlayTone: 'warn' });
  sealExamCountingStopAndStopRecording();
  clearLiveCountSpeech();
  try {
    window.speechSynthesis?.cancel();
  } catch {
  }
  speakZhTw('停', {
    interrupt: true,
    session: examSession,
    onend: () => speakExamResultAndFinalize(finalizeMode),
  });
  beep(440, 0.25);
}

async function cancelExamSession(reasonText) {
  if (examSession) examSession.cancelled = true;
  examPhase = EXAM_PHASE.IDLE;
  state.examRunning = false;
  examCounting = false;
  if (examTimer) {
    clearInterval(examTimer);
    examTimer = null;
  }
  clearExamSessionTimers();
  try {
    window.speechSynthesis?.cancel();
  } catch {
  }
  if (state.mediaRecorder?.state === 'recording') {
    await stopExamRecording();
  }
  releaseExamRecording();
  state.landmarkBuffer = [];
  setExamPhaseOverlay('');
  hideVoiceFallbackHint();
  syncExamActionButtons();
  const camStatus = $('cameraStatus');
  camStatus.textContent =
    reasonText || '測驗已取消：未計入成績、未保留錄影。調整站位後將自動重新就定位。';
  camStatus.classList.add('ok');
  $('countdownDisplay').textContent = '—';
  examSession = null;
  setTimeout(() => {
    if (state.stream && state.modelReady && !state.examRunning) {
      beginPositioningPhase();
    }
  }, 800);
}

function onExamStopClick() {
  if (examPhase === EXAM_PHASE.COUNTING) {
    endCountingPhase('early');
    return;
  }
  if (
    state.examRunning &&
    (examPhase === EXAM_PHASE.POSITIONING || examPhase === EXAM_PHASE.PRE_COUNTDOWN)
  ) {
    cancelExamSession('測驗已取消：未計入成績、未保留錄影。');
  }
}

function onManualStartCountdown() {
  if (!examSession || examPhase !== EXAM_PHASE.POSITIONING) return;
  unlockSpeechSynthesis();
  examSession.manualBypass = true;
  examSession.stableSince = null;
  $('btnManualStartCountdown')?.classList.add('hidden');
  const camStatus = $('cameraStatus');
  camStatus.textContent = '已略過就定位偵測，即將開始倒數（請確認已全身入鏡）。';
  camStatus.classList.add('ok');
  startPreCountdownSequence();
}

async function finalizeExamSession(mode = 'complete', { instantResult } = {}) {
  const stopPromise =
    state.examRecordingStopPromise ?? stopExamRecording();
  const blob = await stopPromise;
  state.examRecordingStopPromise = null;
  const stopSec = examCountingWindowEndSec();
  const result =
    instantResult ??
    runAnalysisOnBuffer(
      state.landmarkBuffer.filter((f) => f.t <= stopSec),
      { testStartTime: 0, windowEndSec: stopSec }
    );
  state.examRecordingTimeline = slimTimelineEvents(result.events);
  state.examRecordingAnkleTrajectory = buildAnkleTrajectoryFromFrames(
    state.landmarkBuffer.filter((f) => f.t <= stopSec)
  );
  state.examRecordingSubtitles = buildRecordingSubtitleTimeline({
    durationSec: state.durationSec,
    events: result.events,
    rightCount: result.rightSuccessCount,
    elapsedSec: stopSec,
  });
  state.examRecordingCameraFacing = state.cameraFacing;
  state.examPostRecordPhase = EXAM_POST_RECORD_PHASE.INSTANT;
  state.frameJudgmentRight = null;
  state.lastExamSavedRecordingId = null;
  state.instantJudgmentRight = result.rightSuccessCount;
  state.events = result.events;
  state.lastResult = result;
  updateExamHud(result);
  updateExamRecordingUi(result);
  if (blob) {
    const savedId = await saveExamRecordingToIdb(
      blob,
      result,
      state.examRecordingAnkleTrajectory
    );
    state.lastExamSavedRecordingId = savedId;
    if (savedId == null && recordingStorage.mode === 'unavailable') {
      syncSavedRecordingsIdbNotice();
    }
    await refreshSavedRecordingsUi();
  }
  state.examCountingStopSec = stopSec;
  $('examResultCard').classList.remove('hidden');
  applyExamTripleJudgmentUi();
  examSession = null;
  scheduleExamRepositioningAfterAnalysis(mode);
}

async function runExamRecordingOfficialAnalysis(
  blob,
  instantResult,
  stopSec,
  mode = 'complete'
) {
  const instant =
    instantResult ??
    (state.lastResult || {
      rightSuccessCount: state.instantJudgmentRight,
      leftReferenceCount: 0,
      events: state.events,
    });
  const windowSec = stopSec ?? state.examCountingStopSec ?? state.durationSec;
  blob = blob ?? state.examRecordingBlob;
  state.examPostRecordAnalyzing = true;
  state.examPostRecordPhase = EXAM_POST_RECORD_PHASE.ANALYZING;
  applyExamTripleJudgmentUi();
  const statusEl = $('examFrameAnalyzeStatus');
  const prog = $('examFrameAnalyzeProgress');
  const replay = $('examReplayVideo');
  try {
    if (!blob?.size) throw new Error('無錄影檔');
    if (!state.modelReady) await loadPoseModel();
    if (!state.poseLandmarker) throw new Error('姿勢模型未就緒');

    if (statusEl) {
      statusEl.classList.remove('hidden');
      statusEl.textContent = '逐格分析中…準備錄影預覽';
    }
    if (prog) prog.style.width = '0%';

    const video = replay;
    if (!video?.src) throw new Error('錄影預覽未就緒');

    const cameraFacing =
      state.examRecordingCameraFacing || state.cameraFacing || 'environment';

    const overlayUpdater = createAnalyzeIncrementalOverlayUpdater(video, {
      startAt: 0,
      limitToTestWindow: true,
      durationSec: state.durationSec,
      rotationDeg: 0,
      cameraFacing,
    });

    const { official, ankleTrajectory } = await runOfficialFrameAnalysisOnVideoElement(
      video,
      {
        windowSec,
        durationSec: state.durationSec,
        cameraFacing,
        overlayUpdater,
        onStatusLine: (line) => {
          if (statusEl) {
            statusEl.classList.remove('hidden');
            statusEl.textContent = line;
          }
        },
        onProgressPct: (pct) => {
          if (prog) prog.style.width = `${pct}%`;
        },
      }
    );

    state.examRecordingTimeline = slimTimelineEvents(official.events);
    state.examRecordingAnkleTrajectory = ankleTrajectory;
    state.examRecordingSubtitles = buildRecordingSubtitleTimeline({
      durationSec: state.durationSec,
      events: official.events,
      rightCount: official.rightSuccessCount,
      elapsedSec: windowSec,
      includeResultSubtitle: true,
    });

    state.examPostRecordPhase = EXAM_POST_RECORD_PHASE.OFFICIAL;
    state.frameJudgmentRight = official.rightSuccessCount;
    state.events = official.events;
    state.lastResult = official;

    updateExamRecordingUi(official);
    applyExamTripleJudgmentUi();
    attachReplayTimelineSync(replay, {
      timeline: state.examRecordingTimeline,
      subtitles: state.examRecordingSubtitles,
      cameraFacing,
      hasTimeline: true,
      hasSubtitles: true,
      ankleTrajectory,
      hasAnkleTrajectory: recordingHasSavedAnkleTrajectory(ankleTrajectory),
    });

    if (state.lastExamSavedRecordingId != null) {
      await updateExamRecordingAnalysisInIdb(
        state.lastExamSavedRecordingId,
        official,
        ankleTrajectory,
        windowSec
      );
      setSavedRecordingAnalysisUi(state.lastExamSavedRecordingId, {
        analyzing: false,
        failed: false,
        frameRight: official.rightSuccessCount,
        instantRight: state.instantJudgmentRight,
        events: official.events,
        statusLine: `逐格判定：右腳 ${official.rightSuccessCount} 下`,
        progressPct: 100,
      });
      await refreshSavedRecordingsUi();
      patchSavedRecordingItemDom(state.lastExamSavedRecordingId);
    }

    if (statusEl) {
      statusEl.textContent = `逐格判定：右腳 ${official.rightSuccessCount} 下`;
      statusEl.classList.remove('hidden');
    }
  } catch (e) {
    state.examPostRecordPhase = EXAM_POST_RECORD_PHASE.FAILED;
    applyExamTripleJudgmentUi();
    const msg = (e?.message || String(e)).split('\n')[0];
    if (statusEl) {
      statusEl.classList.remove('hidden');
      statusEl.textContent = `逐格判定失敗（${msg}）；即時判定結果仍保留。`;
    }
  } finally {
    state.examPostRecordAnalyzing = false;
    applyExamTripleJudgmentUi();
  }
}

function renderEventTable() {
  const tbody = $('eventTable').querySelector('tbody');
  tbody.innerHTML = '';
  state.events.forEach((ev, idx) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${ev.time.toFixed(2)}</td><td>${ev.foot === 'right' ? '右' : '左'}</td><td>${ev.symbol}</td><td class="ops"></td>`;
    const ops = tr.querySelector('.ops');
    for (const [sym, jud] of [
      ['✔', JUDGE.SUCCESS],
      ['✖', JUDGE.STUCK],
      ['？', JUDGE.UNKNOWN],
      ['灰', JUDGE.GRAY],
    ]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = sym;
      b.onclick = () => {
        state.events[idx].judgment = jud;
        state.events[idx].symbol = sym === '灰' ? '—' : sym;
        renderEventTable();
        refreshAccuracy();
      };
      ops.appendChild(b);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = '刪';
    del.onclick = () => {
      state.events.splice(idx, 1);
      renderEventTable();
      refreshAccuracy();
    };
    ops.appendChild(del);
    tbody.appendChild(tr);
  });
}

function refreshAccuracy() {
  const scores = countScoreFromEvents(state.events);
  $('resultRight').textContent = scores.rightSuccessCount;
  if (!$('examResultCard').classList.contains('hidden')) {
    if (state.frameJudgmentRight != null) {
      state.frameJudgmentRight = scores.rightSuccessCount;
    } else {
      state.instantJudgmentRight = scores.rightSuccessCount;
    }
    applyExamTripleJudgmentUi();
  }
  const stats = accuracyStats(scores.rightSuccessCount, $('manualRight').value);
  $('accuracyStats').textContent = stats
    ? `準確率約 ${(stats.accuracy * 100).toFixed(1)}%；誤判 ${stats.falsePositive}、漏判 ${stats.falseNegative}`
    : '';
}

function exportDiagnostics(kind) {
  const rows = state.events.map((e) => ({
    time: e.time,
    foot: e.foot,
    judgment: e.judgment,
    liftHeight: e.liftHeight,
    airborneAt: e.airborneAt,
    wristAligned: e.wristAligned,
    confidence: e.confidence,
    liftThresholdPct: e.sensitivity?.liftThresholdPct,
    wristToleranceSec: e.sensitivity?.wristToleranceSec,
    minConfidence: e.sensitivity?.minConfidence,
  }));
  if (kind === 'json') {
    const blob = new Blob([JSON.stringify(rows, null, 2)], {
      type: 'application/json',
    });
    downloadBlob(blob, 'jump-diagnostics.json');
  } else {
    const header = Object.keys(rows[0] || { time: '' }).join(',');
    const body = rows.map((r) => Object.values(r).join(',')).join('\n');
    const blob = new Blob([[header, body].filter(Boolean).join('\n')], {
      type: 'text/csv',
    });
    downloadBlob(blob, 'jump-diagnostics.csv');
  }
}

function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

function loadRecords() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_RECORDS) || '[]');
  } catch {
    return [];
  }
}

function saveRecords(list) {
  localStorage.setItem(STORAGE_RECORDS, JSON.stringify(list));
}

function renderRecords() {
  const list = loadRecords();
  const el = $('recordsList');
  if (!list.length) {
    el.innerHTML = '<p class="muted">尚無紀錄</p>';
    return;
  }
  el.innerHTML = '';
  list.forEach((r, i) => {
    const div = document.createElement('div');
    div.className = 'record-item';
    div.innerHTML = `<div><strong>${r.student || '（未填）'}</strong><small>${r.date} · ${r.durationSec}秒 · 右腳 ${r.right}${r.accuracy != null ? ` · 準確率 ${(r.accuracy * 100).toFixed(0)}%` : ''}</small></div>`;
    const del = document.createElement('button');
    del.className = 'btn btn-danger';
    del.style.width = 'auto';
    del.style.margin = '0';
    del.textContent = '刪除';
    del.onclick = () => {
      list.splice(i, 1);
      saveRecords(list);
      renderRecords();
    };
    div.appendChild(del);
    el.appendChild(div);
  });
}

function saveCurrentRecord() {
  const scores = countScoreFromEvents(state.events);
  const stats = accuracyStats(scores.rightSuccessCount, $('manualRight').value);
  const rec = {
    date: new Date().toLocaleString('zh-TW'),
    student: state.studentName || $('studentName').value.trim(),
    durationSec: state.durationSec,
    right: scores.rightSuccessCount,
    left: scores.leftReferenceCount,
    accuracy: stats?.accuracy ?? null,
  };
  const list = loadRecords();
  list.unshift(rec);
  saveRecords(list);
  alert('已存入成績紀錄');
}

function canvasDimensionsForRotation(vw, vh, deg) {
  const r = ((deg % 360) + 360) % 360;
  if (r === 90 || r === 270) return { cw: vh, ch: vw };
  return { cw: vw, ch: vh };
}

function drawFrameWithRotation(ctx, video, cw, ch, deg) {
  const r = ((deg % 360) + 360) % 360;
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  ctx.save();
  if (r === 90) {
    ctx.translate(cw, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(video, 0, 0, vw, vh);
  } else if (r === 180) {
    ctx.translate(cw, ch);
    ctx.rotate(Math.PI);
    ctx.drawImage(video, 0, 0, vw, vh);
  } else if (r === 270) {
    ctx.translate(0, ch);
    ctx.rotate(-Math.PI / 2);
    ctx.drawImage(video, 0, 0, vw, vh);
  } else {
    ctx.drawImage(video, 0, 0, cw, ch);
  }
  ctx.restore();
}

function standingUprightScore(lm) {
  if (!lm?.length) return 0;
  const nose = lm[POSE_NOSE];
  const lHip = lm[23];
  const rHip = lm[24];
  const lAnkle = lm[27];
  const rAnkle = lm[28];
  const lShoulder = lm[11];
  const rShoulder = lm[12];
  const vis = (p) => p?.visibility ?? p?.presence ?? 0;
  const minVis = Math.min(
    vis(nose),
    vis(lHip),
    vis(rHip),
    vis(lAnkle),
    vis(rAnkle)
  );
  if (minVis < 0.35) return 0;
  const hipY = ((lHip?.y ?? 0) + (rHip?.y ?? 0)) / 2;
  const shoulderY = ((lShoulder?.y ?? hipY) + (rShoulder?.y ?? hipY)) / 2;
  const ankleY = ((lAnkle?.y ?? hipY) + (rAnkle?.y ?? hipY)) / 2;
  let score = 0;
  let max = 0;
  if (nose) {
    max += 2;
    if (nose.y < shoulderY - 0.05) score += 1;
    if (nose.y < hipY - 0.12) score += 1;
  }
  max += 2;
  if (ankleY > hipY + 0.08) score += 1;
  if (lAnkle && rAnkle && Math.abs(lAnkle.y - rAnkle.y) < 0.18) score += 1;
  const torso = Math.abs(shoulderY - hipY);
  max += 1;
  if (torso > 0.12 && torso < 0.45) score += 1;
  return max ? score / max : 0;
}

async function scoreOrientation(imageLandmarker, video, deg, times, orientationToken) {
  if (!imageLandmarker) return 0;
  let hit = 0;
  let total = 0;
  const canvas = $('analyzeCanvas');
  const ctx = canvas.getContext('2d');
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  for (const t of times) {
    if (orientationToken?.cancelled) return null;
    await seekVideo(video, t);
    if (orientationToken?.cancelled) return null;
    const { cw, ch } = canvasDimensionsForRotation(vw, vh, deg);
    canvas.width = cw;
    canvas.height = ch;
    drawFrameWithRotation(ctx, video, cw, ch, deg);
    const res = imageLandmarker.detect(canvas);
    if (res?.landmarks?.[0]) {
      const s = standingUprightScore(res.landmarks[0]);
      if (s > 0) {
        total++;
        hit += s;
      }
    }
  }
  return total ? hit / total : 0;
}

function waitVideoEvent(video, eventName, timeoutMs, timeoutMessage) {
  return new Promise((resolve, reject) => {
    if (eventName === 'loadedmetadata' && video.readyState >= 1) {
      resolve();
      return;
    }
    if (eventName === 'loadeddata' && video.readyState >= 2) {
      resolve();
      return;
    }
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener(eventName, onOk);
      video.removeEventListener('error', onErr);
    };
    const onOk = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error('影片無法讀取'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    video.addEventListener(eventName, onOk, { once: true });
    video.addEventListener('error', onErr, { once: true });
  });
}

async function prepareAnalyzeVideoPreview(video, statusEl) {
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.preload = 'auto';
  try {
    await waitVideoEvent(
      video,
      'loadedmetadata',
      VIDEO_METADATA_TIMEOUT_MS,
      '影片資訊載入逾時'
    );
  } catch (e) {
    if (statusEl) statusEl.textContent = `${e.message}，仍嘗試繼續載入…`;
  }
  try {
    await waitVideoEvent(
      video,
      'loadeddata',
      VIDEO_LOADEDDATA_TIMEOUT_MS,
      '影片畫面資料載入逾時（預覽可能暫為黑畫面）'
    );
  } catch (e) {
    if (statusEl) statusEl.textContent = `${e.message}，仍嘗試分析…`;
  }
  const dur = video.duration;
  const seekT =
    Number.isFinite(dur) && dur > 0 ? Math.min(0.1, dur / 2) : 0.1;
  await seekVideo(video, seekT);
  try {
    await Promise.race([
      video.play(),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  } catch {
  }
  try {
    video.pause();
  } catch {
  }
  await seekVideo(video, seekT);
}

function seekVideo(video, t) {
  return new Promise((resolve) => {
    const dur = video.duration;
    const cap =
      Number.isFinite(dur) && dur > 0.01 ? dur - 0.01 : Math.max(0, t);
    const target = Math.max(0, Math.min(t, cap));
    if (!Number.isFinite(target)) {
      resolve();
      return;
    }
    if (Math.abs(video.currentTime - target) < 0.01) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      resolve();
    };
    const onSeeked = () => finish();
    const onError = () => finish();
    const timer = setTimeout(finish, SEEK_VIDEO_TIMEOUT_MS);
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    try {
      video.currentTime = target;
    } catch {
      finish();
    }
  });
}

async function ensureImageLandmarkerForOrientation(orientationToken) {
  if (state.poseLandmarkerImage || state.modelError) return;
  const vision = await import(
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs'
  );
  const wasm =
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
  const resolver = await vision.FilesetResolver.forVisionTasks(wasm);
  const lm = await createPoseLandmarker(resolver, vision.PoseLandmarker, {
    mode: 'IMAGE',
    delegate: 'CPU',
  });
  if (!state.poseLandmarkerImage) state.poseLandmarkerImage = lm;
}

async function runAutoOrientationDetect(video, statusEl) {
  const orientationToken = { cancelled: false, applied: false };
  const started = Date.now();
  const progressMsg = () => {
    const s = ((Date.now() - started) / 1000).toFixed(1);
    return `自動偵測影片方向… 已等 ${s} 秒（逾時 15 秒將改以不旋轉分析）`;
  };
  const tick = setInterval(() => {
    if (orientationToken.applied) return;
    statusEl.textContent = progressMsg();
  }, 200);
  statusEl.textContent = progressMsg();

  const work = async () => {
    if (orientationToken.cancelled) return null;
    try {
      await ensureImageLandmarkerForOrientation(orientationToken);
    } catch (e) {
      throw new Error(e.message || String(e));
    }
    if (orientationToken.cancelled) return null;
    if (!state.poseLandmarkerImage) {
      throw new Error('方向探測模型不可用');
    }
    return detectBestRotation(video, orientationToken);
  };

  try {
    const det = await withTimeout(
      work(),
      ORIENTATION_DETECT_TIMEOUT_MS,
      '__ORIENT_TIMEOUT__'
    );
    if (orientationToken.cancelled) return { det: null, fallbackReason: null, token: orientationToken };
    orientationToken.applied = true;
    return { det, fallbackReason: null, token: orientationToken };
  } catch (e) {
    orientationToken.cancelled = true;
    const msg = e.message || String(e);
    let fallbackReason;
    if (msg === '__ORIENT_TIMEOUT__' || msg.includes('方向偵測逾時')) {
      fallbackReason = '方向偵測逾時，改以不旋轉繼續分析';
    } else {
      fallbackReason = `方向探測模型載入失敗：${msg}，改以不旋轉繼續分析`;
    }
    return { det: null, fallbackReason, token: orientationToken };
  } finally {
    clearInterval(tick);
  }
}

async function detectBestRotation(video, orientationToken) {
  const imageLm = state.poseLandmarkerImage;
  const samples = [0.2, 0.5, 0.8]
    .map((p) => video.duration * p)
    .filter((t) => t > 0 && Number.isFinite(t));
  const degs = [0, 90, 180, 270];
  let best = 0;
  let bestScore = -1;
  const scores = {};
  for (const d of degs) {
    if (orientationToken?.cancelled) return null;
    scores[d] = await scoreOrientation(
      imageLm,
      video,
      d,
      samples,
      orientationToken
    );
    if (scores[d] === null || orientationToken?.cancelled) return null;
    if (scores[d] > bestScore) {
      bestScore = scores[d];
      best = d;
    }
  }
  return { best, bestScore, scores };
}

function medianDtFromBuffer(buffer) {
  if (buffer.length < 2) return 1 / 30;
  const dts = [];
  for (let i = 1; i < buffer.length; i++) {
    const d = buffer[i].t - buffer[i - 1].t;
    if (d > 0 && d < 0.5) dts.push(d);
  }
  if (!dts.length) return 1 / 30;
  dts.sort((a, b) => a - b);
  const m = Math.floor(dts.length / 2);
  return dts.length % 2 ? dts[m] : (dts[m - 1] + dts[m]) / 2;
}

async function drawDetectFrame(landmarker, video, canvas, ctx, rotation, mediaTime) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const { cw, ch } = canvasDimensionsForRotation(vw, vh, rotation);
  canvas.width = cw;
  canvas.height = ch;
  drawFrameWithRotation(ctx, video, cw, ch, rotation);
  const res = runDetectForVideo(landmarker, canvas, { frameStep: true });
  if (res?.landmarks?.[0]) {
    return { t: mediaTime, landmarks: res.landmarks[0] };
  }
  return null;
}

async function sampleVideoForAnalysis(
  video,
  landmarker,
  {
    startAt,
    endAt,
    rotation,
    onProgress,
    sampleHooks = null,
    onFallbackStatus,
  }
) {
  try {
    return await sampleVideoByPlayback(
      video,
      landmarker,
      startAt,
      endAt,
      rotation,
      onProgress,
      sampleHooks
    );
  } catch (playErr) {
    if (isTimestampMismatchError(playErr)) throw playErr;
    const playMsg = (playErr?.message || String(playErr)).split('\n')[0];
    const fallbackHint =
      playMsg.includes('備援') || playMsg.includes('逾時') || playMsg.includes('卡住')
        ? playMsg
        : '播放取樣不順利，改以 seek 備援取樣（約每秒 30 格）…';
    onFallbackStatus?.(fallbackHint);
    return sampleVideoSeekFallback(
      video,
      landmarker,
      startAt,
      endAt,
      rotation,
      onProgress,
      sampleHooks
    );
  }
}

async function sampleVideoSeekFallback(
  video,
  landmarker,
  startAt,
  endAt,
  rotation,
  onProgress,
  sampleHooks = null
) {
  const step = 1 / 30;
  const buffer = [];
  let frameIdx = 0;
  const total = Math.max(1, Math.ceil((endAt - startAt) / step));
  const canvas = $('analyzeCanvas');
  const ctx = canvas.getContext('2d');
  for (let t = startAt; t < endAt && t < video.duration; t += step) {
    await seekVideo(video, t);
    const row = await drawDetectFrame(
      landmarker,
      video,
      canvas,
      ctx,
      rotation,
      t
    );
    if (row) buffer.push({ t: t - startAt, landmarks: row.landmarks });
    frameIdx++;
    sampleHooks?.afterFrame?.({ buffer, mediaTime: t, sampleCount: frameIdx });
    onProgress(frameIdx, total, buffer.length, 'seek 1/30 秒備援');
  }
  return { buffer, method: 'seek-30fps', sampleCount: frameIdx };
}

async function sampleVideoByPlayback(
  video,
  landmarker,
  startAt,
  endAt,
  rotation,
  onProgress,
  sampleHooks = null
) {
  const canvas = $('analyzeCanvas');
  const ctx = canvas.getContext('2d');
  const buffer = [];
  let sampleCount = 0;
  let lastMediaTime = -1;
  const span = Math.max(0.1, endAt - startAt);
  const targetFrames = videoSampleTargetFrameCount(span);
  const stallMs = videoSampleStallTimeoutMs(span, VIDEO_SAMPLE_PLAYBACK_RATE);
  const stallBumpMs = videoSampleStallBumpTimeoutMs(stallMs);
  const wallStart = performance.now();
  const rvfcLabel = video.requestVideoFrameCallback
    ? '慢速播放逐格 (RVFC)'
    : '慢速播放逐格 (定時)';

  video.pause();
  await seekVideo(video, startAt);
  video.playbackRate = VIDEO_SAMPLE_PLAYBACK_RATE;
  try {
    await video.play();
  } catch (e) {
    throw new Error(`無法播放影片：${e.message || e}`);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let stallTimer = null;
    const finish = (result, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      if (stallTimer) clearTimeout(stallTimer);
      video.pause();
      if (err) reject(err);
      else resolve(result);
    };

    const bumpStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        finish(null, new Error('播放卡住逾時，將改用備援取樣'));
      }, stallBumpMs);
    };

    const overallTimer = setTimeout(() => {
      finish(null, new Error('分析播放逾時，將改用備援取樣'));
    }, stallMs);

    const onOneFrame = async (mediaTime) => {
      if (mediaTime < startAt - 0.02) {
        bumpStall();
        return false;
      }
      if (mediaTime >= endAt || mediaTime >= video.duration - 0.02) {
        finish({
          buffer,
          method: video.requestVideoFrameCallback ? 'rvfc' : 'timer',
          sampleCount,
        });
        return true;
      }
      if (mediaTime <= lastMediaTime + 0.0005) {
        bumpStall();
        return false;
      }
      lastMediaTime = mediaTime;
      bumpStall();
      sampleCount++;
      const row = await drawDetectFrame(
        landmarker,
        video,
        canvas,
        ctx,
        rotation,
        mediaTime
      );
      if (row) buffer.push({ t: mediaTime - startAt, landmarks: row.landmarks });
      sampleHooks?.afterFrame?.({ buffer, mediaTime, sampleCount });
      const mediaProgress = Math.min(1, (mediaTime - startAt) / span);
      const pct = Math.min(
        100,
        Math.round((sampleCount / targetFrames) * 100)
      );
      let etaSec = null;
      if (mediaProgress > 0.03) {
        const wallSec = (performance.now() - wallStart) / 1000;
        etaSec = (wallSec / mediaProgress) * (1 - mediaProgress);
      }
      onProgress(sampleCount, targetFrames, buffer.length, rvfcLabel, {
        etaSec,
        pct,
      });
      return false;
    };

    if (typeof video.requestVideoFrameCallback === 'function') {
      const loop = async (_now, metadata) => {
        if (settled) return;
        try {
          const mt = metadata?.mediaTime ?? video.currentTime;
          const done = await onOneFrame(mt);
          if (!done && !settled) video.requestVideoFrameCallback(loop);
        } catch (e) {
          finish(null, e);
        }
      };
      video.requestVideoFrameCallback(loop);
    } else {
      const interval = 1000 / 30;
      const tick = async () => {
        if (settled) return;
        try {
          const done = await onOneFrame(video.currentTime);
          if (!done && !settled) setTimeout(tick, interval);
        } catch (e) {
          finish(null, e);
        }
      };
      tick();
    }
  });
}

function renderAnalyzeMeta(meta) {
  const el = $('resultAnalyzeMeta');
  if (!meta || !el) return;
  el.textContent = `分析時間範圍 ${meta.rangeLabel} · 取樣 ${meta.sampleCount} 格 · 成功 ${meta.successCount} 格 · 實際約 ${meta.fps.toFixed(1)} fps · ${meta.method}`;
}

function resetVideoJudgmentStateForNewFile() {
  state.videoFrameJudgmentRight = null;
  state.videoMuseState = MUSE_JUDGMENT_STATE.PENDING;
  state.videoMuseRight = null;
  $('videoMuseGuide')?.classList.add('hidden');
  $('videoMuseRevisionGuide')?.classList.add('hidden');
  const videoRevManual = $('videoRevisionManualRight');
  if (videoRevManual) videoRevManual.value = '';
  $('resultCard')?.classList.add('hidden');
}

function onUserSelectedVideoFile(file, entry = ONE_CLICK_ANALYSIS_ENTRY.VIDEO_FILE_INPUT) {
  state.videoFile = file || null;
  if (!state.videoFile) {
    applyVideoTripleJudgmentUi();
    return;
  }
  resetVideoJudgmentStateForNewFile();
  $('btnAnalyzeVideo').disabled = false;
  applyVideoTripleJudgmentUi();
  revokeAnalyzeVideoObjectUrl();
  if (shouldAutoStartVideoAnalysisOnFileSelected(entry)) {
    if (entry === ONE_CLICK_ANALYSIS_ENTRY.QUIZ_HOME) {
      showPanel('video');
    }
    void analyzeVideoFile({
      captureBackup: entry === ONE_CLICK_ANALYSIS_ENTRY.CAPTURE_BACKUP,
    });
  }
}

function triggerExamOneClickFrameAnalysis() {
  if (!examHasRecordingBlob()) return;
  const frameState = getExamFrameJudgmentState();
  if (
    !canRunOneClickExamFrameAnalysis({
      hasRecording: true,
      frameState,
      analyzing: state.examPostRecordAnalyzing,
    })
  ) {
    return;
  }
  const stopSec = state.examCountingStopSec ?? state.durationSec;
  void runExamRecordingOfficialAnalysis(
    state.examRecordingBlob,
    state.lastResult,
    stopSec,
    'complete'
  );
}

async function analyzeVideoFile({ captureBackup = false } = {}) {
  const video = $('analyzeVideo');
  const status = $('videoAnalyzeStatus');
  const prog = $('videoProgress');
  if (!state.videoFile) return;
  if (state.videoAnalyzeInFlight) return;
  state.videoAnalyzeInFlight = true;
  applyVideoTripleJudgmentUi();
  showPanel('video');
  $('videoPreviewWrap').classList.remove('hidden');
  prepareAnalyzeVideoForNewRun(video);
  $('btnAnalyzeVideo').disabled = true;
  prog.style.width = '0%';
  status.textContent = '準備姿勢模型…';
  let objectUrl = null;
  try {
    if (!state.modelReady) await loadPoseModel();
    if (!state.poseLandmarker) {
      status.textContent = '模型未就緒，無法分析';
      return;
    }
    revokeAnalyzeVideoObjectUrl();
    objectUrl = URL.createObjectURL(state.videoFile);
    state.analyzeVideoObjectUrl = objectUrl;
    video.src = objectUrl;
    status.textContent = '載入影片預覽…';
    await prepareAnalyzeVideoPreview(video, status);

    $('rotationSelect').disabled = false;
    state.autoRotationLocked = false;

    let rotation = 0;
    if ($('rotationSelect').value === 'auto') {
      const orient = await runAutoOrientationDetect(video, status);
      if (orient.fallbackReason) {
        status.textContent = orient.fallbackReason;
        rotation = 0;
        state.detectedRotation = 0;
        state.autoRotationLocked = false;
        $('rotationHint').textContent = `${orient.fallbackReason}（方向：0°）`;
      } else if (orient.det) {
        const det = orient.det;
        state.detectedRotation = det.best;
        state.autoRotationLocked = (det.scores[0] ?? 0) >= 0.55;
        if (state.autoRotationLocked) rotation = 0;
        else rotation = det.best;
        $('rotationHint').textContent = `站正分數：0°=${det.scores[0]?.toFixed(2)} 90°=${det.scores[90]?.toFixed(2)} 180°=${det.scores[180]?.toFixed(2)} 270°=${det.scores[270]?.toFixed(2)}；選用 ${rotation}°${state.autoRotationLocked ? '（不旋轉≥0.55，已鎖定）' : ''}`;
        if (state.autoRotationLocked) {
          $('rotationSelect').value = '0';
          $('rotationSelect').disabled = true;
        }
      } else {
        rotation = 0;
        state.detectedRotation = 0;
        $('rotationHint').textContent = '方向偵測未完成，改以不旋轉繼續分析（方向：0°）';
      }
    } else {
      rotation = Number($('rotationSelect').value);
      $('rotationHint').textContent = `手動方向：${rotation}°`;
    }

    const startAt = Math.max(0, Number($('videoStartSec').value) || 0);
    const limitWindow =
      captureBackup || $('limitAnalysisWindow').checked;
    const endAt = limitWindow
      ? Math.min(video.duration, startAt + state.durationSec)
      : video.duration;

    const onProgress = (n, total, success, methodLabel, extra) => {
      const pct =
        extra?.pct ?? Math.min(100, Math.round((n / Math.max(1, total)) * 100));
      prog.style.width = `${pct}%`;
      status.textContent = formatVideoSampleProgressStatus({
        methodLabel,
        sampleCount: n,
        targetFrames: total,
        successCount: success,
        pct,
        etaSec: extra?.etaSec,
      });
    };

    state.lastAnalyzeMediaStartAt = startAt;
    const overlayUpdater = createAnalyzeIncrementalOverlayUpdater(video, {
      startAt,
      limitToTestWindow: limitWindow,
      durationSec: state.durationSec,
      rotationDeg: rotation,
    });
    overlayUpdater.reset();
    const sampleHooks = {
      afterFrame: ({ buffer, mediaTime, sampleCount }) => {
        overlayUpdater.tick(buffer, mediaTime, sampleCount);
      },
    };

    async function runAnalyzeSamplingPass() {
      beginVideoAnalysisTimestampRound();
      status.textContent = `準備逐格取樣… ${VIDEO_SAMPLE_SLOW_NOTICE}`;
      const sampled = await sampleVideoForAnalysis(video, state.poseLandmarker, {
        startAt,
        endAt,
        rotation,
        onProgress,
        sampleHooks,
        onFallbackStatus: (msg) => {
          status.textContent = msg;
        },
      });
      return {
        buffer: sampled.buffer,
        method: sampled.method,
        sampledFrames: sampled.sampleCount ?? sampled.buffer.length,
      };
    }

    let buffer = [];
    let method = 'unknown';
    let sampledFrames = 0;
    try {
      const first = await runAnalyzeSamplingPass();
      buffer = first.buffer;
      method = first.method;
      sampledFrames = first.sampledFrames;
    } catch (firstErr) {
      if (!isTimestampMismatchError(firstErr)) throw firstErr;
      status.textContent = '偵測到時間戳異常，正在重建姿勢模型並重試分析…';
      try {
        await rebuildVideoPoseLandmarker(status);
      } catch (rebuildErr) {
        throw new Error(
          `姿勢模型重建失敗：${rebuildErr.message || rebuildErr}。請重新整理頁面後再試。`
        );
      }
      const retry = await runAnalyzeSamplingPass();
      buffer = retry.buffer;
      method = retry.method;
      sampledFrames = retry.sampledFrames;
    }

    const limitToTestWindow = limitWindow;
    const result = runAnalysisOnBuffer(buffer, { limitToTestWindow });
    state.lastAnalyzeRotation = rotation;
    state.lastAnalyzeAnkleTrajectory = buildAnkleTrajectoryFromFrames(buffer, {
      rotationDeg: rotation,
      videoW: video.videoWidth,
      videoH: video.videoHeight,
    });
    const fps =
      buffer.length >= 2
        ? 1 / medianDtFromBuffer(buffer)
        : 30;
    const rangeLabel = `${startAt.toFixed(1)}–${(startAt + (buffer.length ? buffer[buffer.length - 1].t : 0)).toFixed(1)} 秒${limitToTestWindow ? `（限 ${state.durationSec} 秒測驗窗）` : '（整支）'}`;

    state.lastAnalyzeMeta = {
      rangeLabel,
      sampleCount: sampledFrames,
      successCount: buffer.length,
      fps,
      method,
    };

    state.events = result.events;
    state.lastResult = result;
    state.videoFrameJudgmentRight = result.rightSuccessCount;
    $('resultRight').textContent = result.rightSuccessCount;
    $('resultCard').classList.remove('hidden');
    applyVideoTripleJudgmentUi();
    renderAnalyzeMeta(state.lastAnalyzeMeta);
    status.textContent = `分析完成：${buffer.length} 格有姿勢 · 右腳 ${result.rightSuccessCount} 次 · ${rangeLabel}`;
    overlayUpdater.applyFinal(result.events);
    try {
      await seekVideo(video, startAt);
    } catch {
      /* 回放起點 seek 失敗仍允許從目前位置播放 */
    }
    finishAnalyzeVideoWithReplaySync(video, result.events, {
      subtitles: overlayUpdater.getSubtitles(),
      mediaStartAt: startAt,
      ankleTrajectory: state.lastAnalyzeAnkleTrajectory,
      rotationDeg: rotation,
    });
  } catch (e) {
    status.textContent = friendlyAnalyzeError(e);
    prepareAnalyzeVideoForNewRun(video);
    resetReplayOverlayDom(video);
  } finally {
    state.videoAnalyzeInFlight = false;
    applyVideoTripleJudgmentUi();
    if (state.videoFile) $('btnAnalyzeVideo').disabled = false;
  }
}

function bindUi() {
  $('btnQuickHome').onclick = () => showPanel('quiz');
  document.querySelectorAll('nav.bottom-nav button').forEach((b) => {
    b.onclick = () => showPanel(b.dataset.panel);
  });

  $('durationChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    document.querySelectorAll('#durationChips .chip').forEach((c) => c.classList.remove('selected'));
    chip.classList.add('selected');
    state.durationSec = Number(chip.dataset.sec);
  });

  $('studentName').addEventListener('input', (e) => {
    state.studentName = e.target.value.trim();
  });

  for (const id of ['liftThreshold', 'wristTolerance', 'minConfidence']) {
    $(id).addEventListener('input', () => readSensFromUi());
  }

  $('btnResetSensDefault').onclick = () => resetSensitivityToDefault();

  $('btnImportSens').onclick = () => {
    const text = prompt(
      '貼上調校文字，例如：抬腳門檻 5.0 手腕容忍 0.15 最低信心 70'
    );
    if (text == null) return;
    state.sensitivity = parseSensitivityText(text);
    loadSensitivity();
    saveSensitivity();
  };

  $('btnOpenCamera').onclick = openCamera;
  $('btnGoVideo').onclick = () => showPanel('video');
  $('btnStartExam').onclick = () => beginPositioningPhase();
  $('btnStopExam').onclick = () => onExamStopClick();
  $('btnManualStartCountdown').onclick = () => onManualStartCountdown();

  function bindFacingChipRow(rowEl) {
    if (!rowEl) return;
    rowEl.addEventListener('click', (e) => {
      const chip = e.target.closest('.facing-chip');
      if (!chip?.dataset.facing) return;
      if (state.examRunning) return;
      setCameraFacing(chip.dataset.facing);
    });
  }
  bindFacingChipRow($('cameraFacingChips'));
  bindFacingChipRow($('examCameraFacingChips'));

  $('btnDownloadExamRecording').onclick = () => {
    if (!state.examRecordingBlob) return;
    const name =
      $('btnDownloadExamRecording').dataset.filename ||
      formatExamRecordingFilename(
        state.durationSec,
        countScoreFromEvents(state.events).rightSuccessCount,
        state.examRecordingMime
      );
    downloadBlob(state.examRecordingBlob, name);
  };

  $('btnQuizOneClick')?.addEventListener('click', () => {
    $('inputQuizOneClickVideo')?.click();
  });
  $('inputQuizOneClickVideo')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0] || null;
    e.target.value = '';
    if (file) {
      $('videoFile').value = '';
      onUserSelectedVideoFile(file, ONE_CLICK_ANALYSIS_ENTRY.QUIZ_HOME);
    }
  });

  $('videoFile').addEventListener('change', (e) => {
    onUserSelectedVideoFile(
      e.target.files?.[0] || null,
      ONE_CLICK_ANALYSIS_ENTRY.VIDEO_FILE_INPUT
    );
  });

  $('inputCaptureVideo').addEventListener('change', (e) => {
    const file = e.target.files?.[0] || null;
    e.target.value = '';
    if (file) {
      $('videoFile').value = '';
      onUserSelectedVideoFile(file, ONE_CLICK_ANALYSIS_ENTRY.CAPTURE_BACKUP);
    }
  });

  $('btnVideoOneClickAnalyze')?.addEventListener('click', () => {
    if (!state.videoFile) return;
    void analyzeVideoFile({
      captureBackup: false,
    });
  });

  $('rotationSelect').addEventListener('change', () => {
    if (state.autoRotationLocked && $('rotationSelect').value !== '0' && $('rotationSelect').value !== 'auto') {
      $('rotationHint').textContent = '自動偵測時不旋轉分數已≥0.55，不建議改旋轉（仍可強制選擇）。';
    }
  });

  $('btnAnalyzeVideo').onclick = analyzeVideoFile;
  const goManualReview = () => {
    renderEventTable();
    refreshAccuracy();
    showPanel('manual');
  };
  $('btnManualReview').onclick = goManualReview;
  $('btnExamManualReview').onclick = goManualReview;
  $('btnSaveRecord').onclick = saveCurrentRecord;
  $('btnExamSaveRecord').onclick = saveCurrentRecord;
  $('manualRight').addEventListener('input', refreshAccuracy);
  $('btnAddEvent').onclick = () => {
    const t = Number(prompt('事件時間（秒）', '1.0'));
    if (Number.isNaN(t)) return;
    const foot = prompt('左或右（left/right）', 'right') === 'left' ? 'left' : 'right';
    state.events.push({
      time: t,
      foot,
      judgment: JUDGE.SUCCESS,
      symbol: '✔',
      liftHeight: 0,
      airborneAt: t,
      wristAligned: true,
      confidence: 1,
      sensitivity: { ...state.sensitivity },
      note: '人工新增',
    });
    state.events.sort((a, b) => a.time - b.time);
    renderEventTable();
    refreshAccuracy();
  };
  $('btnExportJson').onclick = () => exportDiagnostics('json');
  $('btnExportCsv').onclick = () => exportDiagnostics('csv');

  $('btnExamOneClickAnalysis')?.addEventListener('click', () => {
    triggerExamOneClickFrameAnalysis();
  });
  $('btnExamFrameJudgment')?.addEventListener('click', () => {
    triggerExamOneClickFrameAnalysis();
  });
  $('btnExamMuseJudgment')?.addEventListener('click', () => {
    void runMuseJudgmentPrepare('exam');
  });
  $('btnExamApplyMuseReply')?.addEventListener('click', () => {
    const v = Number($('examMuseRightInput')?.value);
    if (!Number.isFinite(v) || v < 0) {
      alert('請輸入有效的右腳次數（0 以上整數）。');
      return;
    }
    state.examMuseRight = v;
    state.examMuseState = MUSE_JUDGMENT_STATE.ANSWERED;
    applyExamTripleJudgmentUi();
  });
  $('btnExamMuseRevision')?.addEventListener('click', () => {
    void runMuseRevisionPrepare('exam');
  });
  $('examRevisionManualRight')?.addEventListener('input', () => {
    applyExamJudgmentDiscrepancyRevisionUi();
  });

  $('btnVideoFrameJudgment')?.addEventListener('click', () => {
    if (!state.videoFile) return;
    analyzeVideoFile();
  });
  $('btnVideoMuseJudgment')?.addEventListener('click', () => {
    void runMuseJudgmentPrepare('video');
  });
  $('btnVideoApplyMuseReply')?.addEventListener('click', () => {
    const v = Number($('videoMuseRightInput')?.value);
    if (!Number.isFinite(v) || v < 0) {
      alert('請輸入有效的右腳次數（0 以上整數）。');
      return;
    }
    state.videoMuseRight = v;
    state.videoMuseState = MUSE_JUDGMENT_STATE.ANSWERED;
    applyVideoTripleJudgmentUi();
  });
  $('btnVideoMuseRevision')?.addEventListener('click', () => {
    void runMuseRevisionPrepare('video');
  });
  $('videoRevisionManualRight')?.addEventListener('input', () => {
    applyVideoJudgmentDiscrepancyRevisionUi();
  });
  $('btnExportRecordsCsv').onclick = () => {
    const list = loadRecords();
    const header = 'date,student,durationSec,right,accuracy';
    const body = list
      .map((r) =>
        [r.date, r.student, r.durationSec, r.right, r.accuracy ?? ''].join(',')
      )
      .join('\n');
    downloadBlob(new Blob([[header, body].join('\n')], { type: 'text/csv' }), 'records.csv');
  };
}

async function init() {
  initAppVersionUi();
  loadSensitivity();
  loadCameraFacing();
  syncCameraFacingChips();
  bindUi();
  bindSavedRecordingsUi();
  await initRecordingStorage();
  await refreshSavedRecordingsUi();
  renderRecords();
}

init();