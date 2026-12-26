import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONFIDENCE_CALIBRATION_MIN_SAMPLE,
  calibratedWinProbability,
  extractCalibrationSamples,
  fitConfidenceCalibration,
  type CalibrationSample,
} from './confidence-calibration';
import type { AiTradeKnowledgeCase } from './ai-trade-knowledge';

test('calibration: samples are extracted only from closed cases with usable confidence', () => {
  const cases = [
    { confidence: 0.8, outcome: 'WIN' },
    { confidence: 0.6, outcome: 'LOSS' },
    { confidence: 0.5, outcome: 'OPEN' },
    { confidence: 1.5, outcome: 'WIN' },
    { confidence: 0, outcome: 'LOSS' },
    { confidence: undefined, outcome: 'WIN' },
  ] as unknown as AiTradeKnowledgeCase[];
  assert.deepEqual(extractCalibrationSamples(cases), [
    { confidence: 0.8, win: true },
    { confidence: 0.6, win: false },
  ]);
});

test('calibration: too few trades -> no model, raw confidence is used unchanged', () => {
  const few: CalibrationSample[] = Array.from({ length: CONFIDENCE_CALIBRATION_MIN_SAMPLE - 1 }, (_, i) => ({
    confidence: i % 2 ? 0.7 : 0.9,
    win: i % 3 === 0,
  }));
  assert.equal(fitConfidenceCalibration(few), null);
  assert.equal(calibratedWinProbability(0.72, null), 0.72);
  assert.equal(calibratedWinProbability(NaN, null), 0.5);
});

test('calibration: overconfident model is corrected and improves on raw confidence', () => {
  // The LLM says 0.9 but only 60% win; at 0.6 only 20% win.
  const samples: CalibrationSample[] = [];
  for (let i = 0; i < 30; i++) samples.push({ confidence: 0.9, win: i < 18 });
  for (let i = 0; i < 30; i++) samples.push({ confidence: 0.6, win: i < 6 });
  const model = fitConfidenceCalibration(samples);
  assert.ok(model, 'model expected');
  assert.equal(model!.sample, 60);
  assert.ok(model!.logLossAfter <= model!.logLossBefore);

  const pRaw = calibratedWinProbability(0.9, null);
  const pHigh = calibratedWinProbability(0.9, model);
  const pLow = calibratedWinProbability(0.6, model);
  assert.ok(pHigh < pRaw, 'confidence 0.9 must be scaled down');
  assert.ok(pLow < 0.5 && pHigh > pLow, 'ordering preserved, low band below a coin flip');
  assert.ok(pHigh > 0.4 && pHigh < 0.8);
});
