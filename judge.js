/**
 * 跳繩判定純函數（Node / 瀏覽器）
 * 腳踝 27/28，手腕 15/16
 */

export const POSE = {
  LEFT_WRIST: 15,
  RIGHT_WRIST: 16,
  LEFT_ANKLE: 27,
  RIGHT_ANKLE: 28,
  LEFT_HIP: 23,
  RIGHT_HIP: 24,
};

export const DEFAULT_SENSITIVITY = {
  liftThresholdPct: 0.05,
  wristToleranceSec: 0.15,
  minConfidence: 0.7,
};

export const JUDGE = {
  SUCCESS: 'success',
  STUCK: 'stuck',
  UNKNOWN: 'unknown',
  GRAY: 'gray',
  RESTART_PREP: 'restart_prep',
};

export function parseSensitivityText(text) {
  const out = { ...DEFAULT_SENSITIVITY };
  if (!text || typeof text !== 'string') return out;
  const lift = text.match(/抬腳門檻[：:\s]*([\d.]+)/);
  const wrist = text.match(/手腕容忍[：:\s]*([\d.]+)/);
  const conf = text.match(/最低信心[：:\s]*([\d.]+)/);
  if (lift) {
    let v = Number(lift[1]);
    if (v > 1) v /= 100;
    out.liftThresholdPct = v;
  }
  if (wrist) out.wristToleranceSec = Number(wrist[1]);
  if (conf) {
    let c = Number(conf[1]);
    if (c > 1) c /= 100;
    out.minConfidence = c;
  }
  return out;
}

function lm(frame, index) {
  const landmarks = frame.landmarks;
  if (!landmarks || landmarks.length <= index) return null;
  const p = landmarks[index];
  if (!p) return null;
  const vis = p.visibility ?? p.presence ?? 1;
  return { x: p.x, y: p.y, z: p.z ?? 0, visibility: vis };
}

function mergeSensitivity(opts = {}) {
  return {
    liftThresholdPct:
      opts.liftThresholdPct ?? DEFAULT_SENSITIVITY.liftThresholdPct,
    wristToleranceSec:
      opts.wristToleranceSec ?? DEFAULT_SENSITIVITY.wristToleranceSec,
    minConfidence: opts.minConfidence ?? DEFAULT_SENSITIVITY.minConfidence,
  };
}

function footLift(frame, ankleIndex, hipIndex) {
  const ankle = lm(frame, ankleIndex);
  const hip = lm(frame, hipIndex);
  if (!ankle || !hip) return null;
  return hip.y - ankle.y;
}

