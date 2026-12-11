import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConductorDecisionPrompt,
  parseConductorVerdict,
  verdictAllowsTrade,
  createConductorVerdictCache,
  getCachedConductorVerdict,
  rememberConductorVerdict,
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
