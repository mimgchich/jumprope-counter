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
  if (lift) out.liftThresholdPct = Number(lift[1]);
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
    const cx = (lw.x + rw.x) / 2;
    const cy = (lw.y + rw.y) / 2;
    if (!prev) energy.push(0);
    else energy.push(Math.hypot(cx - prev.cx, cy - prev.cy));
    prev = { cx, cy };
  }
  const sm = smooth(energy, 2);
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
  const sm = smooth(lifts.map((v) => v ?? 0));
  const ground = percentile(sm, 0.15);
  const peaks = [];
  for (let i = 1; i < sm.length - 1; i++) {
    const v = sm[i];
    if (v <= sm[i - 1] || v <= sm[i + 1]) continue;
    const valley = localValley(sm, i);
    const liftHeight = v - valley;
    if (liftHeight < liftThresh * 0.85) continue;
    peaks.push({
      index: i,
      time: times[i],
      liftHeight,
      rawLift: v,
      groundRef: ground,
    });
  }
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
          note = '左腳卡繩';
        } else if (peak.foot === 'right') {
          stuckPhase = 'right';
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