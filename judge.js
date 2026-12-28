/**
 * 跳繩判定純函數（Node / 瀏覽器）
 * 腳踝 27/28、腳跟 29/30、腳尖 31/32；手腕 15/16
 */

export const POSE = {
  LEFT_WRIST: 15,
  RIGHT_WRIST: 16,
  LEFT_HIP: 23,
  RIGHT_HIP: 24,
  LEFT_ANKLE: 27,
  RIGHT_ANKLE: 28,
  LEFT_HEEL: 29,
  RIGHT_HEEL: 30,
  LEFT_FOOT_INDEX: 31,
  RIGHT_FOOT_INDEX: 32,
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
  // 稀疏取樣（手機播放分析約 15fps）至少平滑 1 格：
  // 半徑 0 會把失敗後跨腳/重啟踏步的假峰值判成成功（51 vs 49）。
  return Math.max(1, Math.min(r, 4));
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
    if (liftHeight < liftThresh * 0.72) continue;
    const weakPeak = liftHeight < liftThresh * 0.85;
    rawPeaks.push({
      index: i,
      time: times[i],
      liftHeight,
      rawLift: v,
      groundRef: ground,
      weakPeak,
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

    if (peak.weakPeak && judgment === JUDGE.SUCCESS) {
      judgment = JUDGE.UNKNOWN;
      note = '抬幅較小待節奏確認';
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
      weakPeak: !!peak.weakPeak,
      frameIndex: peak.index,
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

  const SIMULTANEOUS_LANDING_MAX_SEC = 0.12;
  let didSimultaneousFix = false;
  const simultaneousPaired = new Set();
  for (let i = 0; i < events.length - 1; i++) {
    if (simultaneousPaired.has(i)) continue;
    const a = events[i];
    const b = events[i + 1];
    if (a.foot === b.foot) continue;
    if (b.time - a.time > SIMULTANEOUS_LANDING_MAX_SEC) continue;
    simultaneousPaired.add(i);
    simultaneousPaired.add(i + 1);
    for (const e of [a, b]) {
      e.judgment = JUDGE.GRAY;
      e.note = '雙腳同時落地不計';
      e.symbol = symbolFor(e);
      e.wristAligned = false;
    }
    didSimultaneousFix = true;
  }

  const RESCUE_NEIGHBOR_MAX_SEC = 0.35;
  const RESCUE_NEIGHBOR_SPAN_MAX_SEC = 0.65;
  const RESCUE_DISRUPTION_EXCLUSION_SEC = 0.85;
  const RESCUE_LIFT_FACTOR = 0.75;

  function isIsolatedMisjudgmentNote(note) {
    if (!note) return true;
    if (note === '手腕未吻合' || note === '信心不足' || note === '兩腳特徵都弱') {
      return true;
    }
    return false;
  }

  function isRhythmDisruptionMarker(ev) {
    if (!ev) return false;
    if (ev.judgment === JUDGE.RESTART_PREP) return true;
    const n = ev.note || '';
    if (n === '重啟預備跳') return true;
    if (/左腳卡繩|右腳卡繩|節奏中斷卡繩|右腳卡繩後不計/.test(n)) return true;
    return false;
  }

  function nearRhythmDisruption(i) {
    const t = events[i].time;
    for (let j = 0; j < events.length; j++) {
      if (j === i) continue;
      if (Math.abs(events[j].time - t) > RESCUE_DISRUPTION_EXCLUSION_SEC) continue;
      if (isRhythmDisruptionMarker(events[j])) return true;
    }
    return false;
  }

  function rhythmContinuityAnchor(idx, foot) {
    const anchor = events[idx];
    if (!anchor || anchor.foot !== foot) return false;
    if (anchor.judgment === JUDGE.SUCCESS) return true;
    if (
      (anchor.judgment === JUDGE.STUCK || anchor.judgment === JUDGE.UNKNOWN) &&
      isIsolatedMisjudgmentNote(anchor.note)
    ) {
      return true;
    }
    return false;
  }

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
    if (next.time - prev.time > RESCUE_NEIGHBOR_SPAN_MAX_SEC) return false;
    return true;
  }

  function hasAlternationContinuity(i) {
    const foot = events[i].foot;
    return rhythmContinuityAnchor(i - 2, foot) && rhythmContinuityAnchor(i + 2, foot);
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
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.judgment !== JUDGE.STUCK && e.judgment !== JUDGE.UNKNOWN) continue;
    if (!isIsolatedMisjudgmentNote(e.note)) continue;
    if (nearRhythmDisruption(i)) continue;
    if (!meetsRescueLiftAndConf(e)) continue;
    if (!sandwichedByOtherFootSuccess(i)) continue;
    if (!hasAlternationContinuity(i)) continue;
    applyRhythmRescue(i);
    didRescue = true;
  }

  const FAST_SAME_FOOT_MIN_SEC = 0.35;
  const FAST_SAME_FOOT_MAX_SEC = 0.65;
  const FAST_SAME_FOOT_DELTA_MAX_SEC = 0.2;
  const FAST_WRIST_WINDOW_SEC = 0.3;
  const FAST_ANCHOR_WINDOW_SEC = 1.5;
  const FAST_RESCUE_LIFT_FACTOR = 0.72;
  const FAST_RESCUE_MAX_ROUNDS = 4;
  const wristSmMed = median(wrist.sm) || 0.002;

  function sameFootEventIndex(i, direction) {
    const foot = events[i].foot;
    if (direction < 0) {
      for (let j = i - 1; j >= 0; j--) {
        if (events[j].foot === foot) return j;
      }
    } else {
      for (let j = i + 1; j < events.length; j++) {
        if (events[j].foot === foot) return j;
      }
    }
    return -1;
  }

  function wristEnergyStrongNear(ev) {
    const t = ev.time;
    let maxSm = 0;
    for (let j = 0; j < frames.length; j++) {
      if (Math.abs(frames[j].t - t) > FAST_WRIST_WINDOW_SEC) continue;
      maxSm = Math.max(maxSm, wrist.sm[j] ?? 0);
    }
    return maxSm >= wristSmMed * 0.9;
  }

  function sameFootSuccessAnchorCount(i) {
    const foot = events[i].foot;
    const t = events[i].time;
    let n = 0;
    for (let j = 0; j < events.length; j++) {
      const e = events[j];
      if (e.foot !== foot || e.judgment !== JUDGE.SUCCESS) continue;
      if (Math.abs(e.time - t) <= FAST_ANCHOR_WINDOW_SEC) n++;
    }
    return n;
  }

  function qualifiesFastSameFootRhythmRescue(i) {
    const e = events[i];
    if (e.judgment === JUDGE.SUCCESS) return false;
    if (nearRhythmDisruption(i)) return false;
    if (e.note === '雙腳同時落地不計') return false;
    if (e.confidence < minConf) return false;
    if (e.liftHeight < sens.liftThresholdPct * FAST_RESCUE_LIFT_FACTOR) return false;

    const prevI = sameFootEventIndex(i, -1);
    const nextI = sameFootEventIndex(i, 1);
    if (prevI < 0 || nextI < 0) return false;

    const d1 = e.time - events[prevI].time;
    const d2 = events[nextI].time - e.time;
    if (d1 < FAST_SAME_FOOT_MIN_SEC || d1 > FAST_SAME_FOOT_MAX_SEC) return false;
    if (d2 < FAST_SAME_FOOT_MIN_SEC || d2 > FAST_SAME_FOOT_MAX_SEC) return false;
    if (Math.abs(d1 - d2) > FAST_SAME_FOOT_DELTA_MAX_SEC) return false;

    if (e.weakPeak) {
      const prevOk = events[prevI].judgment === JUDGE.SUCCESS;
      const nextOk = events[nextI].judgment === JUDGE.SUCCESS;
      if (!prevOk && !nextOk) return false;
    }

    if (!wristEnergyStrongNear(e)) return false;
    if (sameFootSuccessAnchorCount(i) < 2) return false;
    return true;
  }

  let didFastRescue = false;
  for (let round = 0; round < FAST_RESCUE_MAX_ROUNDS; round++) {
    let changed = false;
    for (let i = 0; i < events.length; i++) {
      if (!qualifiesFastSameFootRhythmRescue(i)) continue;
      applyRhythmRescue(i);
      didFastRescue = true;
      changed = true;
    }
    if (!changed) break;
  }

  if (didRescue || didSimultaneousFix || didFastRescue) {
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

/** 是否已保存語音字幕時間軸（[]＝已保存但無句；null/undefined＝舊版未保存） */
export function recordingHasSavedSubtitles(subtitles) {
  return Array.isArray(subtitles);
}

const ZH_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/** 0–999 阿拉伯數字轉中文讀法（與語音播報一致） */
export function numberToZh(n) {
  if (!Number.isFinite(n) || n < 0 || n > 999) return String(n);
  if (n === 0) return '零';
  if (n < 10) return ZH_DIGITS[n];
  if (n < 20) return n === 10 ? '十' : `十${ZH_DIGITS[n % 10]}`;
  if (n < 100) {
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    return `${ZH_DIGITS[tens]}十${ones ? ZH_DIGITS[ones] : ''}`;
  }
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const head = `${ZH_DIGITS[hundreds]}百`;
  if (rest === 0) return head;
  if (rest < 10) return `${head}零${ZH_DIGITS[rest]}`;
  if (rest < 20) {
    return rest === 10 ? `${head}一十` : `${head}一十${ZH_DIGITS[rest % 10]}`;
  }
  const tens = Math.floor(rest / 10);
  const ones = rest % 10;
  return `${head}${ZH_DIGITS[tens]}十${ones ? ZH_DIGITS[ones] : ''}`;
}

/** 測驗結束語音／字幕結果句 */
export function examResultAnnounceText(durationSec, rightCount) {
  const rightZh = numberToZh(rightCount);
  if (durationSec === 30) return `三十秒跑步跳，右腳${rightZh}下`;
  if (durationSec === 60) return `一分鐘跑步跳，右腳${rightZh}下`;
  if (durationSec === 120) return `兩分鐘跑步跳，右腳${rightZh}下`;
  return `${numberToZh(durationSec)}秒跑步跳，右腳${rightZh}下`;
}

const END_COUNTDOWN_ZH = { 5: '五', 4: '四', 3: '三', 2: '二', 1: '一' };

export const SUBTITLE_DEFAULT_HOLD_SEC = 1.2;
export const SUBTITLE_RESULT_HOLD_SEC = 3;

/** 上傳／錄影逐格分析：慢速播放取樣（不影響判定規則） */
export const VIDEO_SAMPLE_TARGET_FPS = 30;
export const VIDEO_SAMPLE_PLAYBACK_RATE = 0.5;
export const VIDEO_SAMPLE_SLOW_NOTICE =
  '逐格分析較慢，30 秒影片約需 1 分鐘，請勿離開頁面。';

export function videoSampleTargetFrameCount(
  spanSec,
  fps = VIDEO_SAMPLE_TARGET_FPS
) {
  return Math.max(1, Math.round(Math.max(0.1, spanSec) * fps));
}

export function videoSamplePlaybackWallSeconds(
  spanSec,
  playbackRate = VIDEO_SAMPLE_PLAYBACK_RATE
) {
  return Math.max(0.1, spanSec) / Math.max(0.05, playbackRate);
}

export function videoSampleStallTimeoutMs(
  spanSec,
  playbackRate = VIDEO_SAMPLE_PLAYBACK_RATE
) {
  const wallSec = videoSamplePlaybackWallSeconds(spanSec, playbackRate);
  return Math.min(300_000, Math.round(wallSec * 1000 * 2.5 + 30_000));
}

export function videoSampleStallBumpTimeoutMs(overallStallMs) {
  return Math.min(45_000, Math.max(18_000, Math.round(overallStallMs * 0.15)));
}

export function formatVideoSampleProgressStatus({
  methodLabel,
  sampleCount,
  targetFrames,
  successCount,
  pct,
  etaSec,
}) {
  const etaPart =
    etaSec != null && Number.isFinite(etaSec) && etaSec >= 0
      ? ` · 預估剩餘約 ${Math.ceil(etaSec)} 秒`
      : '';
  return `階段：${methodLabel} · 已取樣 ${sampleCount}/${targetFrames} 格 · 成功 ${successCount} 格 · ${pct}%${etaPart}`;
}

/** 攝影測驗結束後：即時成績 → 可选手動逐格分析 */
export const EXAM_POST_RECORD_PHASE = {
  INSTANT: 'instant',
  ANALYZING: 'analyzing',
  OFFICIAL: 'official',
  FAILED: 'failed',
};

/** 第二種判定：逐格（按鈕觸發，30fps 慢速取樣） */
export const FRAME_JUDGMENT_STATE = {
  UNAVAILABLE: 'unavailable',
  READY: 'ready',
  ANALYZING: 'analyzing',
  DONE: 'done',
  FAILED: 'failed',
};

/** 第三種判定：Muse（靜態頁僅能下載檔案，無法自動回傳） */
export const MUSE_JUDGMENT_STATE = {
  PENDING: 'pending',
  PREPARED: 'prepared',
  ANSWERED: 'answered',
};

export function resolveFrameJudgmentState({
  hasRecording,
  analyzing = false,
  failed = false,
  frameRight,
} = {}) {
  if (!hasRecording) return FRAME_JUDGMENT_STATE.UNAVAILABLE;
  if (analyzing) return FRAME_JUDGMENT_STATE.ANALYZING;
  if (failed) return FRAME_JUDGMENT_STATE.FAILED;
  if (frameRight != null && Number.isFinite(frameRight)) {
    return FRAME_JUDGMENT_STATE.DONE;
  }
  return FRAME_JUDGMENT_STATE.READY;
}

export function canTriggerFrameJudgment(frameState) {
  return (
    frameState === FRAME_JUDGMENT_STATE.READY ||
    frameState === FRAME_JUDGMENT_STATE.FAILED ||
    frameState === FRAME_JUDGMENT_STATE.DONE
  );
}

/** 一鍵分析：選片後自動開始本機逐格判定（入口追蹤，不影響判定規則） */
export const ONE_CLICK_ANALYSIS_ENTRY = {
  QUIZ_HOME: 'quiz_home',
  EXAM_RESULT: 'exam_result',
  VIDEO_FILE_INPUT: 'video_file_input',
  CAPTURE_BACKUP: 'capture_backup',
};

export function shouldAutoStartVideoAnalysisOnFileSelected(entry) {
  return (
    entry === ONE_CLICK_ANALYSIS_ENTRY.QUIZ_HOME ||
    entry === ONE_CLICK_ANALYSIS_ENTRY.VIDEO_FILE_INPUT ||
    entry === ONE_CLICK_ANALYSIS_ENTRY.CAPTURE_BACKUP
  );
}

export function canRunOneClickExamFrameAnalysis({
  hasRecording = false,
  frameState,
  analyzing = false,
} = {}) {
  return (
    !!hasRecording &&
    canTriggerFrameJudgment(frameState) &&
    !analyzing
  );
}

export function resolveOneClickExamPrimaryButtonLabel({
  frameState,
  analyzing = false,
} = {}) {
  if (analyzing) return '一鍵分析進行中…';
  if (frameState === FRAME_JUDGMENT_STATE.DONE) {
    return '重新一鍵分析（逐格判定右腳）';
  }
  return '一鍵分析（逐格判定右腳）';
}

/** 本機保留錄影卡片內操作按鍵文案（測驗頁與首頁區塊共用） */
export const SAVED_RECORDING_ACTION_LABELS = {
  analyze: '一鍵逐格分析',
  play: '回放',
  download: '下載',
  museJudgment: '上傳 Muse 判定',
  museRevision: '上傳 Muse 修訂',
  delete: '刪除',
};

export function formatSavedRecordingLabel(meta) {
  const d = new Date(meta.createdAt);
  const pad = (n) => String(n).padStart(2, '0');
  const when = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${when} · ${meta.durationSec} 秒 · 右腳 ${meta.rightCount} 次`;
}

/**
 * @param {{ analyzing?: boolean, failed?: boolean, frameRight?: number|null, statusLine?: string, progressPct?: number, museHint?: string }} analysisUi
 */
export function formatSavedRecordingAnalyzeStatusLine(analysisUi) {
  if (!analysisUi) return '';
  if (analysisUi.analyzing) {
    if (analysisUi.statusLine) return analysisUi.statusLine;
    const pct = analysisUi.progressPct ?? 0;
    return `逐格分析中… ${pct}%`;
  }
  if (analysisUi.failed) {
    return analysisUi.statusLine || '逐格判定失敗';
  }
  if (analysisUi.frameRight != null && Number.isFinite(analysisUi.frameRight)) {
    return `逐格判定：右腳 ${analysisUi.frameRight} 下`;
  }
  return analysisUi.statusLine || '';
}

/**
 * @param {Array<{ id: number, createdAt: number, durationSec: number, rightCount: number }>} list
 * @param {(id: number) => object|null} [analysisForId]
 */
export function renderSavedRecordingsListHtml(list, analysisForId = () => null) {
  if (!list.length) {
    return '<p class="muted saved-recordings-empty">尚無保留錄影。完成攝影機測驗後會自動保留最近 5 次。</p>';
  }
  const L = SAVED_RECORDING_ACTION_LABELS;
  return list
    .map((meta) => {
      const analysisUi = analysisForId(meta.id);
      const statusLine = formatSavedRecordingAnalyzeStatusLine(analysisUi);
      const statusHtml = statusLine
        ? `<p class="saved-recording-analyze-status" data-role="analyze-status" role="status" aria-live="polite">${statusLine}</p>`
        : `<p class="saved-recording-analyze-status hidden" data-role="analyze-status" role="status" aria-live="polite"></p>`;
      const museHint = analysisUi?.museHint
        ? `<p class="saved-recording-muse-hint muted" data-role="muse-hint">${analysisUi.museHint}</p>`
        : '';
      const analyzeDisabled = analysisUi?.analyzing ? ' disabled' : '';
      let analyzeLabel = L.analyze;
      if (analysisUi?.analyzing) {
        analyzeLabel = '逐格分析中…';
      } else if (
        analysisUi?.frameRight != null &&
        Number.isFinite(analysisUi.frameRight)
      ) {
        analyzeLabel = '重新逐格分析';
      }
      return `
    <div class="saved-recording-item" data-id="${meta.id}">
      <div class="saved-recording-meta">${formatSavedRecordingLabel(meta)}</div>
      ${statusHtml}
      ${museHint}
      <div class="saved-recording-actions">
        <button type="button" class="btn btn-primary btn-saved-analyze" data-id="${meta.id}"${analyzeDisabled}>${analyzeLabel}</button>
        <button type="button" class="btn btn-secondary btn-saved-play" data-id="${meta.id}">${L.play}</button>
        <button type="button" class="btn btn-secondary btn-saved-download" data-id="${meta.id}">${L.download}</button>
        <button type="button" class="btn btn-secondary btn-saved-muse-judgment" data-id="${meta.id}">${L.museJudgment}</button>
        <button type="button" class="btn btn-secondary btn-saved-muse-revision" data-id="${meta.id}">${L.museRevision}</button>
        <button type="button" class="btn btn-danger btn-saved-delete" data-id="${meta.id}">${L.delete}</button>
      </div>
    </div>`;
    })
    .join('');
}

/**
 * 三種判定並列顯示文案（僅右腳）。
 * @param {'exam'|'video'} context
 */
export function formatTripleJudgmentDisplay({
  instantRight,
  frameState,
  frameRight,
  museState = MUSE_JUDGMENT_STATE.PENDING,
  museRight,
  context = 'exam',
} = {}) {
  let instantText;
  if (context === 'video') {
    instantText = '即時判定：—（上傳影片無即時）';
  } else {
    const n = instantRight != null && Number.isFinite(instantRight) ? instantRight : 0;
    instantText = `即時判定：右腳 ${n} 下`;
  }

  let frameText;
  switch (frameState) {
    case FRAME_JUDGMENT_STATE.UNAVAILABLE:
      frameText = '逐格判定：—（無錄影／影片）';
      break;
    case FRAME_JUDGMENT_STATE.READY:
      frameText = '逐格判定：—（請按「一鍵分析」或「逐格判定」）';
      break;
    case FRAME_JUDGMENT_STATE.ANALYZING:
      frameText = '逐格判定：分析中…';
      break;
    case FRAME_JUDGMENT_STATE.FAILED:
      frameText = '逐格判定：失敗（可重試）';
      break;
    case FRAME_JUDGMENT_STATE.DONE:
      frameText = `逐格判定：右腳 ${frameRight} 下`;
      break;
    default:
      frameText = '逐格判定：—';
  }

  let museText;
  if (museState === MUSE_JUDGMENT_STATE.ANSWERED && museRight != null && Number.isFinite(museRight)) {
    museText = `Muse判定：右腳 ${museRight} 下`;
  } else if (museState === MUSE_JUDGMENT_STATE.PREPARED) {
    museText = 'Muse判定：已下載檔，請傳至 Muse 對話（待回覆）';
  } else {
    museText = 'Muse判定：待傳送';
  }

  return {
    instantText,
    frameText,
    museText,
    instantHeadline: instantText,
  };
}

/** 存入成績紀錄：有逐格結果則用逐格，否則即時 */
export function resolveTripleJudgmentPersistRight({
  instantRight = 0,
  frameRight,
} = {}) {
  if (frameRight != null && Number.isFinite(frameRight)) return frameRight;
  return instantRight;
}

/** 任兩種判定視為「相差較大」：絕對差 ≥3 或相對差 ≥10% */
export const JUDGMENT_DISCREPANCY_MIN_ABS = 3;
export const JUDGMENT_DISCREPANCY_MIN_RATIO = 0.1;

export function pairExceedsJudgmentDiscrepancy(
  a,
  b,
  {
    minAbs = JUDGMENT_DISCREPANCY_MIN_ABS,
    minRatio = JUDGMENT_DISCREPANCY_MIN_RATIO,
  } = {}
) {
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b)) {
    return false;
  }
  const diff = Math.abs(a - b);
  const base = Math.max(a, b, 1);
  return diff >= minAbs || diff / base >= minRatio;
}

/** 蒐集可比較的右腳次數（上傳影片無即時）。 */
export function collectComparableJudgmentRights({
  instantRight,
  frameRight,
  museRight,
  museState = MUSE_JUDGMENT_STATE.PENDING,
  context = 'exam',
} = {}) {
  const instant =
    context === 'video'
      ? null
      : instantRight != null && Number.isFinite(instantRight)
        ? instantRight
        : null;
  const frame =
    frameRight != null && Number.isFinite(frameRight) ? frameRight : null;
  const muse =
    museState === MUSE_JUDGMENT_STATE.ANSWERED &&
    museRight != null &&
    Number.isFinite(museRight)
      ? museRight
      : null;
  return { instant, frame, muse };
}

/**
 * 差異評估：無 Muse 回覆時以即時 vs 逐格；有 Muse 則三種兩兩比較。
 */
export function assessJudgmentDiscrepancy({
  instantRight,
  frameRight,
  museRight,
  museState = MUSE_JUDGMENT_STATE.PENDING,
  context = 'exam',
} = {}) {
  const { instant, frame, muse } = collectComparableJudgmentRights({
    instantRight,
    frameRight,
    museRight,
    museState,
    context,
  });

  const pairDefs = [];
  if (muse != null) {
    if (instant != null) pairDefs.push(['instant', 'muse', instant, muse]);
    if (frame != null) pairDefs.push(['frame', 'muse', frame, muse]);
    if (instant != null && frame != null) {
      pairDefs.push(['instant', 'frame', instant, frame]);
    }
  } else if (instant != null && frame != null) {
    pairDefs.push(['instant', 'frame', instant, frame]);
  } else if (frame != null && muse != null) {
    pairDefs.push(['frame', 'muse', frame, muse]);
  }

  const pairs = pairDefs.map(([keyA, keyB, a, b]) => {
    const diff = Math.abs(a - b);
    const base = Math.max(a, b, 1);
    const ratio = diff / base;
    const large = pairExceedsJudgmentDiscrepancy(a, b);
    return { keyA, keyB, a, b, diff, ratio, large };
  });

  const large = pairs.some((p) => p.large);
  return {
    large,
    hasComparablePair: pairs.length > 0,
    scores: { instant, frame, muse },
    pairs,
  };
}

const JUDGMENT_PAIR_LABEL = {
  instant: '即時',
  frame: '逐格',
  muse: 'Muse',
};

/** 結果區差異提示文案（level: warn | ok | info）。 */
export function formatJudgmentDiscrepancyNotice(assessment, { context = 'exam' } = {}) {
  if (!assessment?.hasComparablePair) {
    if (context === 'video') {
      return {
        level: 'info',
        text:
          '目前僅有逐格判定。完成 Muse 判定並填入回覆次數後，可比較差異；差距大時建議「上傳 Muse 修訂」。',
      };
    }
    return {
      level: 'info',
      text:
        '完成逐格判定後可比較即時與逐格；若再完成 Muse 對照，差距大時建議「上傳 Muse 修訂」。',
    };
  }
  if (assessment.large) {
    const detail = assessment.pairs
      .filter((p) => p.large)
      .map(
        (p) =>
          `${JUDGMENT_PAIR_LABEL[p.keyA]} ${p.a} vs ${JUDGMENT_PAIR_LABEL[p.keyB]} ${p.b}（差 ${p.diff}）`
      )
      .join('；');
    return {
      level: 'warn',
      text: `三種判定相差較大，建議按「上傳 Muse 修訂」。${detail ? ` ${detail}。` : ''}`,
    };
  }
  return {
    level: 'ok',
    text:
      '三種判定落差在常見範圍內。若仍覺不準，可按「上傳 Muse 修訂」請 Muse 調整規則；每次修訂後請按「檢查更新」載入新版。',
  };
}

export function buildMuseDiagnosticPayload({
  exportedAt,
  appVersion,
  appVersionLabel,
  durationSec,
  sensitivity,
  instantRight,
  frameRight,
  museRight,
  manualRight,
  events,
  analyzeMeta,
  source,
} = {}) {
  const slimEvents = (events || []).map((e) => ({
    time: e.time,
    foot: e.foot,
    judgment: e.judgment,
    symbol: e.symbol,
    liftHeight: e.liftHeight,
    wristAligned: e.wristAligned,
    confidence: e.confidence,
    note: e.note,
  }));
  return {
    schema: 'jumprope-muse-diagnostic-v1',
    exportedAt: exportedAt || new Date().toISOString(),
    app: {
      version: appVersion || '',
      label: appVersionLabel || '',
    },
    test: {
      durationSec: durationSec ?? null,
      source: source || 'exam',
    },
    sensitivity: sensitivity ? { ...sensitivity } : null,
    scores: {
      instantRight: instantRight != null ? instantRight : null,
      frameRight: frameRight != null ? frameRight : null,
      museRight: museRight != null ? museRight : null,
      manualRight: manualRight != null ? manualRight : null,
    },
    analyzeMeta: analyzeMeta || null,
    events: slimEvents,
  };
}

/** Muse 修訂：影片＋診斷＋三種次數與差異說明 */
export function buildMuseRevisionPayload({
  exportedAt,
  appVersion,
  appVersionLabel,
  durationSec,
  sensitivity,
  instantRight,
  frameRight,
  museRight,
  museState,
  manualRight,
  events,
  analyzeMeta,
  source,
  context,
} = {}) {
  const discrepancy = assessJudgmentDiscrepancy({
    instantRight,
    frameRight,
    museRight,
    museState,
    context: context || source || 'exam',
  });
  const base = buildMuseDiagnosticPayload({
    exportedAt,
    appVersion,
    appVersionLabel,
    durationSec,
    sensitivity,
    instantRight,
    frameRight,
    museRight,
    manualRight,
    events,
    analyzeMeta,
    source,
  });
  const { instant, frame, muse } = discrepancy.scores;
  const scoreLines = [
    instant != null ? `即時判定右腳：${instant} 下` : '即時判定：—',
    frame != null ? `逐格判定右腳：${frame} 下` : '逐格判定：—',
    muse != null ? `Muse 判定右腳：${muse} 下` : 'Muse 判定：尚未填入',
    manualRight != null && Number.isFinite(manualRight)
      ? `人工對照右腳：${manualRight} 下`
      : null,
  ].filter(Boolean);

  return {
    ...base,
    schema: 'jumprope-muse-revision-v1',
    request: {
      intent: '請 Muse 修訂判定規則',
      instruction:
        '請依附檔影片、診斷事件與靈敏度設定，對照下列三種判定次數差異，修訂跳繩成功判定規則（僅右腳成功）。修訂完成後請更新此 GitHub Pages 專案的 judge.js，並提醒使用者按頁面「檢查更新」。',
      scoresSummary: scoreLines.join('；'),
    },
    discrepancy: {
      large: discrepancy.large,
      pairs: discrepancy.pairs,
      scores: discrepancy.scores,
    },
  };
}

/**
 * 決定 UI／儲存／語音應採用哪組成績（不改判定本身）。
 */
export function resolveExamPostRecordScores({
  phase,
  instantRight = 0,
  instantLeft = 0,
  officialRight,
  officialLeft,
}) {
  const showInstant = true;
  const analyzing = phase === EXAM_POST_RECORD_PHASE.ANALYZING;
  const failed = phase === EXAM_POST_RECORD_PHASE.FAILED;
  const showOfficial = phase === EXAM_POST_RECORD_PHASE.OFFICIAL;

  if (
    showOfficial &&
    officialRight != null &&
    Number.isFinite(officialRight)
  ) {
    return {
      phase,
      showInstant,
      showOfficial: true,
      analyzing: false,
      failed: false,
      instantRight,
      instantLeft,
      displayRight: officialRight,
      displayLeft:
        officialLeft != null && Number.isFinite(officialLeft)
          ? officialLeft
          : instantLeft,
      persistRight: officialRight,
      persistLeft:
        officialLeft != null && Number.isFinite(officialLeft)
          ? officialLeft
          : instantLeft,
      announceOfficial: false,
    };
  }

  return {
    phase,
    showInstant,
    showOfficial: false,
    analyzing,
    failed,
    instantRight,
    instantLeft,
    displayRight: instantRight,
    displayLeft: instantLeft,
    persistRight: instantRight,
    persistLeft: instantLeft,
    announceOfficial: false,
  };
}

/**
 * 就定位後開場倒數（不含錄影時間軸；錄影 0 秒＝「開始」）。
 * 時間為自「定位完成」語音起算之秒數。
 */
export function buildPreCountdownSubtitleTimeline() {
  return [
    { time: 0, text: '定位完成' },
    { time: 1, text: '五' },
    { time: 2, text: '四' },
    { time: 3, text: '三' },
    { time: 4, text: '二' },
    { time: 5, text: '一' },
    { time: 6, text: '開始' },
  ];
}

/**
 * 錄影／測驗窗字幕時間軸（time 0＝「開始」，不含就定位與 5–1 倒數）。
 * @param {object} opts
 * @param {number} opts.durationSec 測驗設定秒數
 * @param {object[]} [opts.events] 判定事件（時間相對於「開始」）
 * @param {number} [opts.rightCount] 右腳成功數（省略則由 events 計算）
 * @param {number} [opts.elapsedSec] 實際計數結束秒數（提早結束時小於 durationSec）
 */
export function buildRecordingSubtitleTimeline({
  durationSec,
  events,
  rightCount,
  elapsedSec,
  includeResultSubtitle = false,
}) {
  const dur = Math.max(0, Number(durationSec) || 0);
  const windowSec =
    elapsedSec != null && Number.isFinite(elapsedSec)
      ? Math.min(dur, Math.max(0, elapsedSec))
      : dur;
  const sorted = [...(events || [])].sort((a, b) => a.time - b.time || 0);
  let right = 0;
  const entries = [{ time: 0, text: '開始' }];
  for (const ev of sorted) {
    if (ev.judgment !== JUDGE.SUCCESS || ev.foot !== 'right') continue;
    right += 1;
    if (right % 5 === 0) {
      entries.push({ time: ev.time, text: numberToZh(right) });
    }
  }
  const rc =
    rightCount != null && Number.isFinite(rightCount) ? rightCount : right;

  if (windowSec >= dur - 5 + 0.05) {
    for (let k = 5; k >= 1; k--) {
      const t = dur - k;
      if (t <= windowSec + 0.001) {
        entries.push({ time: t, text: END_COUNTDOWN_ZH[k] });
      }
    }
  }

  const stopAt = windowSec >= dur - 0.001 ? dur : windowSec;
  entries.push({ time: stopAt, text: '停' });
  if (includeResultSubtitle) {
    entries.push({
      time: stopAt + 0.001,
      text: examResultAnnounceText(dur, rc),
      kind: 'result',
      dur: SUBTITLE_RESULT_HOLD_SEC,
    });
  }
  entries.sort((a, b) => a.time - b.time || 0);
  return entries;
}

/** 錄影保存字幕軸：最後一筆應為「停」，時間為計數窗結尾 */
export function recordingSubtitleEndsWithStopAtWindow(
  entries,
  { durationSec, elapsedSec } = {}
) {
  if (!entries?.length) return false;
  const sorted = [...entries].sort((a, b) => a.time - b.time || 0);
  const last = sorted[sorted.length - 1];
  if (last?.text !== '停') return false;
  const dur = Math.max(0, Number(durationSec) || 0);
  const windowSec =
    elapsedSec != null && Number.isFinite(elapsedSec)
      ? Math.min(dur, Math.max(0, elapsedSec))
      : dur;
  const stopAt = windowSec >= dur - 0.001 ? dur : windowSec;
  return Math.abs(last.time - stopAt) < 0.002;
}

/** 上傳分析：依測驗窗由事件推算字幕（同 buildRecordingSubtitleTimeline） */
export function buildInferredExamSubtitleTimeline(opts) {
  return buildRecordingSubtitleTimeline(opts);
}

/**
 * 依時間軸與 currentTime 推算目前應顯示的字幕（可 seek、可暫停重算）。
 * @returns {string|null}
 */
export function subtitleAtTime(
  entries,
  currentTimeSec,
  {
    defaultHoldSec = SUBTITLE_DEFAULT_HOLD_SEC,
    resultHoldSec = SUBTITLE_RESULT_HOLD_SEC,
  } = {}
) {
  if (!entries?.length) return null;
  const rawT = Number(currentTimeSec);
  if (!Number.isFinite(rawT) || rawT < 0) return null;
  const t = rawT;
  const sorted = [...entries].sort((a, b) => a.time - b.time || 0);
  let active = null;
  let activeIdx = -1;
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].time > t) break;
    active = sorted[i];
    activeIdx = i;
  }
  if (!active) return null;
  const next = activeIdx >= 0 ? sorted[activeIdx + 1] : null;
  const isResult =
    active.kind === 'result' ||
    (typeof active.text === 'string' && active.text.includes('跑步跳'));
  const hold = active.dur ?? (isResult ? resultHoldSec : defaultHoldSec);
  const maxEnd = active.time + hold;
  const end = next ? Math.min(maxEnd, next.time) : maxEnd;
  if (t >= end) return null;
  return active.text;
}

/** 合併開場倒數（牆鐘）與錄影時間軸（偏移 preRollSec，通常為 6）供完整回放展示 */
export function buildFullReplaySubtitleTimeline(preRollSec, recordingEntries) {
  const pre = buildPreCountdownSubtitleTimeline();
  const offset = Math.max(0, Number(preRollSec) || 6);
  const tail = (recordingEntries || []).map((e) => ({
    ...e,
    time: offset + e.time,
  }));
  return [...pre, ...tail].sort((a, b) => a.time - b.time || 0);
}

/** @deprecated 請用 buildRecordingSubtitleTimeline / buildPreCountdownSubtitleTimeline */
export function buildSubtitleTimeline(opts) {
  return buildRecordingSubtitleTimeline(opts);
}

/** object-fit: contain 內容矩形（letterbox 對齊用） */
export function getObjectContainLayout(containerW, containerH, contentW, contentH) {
  const cw = Number(containerW) || 0;
  const ch = Number(containerH) || 0;
  const vw = Number(contentW) || 0;
  const vh = Number(contentH) || 0;
  if (!vw || !vh || !cw || !ch) {
    return { dx: 0, dy: 0, dw: cw, dh: ch, scale: 1 };
  }
  const scale = Math.min(cw / vw, ch / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  return {
    dx: (cw - dw) / 2,
    dy: (ch - dh) / 2,
    dw,
    dh,
    scale,
  };
}

/** 預覽鏡像：僅翻轉顯示用 x，判定仍用原始座標 */
export function mirrorNormX(x, mirrorX) {
  const nx = Number(x) || 0;
  return mirrorX ? 1 - nx : nx;
}

/** 腳邊標記垂直偏移（0＝對齊腳底正規化 y，不再上移到腳踝） */
const FOOT_MARKER_OFFSET_NORM_Y = 0;

/**
 * 將影片正規化座標 (0–1) 換算為覆蓋層容器內的百分比定位（含 letterbox 與可選鏡像 x）。
 */
export function normLandmarkToContainPercent(
  normX,
  normY,
  layout,
  containerW,
  containerH,
  { mirrorX = false, offsetNormY = FOOT_MARKER_OFFSET_NORM_Y } = {}
) {
  const mx = mirrorNormX(normX, mirrorX);
  const my = (Number(normY) || 0) + offsetNormY;
  const px = layout.dx + mx * layout.dw;
  const py = layout.dy + my * layout.dh;
  const cw = Math.max(1, Number(containerW) || 1);
  const ch = Math.max(1, Number(containerH) || 1);
  return {
    leftPct: (px / cw) * 100,
    topPct: (py / ch) * 100,
  };
}

/**
 * 分析用旋轉畫布上的 landmark 正規化座標 → 原始影片正規化座標（與 drawFrameWithRotation 一致）。
 */
export function analysisLandmarkToVideoNorm(lm, rotationDeg, videoW, videoH) {
  const r = ((Number(rotationDeg) || 0) % 360 + 360) % 360;
  const nx = lm.x;
  const ny = lm.y;
  if (r === 0) return { x: nx, y: ny };
  const vw = Number(videoW) || 1;
  const vh = Number(videoH) || 1;
  const cw = r === 90 || r === 270 ? vh : vw;
  const ch = r === 90 || r === 270 ? vw : vh;
  const px = nx * cw;
  const py = ny * ch;
  if (r === 90) {
    return { x: py / vw, y: (vh - px) / vh };
  }
  if (r === 180) {
    return { x: 1 - nx, y: 1 - ny };
  }
  if (r === 270) {
    return { x: (vw - py) / vw, y: px / vh };
  }
  return { x: nx, y: ny };
}

function landmarkVisibility(p) {
  return p?.visibility ?? p?.presence ?? 0;
}

function solePointFromHeelToe(heel, toe, minConfidence) {
  const hOk = heel && landmarkVisibility(heel) >= minConfidence;
  const tOk = toe && landmarkVisibility(toe) >= minConfidence;
  if (hOk && tOk) {
    return {
      x: (heel.x + toe.x) / 2,
      y: Math.max(heel.y, toe.y),
    };
  }
  if (hOk) return { x: heel.x, y: heel.y };
  if (tOk) return { x: toe.x, y: toe.y };
  return null;
}

/**
 * 腳底定位：腳跟＋腳尖可見時取中點 x、較低 y；單點 fallback；皆不可見才用腳踝。
 */
export function soleFromLandmarks(landmarks, minConfidence = 0.35) {
  const out = {};
  if (!landmarks?.length) return out;
  const leftSole = solePointFromHeelToe(
    landmarks[POSE.LEFT_HEEL],
    landmarks[POSE.LEFT_FOOT_INDEX],
    minConfidence
  );
  if (leftSole) {
    out.left = leftSole;
  } else {
    const la = landmarks[POSE.LEFT_ANKLE];
    if (la && landmarkVisibility(la) >= minConfidence) {
      out.left = { x: la.x, y: la.y };
    }
  }
  const rightSole = solePointFromHeelToe(
    landmarks[POSE.RIGHT_HEEL],
    landmarks[POSE.RIGHT_FOOT_INDEX],
    minConfidence
  );
  if (rightSole) {
    out.right = rightSole;
  } else {
    const ra = landmarks[POSE.RIGHT_ANKLE];
    if (ra && landmarkVisibility(ra) >= minConfidence) {
      out.right = { x: ra.x, y: ra.y };
    }
  }
  return out;
}

/** @deprecated 請用 soleFromLandmarks（欄位 ankleTrajectory 仍為相容名稱） */
export function anklesFromLandmarks(landmarks, minConfidence = 0.35) {
  return soleFromLandmarks(landmarks, minConfidence);
}

const DEFAULT_ANKLE_TRAJ_MIN_INTERVAL_SEC = 0.1;

/** 錄影是否已保存腳踝軌跡（[]＝已保存但無取樣；null/undefined＝舊版） */
export function recordingHasSavedAnkleTrajectory(trajectory) {
  return Array.isArray(trajectory);
}

/**
 * 由姿勢影格序列建立腳踝軌跡（降採樣）。rotationDeg≠0 時會轉回影片座標。
 * @returns {Array<{ t: number, left?: {x,y}, right?: {x,y} }>}
 */
export function buildAnkleTrajectoryFromFrames(frames, opts = {}) {
  if (!frames?.length) return [];
  const minInterval = opts.minIntervalSec ?? DEFAULT_ANKLE_TRAJ_MIN_INTERVAL_SEC;
  const rotationDeg = Number(opts.rotationDeg) || 0;
  const videoW = opts.videoW ?? 0;
  const videoH = opts.videoH ?? 0;
  const mapRotation = rotationDeg !== 0 && videoW > 0 && videoH > 0;
  const traj = [];
  let lastT = -Infinity;
  for (const frame of frames) {
    if (!frame?.landmarks) continue;
    const t = frame.t;
    if (traj.length && t - lastT < minInterval) continue;
    const raw = soleFromLandmarks(frame.landmarks, opts.minConfidence);
    if (!raw.left && !raw.right) continue;
    const row = { t };
    const mapPoint = (pt) =>
      mapRotation
        ? analysisLandmarkToVideoNorm(pt, rotationDeg, videoW, videoH)
        : { x: pt.x, y: pt.y };
    if (raw.left) row.left = mapPoint(raw.left);
    if (raw.right) row.right = mapPoint(raw.right);
    traj.push(row);
    lastT = t;
  }
  return traj;
}

/**
 * 依 currentTime 在軌跡上線性插值（缺側時用最近有值點）。
 */
export function anklePointAtTime(trajectory, timeSec, foot) {
  if (!Array.isArray(trajectory) || !trajectory.length) return null;
  if (foot !== 'left' && foot !== 'right') return null;
  const t = Math.max(0, Number(timeSec) || 0);
  let before = null;
  let after = null;
  for (const row of trajectory) {
    if (row.t > t) {
      after = row;
      break;
    }
    before = row;
  }
  const pick = (row) => (row?.[foot] ? { x: row[foot].x, y: row[foot].y } : null);
  if (!before && !after) return null;
  if (!before) return pick(after);
  if (!after) return pick(before);
  const p0 = pick(before);
  const p1 = pick(after);
  if (!p0 && !p1) return null;
  if (!p0) return p1;
  if (!p1) return p0;
  const span = after.t - before.t;
  if (span <= 1e-9) return { ...p0 };
  const u = Math.max(0, Math.min(1, (t - before.t) / span));
  return {
    x: p0.x + u * (p1.x - p0.x),
    y: p0.y + u * (p1.y - p0.y),
  };
}

/** 影格緩衝區：找與 timeSec 最近的腳踝點（分析中即時用） */
export function nearestAnklePointInFrames(frames, timeSec, foot, opts = {}) {
  if (!frames?.length || (foot !== 'left' && foot !== 'right')) return null;
  const t = Math.max(0, Number(timeSec) || 0);
  const rotationDeg = Number(opts.rotationDeg) || 0;
  const videoW = opts.videoW ?? 0;
  const videoH = opts.videoH ?? 0;
  const mapRotation = rotationDeg !== 0 && videoW > 0 && videoH > 0;
  let best = null;
  let bestDt = Infinity;
  for (const frame of frames) {
    const soles = soleFromLandmarks(frame.landmarks, opts.minConfidence);
    const pt = soles[foot];
    if (!pt) continue;
    const dt = Math.abs(frame.t - t);
    if (dt < bestDt) {
      bestDt = dt;
      best = mapRotation
        ? analysisLandmarkToVideoNorm(pt, rotationDeg, videoW, videoH)
        : { x: pt.x, y: pt.y };
    }
  }
  return best;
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

/** 解剖左右腳對應的標記底色／數字用 class（與畫面槽位無關）。 */
export function anatomicalFootMarkerColorClass(foot) {
  if (foot === 'left') return 'foot-left';
  if (foot === 'right') return 'foot-right';
  return null;
}

/**
 * 僅一腳點可用時：依解剖左右與預覽鏡像推定標記應朝畫面左或右外側（面對鏡頭語意）。
 */
export function footMarkerOutsideClassFallback(foot, mirrorX) {
  if (foot === 'right') {
    return mirrorX ? 'marker-outside-right' : 'marker-outside-left';
  }
  if (foot === 'left') {
    return mirrorX ? 'marker-outside-left' : 'marker-outside-right';
  }
  return 'marker-outside-right';
}

/**
 * 標記應在腳底解剖外側：兩腳點齊全時依顯示畫面左右相對位置（已 mirrorX）分配相反方向；
 * 僅一腳或兩腳重疊時退回 {@link footMarkerOutsideClassFallback}。
 *
 * @param {'left'|'right'} foot
 * @param {{ mirrorX?: boolean, soles?: { left?: { x: number }, right?: { x: number } } }} opts
 */
export function footMarkerOutsideClassForFoot(foot, { mirrorX = false, soles } = {}) {
  const leftX = soles?.left?.x;
  const rightX = soles?.right?.x;
  if (leftX != null && rightX != null) {
    const leftSx = mirrorNormX(leftX, mirrorX);
    const rightSx = mirrorNormX(rightX, mirrorX);
    const mySx = foot === 'left' ? leftSx : rightSx;
    const otherSx = foot === 'left' ? rightSx : leftSx;
    if (mySx < otherSx) return 'marker-outside-left';
    if (mySx > otherSx) return 'marker-outside-right';
  }
  return footMarkerOutsideClassFallback(foot, mirrorX);
}

export const FOOT_MARKER_OUTSIDE_CLASSES = ['marker-outside-left', 'marker-outside-right'];
export const FOOT_MARKER_FOOT_CLASSES = ['foot-left', 'foot-right'];

const REPLAY_MARKER_EMPTY = { kind: 'empty' };

export const FOOT_MARKER_SYMBOL_SUCCESS = '✓';
export const FOOT_MARKER_SYMBOL_STUCK = '✖';

/**
 * 腳邊標記顯示字串（符號靠近腳、數字在外側）。
 * 畫面右側外側標記為「✓ 12」；左側外側為「12 ✓」（見 marker-outside-left／right）。
 */
export function footMarkerDisplayText(marker, outsideClass = 'marker-outside-right') {
  if (!marker || marker.kind === 'empty') return '';
  const count = Number(marker.count) || 0;
  const sym =
    marker.kind === 'success'
      ? FOOT_MARKER_SYMBOL_SUCCESS
      : marker.kind === 'stuck'
        ? FOOT_MARKER_SYMBOL_STUCK
        : '';
  if (!sym) return '';
  if (outsideClass === 'marker-outside-left') {
    return `${count} ${sym}`;
  }
  return `${sym} ${count}`;
}

/** 腳邊標記 DOM 內容（符號與數字分開 span，避免重疊）。 */
export function footMarkerDomHtml(marker) {
  if (!marker || marker.kind === 'empty') return '';
  const count = Number(marker.count) || 0;
  const sym =
    marker.kind === 'success' ? FOOT_MARKER_SYMBOL_SUCCESS : FOOT_MARKER_SYMBOL_STUCK;
  return (
    `<span class="foot-marker-symbol" aria-hidden="true">${sym}</span>` +
    `<span class="foot-marker-count">${count}</span>`
  );
}

/** 將標記狀態套用到單一 .exam-foot-marker 元素（即時／回放／分析共用）。 */
export function applyFootMarkerToElement(el, marker, foot) {
  if (!el) return;
  const anatomicalFoot = foot ?? marker?.foot;
  el.classList.remove(...FOOT_MARKER_FOOT_CLASSES);
  if (!marker || marker.kind === 'empty') {
    el.textContent = '';
    el.innerHTML = '';
    el.classList.remove('ok', 'fail');
    return;
  }
  const footClass = anatomicalFootMarkerColorClass(anatomicalFoot);
  if (footClass) el.classList.add(footClass);
  el.innerHTML = footMarkerDomHtml(marker);
  if (marker.kind === 'success') {
    el.classList.add('ok');
    el.classList.remove('fail');
  } else if (marker.kind === 'stuck') {
    el.classList.add('fail');
    el.classList.remove('ok');
  }
}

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
        markers.right = { kind: 'success', count: rightSuccessCount, foot: 'right' };
      } else if (ev.foot === 'left') {
        leftReferenceCount += 1;
        markers.left = { kind: 'success', count: leftReferenceCount, foot: 'left' };
      }
    } else if (ev.judgment === JUDGE.STUCK) {
      if (ev.foot === 'right') {
        markers.right = { kind: 'stuck', count: rightSuccessCount, foot: 'right' };
      } else if (ev.foot === 'left') {
        markers.left = { kind: 'stuck', count: leftReferenceCount, foot: 'left' };
      }
    }
  }

  return { rightSuccessCount, leftReferenceCount, markers };
}

/**
 * 畫面覆蓋層僅呈現右腳（內部 computeReplayOverlayFromEvents 仍含左腳供交替／診斷）。
 */
export function overlayStateForUiDisplay(overlayState) {
  const emptyLeft = { kind: 'empty', foot: 'left' };
  if (!overlayState) {
    return {
      rightSuccessCount: 0,
      topLine: '右腳 0',
      markers: { right: { kind: 'empty', foot: 'right' }, left: emptyLeft },
    };
  }
  const right = overlayState.markers?.right ?? { kind: 'empty', foot: 'right' };
  const count = overlayState.rightSuccessCount ?? 0;
  return {
    rightSuccessCount: count,
    topLine: `右腳 ${count}`,
    markers: { right, left: emptyLeft },
  };
}

/** 畫面用成績列：僅右腳次數（三種判定版文案）。 */
export function formatExamScoreLinesForUi(resolved) {
  const instantRight = resolved?.instantRight ?? 0;
  const displayRight = resolved?.displayRight ?? instantRight;
  const frameRight =
    resolved?.showOfficial &&
    resolved?.displayRight != null &&
    Number.isFinite(resolved.displayRight)
      ? resolved.displayRight
      : null;
  const triple = formatTripleJudgmentDisplay({
    instantRight,
    frameState:
      frameRight != null
        ? FRAME_JUDGMENT_STATE.DONE
        : FRAME_JUDGMENT_STATE.READY,
    frameRight,
    museState: MUSE_JUDGMENT_STATE.PENDING,
    context: 'exam',
  });
  return {
    instantLine: triple.instantText,
    officialLine: triple.frameText,
    resultLine: frameRight != null ? triple.frameText : triple.instantText,
    frameLine: triple.frameText,
    museLine: triple.museText,
  };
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
      const leftAnkleY = baseY - leftLift;
      const rightAnkleY = baseY - rightLift;
      if (i === POSE.LEFT_ANKLE) y = leftAnkleY;
      if (i === POSE.RIGHT_ANKLE) y = rightAnkleY;
      if (i === POSE.LEFT_HEEL) {
        x = cx - 0.09;
        y = leftAnkleY + 0.008;
      }
      if (i === POSE.RIGHT_HEEL) {
        x = cx + 0.09;
        y = rightAnkleY + 0.008;
      }
      if (i === POSE.LEFT_FOOT_INDEX) {
        x = cx - 0.06;
        y = leftAnkleY + 0.018;
      }
      if (i === POSE.RIGHT_FOOT_INDEX) {
        x = cx + 0.06;
        y = rightAnkleY + 0.018;
      }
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