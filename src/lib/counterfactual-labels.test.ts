import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTERFACTUAL_HORIZON_MS,
  collectPendingCounterfactualDecisions,
  computeCounterfactualStats,
  evaluateCounterfactualDecision,
  fetchOkxHistoryBars,
  type CounterfactualBar,
  type CounterfactualLabel,
} from './counterfactual-labels';

const BAR = 5 * 60_000;

function bar(ts: number, high: number, low: number, close = (high + low) / 2): CounterfactualBar {
  return { ts, open: close, high, low, close };
}

test('counterfactual: LONG reaches TP first', () => {
  const t0 = 1_000_000;
  const bars = [bar(t0 - BAR, 101, 99, 100), bar(t0, 100.2, 99.8, 100), bar(t0 + BAR, 101.2, 99.9, 101)];
  const res = evaluateCounterfactualDecision({ id: 'a', ts: t0, side: 'LONG', slDistancePct: 0.5, tpDistancePct: 1 }, bars);
  assert.ok(res);
  assert.equal(res!.outcome, 'TP_FIRST');
  assert.equal(res!.entryPrice, 100);
  assert.equal(res!.barsObserved, 1);
});

test('counterfactual: LONG reaches SL first; same-bar TP+SL is counted as SL (conservative)', () => {
  const t0 = 1_000_000;
  const slFirst = [bar(t0, 100.1, 99.9, 100), bar(t0 + BAR, 100.2, 99.4, 99.5)];
  assert.equal(evaluateCounterfactualDecision({ id: 'a', ts: t0, side: 'LONG', slDistancePct: 0.5, tpDistancePct: 1 }, slFirst)!.outcome, 'SL_FIRST');

  const both = [bar(t0, 100.1, 99.9, 100), bar(t0 + BAR, 101.5, 99.4, 100)];
  assert.equal(evaluateCounterfactualDecision({ id: 'a', ts: t0, side: 'LONG', slDistancePct: 0.5, tpDistancePct: 1 }, both)!.outcome, 'SL_FIRST');
});

test('counterfactual: SHORT mirrors the barriers', () => {
  const t0 = 1_000_000;
  const entry = bar(t0, 100.1, 99.9, 100);
  const tp = [entry, bar(t0 + BAR, 100.1, 98.9, 99)];
  const sl = [entry, bar(t0 + BAR, 100.7, 99.9, 100.4)];
  assert.equal(evaluateCounterfactualDecision({ id: 'a', ts: t0, side: 'SHORT', slDistancePct: 0.5, tpDistancePct: 1 }, tp)!.outcome, 'TP_FIRST');
  assert.equal(evaluateCounterfactualDecision({ id: 'a', ts: t0, side: 'SHORT', slDistancePct: 0.5, tpDistancePct: 1 }, sl)!.outcome, 'SL_FIRST');
});

test('counterfactual: no hit, horizon cut-off, missing entry candle and bad levels', () => {
  const t0 = 1_000_000;
  const calm = [bar(t0, 100.1, 99.9, 100), bar(t0 + BAR, 100.2, 99.8, 100), bar(t0 + 2 * BAR, 100.2, 99.8, 100)];
  assert.equal(evaluateCounterfactualDecision({ id: 'a', ts: t0, side: 'LONG', slDistancePct: 0.5, tpDistancePct: 1 }, calm)!.outcome, 'NO_HIT');

  // A TP touch after the 24 h horizon must not count.
  const late = [bar(t0, 100.1, 99.9, 100), bar(t0 + COUNTERFACTUAL_HORIZON_MS + 2 * BAR, 102, 101, 102)];
  const lateRes = evaluateCounterfactualDecision({ id: 'a', ts: t0, side: 'LONG', slDistancePct: 0.5, tpDistancePct: 1 }, late)!;
  assert.equal(lateRes.outcome, 'NO_HIT');
  assert.equal(lateRes.barsObserved, 0);

  // No candle at or before the decision -> cannot take an entry price.
  assert.equal(evaluateCounterfactualDecision({ id: 'a', ts: t0 - 10 * BAR, side: 'LONG', slDistancePct: 0.5, tpDistancePct: 1 }, calm), null);
  // Zero/negative/missing barriers are skipped.
  assert.equal(evaluateCounterfactualDecision({ id: 'a', ts: t0, side: 'LONG', slDistancePct: 0, tpDistancePct: 1 }, calm), null);
  assert.equal(evaluateCounterfactualDecision({ id: 'a', ts: t0, side: 'LONG', slDistancePct: null, tpDistancePct: null }, calm), null);
});

