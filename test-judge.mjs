import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  analyzeJumpSequence,
  synthFrame,
  JUDGE,
  parseSensitivityText,
  smoothRadiusForTimes,
  DEFAULT_SENSITIVITY,
  computeReplayOverlayFromEvents,
  markerDomSlotForAnatomicalFoot,
  footMarkerDisplayText,
  footMarkerDomHtml,
  FOOT_MARKER_SYMBOL_SUCCESS,
  FOOT_MARKER_SYMBOL_STUCK,
  POSE,
  soleFromLandmarks,
  anatomicalFootMarkerColorClass,
  footMarkerOutsideClassForFoot,
  footMarkerOutsideClassFallback,
  nearestAnklePointInFrames,
  recordingHasSavedTimeline,
  recordingHasSavedAnkleTrajectory,
  recordingHasSavedSubtitles,
  getObjectContainLayout,
  mirrorNormX,
  normLandmarkToContainPercent,
  analysisLandmarkToVideoNorm,
  buildAnkleTrajectoryFromFrames,
  anklePointAtTime,
  buildPreCountdownSubtitleTimeline,
  buildRecordingSubtitleTimeline,
  recordingSubtitleEndsWithStopAtWindow,
  subtitleAtTime,
  examResultAnnounceText,
  numberToZh,
  VIDEO_SAMPLE_PLAYBACK_RATE,
  VIDEO_SAMPLE_TARGET_FPS,
  videoSampleTargetFrameCount,
  videoSamplePlaybackWallSeconds,
  videoSampleStallTimeoutMs,
  videoSampleStallBumpTimeoutMs,
  formatVideoSampleProgressStatus,
  EXAM_POST_RECORD_PHASE,
  resolveExamPostRecordScores,
  overlayStateForUiDisplay,
  formatExamScoreLinesForUi,
  FRAME_JUDGMENT_STATE,
  MUSE_JUDGMENT_STATE,
  resolveFrameJudgmentState,
  formatTripleJudgmentDisplay,
  canTriggerFrameJudgment,
  resolveTripleJudgmentPersistRight,
  buildMuseDiagnosticPayload,
  buildMuseRevisionPayload,
  pairExceedsJudgmentDiscrepancy,
  assessJudgmentDiscrepancy,
  formatJudgmentDiscrepancyNotice,
  JUDGMENT_DISCREPANCY_MIN_ABS,
  ONE_CLICK_ANALYSIS_ENTRY,
  shouldAutoStartVideoAnalysisOnFileSelected,
  canRunOneClickExamFrameAnalysis,
  resolveOneClickExamPrimaryButtonLabel,
  SAVED_RECORDING_ACTION_LABELS,
  renderSavedRecordingsListHtml,
} from './judge.js';

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exitCode = 1;
    throw new Error(msg);
  }
}

function alternatingNormal(durationSec = 6, hz = 1.2, fps = 30) {
  const frames = [];
  const dt = 1 / fps;
  let phase = 0;
  for (let t = 0; t <= durationSec; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    frames.push(
      synthFrame(t, {
        leftLift,
        rightLift,
        wristPhase: phase * 2,
        wristAmp: 0.04,
      })
    );
  }
  return frames;
}

function testNormalAlternating() {
  const frames = alternatingNormal();
  const r = analyzeJumpSequence(frames, { windowEndSec: 6 });
  assert(r.rightSuccessCount >= 5, `正常交替右腳應>=5，得 ${r.rightSuccessCount}`);
  console.log('OK 正常交替跳右腳計數');
}

function simultaneousBothFeet(durationSec = 4, hz = 1.5, fps = 30) {
  const frames = [];
  const dt = 1 / fps;
  let phase = 0;
  for (let t = 0; t <= durationSec; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    const lift = Math.max(0, Math.sin(phase)) * 0.08;
    frames.push(
      synthFrame(t, {
        leftLift: lift,
        rightLift: lift,
        wristPhase: phase * 2,
        wristAmp: 0.04,
      })
    );
  }
  return frames;
}

function alternatingFootInterval(durationSec = 6, halfPeriodSec = 0.25, fps = 30) {
  const frames = [];
  const dt = 1 / fps;
  const hz = 1 / (2 * halfPeriodSec);
  let phase = 0;
  for (let t = 0; t <= durationSec; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    frames.push(
      synthFrame(t, {
        leftLift,
        rightLift,
        wristPhase: phase * 2,
        wristAmp: 0.04,
      })
    );
  }
  return frames;
}

function testSimultaneousLandingNotCounted() {
  const frames = simultaneousBothFeet();
  const r = analyzeJumpSequence(frames, { windowEndSec: 4 });
  const paired = r.events.filter(
    (e, i, arr) =>
      i < arr.length - 1 &&
      e.foot !== arr[i + 1].foot &&
      arr[i + 1].time - e.time <= 0.12
  );
  assert(paired.length > 0, '應有雙腳相近峰值事件');
  for (let i = 0; i < r.events.length - 1; i++) {
    const a = r.events[i];
    const b = r.events[i + 1];
    if (a.foot === b.foot) continue;
    if (b.time - a.time > 0.12) continue;
    assert(
      a.judgment === JUDGE.GRAY && b.judgment === JUDGE.GRAY,
      '同時落地配對應皆為 gray'
    );
    assert(
      a.note.includes('同時落地') && b.note.includes('同時落地'),
      'note 應說明同時落地不計'
    );
    assert(a.wristAligned === false && b.wristAligned === false, 'wristAligned 應為 false');
  }
  assert(r.rightSuccessCount === 0, `雙腳同跳右腳成功應為 0，得 ${r.rightSuccessCount}`);
  assert(r.leftReferenceCount === 0, `雙腳同跳左腳參考應為 0，得 ${r.leftReferenceCount}`);
  console.log('OK 雙腳同時落地不計成功');
}

function testAlternatingQuarterSecUnaffected() {
  const frames = alternatingFootInterval(6, 0.25);
  const r = analyzeJumpSequence(frames, { windowEndSec: 6 });
  assert(
    r.rightSuccessCount === 12,
    `間隔約 0.25 秒交替右腳應為 12，得 ${r.rightSuccessCount}`
  );
  const successRights = r.events.filter(
    (e) => e.foot === 'right' && e.judgment === JUDGE.SUCCESS
  );
  assert(successRights.length === 12, '右腳成功事件數應與計數一致');
  console.log('OK 正常交替（約 0.25 秒）不受同時落地修正影響');
}

