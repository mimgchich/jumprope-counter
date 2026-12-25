import {
  analyzeJumpSequence,
  countScoreFromEvents,
  accuracyStats,
  parseSensitivityText,
  DEFAULT_SENSITIVITY,
  JUDGE,
} from './judge.js';

const STORAGE_SENS = 'jumprope-sensitivity-v1';
const STORAGE_RECORDS = 'jumprope-records-v1';

const state = {
  durationSec: 30,
  studentName: '',
  sensitivity: { ...DEFAULT_SENSITIVITY },
  poseLandmarker: null,
  modelLoadStart: 0,
  modelReady: false,
  modelError: null,
  stream: null,
  examRunning: false,
  landmarkBuffer: [],
  events: [],
  lastResult: null,
  videoFile: null,
  rotation: 'auto',
  detectedRotation: 0,
  autoRotationLocked: false,
};

const $ = (id) => document.getElementById(id);

function showPanel(name) {
  document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
  const panel = $(`panel-${name}`);
  if (panel) panel.classList.add('active');
  document.querySelectorAll('nav.bottom-nav button').forEach((b) => {
    b.classList.toggle('active', b.dataset.panel === name);
  });
  if (name === 'records') renderRecords();
}

function loadSensitivity() {
  try {
    const raw = localStorage.getItem(STORAGE_SENS);
    if (raw) state.sensitivity = { ...DEFAULT_SENSITIVITY, ...JSON.parse(raw) };
  } catch {
  }
  $('liftThreshold').value = state.sensitivity.liftThresholdPct * 10;
  $('wristTolerance').value = state.sensitivity.wristToleranceSec * 100;
  $('minConfidence').value = Math.round(state.sensitivity.minConfidence * 100);
  updateSensLabels();
}

function saveSensitivity() {
  localStorage.setItem(STORAGE_SENS, JSON.stringify(state.sensitivity));
}

function updateSensLabels() {
  $('liftVal').textContent = `${state.sensitivity.liftThresholdPct.toFixed(1)}%`;
  $('wristVal').textContent = `${state.sensitivity.wristToleranceSec.toFixed(2)} 秒`;
  $('confVal').textContent = `${Math.round(state.sensitivity.minConfidence * 100)}%`;
}

function readSensFromUi() {
  state.sensitivity = {
    liftThresholdPct: Number($('liftThreshold').value) / 10,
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

function speechCountdown(durationSec, onStart) {
  const labels = {
    30: ['三十秒跑步跳', '五', '四', '三', '二', '一', '開始'],
    60: ['一分鐘跑步跳', '五', '四', '三', '二', '一', '開始'],
    120: ['兩分鐘跑步跳', '五', '四', '三', '二', '一', '開始'],
  };
  const parts = labels[durationSec] || labels[30];
  const synth = window.speechSynthesis;
  let i = 0;
  function next() {
    if (i >= parts.length) {
      beep(1200, 0.18);
      onStart();
      return;
    }
    const u = new SpeechSynthesisUtterance(parts[i]);
    u.lang = 'zh-TW';
    u.rate = 1.05;
    u.onend = () => {
      if (i === parts.length - 1) beep(600, 0.08);
      i++;
      setTimeout(next, i === 1 ? 200 : 450);
    };
    synth.speak(u);
  }
  synth.cancel();
  next();
}

async function loadPoseModel() {
  if (state.poseLandmarker || state.modelError) return;
  state.modelLoadStart = Date.now();
  const statusEl = $('modelStatus');
  const tick = setInterval(() => {
    const s = ((Date.now() - state.modelLoadStart) / 1000).toFixed(1);
    statusEl.textContent = `姿勢模型載入中… ${s} 秒`;
  }, 200);
  try {
    const vision = await import(
      'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs'
    );
    const { PoseLandmarker, FilesetResolver } = vision;
    const wasm =
      'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
    const resolver = await FilesetResolver.forVisionTasks(wasm);
    state.poseLandmarker = await PoseLandmarker.createFromOptions(resolver, {
      baseOptions: {
        modelAssetPath:
          'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
        delegate: 'GPU',
      },
      runningMode: 'VIDEO',
      numPoses: 1,
    });
    state.modelReady = true;
    statusEl.textContent = '姿勢模型已就緒';
    statusEl.classList.add('ok');
    if (state.stream) $('btnStartExam').disabled = false;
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
      retry.remove();
      loadPoseModel();
    };
    statusEl.appendChild(document.createElement('br'));
    statusEl.appendChild(retry);
  } finally {
    clearInterval(tick);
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
  const video = $('examVideo');
  const camStatus = $('cameraStatus');
  camStatus.classList.remove('error', 'ok');
  camStatus.textContent = '正在請求相機…';
  loadPoseModel();
  try {
    if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
    state.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
      audio: false,
    });
    video.srcObject = state.stream;
    await video.play();
    camStatus.textContent = '攝影機已開啟。等候模型就緒後按開始。';
    camStatus.classList.add('ok');
    $('btnStartExam').disabled = !state.modelReady;
  } catch (e) {
    camStatus.textContent = cameraErrorMessage(e);
    camStatus.classList.add('error');
    $('btnStartExam').disabled = true;
  }
}