function median(arr) {
  const a = arr.filter((x) => x != null && !Number.isNaN(x)).sort((x, y) => x - y);
  if (!a.length) return 0;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

const SMOOTH_HALF_WINDOW_SEC = 0.03;
const ANKLE_PEAK_MIN_INTERVAL_SEC = 0.3;

function medianSampleInterval(times) {
  if (!times || times.length < 2) return 1 / 30;
  const dts = [];
  for (let i = 1; i < times.length; i++) {
    const d = times[i] - times[i - 1];
    if (d > 0 && d < 1) dts.push(d);
  }
  return dts.length ? median(dts) : 1 / 30;
}

/** 依取樣間隔換算平滑半徑（時間窗約 <= SMOOTH_HALF_WINDOW_SEC） */
export function smoothRadiusForTimes(times, halfWindowSec = SMOOTH_HALF_WINDOW_SEC) {
  const dt = medianSampleInterval(times);
  if (dt <= 0) return 2;
  const r = Math.round(halfWindowSec / dt);
  if (dt <= 1 / 28) {
    return Math.max(2, Math.min(r, 4));
  }
  return Math.max(0, Math.min(r, 4));
}

function smooth(values, radius = 2) {
  const out = [];
  for (let i = 0; i < values.length; i++) {
    let sum = 0;
    let n = 0;
    for (let j = i - radius; j <= i + radius; j++) {
      if (j >= 0 && j < values.length && values[j] != null) {
        sum += values[j];
        n++;
      }
    }
    out.push(n ? sum / n : null);
  }
  return out;
}

function smoothSeriesByTime(values, times, halfWindowSec = SMOOTH_HALF_WINDOW_SEC) {
  const radius = smoothRadiusForTimes(times, halfWindowSec);
  return smooth(values, radius);
}

function filterPeaksMinInterval(peaks, minSec = ANKLE_PEAK_MIN_INTERVAL_SEC) {
  if (!peaks.length) return peaks;
  const sorted = [...peaks].sort((a, b) => a.time - b.time);
  const out = [];
  for (const p of sorted) {
    if (!out.length || p.time - out[out.length - 1].time >= minSec) {
      out.push(p);
      continue;
    }
    const prev = out[out.length - 1];
    if (p.liftHeight > prev.liftHeight) out[out.length - 1] = p;
  }
  return out;
}

function findPeaks(series, times, minProminence) {
  const peaks = [];
  for (let i = 1; i < series.length - 1; i++) {
    const v = series[i];
    if (v == null) continue;
    const vl = series[i - 1] ?? v;
    const vr = series[i + 1] ?? v;
    if (v <= vl || v <= vr) continue;
    const prom = v - Math.max(vl, vr);
    if (prom >= minProminence) {
      peaks.push({ index: i, time: times[i], value: v });
    }
  }
  return peaks;
}

function nearestWristPeak(peaks, time, maxDist) {
  let best = null;
  let bestD = Infinity;
  for (const p of peaks) {
    const d = Math.abs(p.time - time);
    if (d <= maxDist && d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best;
}

function frameConfidence(frame) {
  const indices = [
    POSE.LEFT_ANKLE,
    POSE.RIGHT_ANKLE,
    POSE.LEFT_WRIST,
    POSE.RIGHT_WRIST,
  ];
  let sum = 0;
  let n = 0;
  for (const i of indices) {
    const p = lm(frame, i);
    if (p) {
      sum += p.visibility;
      n++;
    }
  }
  return n ? sum / n : 0;
}

function buildWristRhythm(frames) {
  const times = frames.map((f) => f.t);
  const energy = [];
  let prev = null;
  for (const f of frames) {
    const lw = lm(f, POSE.LEFT_WRIST);
    const rw = lm(f, POSE.RIGHT_WRIST);
    if (!lw || !rw) {
      energy.push(0);
      continue;
    }
    if (!prev) energy.push(0);
    else {
      const dL = Math.hypot(lw.x - prev.lx, lw.y - prev.ly);
      const dR = Math.hypot(rw.x - prev.rx, rw.y - prev.ry);
      energy.push(dL + dR);
    }
    prev = { lx: lw.x, ly: lw.y, rx: rw.x, ry: rw.y };
  }
  const sm = smoothSeriesByTime(energy, times, SMOOTH_HALF_WINDOW_SEC);
  const base = median(sm) * 0.5;
  const peaks = findPeaks(sm, times, Math.max(base, 0.002));
  return { sm, peaks };
}

function localValley(series, center, radius = 8) {
  let min = Infinity;
  for (let j = center - radius; j <= center + radius; j++) {
    if (j >= 0 && j < series.length && series[j] != null) {
      min = Math.min(min, series[j]);
    }
  }
  return Number.isFinite(min) ? min : series[center] ?? 0;
}

function footPeaks(frames, ankleIndex, hipIndex, liftThresh) {
  const times = frames.map((f) => f.t);
  const lifts = frames.map((f) => footLift(f, ankleIndex, hipIndex));
  const sm = smoothSeriesByTime(
    lifts.map((v) => v ?? 0),
    times,
    SMOOTH_HALF_WINDOW_SEC
  );
  const ground = percentile(sm, 0.15);
  const rawPeaks = [];
  for (let i = 1; i < sm.length - 1; i++) {
    const v = sm[i];
    if (v <= sm[i - 1] || v <= sm[i + 1]) continue;
    const valley = localValley(sm, i);
    const liftHeight = v - valley;
    if (liftHeight < liftThresh * 0.85) continue;
    rawPeaks.push({
      index: i,
      time: times[i],
      liftHeight,
      rawLift: v,
      groundRef: ground,
    });
  }
  const peaks = filterPeaksMinInterval(rawPeaks);
  return { sm, peaks, ground };
}

function percentile(arr, p) {
  const a = arr.filter((x) => x != null && !Number.isNaN(x)).sort((x, y) => x - y);
  if (!a.length) return 0;
  const idx = Math.min(a.length - 1, Math.floor(a.length * p));
  return a[idx];
}

function wristActiveAt(wrist, index) {
  const med = median(wrist.sm) || 0.002;
  return (wrist.sm[index] ?? 0) >= med * 0.55;
}

function symbolFor(event) {
  switch (event.judgment) {
    case JUDGE.SUCCESS:
      return '✔';
    case JUDGE.STUCK:
      return '✖';
    case JUDGE.UNKNOWN:
      return '？';
    case JUDGE.GRAY:
    case JUDGE.RESTART_PREP:
      return '—';
    default:
      return '?';
  }
}

/**
 * @param {Array<{ t: number, landmarks: object[] }>} frames
 * @param {object} options testStartTime, windowEndSec, sensitivity, isFirstJumpExemptRestart
 */
export function analyzeJumpSequence(frames, options = {}) {
  const sens = mergeSensitivity(options.sensitivity ?? options);
  const testStart = options.testStartTime ?? frames[0]?.t ?? 0;
  const windowEnd =
    options.windowEndSec != null
      ? testStart + options.windowEndSec
      : Infinity;

  if (!frames.length) {
    return {
      events: [],
      rightSuccessCount: 0,
      leftReferenceCount: 0,
      sensitivity: sens,
    };
  }

  const leftPeaks = footPeaks(
    frames,
    POSE.LEFT_ANKLE,
    POSE.LEFT_HIP,
    sens.liftThresholdPct
  ).peaks;
  const rightPeaks = footPeaks(
    frames,
    POSE.RIGHT_ANKLE,
    POSE.RIGHT_HIP,
    sens.liftThresholdPct
  ).peaks;

  const wrist = buildWristRhythm(frames);
  const mergedFootEvents = [
    ...leftPeaks.map((p) => ({ ...p, foot: 'left' })),
    ...rightPeaks.map((p) => ({ ...p, foot: 'right' })),
  ].sort((a, b) => a.time - b.time);

  const events = [];
  let rhythmBrokenAt = null;
  let stuckPhase = null;
  let stuckPhaseAt = null;
  let steppingMode = false;
  let lastWristTime = wrist.peaks[0]?.time ?? testStart;
  let hadSuccessfulRhythm = false;
  let rightSuccessCount = 0;
  let leftReferenceCount = 0;
  let lastRightSuccessTime = -Infinity;
  let firstRightPeakDone = false;
  let pendingRestartPrep = false;

  const tol = sens.wristToleranceSec;
  const minConf = sens.minConfidence;

  for (const peak of mergedFootEvents) {
    if (peak.time < testStart || peak.time > windowEnd) continue;

    if (
      stuckPhase != null &&
      stuckPhaseAt != null &&
      peak.time - stuckPhaseAt > 1.2
    ) {
      stuckPhase = null;
      stuckPhaseAt = null;
      steppingMode = false;
    }

    const frame = frames[peak.index];
    const conf = frameConfidence(frame);
    const wristMatch = nearestWristPeak(wrist.peaks, peak.time, tol);
    const wristPeakMatch = wristMatch != null;
    let wristAligned =
      wristPeakMatch || wristActiveAt(wrist, peak.index);
    if (wristPeakMatch) {
      lastWristTime = wristMatch.time;
      hadSuccessfulRhythm = true;
      steppingMode = false;
      rhythmBrokenAt = null;
      stuckPhase = null;
      stuckPhaseAt = null;
      pendingRestartPrep = false;
    } else if (wristAligned) {
      lastWristTime = peak.time;
      hadSuccessfulRhythm = true;
      steppingMode = false;
    }

    const liftWeak = peak.liftHeight < sens.liftThresholdPct * 0.6;
    const wristWeak =
      !wristAligned &&
      wrist.sm[peak.index] < (median(wrist.sm) || 0.002) * 0.4;

    let judgment = JUDGE.UNKNOWN;
    let note = '';

    const gapSinceWrist = peak.time - lastWristTime;
    if (gapSinceWrist > 1.0) {
      rhythmBrokenAt = rhythmBrokenAt ?? peak.time;
      pendingRestartPrep = hadSuccessfulRhythm && firstRightPeakDone;
    }

    if (
      peak.foot === 'right' &&
      pendingRestartPrep &&
      !wristPeakMatch &&
      firstRightPeakDone
    ) {
      judgment = JUDGE.RESTART_PREP;
      note = '重啟預備跳';
      steppingMode = true;
      pendingRestartPrep = false;
    }

    if (
      peak.foot === 'left' &&
      lastRightSuccessTime > peak.time - 0.55 &&
      !wristAligned &&
      peak.liftHeight >= sens.liftThresholdPct * 0.5
    ) {
      judgment = JUDGE.STUCK;
      stuckPhase = 'left';
      stuckPhaseAt = peak.time;
      note = '左腳卡繩';
    }

    if (judgment !== JUDGE.RESTART_PREP && judgment !== JUDGE.STUCK) {
      if (liftWeak && wristWeak) {
        judgment = JUDGE.UNKNOWN;
        note = '兩腳特徵都弱';
      } else if (steppingMode || (stuckPhase === 'right' && peak.foot === 'left')) {
        if (!wristAligned) {
          judgment = JUDGE.GRAY;
          note = '踏步不計';
        }
      } else if (rhythmBrokenAt != null && gapSinceWrist > 0.35 && !wristAligned) {
        judgment = JUDGE.STUCK;
        if (peak.foot === 'left' && lastRightSuccessTime > peak.time - 0.5) {
          stuckPhase = 'left';
          stuckPhaseAt = peak.time;
          note = '左腳卡繩';
        } else if (peak.foot === 'right') {
          stuckPhase = 'right';
          stuckPhaseAt = peak.time;
          note = '右腳卡繩';
          steppingMode = true;
        } else {
          note = '節奏中斷卡繩';
        }
      } else if (conf < minConf) {
        judgment = JUDGE.UNKNOWN;
        note = '信心不足';
      } else if (wristAligned && peak.liftHeight >= sens.liftThresholdPct * 0.75) {
        judgment = JUDGE.SUCCESS;
        note = '離地與手腕吻合';
      } else if (!wristAligned && peak.liftHeight >= sens.liftThresholdPct) {
        judgment = JUDGE.STUCK;
        note = '手腕未吻合';
      } else {
        judgment = JUDGE.UNKNOWN;
      }
    }

    if (stuckPhase === 'right' && peak.foot === 'right') {
      judgment = JUDGE.GRAY;
      note = '右腳卡繩後不計';
    }
    if (stuckPhase === 'right' && peak.foot === 'left' && judgment === JUDGE.SUCCESS) {
      judgment = JUDGE.GRAY;
      note = '左腳參考灰色';
    }

    if (
      peak.foot === 'right' &&
      !firstRightPeakDone &&
      judgment === JUDGE.RESTART_PREP
    ) {
      judgment = JUDGE.SUCCESS;
      note = '測驗第一跳';
      wristAligned = true;
    }

    if (
      peak.foot === 'right' &&
      !firstRightPeakDone &&
      judgment !== JUDGE.SUCCESS &&
      peak.liftHeight >= sens.liftThresholdPct &&
      conf >= minConf &&
      options.allowFirstJumpWithoutWrist === true
    ) {
      judgment = JUDGE.SUCCESS;
      note = '測驗第一跳';
    }

    const ev = {
      time: peak.time,
      foot: peak.foot,
      judgment,
      symbol: '',
      liftHeight: peak.liftHeight,
      airborneAt: peak.time,
      wristAligned: wristAligned && judgment === JUDGE.SUCCESS,
      confidence: conf,
      sensitivity: { ...sens },
      note,
    };
    ev.symbol = symbolFor(ev);

    if (judgment === JUDGE.SUCCESS) {
      if (peak.foot === 'right') {
        rightSuccessCount++;
        lastRightSuccessTime = peak.time;
        firstRightPeakDone = true;
      } else {
        leftReferenceCount++;
      }
    } else if (judgment === JUDGE.GRAY || judgment === JUDGE.RESTART_PREP) {
      /* 不計 */
    } else if (judgment === JUDGE.STUCK && peak.foot === 'left') {
      /* 左腳卡繩右腳仍照算 — 此事件本身失敗 */
    }

    events.push(ev);
  }

  const RESCUE_NEIGHBOR_MAX_SEC = 0.42;
  const RESCUE_MIN_CANDIDATES = 4;
  const RESCUE_LIFT_FACTOR = 0.75;

  function sandwichedByOtherFootSuccess(i) {
    const e = events[i];
    const prev = events[i - 1];
    const next = events[i + 1];
    if (!prev || !next) return false;
    const otherFoot = e.foot === 'left' ? 'right' : 'left';
    if (prev.judgment !== JUDGE.SUCCESS || prev.foot !== otherFoot) return false;
    if (next.judgment !== JUDGE.SUCCESS || next.foot !== otherFoot) return false;
    if (e.time - prev.time > RESCUE_NEIGHBOR_MAX_SEC) return false;
    if (next.time - e.time > RESCUE_NEIGHBOR_MAX_SEC) return false;
    return true;
  }

  function meetsRescueLiftAndConf(e) {
    return (
      e.confidence >= minConf &&
      e.liftHeight >= sens.liftThresholdPct * RESCUE_LIFT_FACTOR
    );
  }

  function applyRhythmRescue(i) {
    const e = events[i];
    e.judgment = JUDGE.SUCCESS;
    e.note = '交替節奏吻合';
    e.wristAligned = true;
    e.symbol = symbolFor(e);
  }

  let didRescue = false;
  const rescueIndices = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.judgment !== JUDGE.STUCK) continue;
    if (!meetsRescueLiftAndConf(e)) continue;
    if (!sandwichedByOtherFootSuccess(i)) continue;
    rescueIndices.push(i);
  }
  if (rescueIndices.length >= RESCUE_MIN_CANDIDATES) {
    for (const i of rescueIndices) applyRhythmRescue(i);
    didRescue = true;
  }

  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.judgment !== JUDGE.UNKNOWN) continue;
    if (!meetsRescueLiftAndConf(e)) continue;
    if (!sandwichedByOtherFootSuccess(i)) continue;
    applyRhythmRescue(i);
    didRescue = true;
  }

  if (didRescue) {
    const recount = countScoreFromEvents(events);
    rightSuccessCount = recount.rightSuccessCount;
    leftReferenceCount = recount.leftReferenceCount;
  }

  return {
    events,
    rightSuccessCount,
    leftReferenceCount,
    sensitivity: sens,
  };
}

