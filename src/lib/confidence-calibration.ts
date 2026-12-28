// Platt scaling of the conductor's confidence against realised trade outcomes.
// The LLM reports confidence on its own scale; this maps it to an observed win
// probability P(win | confidence) = sigmoid(a * confidence + b), fitted by
// gradient descent on the closed trades (knowledge cases). With too few trades
// the model is null and the raw confidence is used unchanged.
import type { AiTradeKnowledgeCase } from './ai-trade-knowledge.ts';

export interface CalibrationSample {
  confidence: number;
  win: boolean;
}

export interface ConfidenceCalibration {
  a: number;
  b: number;
  sample: number;
  /** Mean log loss with the raw confidence as probability, and with the fitted model. */
  logLossBefore: number;
  logLossAfter: number;
  /** Same comparison on held-out folds (k-fold cross-validation) — the acceptance test. */
  cvLogLossBefore: number;
  cvLogLossAfter: number;
}

/**
 * Below this many closed trades a fit would just memorise noise. 30 is enough only
 * with the out-of-sample check below: the mapping is accepted when it beats the raw
 * confidence on held-out folds, not when it merely fits the data it was trained on.
 */
export const CONFIDENCE_CALIBRATION_MIN_SAMPLE = 30;
const CV_FOLDS = 5;

function sigmoid(x: number): number {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

function clampProb(p: number): number {
  return Math.min(0.999, Math.max(0.001, p));
}

function logLossSum(samples: CalibrationSample[], predict: (c: number) => number): number {
  let sum = 0;
  for (const s of samples) {
    const p = clampProb(predict(s.confidence));
    sum += s.win ? -Math.log(p) : -Math.log(1 - p);
  }
  return sum;
}

function logLoss(samples: CalibrationSample[], predict: (c: number) => number): number {
  return Number((logLossSum(samples, predict) / samples.length).toFixed(4));
}

function fitPlattParams(samples: CalibrationSample[]): { a: number; b: number } | null {
  if (!samples.length) return null;
  // Platt's target smoothing for small positive/negative classes.
  const positives = samples.filter((s) => s.win).length;
  const negatives = samples.length - positives;
  const hi = (positives + 1) / (positives + 2);
  const lo = 1 / (negatives + 2);
  let a = 1;
  let b = 0;
  const lr = 0.5;
  const l2 = 1e-3;
  const iters = 1500;
  for (let it = 0; it < iters; it++) {
    let ga = l2 * a;
    let gb = 0;
    for (const s of samples) {
      const target = s.win ? hi : lo;
      const err = sigmoid(a * s.confidence + b) - target;
      ga += err * s.confidence;
      gb += err;
    }
    ga /= samples.length;
    gb /= samples.length;
    a -= lr * ga;
    b -= lr * gb;
  }
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return { a, b };
}

function crossValidatedLogLoss(samples: CalibrationSample[], folds: number): { before: number; after: number } | null {
  let sumBefore = 0;
  let sumAfter = 0;
  let count = 0;
  for (let k = 0; k < folds; k++) {
    const train = samples.filter((_, i) => i % folds !== k);
    const test = samples.filter((_, i) => i % folds === k);
    if (!train.length || !test.length) continue;
    const p = fitPlattParams(train);
    if (!p) return null;
    sumBefore += logLossSum(test, (c) => c);
    sumAfter += logLossSum(test, (c) => sigmoid(p.a * c + p.b));
    count += test.length;
  }
  if (!count) return null;
  return { before: Number((sumBefore / count).toFixed(4)), after: Number((sumAfter / count).toFixed(4)) };
}

export function extractCalibrationSamples(cases: AiTradeKnowledgeCase[]): CalibrationSample[] {
  const out: CalibrationSample[] = [];
  for (const c of cases || []) {
    if (!c || typeof c.confidence !== 'number' || !Number.isFinite(c.confidence)) continue;
    if (c.confidence <= 0 || c.confidence > 1) continue;
    if (c.outcome !== 'WIN' && c.outcome !== 'LOSS') continue;
    out.push({ confidence: c.confidence, win: c.outcome === 'WIN' });
  }
  return out;
}

export function fitConfidenceCalibration(samples: CalibrationSample[]): ConfidenceCalibration | null {
  if (!Array.isArray(samples) || samples.length < CONFIDENCE_CALIBRATION_MIN_SAMPLE) return null;
  // Held-out check first: a fit that does not beat raw confidence out-of-sample is rejected
  // (this is what makes 30 samples safe; a 50-sample in-sample fit could still overfit).
  const cv = crossValidatedLogLoss(samples, CV_FOLDS);
  if (!cv || cv.after >= cv.before) return null;
  const params = fitPlattParams(samples);
  if (!params) return null;
  const model: ConfidenceCalibration = {
    a: params.a,
    b: params.b,
    sample: samples.length,
    logLossBefore: logLoss(samples, (c) => c),
    logLossAfter: logLoss(samples, (c) => sigmoid(params.a * c + params.b)),
    cvLogLossBefore: cv.before,
    cvLogLossAfter: cv.after,
  };
  // A fit that is worse than raw confidence on the very data it saw is not usable.
  if (model.logLossAfter > model.logLossBefore) return null;
  return model;
}

export function calibratedWinProbability(confidence: number, calibration: ConfidenceCalibration | null): number {
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) return 0.5;
  if (!calibration) return Math.min(1, Math.max(0, confidence));
  return Math.min(1, Math.max(0, sigmoid(calibration.a * confidence + calibration.b)));
}