function formatJudge(ev) {
  if (!ev) return '—';
  const foot = ev.foot === 'right' ? '右' : '左';
  return `${foot} ${ev.symbol || ''} ${ev.note || ev.judgment}`;
}

function runAnalysisOnBuffer(buffer, opts = {}) {
  const frames = buffer.map((b) => ({
    t: b.t,
    landmarks: b.landmarks,
  }));
  const result = analyzeJumpSequence(frames, {
    windowEndSec: state.durationSec,
    sensitivity: state.sensitivity,
    allowFirstJumpWithoutWrist: true,
    ...opts,
  });
  state.events = result.events;
  state.lastResult = result;
  return result;
}

function updateExamHud(result) {
  $('rightCountDisplay').textContent = String(result.rightSuccessCount);
  $('leftCountDisplay').textContent = String(result.leftReferenceCount);
  const last = result.events[result.events.length - 1];
  $('lastJudgeDisplay').textContent = formatJudge(last);
}

let examTimer = null;
let examRaf = null;

function stopExam() {
  state.examRunning = false;
  if (examTimer) clearInterval(examTimer);
  if (examRaf) cancelAnimationFrame(examRaf);
  examTimer = null;
  $('btnStopExam').classList.add('hidden');
  $('btnStartExam').classList.remove('hidden');
  beep(440, 0.25);
}

function startExam() {
  if (!state.modelReady || !state.stream) return;
  state.landmarkBuffer = [];
  state.examRunning = true;
  $('btnStartExam').classList.add('hidden');
  $('btnStopExam').classList.remove('hidden');
  const video = $('examVideo');
  let examStartMedia = null;
  let counting = false;

  speechCountdown(state.durationSec, () => {
    examStartMedia = video.currentTime || 0;
    counting = true;
    const t0 = performance.now();
    examTimer = setInterval(() => {
      const elapsed = (performance.now() - t0) / 1000;
      const remain = Math.max(0, state.durationSec - elapsed);
      $('countdownDisplay').textContent = remain.toFixed(1);
      if (remain <= 0) {
        stopExam();
        finalizeExamSession();
      }
    }, 100);
  });

  const loop = () => {
    if (state.examRunning && counting && state.poseLandmarker && video.readyState >= 2) {
      const now = performance.now();
      const res = state.poseLandmarker.detectForVideo(video, now);
      if (res?.landmarks?.[0]) {
        const t = Math.max(0, video.currentTime - examStartMedia);
        if (t <= state.durationSec + 0.5) {
          state.landmarkBuffer.push({
            t,
            landmarks: res.landmarks[0],
          });
          if (state.landmarkBuffer.length % 3 === 0) {
            const filtered = state.landmarkBuffer.filter(
              (f) => f.t <= state.durationSec
            );
            updateExamHud(runAnalysisOnBuffer(filtered));
          }
        }
      }
    }
    if (state.examRunning || counting) examRaf = requestAnimationFrame(loop);
  };
  examRaf = requestAnimationFrame(loop);
}