export function applyManualOverrides(events, overrides) {
  const list = events.map((e) => ({ ...e }));
  for (const o of overrides || []) {
    if (o.action === 'delete' && o.index != null) {
      list.splice(o.index, 1);
      continue;
    }
    if (o.index != null && list[o.index]) {
      if (o.judgment) list[o.index].judgment = o.judgment;
      if (o.symbol != null) list[o.index].symbol = o.symbol;
      else list[o.index].symbol = symbolFor(list[o.index]);
    }
    if (o.action === 'add' && o.event) {
      list.push({ ...o.event, symbol: symbolFor(o.event) });
    }
  }
  list.sort((a, b) => a.time - b.time);
  return list;
}

export function countScoreFromEvents(events) {
  let right = 0;
  let left = 0;
  for (const e of events) {
    if (e.judgment === JUDGE.SUCCESS) {
      if (e.foot === 'right') right++;
      else left++;
    }
  }
  return { rightSuccessCount: right, leftReferenceCount: left };
}

/** 錄影是否已保存次數時間軸（[]＝已保存但零事件；null/undefined＝舊版未保存） */
export function recordingHasSavedTimeline(timeline) {
  return Array.isArray(timeline);
}

/** 錄影時間軸：僅保留回放同步所需欄位 */
export function slimTimelineEvents(events) {
  if (!events?.length) return [];
  return events.map((e) => {
    const row = {
      time: e.time,
      foot: e.foot,
      judgment: e.judgment,
    };
    if (e.symbol != null) row.symbol = e.symbol;
    return row;
  });
}

