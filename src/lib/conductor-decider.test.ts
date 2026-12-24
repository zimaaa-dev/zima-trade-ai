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
  realEntryMinConfidence,
  CONDUCTOR_REAL_ENTRY_MIN_CONFIDENCE,
  resolveEntryLeverage,
  highConfidenceLeverageMin,
  CONDUCTOR_HIGH_CONF_LEVERAGE_MIN,
  updatePaperEntry,
  createPaperVariantOutcomes,
  paperEntryStillTracking,
  summarizeConductorPolicyLab,
  conductorTrendAlignment,
  CONDUCTOR_PAPER_TP_SL_VARIANTS,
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

test('high-confidence leverage: 10x only at very high confidence, capped by instrument', () => {
  assert.equal(CONDUCTOR_HIGH_CONF_LEVERAGE_MIN, 0.75);
  assert.equal(resolveEntryLeverage({ confidence: 0.74, baseLeverage: 4, instrumentMaxLeverage: 20 }), 4);
  assert.equal(resolveEntryLeverage({ confidence: 0.75, baseLeverage: 4, instrumentMaxLeverage: 20 }), 10);
  assert.equal(resolveEntryLeverage({ confidence: 0.79, baseLeverage: 4, instrumentMaxLeverage: 20 }), 10);
  assert.equal(resolveEntryLeverage({ confidence: 0.96, baseLeverage: 5, instrumentMaxLeverage: 8 }), 8);
  assert.equal(resolveEntryLeverage({ confidence: 0.9, baseLeverage: 4, instrumentMaxLeverage: 3 }), 4);
  assert.equal(resolveEntryLeverage({ confidence: 0.9, baseLeverage: 4, instrumentMaxLeverage: 20 }), 10);
  assert.equal(resolveEntryLeverage({ confidence: null, baseLeverage: 4, instrumentMaxLeverage: 20 }), 4);
  assert.equal(resolveEntryLeverage({ confidence: NaN, baseLeverage: 4, instrumentMaxLeverage: 20 }), 4);
  const prev = process.env.ZIMA_HIGH_CONF_LEVERAGE_MIN;
  process.env.ZIMA_HIGH_CONF_LEVERAGE_MIN = '0.9';
  assert.equal(highConfidenceLeverageMin(), 0.9);
  assert.equal(resolveEntryLeverage({ confidence: 0.8, baseLeverage: 4, instrumentMaxLeverage: 20 }), 4);
  process.env.ZIMA_HIGH_CONF_LEVERAGE_MIN = 'garbage';
  assert.equal(highConfidenceLeverageMin(), 0.75);
  if (prev === undefined) delete process.env.ZIMA_HIGH_CONF_LEVERAGE_MIN;
  else process.env.ZIMA_HIGH_CONF_LEVERAGE_MIN = prev;
});