function finalizeExamSession() {
  const filtered = state.landmarkBuffer.filter((f) => f.t <= state.durationSec);
  const result = runAnalysisOnBuffer(filtered);
  updateExamHud(result);
  $('resultRight').textContent = result.rightSuccessCount;
  $('resultLeft').textContent = result.leftReferenceCount;
  $('resultCard').classList.remove('hidden');
  showPanel('video');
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
  $('resultLeft').textContent = scores.leftReferenceCount;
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
    div.innerHTML = `<div><strong>${r.student || '（未填）'}</strong><small>${r.date} · ${r.durationSec}秒 · 右 ${r.right} / 左參考 ${r.left}${r.accuracy != null ? ` · 準確率 ${(r.accuracy * 100).toFixed(0)}%` : ''}</small></div>`;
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

function drawFrameWithRotation(ctx, video, w, h, deg) {
  const r = ((deg % 360) + 360) % 360;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.save();
  if (r === 90) {
    ctx.translate(h, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(video, 0, 0, h, w);
  } else if (r === 180) {
    ctx.translate(w, h);
    ctx.rotate(Math.PI);
    ctx.drawImage(video, 0, 0, w, h);
  } else if (r === 270) {
    ctx.translate(0, w);
    ctx.rotate(-Math.PI / 2);
    ctx.drawImage(video, 0, 0, h, w);
  } else {
    ctx.drawImage(video, 0, 0, w, h);
  }
  ctx.restore();
}

async function scoreOrientation(landmarker, video, deg, times) {
  let hit = 0;
  let total = 0;
  const canvas = $('analyzeCanvas');
  const ctx = canvas.getContext('2d');
  for (const t of times) {
    await seekVideo(video, t);
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    canvas.width = vw;
    canvas.height = vh;
    drawFrameWithRotation(ctx, video, vw, vh, deg);
    const res = landmarker.detectForVideo(canvas, t * 1000);
    if (res?.landmarks?.[0]) {
      total++;
      const lm = res.landmarks[0];
      const conf =
        (lm[27]?.visibility ?? 0) +
        (lm[28]?.visibility ?? 0) +
        (lm[15]?.visibility ?? 0) +
        (lm[16]?.visibility ?? 0);
      if (conf / 4 > 0.5) hit++;
    }
  }
  return total ? hit / total : 0;
}

function seekVideo(video, t) {
  return new Promise((resolve) => {
    const on = () => {
      video.removeEventListener('seeked', on);
      resolve();
    };
    video.addEventListener('seeked', on);
    video.currentTime = Math.min(t, video.duration - 0.01);
  });
}

async function detectBestRotation(video, landmarker) {
  const samples = [0.2, 0.5, 0.8].map((p) => video.duration * p).filter((t) => t > 0);
  const degs = [0, 90, 180, 270];
  let best = 0;
  let bestScore = -1;
  const scores = {};
  for (const d of degs) {
    scores[d] = await scoreOrientation(landmarker, video, d, samples);
    if (scores[d] > bestScore) {
      bestScore = scores[d];
      best = d;
    }
  }
  return { best, bestScore, scores };
}

async function analyzeVideoFile() {
  const video = $('analyzeVideo');
  const status = $('videoAnalyzeStatus');
  const prog = $('videoProgress');
  if (!state.videoFile) return;
  showPanel('video');
  $('videoPreviewWrap').classList.remove('hidden');
  $('btnAnalyzeVideo').disabled = true;
  status.textContent = '準備姿勢模型…';
  if (!state.modelReady) await loadPoseModel();
  if (!state.poseLandmarker) {
    status.textContent = '模型未就緒，無法分析';
    $('btnAnalyzeVideo').disabled = false;
    return;
  }
  const url = URL.createObjectURL(state.videoFile);
  video.src = url;
  await new Promise((res, rej) => {
    video.onloadedmetadata = res;
    video.onerror = rej;
  });

  let rotation = 0;
  if ($('rotationSelect').value === 'auto') {
    status.textContent = '自動偵測影片方向…';
    const det = await detectBestRotation(video, state.poseLandmarker);
    state.detectedRotation = det.best;
    state.autoRotationLocked = (det.scores[0] ?? 0) >= 0.55;
    if (state.autoRotationLocked) rotation = 0;
    else rotation = det.best;
    $('rotationHint').textContent = `方向分數：0°=${det.scores[0]?.toFixed(2)} 90°=${det.scores[90]?.toFixed(2)} 180°=${det.scores[180]?.toFixed(2)} 270°=${det.scores[270]?.toFixed(2)}；選用 ${rotation}°${state.autoRotationLocked ? '（不旋轉≥0.55，已鎖定不旋轉）' : ''}`;
    if (state.autoRotationLocked) {
      $('rotationSelect').value = '0';
      $('rotationSelect').disabled = true;
    } else {
      $('rotationSelect').disabled = false;
    }
  } else {
    rotation = Number($('rotationSelect').value);
    $('rotationHint').textContent = `手動方向：${rotation}°`;
  }

  const startAt = Number($('videoStartSec').value) || 0;
  const endAt = startAt + state.durationSec;
  const sampleFps = 15;
  const step = 1 / sampleFps;
  const buffer = [];
  let t = startAt;
  let n = 0;
  const totalSteps = Math.ceil((endAt - startAt) / step);
  const canvas = $('analyzeCanvas');
  const ctx = canvas.getContext('2d');

  while (t < endAt && t < video.duration) {
    await seekVideo(video, t);
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    canvas.width = vw;
    canvas.height = vh;
    drawFrameWithRotation(ctx, video, vw, vh, rotation);
    const res = state.poseLandmarker.detectForVideo(canvas, t * 1000);
    if (res?.landmarks?.[0]) {
      buffer.push({ t: t - startAt, landmarks: res.landmarks[0] });
    }
    n++;
    const pct = Math.min(100, Math.round((n / totalSteps) * 100));
    prog.style.width = `${pct}%`;
    status.textContent = `階段：逐格辨識 · 取樣 ${n}/${totalSteps} 格 · 成功格 ${buffer.length} · 進度 ${pct}%`;
    t += step;
  }

  const result = runAnalysisOnBuffer(buffer, { windowEndSec: state.durationSec });
  $('resultRight').textContent = result.rightSuccessCount;
  $('resultLeft').textContent = result.leftReferenceCount;
  $('resultCard').classList.remove('hidden');
  status.textContent = `分析完成：${buffer.length} 格有姿勢 · 右腳 ${result.rightSuccessCount} 次`;
  $('btnAnalyzeVideo').disabled = false;
  URL.revokeObjectURL(url);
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
  $('btnStartExam').onclick = startExam;
  $('btnStopExam').onclick = stopExam;

  $('videoFile').addEventListener('change', (e) => {
    state.videoFile = e.target.files?.[0] || null;
    $('btnAnalyzeVideo').disabled = !state.videoFile;
  });

  $('inputCaptureVideo').addEventListener('change', (e) => {
    state.videoFile = e.target.files?.[0] || null;
    if (state.videoFile) {
      $('videoFile').value = '';
      $('btnAnalyzeVideo').disabled = false;
      analyzeVideoFile();
    }
  });

  $('rotationSelect').addEventListener('change', () => {
    if (state.autoRotationLocked && $('rotationSelect').value !== '0' && $('rotationSelect').value !== 'auto') {
      $('rotationHint').textContent = '自動偵測時不旋轉分數已≥0.55，不建議改旋轉（仍可強制選擇）。';
    }
  });

  $('btnAnalyzeVideo').onclick = analyzeVideoFile;
  $('btnManualReview').onclick = () => {
    renderEventTable();
    refreshAccuracy();
    showPanel('manual');
  };
  $('btnSaveRecord').onclick = saveCurrentRecord;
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
  $('btnExportRecordsCsv').onclick = () => {
    const list = loadRecords();
    const header = 'date,student,durationSec,right,left,accuracy';
    const body = list
      .map((r) =>
        [r.date, r.student, r.durationSec, r.right, r.left, r.accuracy ?? ''].join(',')
      )
      .join('\n');
    downloadBlob(new Blob([[header, body].join('\n')], { type: 'text/csv' }), 'records.csv');
  };
}

function init() {
  loadSensitivity();
  bindUi();
  renderRecords();
}

init();