function testLeftStuckRightCounts() {
  const frames = [];
  const dt = 1 / 30;
  let phase = 0;
  for (let t = 0; t <= 8; t += dt) {
    phase += Math.PI * 2 * 1.2 * dt;
    let leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    let wristPhase = phase * 2;
    let wristAmp = 0.04;
    if (Math.sin(phase + Math.PI) > 0.65) {
      wristAmp = 0.004;
    }
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  const mid = analyzeJumpSequence(frames.filter((f) => f.t < 3.5), {
    windowEndSec: 3.5,
  });
  const full = analyzeJumpSequence(frames, { windowEndSec: 8 });
  assert(
    full.rightSuccessCount >= mid.rightSuccessCount,
    '左腳卡繩後右腳仍應持續計數'
  );
  const leftBad = full.events.some(
    (e) =>
      e.foot === 'left' &&
      (e.judgment === JUDGE.STUCK || e.judgment === JUDGE.UNKNOWN)
  );
  assert(leftBad, '應有左腳異常判定');
  console.log('OK 左腳卡繩右腳照算');
}

function testRightStuckNotCounted() {
  const frames = [];
  const dt = 1 / 30;
  let phase = 0;
  for (let t = 0; t <= 6; t += dt) {
    phase += Math.PI * 2 * 1.2 * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    let wristAmp = 0.04;
    let wristPhase = phase * 2;
    if (Math.sin(phase) > 0.65) {
      wristAmp = 0.004;
    }
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  const full = analyzeJumpSequence(frames, { windowEndSec: 6 });
  const rightStuck = full.events.filter(
    (e) =>
      e.foot === 'right' &&
      (e.judgment === JUDGE.STUCK ||
        e.judgment === JUDGE.GRAY ||
        e.note.includes('卡繩'))
  );
  const rightSuccess = full.events.filter(
    (e) => e.foot === 'right' && e.judgment === JUDGE.SUCCESS
  );
  assert(rightStuck.length >= 2, '應多次標記右腳卡繩或灰色');
  assert(
    rightSuccess.length <= rightStuck.length + 1,
    `右腳成功不應多於卡繩失敗太多 success=${rightSuccess.length} stuck=${rightStuck.length}`
  );
  console.log('OK 右腳卡繩不計');
}

function testRestartPrepNotCounted() {
  const frames = [];
  const dt = 1 / 30;
  let phase = 0;
  for (let t = 0; t <= 12; t += dt) {
    phase += Math.PI * 2 * 1.2 * dt;
    let rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    let leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    let wristAmp = 0.04;
    let wristPhase = phase * 2;
    if (t >= 4 && t < 5.5) {
      rightLift = 0;
      leftLift = 0;
      wristAmp = 0.0005;
    }
    if (t >= 5.5 && t < 6.3) {
      wristAmp = 0.001;
    }
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  const r = analyzeJumpSequence(frames, { windowEndSec: 12 });
  const restart = r.events.filter((e) => e.judgment === JUDGE.RESTART_PREP);
  const afterPause = r.events.filter(
    (e) => e.foot === 'right' && e.time > 5.5 && e.time < 6.2
  );
  assert(
    restart.length >= 1,
    `中斷後第一個右腳應為重啟預備跳，得 ${restart.length}`
  );
  assert(
    afterPause.every((e) => e.judgment !== JUDGE.SUCCESS),
    '重啟預備跳時段右腳不應計成功'
  );
  console.log('OK 重啟預備跳不計');
}

function testSteppingGray() {
  const frames = [];
  const dt = 1 / 30;
  let phase = 0;
  for (let t = 0; t <= 4; t += dt) {
    phase += Math.PI * 2 * 1.5 * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    frames.push(
      synthFrame(t, {
        leftLift,
        rightLift,
        wristPhase: 0,
        wristAmp: 0.001,
      })
    );
  }
  const r = analyzeJumpSequence(frames, { windowEndSec: 4 });
  assert(
    r.rightSuccessCount === 0,
    `踏步應不計分，得 ${r.rightSuccessCount}`
  );
  assert(
    r.events.some(
      (e) =>
        e.judgment === JUDGE.GRAY ||
        e.judgment === JUDGE.UNKNOWN ||
        e.judgment === JUDGE.STUCK
    ),
    '應有灰色、未知或卡繩'
  );
  console.log('OK 踏步灰色');
}

function testFps15vs30Counts() {
  const durationSec = 22;
  const hz = 1.25;
  const f30 = alternatingNormal(durationSec, hz, 30);
  const f15 = alternatingNormal(durationSec, hz, 15);
  const r30 = analyzeJumpSequence(f30);
  const r15 = analyzeJumpSequence(f15);
  assert(r30.rightSuccessCount >= 20, `30fps 右腳應充足，得 ${r30.rightSuccessCount}`);
  assert(
    r15.rightSuccessCount >= Math.max(20, r30.rightSuccessCount - 4),
     `15fps 右腳應接近 30fps（30=${r30.rightSuccessCount} 15=${r15.rightSuccessCount}）`
  );
  const rad15 = smoothRadiusForTimes(f15.map((x) => x.t));
  const rad30 = smoothRadiusForTimes(f30.map((x) => x.t));
  assert(rad15 <= rad30, '15fps 平滑半徑不應大於 30fps');
  assert(rad15 >= 1, '15fps 稀疏取樣平滑半徑至少 1，避免跨腳假峰值');
  console.log(
    `OK 30fps/15fps 計數一致趨勢（30=${r30.rightSuccessCount} 15=${r15.rightSuccessCount} 半徑=${rad30}/${rad15}）`
  );
}

function testParseSensitivityLiftPercent() {
  const s = parseSensitivityText('抬腳門檻 5.0 手腕容忍 0.15 最低信心 70');
  assert(
    Math.abs(s.liftThresholdPct - 0.05) < 0.0001,
    `5.0 應轉 0.05，得 ${s.liftThresholdPct}`
  );
  assert(Math.abs(s.minConfidence - 0.7) < 0.0001, '信心 70 應為 0.7');
  console.log('OK 靈敏度文字解析 5.0% -> 0.05');
}

function testSliderScaleLift() {
  const sliderVal = DEFAULT_SENSITIVITY.liftThresholdPct * 100;
  assert(Math.abs(sliderVal - 5) < 0.01, `預設滑桿應為 5，得 ${sliderVal}`);
  const fromUi = sliderVal / 100;
  assert(
    Math.abs(fromUi - DEFAULT_SENSITIVITY.liftThresholdPct) < 0.0001,
    '滑桿/100 應還原比例'
  );
  console.log('OK 抬腳門檻滑桿縮放');
}

/** 救援鄰居總跨度 <=0.65 秒，合成節奏需約半週期 0.32 秒（快於舊 1.25Hz） */
const RESCUE_TEST_HALF_PERIOD_SEC = 0.32;
const RESCUE_TEST_HZ = 1 / (2 * RESCUE_TEST_HALF_PERIOD_SEC);

function testSystematicRightPhaseRescue() {
  const frames = [];
  const dt = 1 / 30;
  const hz = RESCUE_TEST_HZ;
  let phase = 0;
  for (let t = 0; t <= 8; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    let wristAmp = 0.04;
    const wristPhase = phase * 2;
    if (Math.sin(phase) > 0.65) {
      wristAmp = 0.004;
    }
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  const r = analyzeJumpSequence(frames, { windowEndSec: 8 });
  const rescued = r.events.filter((e) => e.note === '交替節奏吻合');
  assert(
    rescued.length >= 4,
    `系統性相位偏移應救援 >=4 筆，得 ${rescued.length}`
  );
  assert(
    rescued.every((e) => e.foot === 'right' && e.judgment === JUDGE.SUCCESS),
    '救援應為右腳成功'
  );
  assert(
    r.rightSuccessCount >= 8,
    `救援後右腳應充足，得 ${r.rightSuccessCount}`
  );
  console.log(
    `OK 系統性右腳相位偏移救援（救援=${rescued.length} 右腳=${r.rightSuccessCount}）`
  );
}

function testIsolatedUnknownRescue() {
  const frames = [];
  const dt = 1 / 30;
  const hz = RESCUE_TEST_HZ;
  let phase = 0;
  for (let t = 0; t <= 6; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    let wristAmp = 0.04;
    const wristPhase = phase * 2;
    if (t >= 1.95 && t < 2.25 && Math.sin(phase) > 0.3) {
      wristAmp = 0.003;
    }
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  const r = analyzeJumpSequence(frames, {
    windowEndSec: 6,
  });
  const rescued = r.events.filter(
    (e) =>
      e.foot === 'right' &&
      e.judgment === JUDGE.SUCCESS &&
      e.note === '交替節奏吻合' &&
      e.time >= 1.95 &&
      e.time <= 2.15
  );
  assert(rescued.length === 1, `孤立 unknown 應救援 1 筆，得 ${rescued.length}`);
  assert(
    r.rightSuccessCount >= 7,
    `救援後右腳計數應含該筆，得 ${r.rightSuccessCount}`
  );
  console.log('OK 孤立 unknown 相位救援');
}

function testIsolatedUnknownNoRescue() {
  const highLiftSens = { liftThresholdPct: 0.08 };
  const frames = [];
  const dt = 1 / 30;
  const hz = 1.25;
  let phase = 0;
  for (let t = 0; t <= 8; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    let rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    let leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    let wristAmp = 0.04;
    const wristPhase = phase * 2;
    if (t >= 3.2 && t < 3.55 && Math.sin(phase) > 0.3) {
      wristAmp = 0.003;
    }
    if (t >= 3.55 && t < 4.0) {
      wristAmp = 0.001;
      rightLift = 0;
      leftLift = 0;
    }
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  const r = analyzeJumpSequence(frames, {
    windowEndSec: 8,
    sensitivity: highLiftSens,
  });
  const unknowns = r.events.filter(
    (e) =>
      e.foot === 'right' &&
      e.time >= 3.25 &&
      e.time <= 3.45
  );
  assert(unknowns.length >= 1, '應產生右腳候選事件');
  const u = unknowns.find((e) => e.judgment === JUDGE.UNKNOWN);
  assert(u, '應至少一筆維持 unknown');
  const idx = r.events.indexOf(u);
  const prev = r.events[idx - 1];
  const next = r.events[idx + 1];
  assert(
    next?.foot === u.foot || next.time - u.time > 0.35,
    '測試應為後鄰同腳或間隔過長'
  );
  assert(
    prev?.judgment === JUDGE.SUCCESS && prev.foot === 'left',
    '前鄰仍為左腳成功以對照'
  );
  console.log('OK 未夾住 unknown 不救援');
}

function framesBriefRightStuckWristBad(tEnd = 2.95) {
  const frames = [];
  const dt = 1 / 30;
  const hz = RESCUE_TEST_HZ;
  let phase = 0;
  for (let t = 0; t <= 8; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    let wristAmp = 0.04;
    const wristPhase = phase * 2;
    if (t >= 2 && t < tEnd && Math.sin(phase) > 0.65) {
      wristAmp = 0.004;
    }
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  return frames;
}

function testIsolatedOneStuckSandwichedRescue() {
  const r = analyzeJumpSequence(framesBriefRightStuckWristBad(), {
    windowEndSec: 8,
  });
  const rescued = r.events.filter(
    (e) => e.foot === 'right' && e.note === '交替節奏吻合'
  );
  assert(rescued.length === 1, `孤立 1 筆卡繩應救援，得 ${rescued.length} 筆`);
  const idx = r.events.indexOf(rescued[0]);
  const prev = r.events[idx - 1];
  const next = r.events[idx + 1];
  assert(
    prev?.judgment === JUDGE.SUCCESS &&
      prev.foot === 'left' &&
      next?.judgment === JUDGE.SUCCESS &&
      next.foot === 'left',
    '應由左腳成功前後夾住'
  );
  assert(
    rescued[0].time - prev.time <= 0.35 && next.time - rescued[0].time <= 0.35,
    '鄰居間隔應 <= 0.35 秒'
  );
  assert(
    rescued[0].time >= 2.4 && rescued[0].time <= 2.8,
    `救援應落在短暫相位窗，得 ${rescued[0].time.toFixed(2)}`
  );
  console.log('OK 孤立 1 筆卡繩夾住救援');
}

function testTwoIsolatedStuckSandwichedRescue() {
  const frames = [];
  const dt = 1 / 30;
  const hz = RESCUE_TEST_HZ;
  let phase = 0;
  for (let t = 0; t <= 8; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    let wristAmp = 0.04;
    const wristPhase = phase * 2;
    if (
      (t >= 2.35 && t < 2.7 && Math.sin(phase) > 0.65) ||
      (t >= 3.15 && t < 3.5 && Math.sin(phase) > 0.65)
    ) {
      wristAmp = 0.004;
    }
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  const r = analyzeJumpSequence(frames, { windowEndSec: 8 });
  const rescued = r.events.filter(
    (e) => e.foot === 'right' && e.note === '交替節奏吻合'
  );
  assert(rescued.length === 2, `2 筆卡繩應救援，得 ${rescued.length} 筆`);
  const times = rescued.map((e) => e.time).sort((a, b) => a - b);
  assert(
    times[0] >= 2.4 && times[0] <= 2.75 && times[1] >= 3.2 && times[1] <= 3.55,
    `救援時刻應落在兩段窗內，得 ${times.map((x) => x.toFixed(2)).join(', ')}`
  );
  console.log('OK 2 筆卡繩夾住救援');
}

function testRestartVicinityNoRhythmRescue() {
  const frames = [];
  const dt = 1 / 30;
  let phase = 0;
  const hz = RESCUE_TEST_HZ;
  for (let t = 0; t <= 12; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    let rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    let leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    let wristAmp = 0.04;
    const wristPhase = phase * 2;
    if (t >= 4 && t < 5.5) {
      rightLift = 0;
      leftLift = 0;
      wristAmp = 0.0005;
    }
    if (t >= 5.5 && t < 6.3) {
      wristAmp = 0.001;
    }
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  const r = analyzeJumpSequence(frames, { windowEndSec: 12 });
  const rescuedNearRestart = r.events.filter(
    (e) => e.note === '交替節奏吻合' && e.time >= 4.5 && e.time <= 7
  );
  assert(
    rescuedNearRestart.length === 0,
    `重啟附近不應節奏救援，得 ${rescuedNearRestart.length} 筆`
  );
  console.log('OK 重啟附近不節奏救援');
}

function testWideRhythmSandwichNoRescue() {
  const frames = [];
  const dt = 1 / 30;
  const hz = 1.25;
  let phase = 0;
  for (let t = 0; t <= 4; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    let wristAmp = 0.04;
    const wristPhase = phase * 2;
    if (Math.sin(phase) > 0.65) {
      wristAmp = 0.004;
    }
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  const r = analyzeJumpSequence(frames, { windowEndSec: 4 });
  const rescued = r.events.filter((e) => e.note === '交替節奏吻合');
  assert(
    rescued.length === 0,
    `寬鬆夾住（約 0.4 秒半週期）不應救援，得 ${rescued.length} 筆`
  );
  console.log('OK 寬鬆節奏夾住不救援');
}

function testTrueStuckNeighborIntervalNoRescue() {
  const frames = [];
  const dt = 1 / 30;
  let phase = 0;
  for (let t = 0; t <= 6; t += dt) {
    phase += Math.PI * 2 * 1.2 * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    let wristAmp = 0.04;
    if (Math.sin(phase) > 0.65) {
      wristAmp = 0.004;
    }
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase: phase * 2, wristAmp }));
  }
  const r = analyzeJumpSequence(frames, { windowEndSec: 6 });
  const rescued = r.events.filter((e) => e.note === '交替節奏吻合');
  const rightStuck = r.events.filter(
    (e) => e.foot === 'right' && e.judgment === JUDGE.STUCK
  );
  assert(rescued.length === 0, `真卡繩不應節奏救援，得 ${rescued.length} 筆`);
  assert(rightStuck.length >= 2, `應保留多筆右腳卡繩，得 ${rightStuck.length}`);
  const notSandwichRescuable = rightStuck.some((e) => {
    const idx = r.events.indexOf(e);
    const prev = r.events[idx - 1];
    const next = r.events[idx + 1];
    if (!prev || !next) return true;
    if (prev.judgment !== JUDGE.SUCCESS || prev.foot !== 'left') return true;
    if (next.judgment !== JUDGE.SUCCESS || next.foot !== 'left') return true;
    if (e.time - prev.time > 0.35 || next.time - e.time > 0.35) return true;
    return false;
  });
  assert(notSandwichRescuable, '應存在不符合夾住救援條件之卡繩');
  console.log('OK 真卡繩鄰居間隔過大不救援');
}

function testSimultaneousLandingNoRhythmRescue() {
  const frames = simultaneousBothFeet();
  const r = analyzeJumpSequence(frames, { windowEndSec: 4 });
  const rescued = r.events.filter((e) => e.note === '交替節奏吻合');
  assert(rescued.length === 0, `同時落地不應節奏救援，得 ${rescued.length} 筆`);
  const grayPair = r.events.filter(
    (e) => e.judgment === JUDGE.GRAY && e.note.includes('同時落地')
  );
  assert(grayPair.length >= 2, '應有同時落地灰階事件');
  console.log('OK 同時落地不節奏救援');
}

function testExamTimeWindowExcludesOutside() {
  const frames = alternatingNormal(10, 1.2, 30);
  const testStart = 2.5;
  const windowSec = 3;
  const windowEnd = testStart + windowSec;
  const r = analyzeJumpSequence(frames, {
    testStartTime: testStart,
    windowEndSec: windowSec,
  });
  assert(
    r.events.every((e) => e.time >= testStart && e.time <= windowEnd),
    '事件應落在測驗時間窗內'
  );
  const rEarlyBuf = analyzeJumpSequence(
    frames.filter((f) => f.t < testStart),
    { testStartTime: testStart, windowEndSec: windowSec }
  );
  assert(rEarlyBuf.rightSuccessCount === 0, '僅含開始前影格時不應計次');
  const rFull = analyzeJumpSequence(frames, { testStartTime: 0, windowEndSec: 10 });
  assert(
    r.rightSuccessCount <= rFull.rightSuccessCount,
    '限縮時間窗計數不應超過全程'
  );
  assert(rFull.rightSuccessCount > r.rightSuccessCount, '全程應比短窗計數多');
  console.log('OK 測驗時間窗（開始前／停後不計）');
}

function testContainLayoutAndMirror() {
  const layout = getObjectContainLayout(400, 600, 800, 600);
  assert(Math.abs(layout.dw - 400) < 0.01, '寬受限時 dw 應貼滿容器寬');
  assert(layout.dy > 0, 'letterbox 應有上下留白');
  const mirrored = normLandmarkToContainPercent(0.2, 0.8, layout, 400, 600, {
    mirrorX: true,
  });
  const plain = normLandmarkToContainPercent(0.8, 0.8, layout, 400, 600, {
    mirrorX: false,
  });
  assert(Math.abs(mirrored.leftPct - plain.leftPct) < 0.02, '鏡像 x 應對稱');
  assert(mirrorNormX(0.25, true) === 0.75, 'mirrorNormX');
  console.log('OK letterbox 座標與鏡像 x');
}

function testAnalysisRotationToVideoNorm() {
  const lm = { x: 0.25, y: 0.5 };
  const v = analysisLandmarkToVideoNorm(lm, 90, 640, 480);
  assert(v.x != null && v.y != null, '90° 轉換應有座標');
  const back0 = analysisLandmarkToVideoNorm(lm, 0, 640, 480);
  assert(back0.x === 0.25 && back0.y === 0.5, '0° 不變');
  console.log('OK 分析旋轉座標轉換');
}

function testAnkleTrajectoryInterp() {
  const frames = [];
  const dt = 1 / 30;
  for (let i = 0; i <= 6; i++) {
    const t = i * dt;
    frames.push(
      synthFrame(t, {
        leftLift: 0.02,
        rightLift: 0.02,
      })
    );
  }
  const traj = buildAnkleTrajectoryFromFrames(frames, { minIntervalSec: 0.1 });
  assert(traj.length >= 2, '軌跡應降採樣');
  const mid = anklePointAtTime(traj, traj[0].t + (traj[1].t - traj[0].t) * 0.5, 'left');
  assert(mid && mid.x > 0 && mid.y > 0, '插值應在左右腳踝之間');
  const nearest = anklePointAtTime(traj, traj[traj.length - 1].t, 'right');
  assert(nearest, '最近點應有右腳');
  console.log('OK 腳踝軌跡降採樣與插值');
}

function testRecordingHasSavedAnkleTrajectoryBoundary() {
  assert(!recordingHasSavedAnkleTrajectory(null), 'null 舊錄影無軌跡');
  assert(!recordingHasSavedAnkleTrajectory(undefined), 'undefined 舊錄影無軌跡');
  assert(recordingHasSavedAnkleTrajectory([]), '空陣列為已保存軌跡');
  assert(
    recordingHasSavedAnkleTrajectory([{ t: 0, left: { x: 0.5, y: 0.8 } }]),
    '有點即已保存'
  );
  console.log('OK 舊錄影無腳踝軌跡邊界');
}

function testRecordingHasSavedTimelineBoundary() {
  assert(!recordingHasSavedTimeline(null), 'null 為舊版未保存');
  assert(!recordingHasSavedTimeline(undefined), 'undefined 為舊版未保存');
  assert(recordingHasSavedTimeline([]), '空陣列為已保存時間軸（零事件）');
  assert(
    recordingHasSavedTimeline([{ time: 0, foot: 'right', judgment: JUDGE.SUCCESS }]),
    '有事件亦為已保存'
  );
  console.log('OK 錄影時間軸邊界：僅陣列視為已保存');
}

function assertOverlayTopMarkerCountsSynced(overlay, label = '') {
  const prefix = label ? `${label}：` : '';
  for (const [foot, topCount] of [
    ['right', overlay.rightSuccessCount],
    ['left', overlay.leftReferenceCount],
  ]) {
    const m = overlay.markers[foot];
    if (m.kind === 'empty') continue;
    assert(
      m.count === topCount,
      `${prefix}${foot} 腳邊 ${m.count} 應與上方累積 ${topCount} 一致`
    );
  }
}

/** 救援回溯改判舊事件後，全量 overlay 上方次數與腳邊數字應同源一致 */
function testRescueBacktrackOverlayTopMarkerSync() {
  const r = analyzeJumpSequence(framesBriefRightStuckWristBad(), {
    windowEndSec: 8,
  });
  const rescued = r.events.filter(
    (e) => e.foot === 'right' && e.note === '交替節奏吻合'
  );
  assert(rescued.length >= 1, `應有救援改判，得 ${rescued.length} 筆`);
  const overlay = computeReplayOverlayFromEvents(r.events, Number.POSITIVE_INFINITY);
  assert(
    overlay.rightSuccessCount === r.rightSuccessCount,
    `overlay 右腳應等於分析結果 ${r.rightSuccessCount}，得 ${overlay.rightSuccessCount}`
  );
  assert(
    overlay.leftReferenceCount === r.leftReferenceCount,
    `overlay 左腳應等於分析結果 ${r.leftReferenceCount}，得 ${overlay.leftReferenceCount}`
  );
  assertOverlayTopMarkerCountsSynced(overlay, '救援後');

  const stuckIdx = r.events.findIndex(
    (e) => e.foot === 'right' && e.judgment === JUDGE.STUCK
  );
  if (stuckIdx >= 0) {
    const backtracked = r.events.map((e, i) =>
      i === stuckIdx
        ? { ...e, judgment: JUDGE.SUCCESS, note: '交替節奏吻合' }
        : e
    );
    const after = computeReplayOverlayFromEvents(
      backtracked,
      Number.POSITIVE_INFINITY
    );
    assertOverlayTopMarkerCountsSynced(after, '手動回溯改判後');
  }
  console.log('OK 救援回溯後 overlay 上下數字一致');
}

function testReplayOverlayBeforeStart() {
  const r = computeReplayOverlayFromEvents([], 0);
  assert(r.rightSuccessCount === 0, '開始前右腳應 0');
  assert(r.leftReferenceCount === 0, '開始前左腳應 0');
  assert(r.markers.left.kind === 'empty' && r.markers.right.kind === 'empty', '腳邊應空白');
  console.log('OK 回放覆蓋層：開始前 0/0 空白');
}

function testReplayOverlaySuccessAccum() {
  const events = [
    { time: 0.5, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 1.0, foot: 'left', judgment: JUDGE.SUCCESS },
    { time: 1.5, foot: 'right', judgment: JUDGE.SUCCESS },
  ];
  const r = computeReplayOverlayFromEvents(events, 2);
  assert(r.rightSuccessCount === 2, `右腳應 2，得 ${r.rightSuccessCount}`);
  assert(r.leftReferenceCount === 1, `左腳應 1，得 ${r.leftReferenceCount}`);
  assert(r.markers.right.kind === 'success' && r.markers.right.count === 2, '右腳邊應顯示 2');
  assert(r.markers.left.kind === 'success' && r.markers.left.count === 1, '左腳邊應顯示 1');
  console.log('OK 回放覆蓋層：成功累積');
}

function testReplayOverlayStuck() {
  const events = [{ time: 0.8, foot: 'left', judgment: JUDGE.STUCK }];
  const r = computeReplayOverlayFromEvents(events, 1);
  assert(r.markers.left.kind === 'stuck', '左腳卡繩應 stuck');
  assert(r.markers.left.count === 0, '卡繩時左腳累積仍為 0');
  assert(r.markers.right.kind === 'empty', '右腳無事件應空白');
  console.log('OK 回放覆蓋層：卡繩 ✖');
}

function testReplayOverlayRecoverAfterStuck() {
  const events = [
    { time: 0.5, foot: 'right', judgment: JUDGE.STUCK },
    { time: 1.0, foot: 'right', judgment: JUDGE.SUCCESS },
  ];
  const r = computeReplayOverlayFromEvents(events, 1.2);
  assert(r.rightSuccessCount === 1, '卡繩後成功應累積 1');
  assert(r.markers.right.kind === 'success' && r.markers.right.count === 1, '腳邊應恢復次數');
  console.log('OK 回放覆蓋層：卡繩後成功恢復次數');
}

function testReplayOverlaySeekBackward() {
  const events = [
    { time: 0.4, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 0.8, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 1.2, foot: 'left', judgment: JUDGE.SUCCESS },
  ];
  const atEnd = computeReplayOverlayFromEvents(events, 2);
  const seekBack = computeReplayOverlayFromEvents(events, 0.5);
  assert(atEnd.rightSuccessCount === 2, '結尾右腳 2');
  assert(seekBack.rightSuccessCount === 1, `往回 seek 右腳應 1，得 ${seekBack.rightSuccessCount}`);
  assert(seekBack.markers.left.kind === 'empty', 'seek 回早於左腳事件應空白');
  console.log('OK 回放覆蓋層：seek 往回重算');
}

function testReplayOverlayUnknownGrayNoCover() {
  const events = [
    { time: 0.5, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 0.9, foot: 'right', judgment: JUDGE.UNKNOWN },
    { time: 1.1, foot: 'right', judgment: JUDGE.GRAY },
    { time: 1.3, foot: 'right', judgment: JUDGE.RESTART_PREP },
  ];
  const r = computeReplayOverlayFromEvents(events, 2);
  assert(r.rightSuccessCount === 1, '僅一筆成功計分');
  assert(r.markers.right.kind === 'success' && r.markers.right.count === 1, 'unknown/gray 不覆蓋腳邊');
  console.log('OK 回放覆蓋層：unknown/gray 不覆蓋');
}

function testReplayOverlayFeetSeparate() {
  const events = [
    { time: 0.5, foot: 'left', judgment: JUDGE.STUCK },
    { time: 0.6, foot: 'right', judgment: JUDGE.SUCCESS },
  ];
  const r = computeReplayOverlayFromEvents(events, 1);
  assert(r.markers.left.kind === 'stuck', '左 ✖');
  assert(r.markers.right.kind === 'success', '右成功');
  assert(r.leftReferenceCount === 0, '左卡繩不計成功');
  console.log('OK 回放覆蓋層：左右腳分開');
}

function testAnalyzeInProgressOverlayAtTime() {
  const partialTimeline = [
    { time: 0.4, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 0.9, foot: 'left', judgment: JUDGE.SUCCESS },
    { time: 1.4, foot: 'right', judgment: JUDGE.SUCCESS },
  ];
  const duringAnalysis = computeReplayOverlayFromEvents(partialTimeline, 1.05);
  assert(
    duringAnalysis.rightSuccessCount === 1,
    `分析中 1.05 秒右腳應 1，得 ${duringAnalysis.rightSuccessCount}`
  );
  assert(
    duringAnalysis.leftReferenceCount === 1,
    `分析中 1.05 秒左腳應 1，得 ${duringAnalysis.leftReferenceCount}`
  );
  assert(
    duringAnalysis.markers.right.kind === 'success' &&
      duringAnalysis.markers.right.count === 1,
    '右腳邊應顯示目前累積 1'
  );
  assert(
    duringAnalysis.markers.left.kind === 'success' &&
      duringAnalysis.markers.left.count === 1,
    '左腳邊應顯示目前累積 1'
  );
  const beforeRightThird = computeReplayOverlayFromEvents(partialTimeline, 1.2);
  assert(
    beforeRightThird.rightSuccessCount === 1,
    '尚未取樣到第三跳前右腳仍為 1'
  );
  console.log('OK 分析中時間點：覆蓋層累積與回放邏輯一致');
}

function testReplayOverlayUnsortedAndBoundary() {
  const events = [
    { time: 1.0, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 0.5, foot: 'right', judgment: JUDGE.SUCCESS },
  ];
  const exact = computeReplayOverlayFromEvents(events, 1.0);
  const before = computeReplayOverlayFromEvents(events, 0.99);
  assert(exact.rightSuccessCount === 2, 'time 等於 currentTime 應計入');
  assert(before.rightSuccessCount === 1, '略早於 1.0 應只有一筆');
  console.log('OK 回放覆蓋層：未排序與邊界 time');
}

function testFootMarkerDisplaySideBySide() {
  const successRight = footMarkerDisplayText({ kind: 'success', count: 12 });
  assert(successRight === `${FOOT_MARKER_SYMBOL_SUCCESS} 12`, '右外側：符號靠腳、數字在外');

  const successLeft = footMarkerDisplayText(
    { kind: 'success', count: 12 },
    'marker-outside-left'
  );
  assert(successLeft === `12 ${FOOT_MARKER_SYMBOL_SUCCESS}`, '左外側：數字在外、符號靠腳');

  const stuckAfter = computeReplayOverlayFromEvents(
    [
      { time: 0.4, foot: 'right', judgment: JUDGE.SUCCESS },
      { time: 0.9, foot: 'right', judgment: JUDGE.STUCK },
    ],
    1
  );
  const stuckText = footMarkerDisplayText(stuckAfter.markers.right);
  assert(stuckText === `${FOOT_MARKER_SYMBOL_STUCK} 1`, '卡繩右外側符號在前');

  const html = footMarkerDomHtml({ kind: 'success', count: 3 });
  assert(
    html.includes('foot-marker-symbol') && html.includes('foot-marker-count'),
    'DOM 結構應分開符號與數字 span'
  );
  assert(html.includes(FOOT_MARKER_SYMBOL_SUCCESS) && html.includes('>3<'), '結構含 ✓ 與 3');
  console.log('OK 腳邊標記：符號靠腳、數字在外側順序');
}

function testSoleFromLandmarksHeelToeAndFallback() {
  const vis = 0.9;
  const mk = (x, y) => ({ x, y, visibility: vis });
  const bothFeet = Array.from({ length: 33 }, () => mk(0.5, 0.5));
  bothFeet[POSE.LEFT_HEEL] = mk(0.4, 0.72);
  bothFeet[POSE.LEFT_FOOT_INDEX] = mk(0.42, 0.76);
  const leftBoth = soleFromLandmarks(bothFeet);
  assert(leftBoth.left, '腳跟腳尖皆可見應有左腳底');
  assert(Math.abs(leftBoth.left.x - 0.41) < 1e-6, '左腳底 x 為腳跟腳尖中點');
  assert(leftBoth.left.y === 0.76, '左腳底 y 取較低（max y）');

  const heelOnly = Array.from({ length: 33 }, () => mk(0.5, 0.5));
  heelOnly[POSE.RIGHT_HEEL] = mk(0.6, 0.7);
  heelOnly[POSE.RIGHT_FOOT_INDEX] = { x: 0.61, y: 0.71, visibility: 0.1 };
  heelOnly[POSE.RIGHT_ANKLE] = { x: 0.5, y: 0.5, visibility: 0.1 };
  const rightHeel = soleFromLandmarks(heelOnly);
  assert(rightHeel.right?.x === 0.6 && rightHeel.right?.y === 0.7, '僅腳跟可見用腳跟');

  const ankleOnly = Array.from({ length: 33 }, () => mk(0.5, 0.5));
  ankleOnly[POSE.LEFT_HEEL] = { x: 0.3, y: 0.7, visibility: 0.1 };
  ankleOnly[POSE.LEFT_FOOT_INDEX] = { x: 0.32, y: 0.72, visibility: 0.1 };
  ankleOnly[POSE.LEFT_ANKLE] = mk(0.35, 0.68);
  const leftAnkle = soleFromLandmarks(ankleOnly);
  assert(leftAnkle.left?.x === 0.35, '腳跟腳尖皆不可見退回腳踝');

  const trajFrame = synthFrame(0, { leftLift: 0.01, rightLift: 0.01 });
  const fromSynth = soleFromLandmarks(trajFrame.landmarks);
  assert(fromSynth.left && fromSynth.right, '合成影格應有腳底點');
  const nearest = nearestAnklePointInFrames([trajFrame], 0, 'left');
  assert(nearest && nearest.y >= fromSynth.left.y - 0.001, '軌跡點應為腳底高度');
  console.log('OK 腳底點：腳跟腳尖中點／單點／腳踝 fallback');
}

function testFootMarkerFootColorAndOutside() {
  assert(anatomicalFootMarkerColorClass('right') === 'foot-right', '右腳色 class');
  assert(anatomicalFootMarkerColorClass('left') === 'foot-left', '左腳色 class');
  assert(anatomicalFootMarkerColorClass('x') == null, '未知腳別無 class');

  const overlay = computeReplayOverlayFromEvents(
    [{ time: 0.5, foot: 'right', judgment: JUDGE.SUCCESS }],
    1
  );
  assert(overlay.markers.right.foot === 'right', '標記物件帶解剖 foot');

  const bothLeftHalf = {
    left: { x: 0.32 },
    right: { x: 0.28 },
  };
  assert(
    footMarkerOutsideClassForFoot('right', { mirrorX: false, soles: bothLeftHalf }) ===
      'marker-outside-left',
    '兩腳同在左半：畫面較左的右腳→左外側'
  );
  assert(
    footMarkerOutsideClassForFoot('left', { mirrorX: false, soles: bothLeftHalf }) ===
      'marker-outside-right',
    '兩腳同在左半：畫面較右的左腳→右外側'
  );

  const bothRightHalf = {
    left: { x: 0.72 },
    right: { x: 0.78 },
  };
  assert(
    footMarkerOutsideClassForFoot('left', { mirrorX: false, soles: bothRightHalf }) ===
      'marker-outside-left',
    '兩腳同在右半：方向仍相反'
  );
  assert(
    footMarkerOutsideClassForFoot('right', { mirrorX: false, soles: bothRightHalf }) ===
      'marker-outside-right',
    '兩腳同在右半：右腳在右→右外側'
  );

  assert(
    footMarkerOutsideClassFallback('right', false) === 'marker-outside-left',
    '面對鏡頭非鏡像：右腳標記往畫面左'
  );
  assert(
    footMarkerOutsideClassFallback('left', false) === 'marker-outside-right',
    '面對鏡頭非鏡像：左腳標記往畫面右'
  );
  assert(
    footMarkerOutsideClassFallback('right', true) === 'marker-outside-right',
    '鏡像：右腳標記往畫面右'
  );
  assert(
    footMarkerOutsideClassFallback('left', true) === 'marker-outside-left',
    '鏡像：左腳標記往畫面左'
  );

  assert(
    footMarkerOutsideClassForFoot('right', {
      mirrorX: false,
      soles: { right: { x: 0.5 } },
    }) === 'marker-outside-left',
    '僅右腳點：退回解剖＋鏡像 fallback'
  );
  assert(
    footMarkerOutsideClassForFoot('left', {
      mirrorX: true,
      soles: { left: { x: 0.4 } },
    }) === 'marker-outside-left',
    '僅左腳點鏡像：左腳 fallback'
  );
  console.log('OK 腳邊標記：解剖外側方向（雙腳／單腳 fallback／鏡像）');
}

function testMarkerDomSlotFrontRear() {
  assert(
    markerDomSlotForAnatomicalFoot('left', true) === 'screenRight',
    '前鏡頭解剖左→畫面右槽'
  );
  assert(
    markerDomSlotForAnatomicalFoot('right', false) === 'screenRight',
    '後鏡頭解剖右→畫面右槽'
  );
  console.log('OK 腳邊標記左右槽位（前／後鏡頭語意）');
}

function testSubtitleBeforeRecordingStart() {
  const entries = buildRecordingSubtitleTimeline({
    durationSec: 30,
    events: [],
    rightCount: 0,
  });
  assert(subtitleAtTime(entries, -0.01) === null, '時間軸前應無字幕');
  assert(subtitleAtTime(entries, 0) === '開始', '0 秒應為開始');
  console.log('OK 字幕：錄影開始前無句、0 秒為開始');
}

function testPreCountdownSubtitleSequence() {
  const pre = buildPreCountdownSubtitleTimeline();
  assert(subtitleAtTime(pre, 0) === '定位完成', '定位完成');
  assert(subtitleAtTime(pre, 1) === '五', '五');
  assert(subtitleAtTime(pre, 5) === '一', '一');
  assert(subtitleAtTime(pre, 6) === '開始', '開始');
  console.log('OK 字幕：定位完成與倒數逐句');
}

function testSubtitleLiveCountMilestones() {
  const events = [
    { time: 0.5, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 1.0, foot: 'left', judgment: JUDGE.SUCCESS },
    { time: 1.5, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 2.0, foot: 'left', judgment: JUDGE.SUCCESS },
    { time: 2.5, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 3.0, foot: 'left', judgment: JUDGE.SUCCESS },
    { time: 3.5, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 4.0, foot: 'left', judgment: JUDGE.SUCCESS },
    { time: 4.5, foot: 'right', judgment: JUDGE.SUCCESS },
  ];
  const entries = buildRecordingSubtitleTimeline({
    durationSec: 30,
    events,
    rightCount: 5,
  });
  assert(subtitleAtTime(entries, 4.5) === '五', '第五下應報五');
  console.log('OK 字幕：每五下報數');
}

function testSubtitleEndCountdownAndStopResult() {
  const entries = buildRecordingSubtitleTimeline({
    durationSec: 10,
    events: [],
    rightCount: 0,
  });
  assert(subtitleAtTime(entries, 5) === '五', '最後五秒：五');
  assert(subtitleAtTime(entries, 9) === '一', '最後五秒：一');
  assert(subtitleAtTime(entries, 10) === '停', '結束：停');
  assert(
    recordingSubtitleEndsWithStopAtWindow(entries, { durationSec: 10 }),
    '錄影字幕軸最後一筆為停且時間=窗結尾'
  );
  assert(
    subtitleAtTime(entries, 10.001) === '停',
    '停後回放仍顯示停（不含結果句）'
  );
  const withResult = buildRecordingSubtitleTimeline({
    durationSec: 10,
    events: [],
    rightCount: 0,
    includeResultSubtitle: true,
  });
  const resultText = examResultAnnounceText(10, 0);
  assert(resultText.includes('十秒'), '結果句秒數');
  assert(subtitleAtTime(withResult, 10.001) === resultText, '即時可選結果句字幕');
  console.log('OK 字幕：最後五秒、停、停即停錄回放');
}

function testRecordingSubtitleStopIsLastAtWindowEnd() {
  const full = buildRecordingSubtitleTimeline({
    durationSec: 30,
    events: [],
    rightCount: 0,
  });
  assert(
    recordingSubtitleEndsWithStopAtWindow(full, { durationSec: 30 }),
    '滿窗錄影：最後一筆停於 30 秒'
  );
  const early = buildRecordingSubtitleTimeline({
    durationSec: 30,
    events: [],
    rightCount: 0,
    elapsedSec: 14.2,
  });
  assert(
    recordingSubtitleEndsWithStopAtWindow(early, {
      durationSec: 30,
      elapsedSec: 14.2,
    }),
    '提早停：最後一筆停於結束時刻'
  );
  const afterStop = analyzeJumpSequence(alternatingNormal(10, 1.2, 30), {
    testStartTime: 0,
    windowEndSec: 6,
  });
  assert(
    afterStop.events.every((e) => e.time <= 6 + 0.01),
    '停後事件不計入時間軸'
  );
  console.log('OK 錄影字幕停於窗結尾與停後事件排除');
}

function testSubtitleSeekBackward() {
  const events = [
    { time: 1, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 2, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 3, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 4, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 5, foot: 'right', judgment: JUDGE.SUCCESS },
  ];
  const entries = buildRecordingSubtitleTimeline({
    durationSec: 30,
    events,
    rightCount: 5,
  });
  assert(subtitleAtTime(entries, 5) === '五', '進度 5 秒為報數五');
  assert(subtitleAtTime(entries, 2.8) !== '五', '往回 seek 尚未到第五下');
  console.log('OK 字幕：seek 往回重算');
}

function testSubtitleEmptyTimeline() {
  assert(subtitleAtTime([], 0) === null, '空時間軸');
  assert(subtitleAtTime(null, 0) === null, 'null 時間軸');
  console.log('OK 字幕：空時間軸');
}

function testRecordingHasSavedSubtitlesBoundary() {
  assert(!recordingHasSavedSubtitles(null), 'null 舊錄影無字幕軸');
  assert(!recordingHasSavedSubtitles(undefined), 'undefined 舊錄影無字幕軸');
  assert(recordingHasSavedSubtitles([]), '空陣列為已保存');
  assert(recordingHasSavedSubtitles([{ time: 0, text: '開始' }]), '有句即已保存');
  console.log('OK 舊錄影無字幕時間軸邊界');
}

function testNumberToZhMatchesVoice() {
  assert(numberToZh(30) === '三十', '三十');
  assert(examResultAnnounceText(30, 12) === '三十秒跑步跳，右腳十二下', '結果句格式');
  console.log('OK 字幕：中文數字與結果句');
}

/** 同腳峰值間隔約 0.45 秒（快段） */
const FAST_SAME_FOOT_INTERVAL_SEC = 0.45;
const FAST_SEGMENT_HZ = 1 / FAST_SAME_FOOT_INTERVAL_SEC;

function framesFastSegmentWeakRightMissed(opts = {}) {
  const {
    durationSec = 10,
    fps = 30,
    weakRightWindow = null,
    rightLiftScale = 1,
    wristPhaseOffset = false,
  } = opts;
  const frames = [];
  const dt = 1 / fps;
  let phase = 0;
  for (let t = 0; t <= durationSec; t += dt) {
    phase += Math.PI * 2 * FAST_SEGMENT_HZ * dt;
    let rightScale = rightLiftScale;
    let wristAmp = 0.04;
    const wristPhase = phase * 2 + (wristPhaseOffset && Math.sin(phase) > 0.3 ? 0.55 : 0);
    if (
      weakRightWindow &&
      t >= weakRightWindow[0] &&
      t < weakRightWindow[1] &&
      Math.sin(phase) > 0.25
    ) {
      rightScale = 0.55;
    }
    if (wristPhaseOffset && Math.sin(phase) > 0.55) {
      wristAmp = 0.004;
    }
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08 * rightScale;
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  return frames;
}

function testFastSegmentWeakRightRhythmRescue() {
  const frames = framesFastSegmentWeakRightMissed({
    durationSec: 12,
    weakRightWindow: [4.2, 4.65],
    wristPhaseOffset: true,
  });
  const r = analyzeJumpSequence(frames, { windowEndSec: 12 });
  const rescued = r.events.filter(
    (e) =>
      e.foot === 'right' &&
      e.judgment === JUDGE.SUCCESS &&
      e.note === '交替節奏吻合' &&
      e.time >= 4.15 &&
      e.time <= 4.7
  );
  assert(
    rescued.length >= 1,
    `快段弱右腳峰值應被同腳節奏救援，得 ${rescued.length} 筆`
  );
  const weakInWindow = r.events.filter(
    (e) =>
      e.foot === 'right' &&
      e.weakPeak &&
      e.time >= 4.15 &&
      e.time <= 4.7
  );
  assert(weakInWindow.length >= 1, '窗內應至少一筆 weakPeak 右腳事件');
  assert(
    rescued.some((e) => e.weakPeak),
    '救援目標應含弱峰值標記'
  );
  assert(
    r.rightSuccessCount >= 8,
    `救援後快段右腳計數應充足，得 ${r.rightSuccessCount}`
  );
  console.log(
    `OK 快段同腳節奏救援弱右腳（救援窗內=${rescued.length} 右腳=${r.rightSuccessCount}）`
  );
}

function testWeakPeakIsolatedNoRescueNoDirectSuccess() {
  const frames = [];
  const dt = 1 / 30;
  let phase = 0;
  const hz = 1.25;
  for (let t = 0; t <= 8; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    let rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    if (t >= 3.35 && t < 3.55 && Math.sin(phase) > 0.3) {
      rightLift *= 0.4;
    }
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    frames.push(
      synthFrame(t, {
        leftLift,
        rightLift,
        wristPhase: phase * 2,
        wristAmp: 0.04,
      })
    );
  }
  const r = analyzeJumpSequence(frames, {
    windowEndSec: 8,
    sensitivity: { liftThresholdPct: 0.065 },
  });
  const isolated = r.events.filter(
    (e) =>
      e.foot === 'right' &&
      e.weakPeak &&
      e.time >= 3.25 &&
      e.time <= 3.55
  );
  assert(isolated.length >= 1, '應產生弱峰值右腳事件');
  for (const e of isolated) {
    assert(
      e.judgment !== JUDGE.SUCCESS,
      `孤立弱峰值不應直接成功，得 ${e.judgment} note=${e.note}`
    );
    assert(
      e.note !== '交替節奏吻合',
      '無規律同腳鏈不應節奏救援'
    );
  }
  console.log('OK 孤立弱峰值不救援、不直接成功');
}

function testFastRhythmRescueNotOnSimultaneousLanding() {
  const frames = simultaneousBothFeet(5, FAST_SEGMENT_HZ, 30);
  const r = analyzeJumpSequence(frames, { windowEndSec: 5 });
  const rescued = r.events.filter((e) => e.note === '交替節奏吻合');
  assert(rescued.length === 0, `同時落地不應快段節奏救援，得 ${rescued.length} 筆`);
  const gray = r.events.filter((e) => e.note.includes('同時落地'));
  assert(gray.length >= 2, '應標記同時落地');
  console.log('OK 快段：同時落地不被節奏救援');
}

function testFastRhythmRescueNotOnLowWristStepping() {
  const rebuilt = [];
  const dt = 1 / 30;
  let phase = 0;
  for (let t = 0; t <= 6; t += dt) {
    phase += Math.PI * 2 * FAST_SEGMENT_HZ * dt;
    let rightScale = t >= 2 && t < 3.5 && Math.sin(phase) > 0.25 ? 0.55 : 1;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08 * rightScale;
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    rebuilt.push(
      synthFrame(t, {
        leftLift,
        rightLift,
        wristPhase: 0,
        wristAmp: 0.001,
      })
    );
  }
  const r = analyzeJumpSequence(rebuilt, { windowEndSec: 6 });
  const rescued = r.events.filter((e) => e.note === '交替節奏吻合');
  assert(
    rescued.length === 0,
    `踏步低手腕能量不應快段救援，得 ${rescued.length} 筆`
  );
  assert(r.rightSuccessCount === 0, `踏步不計分，得 ${r.rightSuccessCount}`);
  console.log('OK 快段：低手腕能量窗不救援');
}

function testVideoSampleSlowPlaybackParams() {
  assert(
    VIDEO_SAMPLE_PLAYBACK_RATE === 0.5,
    `慢速播放應 0.5，得 ${VIDEO_SAMPLE_PLAYBACK_RATE}`
  );
  assert(
    videoSampleTargetFrameCount(30, VIDEO_SAMPLE_TARGET_FPS) === 900,
    '30 秒應目標 900 格'
  );
  assert(
    Math.abs(videoSamplePlaybackWallSeconds(30) - 60) < 0.01,
    '30 秒影片慢速播放牆鐘約 60 秒'
  );
  const stall30 = videoSampleStallTimeoutMs(30);
  assert(stall30 >= 150_000, `30 秒窗總逾時應足夠長，得 ${stall30}`);
  assert(stall30 > 90_000, '慢速逐格總逾時應大於舊版 90 秒上限');
  const bump = videoSampleStallBumpTimeoutMs(stall30);
  assert(bump >= 18_000 && bump <= 45_000, `卡住 bump 應 18–45 秒，得 ${bump}`);
  const line = formatVideoSampleProgressStatus({
    methodLabel: '慢速播放逐格 (RVFC)',
    sampleCount: 450,
    targetFrames: 900,
    successCount: 440,
    pct: 50,
    etaSec: 32.2,
  });
  assert(line.includes('450/900'), '進度應顯示已取樣格數');
  assert(line.includes('50%'), '進度應含百分比');
  assert(line.includes('33'), '進度應含預估剩餘秒數');
  console.log('OK 慢速逐格取樣參數與進度字串');
}

function testExamPostRecordFlowStates() {
  const instant = resolveExamPostRecordScores({
    phase: EXAM_POST_RECORD_PHASE.ANALYZING,
    instantRight: 39,
    instantLeft: 38,
  });
  assert(instant.analyzing, '分析中應標記 analyzing');
  assert(!instant.showOfficial, '分析中不顯示正式區塊');
  assert(instant.displayRight === 39, '分析中顯示即時右腳');
  assert(!instant.announceOfficial, '分析中不播正式結果');

  const failed = resolveExamPostRecordScores({
    phase: EXAM_POST_RECORD_PHASE.FAILED,
    instantRight: 39,
    instantLeft: 38,
  });
  assert(failed.failed, '失敗應標記 failed');
  assert(failed.persistRight === 39, '失敗仍保存即時成績');

  console.log('OK 攝影後自動分析流程狀態');
}

function testOfficialScoreOverridesInstant() {
  const official = resolveExamPostRecordScores({
    phase: EXAM_POST_RECORD_PHASE.OFFICIAL,
    instantRight: 39,
    instantLeft: 38,
    officialRight: 41,
    officialLeft: 40,
  });
  assert(official.showOfficial, '應顯示正式成績');
  assert(official.instantRight === 39, '即時參考仍保留 39');
  assert(official.displayRight === 41, '畫面計分應為正式 41');
  assert(official.persistRight === 41, '儲存應為正式 41');
  assert(!official.announceOfficial, '逐格完成不再重播語音（即時已播）');
  console.log('OK 逐格成績覆蓋即時顯示（參考仍保留）');
}

function testTripleJudgmentDisplayStates() {
  const instantLines = formatTripleJudgmentDisplay({
    instantRight: 39,
    frameState: FRAME_JUDGMENT_STATE.READY,
    museState: MUSE_JUDGMENT_STATE.PENDING,
    context: 'exam',
  });
  assert(
    instantLines.instantHeadline === '即時判定：右腳 39 下',
    `即時大字：${instantLines.instantHeadline}`
  );
  assert(instantLines.museText === 'Muse判定：待傳送', 'Muse 預設待傳送');
  assert(
    instantLines.frameText.includes('逐格判定'),
    '逐格文案含標題'
  );

  const doneFrame = formatTripleJudgmentDisplay({
    instantRight: 39,
    frameState: FRAME_JUDGMENT_STATE.DONE,
    frameRight: 41,
    museState: MUSE_JUDGMENT_STATE.ANSWERED,
    museRight: 40,
    context: 'exam',
  });
  assert(doneFrame.frameText === '逐格判定：右腳 41 下', '逐格完成顯示次數');
  assert(doneFrame.museText === 'Muse判定：右腳 40 下', 'Muse 填入後顯示');

  const video = formatTripleJudgmentDisplay({
    frameState: FRAME_JUDGMENT_STATE.UNAVAILABLE,
    context: 'video',
  });
  assert(video.instantText.includes('上傳影片無即時'), '上傳無即時');

  assert(
    resolveFrameJudgmentState({ hasRecording: false }) ===
      FRAME_JUDGMENT_STATE.UNAVAILABLE,
    '無錄影不可逐格'
  );
  assert(
    canTriggerFrameJudgment(FRAME_JUDGMENT_STATE.READY),
    '就緒可按'
  );
  assert(
    !canTriggerFrameJudgment(FRAME_JUDGMENT_STATE.ANALYZING),
    '分析中不可按'
  );
  assert(
    resolveTripleJudgmentPersistRight({ instantRight: 39, frameRight: 41 }) === 41,
    '儲存優先逐格'
  );
  assert(
    resolveTripleJudgmentPersistRight({ instantRight: 39 }) === 39,
    '無逐格則即時'
  );
  const payload = buildMuseDiagnosticPayload({
    appVersion: '20261228-2',
    durationSec: 30,
    instantRight: 39,
    frameRight: null,
    events: [],
    source: 'exam',
  });
  assert(payload.schema === 'jumprope-muse-diagnostic-v1', 'Muse 診斷 schema');
  assert(payload.scores.instantRight === 39, '診斷含即時右腳');
  console.log('OK 三種判定狀態與顯示文案');
}

function testOneClickAnalysisFlow() {
  assert(
    shouldAutoStartVideoAnalysisOnFileSelected(ONE_CLICK_ANALYSIS_ENTRY.QUIZ_HOME),
    '首頁選片應自動分析'
  );
  assert(
    shouldAutoStartVideoAnalysisOnFileSelected(ONE_CLICK_ANALYSIS_ENTRY.VIDEO_FILE_INPUT),
    '影片頁選片應自動分析'
  );
  assert(
    shouldAutoStartVideoAnalysisOnFileSelected(ONE_CLICK_ANALYSIS_ENTRY.CAPTURE_BACKUP),
    '錄影備援應自動分析'
  );
  assert(
    !shouldAutoStartVideoAnalysisOnFileSelected(ONE_CLICK_ANALYSIS_ENTRY.EXAM_RESULT),
    '測驗結果入口不應走選片自動分析'
  );

  assert(
    canRunOneClickExamFrameAnalysis({
      hasRecording: true,
      frameState: FRAME_JUDGMENT_STATE.READY,
      analyzing: false,
    }),
    '有錄影就緒可按一鍵分析'
  );
  assert(
    !canRunOneClickExamFrameAnalysis({
      hasRecording: false,
      frameState: FRAME_JUDGMENT_STATE.READY,
      analyzing: false,
    }),
    '無錄影不可按'
  );
  assert(
    !canRunOneClickExamFrameAnalysis({
      hasRecording: true,
      frameState: FRAME_JUDGMENT_STATE.ANALYZING,
      analyzing: true,
    }),
    '分析中不可重複觸發'
  );

  assert(
    resolveOneClickExamPrimaryButtonLabel({
      frameState: FRAME_JUDGMENT_STATE.READY,
    }) === '一鍵分析（逐格判定右腳）',
    '預設主按鈕文案'
  );
  assert(
    resolveOneClickExamPrimaryButtonLabel({
      frameState: FRAME_JUDGMENT_STATE.DONE,
    }).includes('重新'),
    '完成後可重新一鍵分析'
  );
  assert(
    resolveOneClickExamPrimaryButtonLabel({
      frameState: FRAME_JUDGMENT_STATE.ANALYZING,
      analyzing: true,
    }).includes('進行中'),
    '分析中按鈕狀態'
  );
  console.log('OK 一鍵分析流程狀態');
}

function testJudgmentDiscrepancyThresholds() {
  assert(
    !pairExceedsJudgmentDiscrepancy(39, 41),
    `差 2 未達門檻 ${JUDGMENT_DISCREPANCY_MIN_ABS}`
  );
  assert(pairExceedsJudgmentDiscrepancy(39, 42), '差 3 達絕對門檻');
  assert(
    !pairExceedsJudgmentDiscrepancy(100, 102),
    '差 2 且比例小未達門檻'
  );
  assert(pairExceedsJudgmentDiscrepancy(100, 112), '差 12 / 112 超過 10% 門檻');

  const noMuseLarge = assessJudgmentDiscrepancy({
    instantRight: 39,
    frameRight: 45,
    museState: MUSE_JUDGMENT_STATE.PENDING,
    context: 'exam',
  });
  assert(noMuseLarge.large, '無 Muse 時即時 vs 逐格應判大');
  assert(noMuseLarge.pairs.length === 1, '無 Muse 僅一組比較');

  const withMuseOk = assessJudgmentDiscrepancy({
    instantRight: 40,
    frameRight: 41,
    museState: MUSE_JUDGMENT_STATE.ANSWERED,
    museRight: 40,
    context: 'exam',
  });
  assert(!withMuseOk.large, '三種接近應為小差異');
  assert(withMuseOk.pairs.length === 3, '有 Muse 時三組比較');

  const warnNotice = formatJudgmentDiscrepancyNotice(noMuseLarge, { context: 'exam' });
  assert(warnNotice.level === 'warn', '大差異為 warn');
  assert(
    warnNotice.text.includes('上傳 Muse 修訂'),
    '大差異提示含修訂按鍵'
  );

  const videoInfo = formatJudgmentDiscrepancyNotice(
    assessJudgmentDiscrepancy({
      frameRight: 40,
      context: 'video',
    }),
    { context: 'video' }
  );
  assert(videoInfo.level === 'info', '影片僅逐格時為 info');
  console.log('OK 判定差異門檻與提示');
}

function testMuseRevisionPayloadScores() {
  const revision = buildMuseRevisionPayload({
    appVersion: '20261228-2',
    durationSec: 30,
    instantRight: 39,
    frameRight: 45,
    museRight: 40,
    museState: MUSE_JUDGMENT_STATE.ANSWERED,
    manualRight: 44,
    events: [{ time: 1, foot: 'right', judgment: JUDGE.SUCCESS }],
    source: 'exam',
    context: 'exam',
  });
  assert(revision.schema === 'jumprope-muse-revision-v1', '修訂 schema');
  assert(revision.request.intent === '請 Muse 修訂判定規則', '修訂意圖');
  assert(revision.scores.instantRight === 39, '修訂含即時');
  assert(revision.scores.frameRight === 45, '修訂含逐格');
  assert(revision.scores.museRight === 40, '修訂含 Muse');
  assert(revision.scores.manualRight === 44, '修訂含人工');
  assert(revision.discrepancy.large, '修訂附差異評估');
  assert(
    revision.request.scoresSummary.includes('45'),
    '摘要含逐格次數'
  );
  console.log('OK Muse 修訂打包內容');
}

function assertOverlayUiRightFootOnly(ui, label = '') {
  const prefix = label ? `${label}：` : '';
  assert(ui.topLine.startsWith('右腳 '), `${prefix}上方應為右腳行`);
  assert(!/左/.test(ui.topLine), `${prefix}上方文字不含左腳`);
  assert(ui.markers.left.kind === 'empty', `${prefix}腳邊不顯示左腳標記`);
}

function testOverlayUiRightFootOnly() {
  const events = [
    { time: 0.5, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 1.0, foot: 'left', judgment: JUDGE.SUCCESS },
    { time: 1.5, foot: 'right', judgment: JUDGE.SUCCESS },
    { time: 1.6, foot: 'left', judgment: JUDGE.STUCK },
  ];
  const internal = computeReplayOverlayFromEvents(events, 2);
  assert(internal.leftReferenceCount === 1, '內部仍追蹤左腳參考');
  assert(internal.markers.left.kind === 'stuck', '內部左腳標記仍存在');

  const ui = overlayStateForUiDisplay(internal);
  assertOverlayUiRightFootOnly(ui, '混合事件');
  assert(ui.topLine === '右腳 2', `上方應右腳 2，得 ${ui.topLine}`);
  assert(ui.markers.right.kind === 'success' && ui.markers.right.count === 2, '腳邊僅右腳成功標記');

  const uiZero = overlayStateForUiDisplay(computeReplayOverlayFromEvents([], 0));
  assertOverlayUiRightFootOnly(uiZero, '開始前');
  assert(uiZero.topLine === '右腳 0', '開始前上方右腳 0');
  console.log('OK 畫面覆蓋層：僅右腳');
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function testSportEditionUiFiles() {
  const root = __dirname;
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const appSrc = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const banned = ['上傳 Muse', 'Muse 修訂', 'Muse 回報'];
  for (const phrase of banned) {
    assert(!html.includes(phrase), `index.html 不應含「${phrase}」`);
  }
  assert(html.includes('開啟攝影機'), '首頁應有開啟攝影機按鍵');
  assert(html.includes('運動版（12/28）'), '版本標記應為運動版');
  assert(html.includes('data-app-version="20261228-3"'), 'data-app-version 應為 20261228-3');
  assert(html.includes('data-camera-lifecycle="manual-only"'), '應標記鏡頭手動開啟');
  assert(
    appSrc.includes('CAMERA_LIFECYCLE_MANUAL_ONLY'),
    'app.js 應宣告鏡頭生命週期常數'
  );
  assert(
    appSrc.includes('getUserMedia'),
    'getUserMedia 仍須存在於開啟攝影機流程'
  );
  console.log('OK 運動版 UI 與鏡頭標記');
}

function testSavedRecordingsListHtmlActions() {
  const html = renderSavedRecordingsListHtml([
    {
      id: 1,
      createdAt: Date.UTC(2026, 11, 28, 10, 30),
      durationSec: 30,
      rightCount: 39,
    },
  ]);
  const labels = Object.values(SAVED_RECORDING_ACTION_LABELS);
  for (const label of labels) {
    assert(html.includes(label), `保留錄影 HTML 應含「${label}」`);
  }
  assert(html.includes('btn-saved-analyze'), '應有一鍵逐格分析按鍵 class');
  assert(!html.includes('btn-saved-muse-judgment'), '運動版不應有 Muse 判定按鍵');
  assert(!html.includes('btn-saved-muse-revision'), '運動版不應有 Muse 修訂按鍵');
  const withResult = renderSavedRecordingsListHtml(
  [
    {
      id: 2,
      createdAt: Date.UTC(2026, 11, 28, 11, 0),
      durationSec: 30,
      rightCount: 41,
    },
  ],
    (id) =>
      id === 2
        ? { frameRight: 41, analyzing: false, failed: false }
        : null
  );
  assert(
    withResult.includes('逐格判定：右腳 41 下'),
    '卡片內應顯示逐格結果狀態'
  );
  console.log('OK 保留錄影列表 HTML 按鍵與狀態');
}

function testExamScoreUiRightFootOnly() {
  const official = resolveExamPostRecordScores({
    phase: EXAM_POST_RECORD_PHASE.OFFICIAL,
    instantRight: 39,
    instantLeft: 38,
    officialRight: 41,
    officialLeft: 40,
  });
  const lines = formatExamScoreLinesForUi(official);
  for (const text of Object.values(lines)) {
    assert(!/左/.test(text), `成績列不含左腳：${text}`);
  }
  assert(lines.instantLine.includes('39'), '即時列為右腳 39');
  assert(lines.frameLine.includes('41'), '逐格列為右腳 41');
  console.log('OK 成績 UI 列：僅右腳');
}

function testFirstJumpCounts() {
  const frames = [];
  const dt = 1 / 30;
  for (let t = 0; t <= 3; t += dt) {
    const bump = Math.exp(-((t - 0.75) ** 2) / 0.02);
    const rightLift = bump * 0.09;
    const leftLift = 0;
    const wristPhase = t * 8;
    frames.push(
      synthFrame(t, {
        leftLift,
        rightLift,
        wristPhase,
        wristAmp: t < 0.55 ? 0.002 : 0.04,
      })
    );
  }
  const r = analyzeJumpSequence(frames, {
    windowEndSec: 3,
    allowFirstJumpWithoutWrist: true,
  });
  assert(
    r.rightSuccessCount >= 1,
    `測驗開始第一跳應計算，得 ${r.rightSuccessCount}`
  );
  console.log('OK 測驗開始第一跳照算');
}

function run() {
  testParseSensitivityLiftPercent();
  testSliderScaleLift();
  testFps15vs30Counts();
  testNormalAlternating();
  testSimultaneousLandingNotCounted();
  testAlternatingQuarterSecUnaffected();
  testLeftStuckRightCounts();
  testRightStuckNotCounted();
  testRestartPrepNotCounted();
  testSteppingGray();
  testSystematicRightPhaseRescue();
  testIsolatedUnknownRescue();
  testIsolatedUnknownNoRescue();
  testIsolatedOneStuckSandwichedRescue();
  testRescueBacktrackOverlayTopMarkerSync();
  testTwoIsolatedStuckSandwichedRescue();
  testRestartVicinityNoRhythmRescue();
  testWideRhythmSandwichNoRescue();
  testTrueStuckNeighborIntervalNoRescue();
  testSimultaneousLandingNoRhythmRescue();
  testFastSegmentWeakRightRhythmRescue();
  testWeakPeakIsolatedNoRescueNoDirectSuccess();
  testFastRhythmRescueNotOnSimultaneousLanding();
  testFastRhythmRescueNotOnLowWristStepping();
  testExamTimeWindowExcludesOutside();
  testContainLayoutAndMirror();
  testAnalysisRotationToVideoNorm();
  testAnkleTrajectoryInterp();
  testRecordingHasSavedAnkleTrajectoryBoundary();
  testRecordingHasSavedTimelineBoundary();
  testReplayOverlayBeforeStart();
  testReplayOverlaySuccessAccum();
  testReplayOverlayStuck();
  testReplayOverlayRecoverAfterStuck();
  testReplayOverlaySeekBackward();
  testReplayOverlayUnknownGrayNoCover();
  testReplayOverlayFeetSeparate();
  testAnalyzeInProgressOverlayAtTime();
  testReplayOverlayUnsortedAndBoundary();
  testFootMarkerDisplaySideBySide();
  testSoleFromLandmarksHeelToeAndFallback();
  testFootMarkerFootColorAndOutside();
  testMarkerDomSlotFrontRear();
  testSubtitleBeforeRecordingStart();
  testPreCountdownSubtitleSequence();
  testSubtitleLiveCountMilestones();
  testSubtitleEndCountdownAndStopResult();
  testRecordingSubtitleStopIsLastAtWindowEnd();
  testSubtitleSeekBackward();
  testSubtitleEmptyTimeline();
  testRecordingHasSavedSubtitlesBoundary();
  testNumberToZhMatchesVoice();
  testFirstJumpCounts();
  testVideoSampleSlowPlaybackParams();
  testExamPostRecordFlowStates();
  testOfficialScoreOverridesInstant();
  testTripleJudgmentDisplayStates();
  testOneClickAnalysisFlow();
  testJudgmentDiscrepancyThresholds();
  testMuseRevisionPayloadScores();
  testOverlayUiRightFootOnly();
  testSavedRecordingsListHtmlActions();
  testSportEditionUiFiles();
  testExamScoreUiRightFootOnly();
  if (process.exitCode === 1) {
    console.error('部分測試失敗');
    process.exit(1);
  }
  console.log('全部測試通過');
}

run();