/**
 * 腳邊標記在畫面上的左右槽位（screenLeft = 畫面左側 DOM）。
 * 即時預覽前鏡頭會鏡像；標記語意依「老師看到的身體左右」對應畫面位置。
 * 前鏡頭 mirrorPreviewX=true：解剖左腳→畫面右側槽（與鏡像預覽一致；錄影未鏡像時解剖左在畫面右，亦用此映射）。
 * 後鏡頭 mirrorPreviewX=false：解剖左→畫面左、解剖右→畫面右。
 */
export function markerDomSlotForAnatomicalFoot(foot, mirrorPreviewX) {
  if (foot === 'left') {
    return mirrorPreviewX ? 'screenRight' : 'screenLeft';
  }
  return mirrorPreviewX ? 'screenLeft' : 'screenRight';
}

const REPLAY_MARKER_EMPTY = { kind: 'empty' };

/**
 * 依事件時間軸與影片 currentTime 計算回放覆蓋層狀態（可逆、可重算）。
 * 僅 time <= currentTimeSec 的事件計入；腳邊只反映 SUCCESS / STUCK。
 */
export function computeReplayOverlayFromEvents(events, currentTimeSec) {
  const t = Math.max(0, Number(currentTimeSec) || 0);
  let rightSuccessCount = 0;
  let leftReferenceCount = 0;
  const markers = {
    left: { ...REPLAY_MARKER_EMPTY },
    right: { ...REPLAY_MARKER_EMPTY },
  };

  if (!events?.length) {
    return { rightSuccessCount, leftReferenceCount, markers };
  }

  const sorted = [...events].sort((a, b) => a.time - b.time || 0);
  for (const ev of sorted) {
    if (ev.time > t) break;
    if (ev.judgment === JUDGE.SUCCESS) {
      if (ev.foot === 'right') {
        rightSuccessCount += 1;
        markers.right = { kind: 'success', count: rightSuccessCount };
      } else if (ev.foot === 'left') {
        leftReferenceCount += 1;
        markers.left = { kind: 'success', count: leftReferenceCount };
      }
    } else if (ev.judgment === JUDGE.STUCK) {
      if (ev.foot === 'right') {
        markers.right = { kind: 'stuck' };
      } else if (ev.foot === 'left') {
        markers.left = { kind: 'stuck' };
      }
    }
  }

  return { rightSuccessCount, leftReferenceCount, markers };
}

