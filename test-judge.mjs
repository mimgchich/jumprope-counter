import {
  analyzeJumpSequence,
  synthFrame,
  JUDGE,
  parseSensitivityText,
  smoothRadiusForTimes,
  DEFAULT_SENSITIVITY,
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

function testSystematicRightPhaseRescue() {
  const frames = [];
  const dt = 1 / 30;
  const hz = 1.25;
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
  const highLiftSens = { liftThresholdPct: 0.08 };
  const frames = [];
  const dt = 1 / 30;
  const hz = 1.25;
  let phase = 0;
  for (let t = 0; t <= 6; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    let wristAmp = 0.04;
    const wristPhase = phase * 2;
    if (t >= 2.2 && t < 2.65 && Math.sin(phase) > 0.3) {
      wristAmp = 0.003;
    }
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  const r = analyzeJumpSequence(frames, {
    windowEndSec: 6,
    sensitivity: highLiftSens,
  });
  const rescued = r.events.filter(
    (e) =>
      e.foot === 'right' &&
      e.judgment === JUDGE.SUCCESS &&
      e.note === '交替節奏吻合' &&
      e.time >= 2.4 &&
      e.time <= 2.8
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
    next?.foot === u.foot || next.time - u.time > 0.42,
    '測試應為後鄰同腳或間隔過長'
  );
  assert(
    prev?.judgment === JUDGE.SUCCESS && prev.foot === 'left',
    '前鄰仍為左腳成功以對照'
  );
  console.log('OK 未夾住 unknown 不救援');
}

function testIsolatedStuckNoRescue() {
  const frames = [];
  const dt = 1 / 30;
  const hz = 1.25;
  let phase = 0;
  for (let t = 0; t <= 8; t += dt) {
    phase += Math.PI * 2 * hz * dt;
    const rightLift = Math.max(0, Math.sin(phase)) * 0.08;
    let wristAmp = 0.04;
    const wristPhase = phase * 2;
    if (t >= 2 && t < 2.95 && Math.sin(phase) > 0.65) {
      wristAmp = 0.004;
    }
    const leftLift = Math.max(0, Math.sin(phase + Math.PI)) * 0.08;
    frames.push(synthFrame(t, { leftLift, rightLift, wristPhase, wristAmp }));
  }
  const r = analyzeJumpSequence(frames, { windowEndSec: 8 });
  const rescued = r.events.filter((e) => e.note === '交替節奏吻合');
  const rightStuck = r.events.filter(
    (e) => e.foot === 'right' && e.judgment === JUDGE.STUCK
  );
  assert(rescued.length === 0, `孤立卡繩不應救援，得救援 ${rescued.length} 筆`);
  assert(rightStuck.length >= 1, '應保留至少一筆孤立右腳卡繩');
  console.log('OK 孤立卡繩不救援');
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
  testLeftStuckRightCounts();
  testRightStuckNotCounted();
  testRestartPrepNotCounted();
  testSteppingGray();
  testSystematicRightPhaseRescue();
  testIsolatedUnknownRescue();
  testIsolatedUnknownNoRescue();
  testIsolatedStuckNoRescue();
  testExamTimeWindowExcludesOutside();
  testFirstJumpCounts();
  if (process.exitCode === 1) {
    console.error('部分測試失敗');
    process.exit(1);
  }
  console.log('全部測試通過');
}

run();