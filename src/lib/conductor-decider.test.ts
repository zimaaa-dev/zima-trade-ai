import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConductorDecisionPrompt,
  parseConductorVerdict,
  verdictAllowsTrade,
  createConductorVerdictCache,
  getCachedConductorVerdict,
  rememberConductorVerdict,
  confidenceRiskMultiplier,
  confidenceAllowsRealEntry,
  CONDUCTOR_REAL_ENTRY_MIN_CONFIDENCE,
  updatePaperEntry,
  summarizeConductorJournal,
  paperPnlPct,
  CONDUCTOR_PAPER_TTL_MS,
  type ConductorJournalEntry,
  CONDUCTOR_MIN_CONFIDENCE,
  CONDUCTOR_REJECT_COOLDOWN_MS,
  CONDUCTOR_NO_VERDICT_COOLDOWN_MS,
} from './conductor-decider.ts';

const expected = { symbol: 'BTCUSDT', side: 'LONG' as const };

test('parse: clean APPROVE JSON', () => {
  const v = parseConductorVerdict(
    '{"decision":"APPROVE","symbol":"BTCUSDT","side":"LONG","confidence":0.81,"reasonRu":"Сильный тренд","riskNoteRu":"Фандинг"}',
    expected
  );
  assert.ok(v);
  assert.equal(v.decision, 'APPROVE');
  assert.equal(v.confidence, 0.81);
  assert.ok(verdictAllowsTrade(v, expected));
});

test('parse: JSON wrapped in prose and markdown fence', () => {
  const v = parseConductorVerdict(
    'Вот вердикт:\n```json\n{"decision":"REJECT","symbol":"BTCUSDT","side":"LONG","confidence":0.3,"reasonRu":"Слабый сентимент"}\n```\nКонец.',
    expected
  );
  assert.ok(v);
  assert.equal(v.decision, 'REJECT');
  assert.equal(verdictAllowsTrade(v, expected), false);
});

test('parse: verdict for another symbol or side is discarded', () => {
  assert.equal(parseConductorVerdict('{"decision":"APPROVE","symbol":"ETHUSDT","side":"LONG","confidence":0.9}', expected), null);
  assert.equal(parseConductorVerdict('{"decision":"APPROVE","symbol":"BTCUSDT","side":"SHORT","confidence":0.9}', expected), null);
});

test('parse: garbage / empty / sideways decision -> null (fail-safe)', () => {
  assert.equal(parseConductorVerdict('', expected), null);
  assert.equal(parseConductorVerdict('не JSON вообще', expected), null);
  assert.equal(parseConductorVerdict('{"decision":"MAYBE","symbol":"BTCUSDT","side":"LONG","confidence":0.9}', expected), null);
  assert.equal(parseConductorVerdict('{"symbol":"BTCUSDT"}', expected), null);
});

test('parse: confidence clamped, missing confidence -> 0', () => {
  const v1 = parseConductorVerdict('{"decision":"APPROVE","symbol":"BTCUSDT","side":"LONG","confidence":2.5}', expected);
  assert.ok(v1);
  assert.equal(v1.confidence, 1);
  const v2 = parseConductorVerdict('{"decision":"APPROVE","symbol":"BTCUSDT","side":"LONG"}', expected);
  assert.ok(v2);
  assert.equal(v2.confidence, 0);
  assert.equal(verdictAllowsTrade(v2, expected), false);
});

test('gate: APPROVE below min confidence does not allow trade', () => {
  const v = parseConductorVerdict(
    `{"decision":"APPROVE","symbol":"BTCUSDT","side":"LONG","confidence":${CONDUCTOR_MIN_CONFIDENCE - 0.01}}`,
    expected
  );
  assert.ok(v);
  assert.equal(verdictAllowsTrade(v, expected), false);
  assert.equal(verdictAllowsTrade(null, expected), false);
});