export function accuracyStats(autoRight, manualRight) {
  if (manualRight == null || manualRight === '') return null;
  const m = Number(manualRight);
  if (Number.isNaN(m)) return null;
  const diff = autoRight - m;
  return {
    manual: m,
    auto: autoRight,
    delta: diff,
    accuracy: m === 0 ? (autoRight === 0 ? 1 : 0) : 1 - Math.abs(diff) / m,
    falsePositive: Math.max(0, diff),
    falseNegative: Math.max(0, -diff),
  };
}

/** 合成 landmarks 供測試 */
export function synthFrame(t, cfg) {
  const {
    leftLift = 0,
    rightLift = 0,
    wristPhase = 0,
    wristAmp = 0.03,
    visibility = 0.95,
  } = cfg;
  const baseY = 0.7;
  const hipY = 0.45;
  const wristY = 0.35 + Math.sin(wristPhase) * wristAmp;
  const cx = 0.5;
  return {
    t,
    landmarks: Array.from({ length: 33 }, (_, i) => {
      let x = cx;
      let y = baseY;
      if (i === POSE.LEFT_HIP || i === POSE.RIGHT_HIP) y = hipY;
      if (i === POSE.LEFT_ANKLE) y = baseY - leftLift;
      if (i === POSE.RIGHT_ANKLE) y = baseY - rightLift;
      if (i === POSE.LEFT_WRIST) {
        x = cx - 0.15;
        y = wristY;
      }
      if (i === POSE.RIGHT_WRIST) {
        x = cx + 0.15;
        y = wristY + 0.02;
      }
      return { x, y, z: 0, visibility };
    }),
  };
}