test('real-entry gate: default 0.5, explicit threshold and env override', () => {
  assert.equal(CONDUCTOR_REAL_ENTRY_MIN_CONFIDENCE, 0.5);
  assert.equal(confidenceAllowsRealEntry(0.95), true);
  assert.equal(confidenceAllowsRealEntry(0.5), true);
  assert.equal(confidenceAllowsRealEntry(0.499), false);
  assert.equal(confidenceAllowsRealEntry(0.6, 0.75), false);
  assert.equal(confidenceAllowsRealEntry(0.75, 0.75), true);
  assert.equal(confidenceAllowsRealEntry(NaN), false);
  const prev = process.env.ZIMA_REAL_MIN_CONFIDENCE;
  process.env.ZIMA_REAL_MIN_CONFIDENCE = '0.8';
  assert.equal(realEntryMinConfidence(), 0.8);
  assert.equal(confidenceAllowsRealEntry(0.6, realEntryMinConfidence()), false);
  process.env.ZIMA_REAL_MIN_CONFIDENCE = 'garbage';
  assert.equal(realEntryMinConfidence(), 0.5);
  if (prev === undefined) delete process.env.ZIMA_REAL_MIN_CONFIDENCE;
  else process.env.ZIMA_REAL_MIN_CONFIDENCE = prev;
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

test('prompt: kronos forecast advisory shown when present and marked absent otherwise', () => {
  const base = {
    candidate: {
      symbol: 'BTCUSDT', side: 'LONG' as const, botId: 'b1', botName: 'B', engineType: 'TREND',
      compositeScore: 0.5, confidenceThreshold: 0.3, slDistancePct: 1,
      features: { obi: 0.1, rsi14: 55, emaTrendBps: 10, vwapDeviationPct: 0.1, spreadBps: 1, atrPct: 0.5, sentimentSignal: 0 },
    },
  };
  const withForecast = buildConductorDecisionPrompt({
    ...base,
    market: { openPositionsCount: 0, kronosAdvisory: 'Kronos (NeoQuasar/Kronos-base, 8 баров, 3 путей): ожидаемое движение +0.42%, вверх 67% путей, направление: вверх.' },
  });
  assert.match(withForecast, /ПРОГНОЗ KRONOS/);
  assert.match(withForecast, /\+0\.42%/);
  assert.match(withForecast, /NeoQuasar\/Kronos-base/);
  const withoutForecast = buildConductorDecisionPrompt({ ...base, market: { openPositionsCount: 0 } });
  assert.match(withoutForecast, /прогноза Kronos по кандидату нет/);
  assert.doesNotMatch(withoutForecast, /ПРОГНОЗ KRONOS/);
});

test('paper variants: longer TP stays open after base TP, short TP resolves first', () => {
  const e = mkEntry({ variantOutcomes: createPaperVariantOutcomes(), tpDistancePct: 1.5 });
  assert.deepEqual(Object.keys(e.variantOutcomes!).sort(), CONDUCTOR_PAPER_TP_SL_VARIANTS.map(String).sort());
  assert.equal(paperEntryStillTracking(e), true);
  // +1.1%: 1.0R variant hits TP (TP=1.0*SL=1.0), base (1.5) and longer ones stay open
  assert.equal(updatePaperEntry(e, 101.1, 1_001_000), true);
  assert.equal(e.variantOutcomes!['1'], 'TP');
  assert.equal(e.variantOutcomes!['1.5'], 'OPEN');
  assert.equal(e.outcome, 'OPEN');
  assert.equal(paperEntryStillTracking(e), true);
  // base resolves (TP at +1.5%) while 2.0/2.5R variants keep tracking
  assert.equal(updatePaperEntry(e, 101.6, 1_002_000), true);
  assert.equal(e.outcome, 'TP');
  assert.equal(e.variantOutcomes!['2.5'], 'OPEN');
  assert.equal(paperEntryStillTracking(e), true);
  // crash to -1%: all remaining variants become SL
  assert.equal(updatePaperEntry(e, 99, 1_003_000), true);
  assert.equal(e.variantOutcomes!['2.5'], 'SL');
  assert.equal(paperEntryStillTracking(e), false);
  // nothing left to change
  assert.equal(updatePaperEntry(e, 100, 1_004_000), false);
});

test('paper variants: EXPIRED on TTL even for long TP', () => {
  const e = mkEntry({ slDistancePct: 2, tpDistancePct: 3, variantOutcomes: createPaperVariantOutcomes() });
  assert.equal(updatePaperEntry(e, 100.1, 1_000_000 + CONDUCTOR_PAPER_TTL_MS), true);
  assert.equal(e.outcome, 'EXPIRED');
  for (const r of CONDUCTOR_PAPER_TP_SL_VARIANTS) assert.equal(e.variantOutcomes![String(r)], 'EXPIRED');
  assert.equal(paperEntryStillTracking(e), false);
});

test('policy lab: threshold x ratio grid and trend slicing', () => {
  const mk = (id: string, confidence: number, ratioOutcomes: Record<string, string>, over: Partial<ConductorJournalEntry> = {}) =>
    mkEntry({
      id,
      decision: 'APPROVE',
      confidence,
      slDistancePct: 1,
      variantOutcomes: ratioOutcomes as any,
      ...over,
    });
  const entries = [
    // conf 0.8: 1.0R and 1.5R hit TP, 2.5R stopped out
    mk('a', 0.8, { '1': 'TP', '1.5': 'TP', '2': 'OPEN', '2.5': 'SL' }, { side: 'LONG', marketRegime: 'BULL_EXPANSION' }),
    // conf 0.55: all variants SL, counter-trend LONG in a flush
    mk('b', 0.55, { '1': 'SL', '1.5': 'SL', '2': 'SL', '2.5': 'SL' }, { side: 'LONG', marketRegime: 'MARKET_FLUSH_SHORT' }),
    // conf 0.3 rejected verdict: ignored by the lab
    mk('c', 0.3, { '1': 'TP', '1.5': 'TP', '2': 'TP', '2.5': 'TP' }, { side: 'SHORT' }),
    // entry without variants data (old journal record): skipped
    mkEntry({ id: 'd', decision: 'APPROVE', confidence: 0.9, variantOutcomes: undefined }),
  ];
  const lab = summarizeConductorPolicyLab(entries);
  assert.equal(lab.entriesWithVariants, 3);
  const row = (t: number, r: number) => lab.rows.find((x) => x.threshold === t && x.tpSlRatio === r)!;
  // threshold 0.5: entries a + b; ratio 1.5 -> 1 TP / 1 SL, expectancy = (1*1.5 - 1)/2
  assert.equal(row(0.5, 1.5).trades, 2);
  assert.equal(row(0.5, 1.5).tp, 1);
  assert.equal(row(0.5, 1.5).sl, 1);
  assert.equal(row(0.5, 1.5).winRatePct, 50);
  assert.equal(row(0.5, 1.5).expectancyPct, 0.25);
  // ratio 2.0 for a is still OPEN -> only b counted
  assert.equal(row(0.5, 2).trades, 1);
  assert.equal(row(0.5, 2).tp, 0);
  // threshold 0.75: only a; ratio 1.5 is a TP
  assert.equal(row(0.75, 1.5).tp, 1);
  assert.equal(row(0.75, 1.5).winRatePct, 100);
  // threshold 0.6 drops b
  assert.equal(row(0.6, 2.5).trades, 1);
  assert.equal(row(0.6, 2.5).sl, 1);
  // trend rows at the lowest threshold: a aligned, b counter
  const aligned = lab.trendRows.find((x) => x.mode === 'aligned' && x.tpSlRatio === 1.5)!;
  const counter = lab.trendRows.find((x) => x.mode === 'counter' && x.tpSlRatio === 1.5)!;
  assert.equal(aligned.tp, 1);
  assert.equal(aligned.sl, 0);
  assert.equal(counter.tp, 0);
  assert.equal(counter.sl, 1);
  assert.equal(conductorTrendAlignment('SHORT', 'MARKET_FLUSH_SHORT'), 'aligned');
  assert.equal(conductorTrendAlignment('SHORT', 'BULL_EXPANSION'), 'counter');
  assert.equal(conductorTrendAlignment('LONG', 'LOW_VOL_RANGE'), null);
  assert.equal(conductorTrendAlignment('LONG', undefined), null);
});

test('decision prompt tells the conductor the confidence scale tied to the active threshold', () => {
  const prompt = buildConductorDecisionPrompt({
    candidate: {
      symbol: 'BTCUSDT',
      side: 'LONG',
      botId: 'strat-btc-bounce-hunter',
      botName: 'Bounce-Hunter',
      engineType: 'MEAN_REVERSION',
      compositeScore: 0.4,
      confidenceThreshold: 0.3,
      slDistancePct: 1.4,
      features: { obi: 0.2, rsi14: 33, emaTrendBps: -2, vwapDeviationPct: -0.5, spreadBps: 2, atrPct: 1.1, sentimentSignal: 0.1 },
      contributions: [],
    },
    market: { openPositionsCount: 1, maxConcurrentPositions: 3, strongestNews: [] } as any,
  });
  assert.ok(prompt.includes(CONDUCTOR_MIN_CONFIDENCE.toFixed(2)));
  assert.ok(prompt.includes('REJECT'));
});