test('counterfactual: history-candles paging walks back from endTs and filters by range', async () => {
  const startTs = 750 * BAR;
  const endTs = 1000 * BAR;
  const calls: string[] = [];
  const bars = await fetchOkxHistoryBars(
    'BTC-USDT-SWAP',
    startTs,
    endTs,
    async (q) => {
      calls.push(q);
      const after = Number(/after=(\d+)/.exec(q)![1]);
      const rows: string[][] = [];
      for (let i = 1; i <= 100; i++) {
        const ts = after - i * BAR;
        rows.push([String(ts), '100', '101', '99', '100', '1', '1', '1', '1']);
      }
      return { ok: true, data: { data: rows } };
    },
    0
  );
  assert.equal(calls.length, 3);
  assert.ok(calls[0].includes('instId=BTC-USDT-SWAP') && calls[0].includes('bar=5m'));
  assert.equal(bars.length, 250);
  assert.equal(bars[0].ts, 750 * BAR);
  assert.equal(bars[bars.length - 1].ts, 999 * BAR);
  for (let i = 1; i < bars.length; i++) assert.ok(bars[i].ts > bars[i - 1].ts, 'bars must be ascending');
});

test('counterfactual: empty/failed page returns no bars', async () => {
  const bars = await fetchOkxHistoryBars('BTC-USDT-SWAP', 0, 1000 * BAR, async () => ({ ok: false, data: null }), 0);
  assert.deepEqual(bars, []);
});

test('counterfactual: pending collector takes only mature, valid, unlabelled REJECT decisions', () => {
  const now = 1_000_000_000;
  const mature = now - COUNTERFACTUAL_HORIZON_MS - 10 * 60_000;
  const entries = [
    { kind: 'decision', id: 'ok1', ts: mature, symbol: 'BTCUSDT', side: 'LONG', decision: 'REJECT', confidence: 0.4, slDistancePct: 0.5, tpDistancePct: 1 },
    { kind: 'decision', id: 'approve', ts: mature, symbol: 'BTCUSDT', side: 'LONG', decision: 'APPROVE', confidence: 0.8, slDistancePct: 0.5, tpDistancePct: 1 },
    { kind: 'decision', id: 'young', ts: now - 60_000, symbol: 'BTCUSDT', side: 'LONG', decision: 'REJECT', confidence: 0.4, slDistancePct: 0.5, tpDistancePct: 1 },
    { kind: 'decision', id: 'noLevels', ts: mature, symbol: 'BTCUSDT', side: 'LONG', decision: 'REJECT', confidence: 0.4, slDistancePct: null, tpDistancePct: 1 },
    { kind: 'decision', id: 'labelled', ts: mature, symbol: 'BTCUSDT', side: 'LONG', decision: 'REJECT', confidence: 0.4, slDistancePct: 0.5, tpDistancePct: 1 },
    { kind: 'decision', id: 'ancient', ts: now - 60 * 24 * 3600_000, symbol: 'BTCUSDT', side: 'LONG', decision: 'REJECT', confidence: 0.4, slDistancePct: 0.5, tpDistancePct: 1 },
    { kind: 'trade_closed', id: 't1', closedAt: mature },
  ];
  const { pending } = collectPendingCounterfactualDecisions(entries, { labelled: { id: 'labelled' } as CounterfactualLabel }, now);
  assert.deepEqual(pending.map((p) => p.id), ['ok1']);
  assert.equal(pending[0].confidence, 0.4);
});

test('counterfactual: stats count outcomes and bucket rejected decisions by confidence', () => {
  const labels: CounterfactualLabel[] = [
    { id: '1', ts: 1, symbol: 'A', side: 'LONG', confidence: 0.72, slDistancePct: 0.5, tpDistancePct: 1, entryPrice: 1, outcome: 'TP_FIRST', barsObserved: 3, evaluatedAt: 1 },
    { id: '2', ts: 1, symbol: 'A', side: 'LONG', confidence: 0.45, slDistancePct: 0.5, tpDistancePct: 1, entryPrice: 1, outcome: 'SL_FIRST', barsObserved: 3, evaluatedAt: 1 },
    { id: '3', ts: 1, symbol: 'A', side: 'SHORT', confidence: 0.55, slDistancePct: 0.5, tpDistancePct: 1, entryPrice: 1, outcome: 'TP_FIRST', barsObserved: 3, evaluatedAt: 1 },
    { id: '4', ts: 1, symbol: 'A', side: 'SHORT', confidence: null, slDistancePct: 0.5, tpDistancePct: 1, entryPrice: 1, outcome: 'NO_HIT', barsObserved: 288, evaluatedAt: 1 },
  ];
  const stats = computeCounterfactualStats(labels);
  assert.equal(stats.evaluated, 4);
  assert.equal(stats.tpFirst, 2);
  assert.equal(stats.slFirst, 1);
  assert.equal(stats.noHit, 1);
  assert.equal(stats.missedWinRatePct, 66.7);
  const high = stats.byConfidence.find((b) => b.bucket === '>=0.65')!;
  assert.deepEqual([high.evaluated, high.tpFirst, high.slFirst], [1, 1, 0]);
  const mid = stats.byConfidence.find((b) => b.bucket === '0.50-0.65')!;
  assert.deepEqual([mid.evaluated, mid.tpFirst, mid.slFirst], [1, 1, 0]);
  const low = stats.byConfidence.find((b) => b.bucket === '<0.50')!;
  assert.deepEqual([low.evaluated, low.tpFirst, low.slFirst], [1, 0, 1]);
  assert.equal(computeCounterfactualStats([]).missedWinRatePct, null);
});