test('prompt: contains candidate, market and strongest news', () => {
  const prompt = buildConductorDecisionPrompt({
    candidate: {
      symbol: 'BTCUSDT',
      side: 'LONG',
      botId: 'b1',
      botName: 'Trend',
      engineType: 'TREND',
      compositeScore: 0.42,
      confidenceThreshold: 0.21,
      slDistancePct: 1.2,
      features: { obi: 0.3, rsi14: 61, emaTrendBps: 25, vwapDeviationPct: 0.4, spreadBps: 2, atrPct: 0.8, sentimentSignal: 0.2 },
    },
    market: {
      regime: 'STRONG_BULL',
      marketBreadthPct: 68,
      openPositionsCount: 1,
      strongestNews: [
        { symbol: 'BTCUSDT', sentiment: 'BULLISH', sentimentScore: 0.8, strength: 0.9, headline: 'ETF inflows surge', sourceHandle: '@whale_alert_io', ageMinutes: 12 },
      ],
    },
  });
  assert.match(prompt, /BTCUSDT LONG/);
  assert.match(prompt, /ETF inflows surge/);
  assert.match(prompt, /ТОЛЬКО одним JSON/);
  assert.match(prompt, /APPROVE|REJECT/);
});

const rejectVerdict = { decision: 'REJECT' as const, symbol: 'ZECUSDT', side: 'SHORT' as const, confidence: 0.3, reasonRu: 'боковик' };
const approveVerdict = { decision: 'APPROVE' as const, symbol: 'ZECUSDT', side: 'SHORT' as const, confidence: 0.9, reasonRu: 'ок' };

test('cache: REJECT is served from cache within cooldown, flagged fromCache', () => {
  const cache = createConductorVerdictCache();
  const t0 = 1_000_000;
  assert.equal(getCachedConductorVerdict(cache, 'ZECUSDT', 'SHORT', t0), undefined);
  rememberConductorVerdict(cache, 'ZECUSDT', 'SHORT', rejectVerdict, t0);
  const hit = getCachedConductorVerdict(cache, 'zecusdt', 'SHORT', t0 + 60_000);
  assert.equal(hit?.decision, 'REJECT');
  assert.equal(hit?.fromCache, true);
  assert.equal(verdictAllowsTrade(hit ?? null, { symbol: 'ZECUSDT', side: 'SHORT' }), false);
  // other side is a different key
  assert.equal(getCachedConductorVerdict(cache, 'ZECUSDT', 'LONG', t0 + 60_000), undefined);
});

test('cache: REJECT expires after cooldown', () => {
  const cache = createConductorVerdictCache();
  const t0 = 2_000_000;
  rememberConductorVerdict(cache, 'ZECUSDT', 'SHORT', rejectVerdict, t0);
  assert.equal(getCachedConductorVerdict(cache, 'ZECUSDT', 'SHORT', t0 + CONDUCTOR_REJECT_COOLDOWN_MS - 1)?.decision, 'REJECT');
  assert.equal(getCachedConductorVerdict(cache, 'ZECUSDT', 'SHORT', t0 + CONDUCTOR_REJECT_COOLDOWN_MS), undefined);
});

test('cache: APPROVE is never cached', () => {
  const cache = createConductorVerdictCache();
  rememberConductorVerdict(cache, 'ZECUSDT', 'SHORT', approveVerdict, 3_000_000);
  assert.equal(getCachedConductorVerdict(cache, 'ZECUSDT', 'SHORT', 3_000_001), undefined);
});

test('cache: no-verdict is cached briefly as null', () => {
  const cache = createConductorVerdictCache();
  const t0 = 4_000_000;
  rememberConductorVerdict(cache, 'ETHUSDT', 'LONG', null, t0);
  assert.equal(getCachedConductorVerdict(cache, 'ETHUSDT', 'LONG', t0 + 5_000), null);
  assert.equal(getCachedConductorVerdict(cache, 'ETHUSDT', 'LONG', t0 + CONDUCTOR_NO_VERDICT_COOLDOWN_MS), undefined);
});

test('sizing: confidence tiers', () => {
  assert.equal(confidenceRiskMultiplier(0.95), 1);
  assert.equal(confidenceRiskMultiplier(0.8), 1);
  assert.equal(confidenceRiskMultiplier(0.79), 0.75);
  assert.equal(confidenceRiskMultiplier(0.65), 0.75);
  assert.equal(confidenceRiskMultiplier(0.64), 0.5);
  assert.equal(confidenceRiskMultiplier(0), 0.5);
  assert.equal(confidenceRiskMultiplier(NaN), 0.5);
});

test('real-entry gate: confidence >= 0.75 only', () => {
  assert.equal(CONDUCTOR_REAL_ENTRY_MIN_CONFIDENCE, 0.75);
  assert.equal(confidenceAllowsRealEntry(0.95), true);
  assert.equal(confidenceAllowsRealEntry(0.75), true);
  assert.equal(confidenceAllowsRealEntry(0.749), false);
  assert.equal(confidenceAllowsRealEntry(0.6), false);
  assert.equal(confidenceAllowsRealEntry(NaN), false);
});

