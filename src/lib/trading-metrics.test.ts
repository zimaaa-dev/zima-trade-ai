import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendLedgerDecision, appendLedgerTrade } from './trade-ledger';
import { buildTradingMetrics, summarizeTrades } from './trading-metrics';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zima-metrics-'));
}

test('metrics: empty ledger yields zeroed metrics and no calibration', () => {
  const m = buildTradingMetrics({ ledgerDir: tmpDir(), cases: [], insights: [], nowMs: 123 });
  assert.equal(m.generatedAt, 123);
  assert.equal(m.ledger.decisions.total, 0);
  assert.equal(m.ledger.trades.count, 0);
  assert.equal(m.ledger.trades.winRateLowPct, 0);
  assert.equal(m.ledger.trades.winRateHighPct, 100);
  assert.equal(m.calibration, null);
  assert.equal(m.knowledge.cases, 0);
});

test('metrics: decisions grouped by confidence band and counted across bands', () => {
  const dir = tmpDir();
  const ts = Date.UTC(2026, 11, 25, 10, 0);
  appendLedgerDecision({ id: 'd1', ts, symbol: 'BTCUSDT', side: 'LONG', decision: 'APPROVE', confidence: 0.82, accepted: true }, dir);
  appendLedgerDecision({ id: 'd2', ts: ts + 1, symbol: 'ETHUSDT', side: 'LONG', decision: 'APPROVE', confidence: 0.7, accepted: false }, dir);
  appendLedgerDecision({ id: 'd3', ts: ts + 2, symbol: 'SOLUSDT', side: 'SHORT', decision: 'REJECT', confidence: 0.5 }, dir);
  const m = buildTradingMetrics({ ledgerDir: dir, cases: [], insights: [] });
  assert.deepEqual(m.ledger.decisions, { total: 3, approve: 2, reject: 1, accepted: 1 });
  assert.deepEqual(m.ledger.decisionsByConfidence['0.75+'], { decisions: 1, approve: 1, accepted: 1 });
  assert.deepEqual(m.ledger.decisionsByConfidence['0.65–0.75'], { decisions: 1, approve: 1, accepted: 0 });
  assert.deepEqual(m.ledger.decisionsByConfidence['<0.55'], { decisions: 1, approve: 0, accepted: 0 });
});

test('metrics: trade summary, profit factor, per-bot and per-exit breakdown', () => {
  const dir = tmpDir();
  const ts = Date.UTC(2026, 11, 25, 10, 0);
  appendLedgerTrade({ id: 't1', closedAt: ts, symbol: 'BTCUSDT', side: 'LONG', exitReason: 'TP_HIT', netPnlUsdt: 10, grossPnlUsdt: 11, feeUsdt: 1, fundingUsdt: 0, botId: 'bot-a' }, dir);
  appendLedgerTrade({ id: 't2', closedAt: ts + 1, symbol: 'ETHUSDT', side: 'LONG', exitReason: 'SL_HIT', netPnlUsdt: -5, grossPnlUsdt: -4, feeUsdt: 1, fundingUsdt: 0, botId: 'bot-a' }, dir);
  const m = buildTradingMetrics({ ledgerDir: dir, cases: [], insights: [] });
  const t = m.ledger.trades;
  assert.equal(t.count, 2);
  assert.equal(t.wins, 1);
  assert.equal(t.losses, 1);
  assert.equal(t.winRatePct, 50);
  assert.equal(t.netPnlUsdt, 5);
  assert.equal(t.grossPnlUsdt, 7);
  assert.equal(t.feesUsdt, 2);
  assert.equal(t.avgWinUsdt, 10);
  assert.equal(t.avgLossUsdt, -5);
  assert.equal(t.profitFactor, 2);
  assert.equal(t.expectancyUsdt, 2.5);
  assert.ok(t.winRateLowPct < 50 && t.winRateHighPct > 50);
  assert.deepEqual(m.ledger.byBot['bot-a'], { trades: 2, wins: 1, winRatePct: 50, netPnlUsdt: 5 });
  assert.deepEqual(m.ledger.byExitReason['TP_HIT'], { count: 1, netPnlUsdt: 10 });
  assert.deepEqual(m.ledger.byExitReason['SL_HIT'], { count: 1, netPnlUsdt: -5 });
  // No losses -> profit factor is not defined rather than Infinity.
  assert.equal(summarizeTrades([{ id: 'x', closedAt: 1, symbol: 'A', side: 'LONG', netPnlUsdt: 3 }]).profitFactor, null);
});

test('metrics: knowledge counts and calibration appear once enough cases exist', () => {
  const cases = Array.from({ length: 60 }, (_, i) =>
    ({ confidence: i % 2 ? 0.9 : 0.7, outcome: i % 5 ? 'WIN' : 'LOSS' }) as any
  );
  const m = buildTradingMetrics({ ledgerDir: tmpDir(), cases, insights: [] });
  assert.equal(m.knowledge.cases, 60);
  assert.equal(m.knowledge.wins, 48);
  assert.equal(m.knowledge.losses, 12);
  assert.ok(m.calibration);
  assert.equal(m.calibration!.sample, 60);
});