const mkEntry = (over: Partial<ConductorJournalEntry>): ConductorJournalEntry => ({
  id: 'j1', ts: 1_000_000, symbol: 'BTCUSDT', side: 'LONG', decision: 'REJECT',
  confidence: 0.3, reasonRu: 'x', compositeScore: 0.4, entryPrice: 100,
  slDistancePct: 1, tpDistancePct: 2, outcome: 'OPEN', bestPnlPct: 0, worstPnlPct: 0, ...over,
});

test('paper: LONG resolves TP/SL by pct distances, SHORT inverted', () => {
  const e = mkEntry({});
  assert.equal(updatePaperEntry(e, 101, 1_001_000), false);
  assert.equal(e.bestPnlPct, 1);
  assert.equal(updatePaperEntry(e, 102.5, 1_002_000), true);
  assert.equal(e.outcome, 'TP');
  const s = mkEntry({ side: 'SHORT' });
  assert.equal(paperPnlPct('SHORT', 100, 99), 1);
  assert.equal(updatePaperEntry(s, 101.5, 1_001_000), true);
  assert.equal(s.outcome, 'SL');
  assert.equal(s.worstPnlPct, -1.5);
});

test('paper: EXPIRED after TTL, resolved entries untouched', () => {
  const e = mkEntry({});
  assert.equal(updatePaperEntry(e, 100.5, 1_000_000 + CONDUCTOR_PAPER_TTL_MS), true);
  assert.equal(e.outcome, 'EXPIRED');
  assert.equal(updatePaperEntry(e, 200, 1_000_000 + CONDUCTOR_PAPER_TTL_MS + 1000), false);
  assert.equal(e.outcome, 'EXPIRED');
});

test('journal summary: approve vs reject paper stats', () => {
  const a = mkEntry({ id: 'a', decision: 'APPROVE', outcome: 'TP', pnlPct: 2 });
  const r1 = mkEntry({ id: 'r1', outcome: 'TP', pnlPct: 2.5 });
  const r2 = mkEntry({ id: 'r2', outcome: 'SL', pnlPct: -1 });
  const open = mkEntry({ id: 'o' });
  const s = summarizeConductorJournal([a, r1, r2, open]);
  assert.equal(s.total, 4);
  assert.equal(s.approves, 1);
  assert.equal(s.rejects, 3); // r1, r2 resolved + open (default REJECT)
  assert.equal(s.open, 1);
  assert.equal(s.approveWinRatePct, 100);
  assert.equal(s.rejectWouldWinRatePct, 50);
  assert.equal(s.rejectAvgPnlPct, 0.75);
});

test('prompt: policy advisories included when present', () => {
  const prompt = buildConductorDecisionPrompt({
    candidate: {
      symbol: 'ETHUSDT', side: 'LONG', botId: 'b1', botName: 'B', engineType: 'TREND',
      compositeScore: 0.5, confidenceThreshold: 0.3, slDistancePct: 1,
      features: { obi: 0.1, rsi14: 55, emaTrendBps: 10, vwapDeviationPct: 0.1, spreadBps: 1, atrPct: 0.5, sentimentSignal: 0 },
    },
    market: { openPositionsCount: 0, policyAdvisories: ['Защита от ножей: LONG запрещён при слабом BTC'] },
  });
  assert.match(prompt, /ПРЕДУПРЕЖДЕНИЯ/);
  assert.match(prompt, /Защита от ножей/);
});

test('prompt: order flow advisories included when present', () => {
  const prompt = buildConductorDecisionPrompt({
    candidate: {
      symbol: 'BTCUSDT', side: 'SHORT', botId: 'b1', botName: 'B', engineType: 'TREND',
      compositeScore: 0.5, confidenceThreshold: 0.3, slDistancePct: 1,
      features: { obi: 0.1, rsi14: 55, emaTrendBps: 10, vwapDeviationPct: 0.1, spreadBps: 1, atrPct: 0.5, sentimentSignal: 0 },
    },
    market: { openPositionsCount: 0, orderFlowAdvisories: ['Ликвидации за 15 мин: лонгов $180k, шортов $30k', 'Smartmoney OKX: лонг 40 / шорт 12 трейдеров'] },
  });
  assert.match(prompt, /ПОТОК И КОНСЕНСУС/);
  assert.match(prompt, /Ликвидации за 15 мин/);
  assert.match(prompt, /Smartmoney OKX/);
});
