import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildKnowledgeCaseFromTrade,
  buildKnowledgePromptBlock,
  backfillKnowledgeCasesFromHistory,
  recordAiTradeKnowledgeCase,
  loadAiTradeKnowledgeCases,
  loadAiTradeKnowledgeStore,
  deriveKnowledgeInsights,
  selectRelevantInsights,
  encodeKnowledgeVector,
  cosineSimilarity,
  knowledgeSimilarity,
  adaptiveMinConfidence,
  wilsonWinRateIntervalPct,
  type AiTradeKnowledgeCase,
} from './ai-trade-knowledge';

function tmpFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zima-knowledge-'));
  return path.join(dir, name);
}

const baseCase = (over: Partial<AiTradeKnowledgeCase>): AiTradeKnowledgeCase => ({
  id: 'trd-1',
  symbol: 'BTCUSDT',
  side: 'LONG',
  botId: 'strat-btc-bounce-hunter',
  botName: 'BTC Bounce Hunter',
  openedAt: 1_000,
  closedAt: 2_000,
  exitReason: 'SL_HIT',
  netPnlUsdt: -6.4,
  outcome: 'LOSS',
  confidence: 0.72,
  ...over,
});

test('knowledge case is built from a closed trade + conductor aiContext', () => {
  const c = buildKnowledgeCaseFromTrade(
    {
      id: 'trd-abc',
      xaiDecisionId: 'xai-1',
      symbol: 'BTCUSDT',
      side: 'LONG',
      botId: 'strat-x',
      botName: 'Bot X',
      openedAt: 100,
      closedAt: 200,
      exitReason: 'SL_HIT',
      netPnlUsdt: -5.5,
      leverage: 4,
    },
    {
      confidence: 0.72,
      reasonRu: 'пробой сопротивления',
      riskNoteRu: 'новости медвежьи',
      marketRegime: 'RANGE_CHOP',
      marketNewsScore: -0.3,
      symbolNewsScore: -0.87,
      topNews: 'BTC похоже на бычью ловушку',
      compositeScore: 0.41,
      slDistancePct: 0.8,
      tpDistancePct: 1.5,
      features: { obi: 0.3, rsi14: 61.2, emaTrendBps: 12, vwapDevPct: 0.4, atrPct: 1.1, spreadBps: 2 },
    }
  );
  assert.equal(c.id, 'trd-abc');
  assert.equal(c.decisionId, 'xai-1');
  assert.equal(c.confidence, 0.72);
  assert.equal(c.marketRegime, 'RANGE_CHOP');
  assert.equal(c.symbolNewsScore, -0.87);
  assert.equal(c.features?.rsi14, 61.2);
});

test('record persists cases, deduplicates by id and survives corrupt context', () => {
  const file = tmpFile('knowledge.json');
  assert.deepEqual(loadAiTradeKnowledgeCases(file), []);

  recordAiTradeKnowledgeCase(baseCase({ id: 'trd-1', closedAt: 1000 }), { filePath: file });
  recordAiTradeKnowledgeCase(baseCase({ id: 'trd-2', closedAt: 2000, netPnlUsdt: 5, exitReason: 'TP_HIT' }), { filePath: file });
  // Same id again: replaces, does not duplicate.
  recordAiTradeKnowledgeCase(baseCase({ id: 'trd-1', closedAt: 3000, netPnlUsdt: -1 }), { filePath: file });

  const cases = loadAiTradeKnowledgeCases(file);
  assert.equal(cases.length, 2);
  assert.equal(cases[0].id, 'trd-1');
  assert.equal(cases[0].outcome, 'LOSS');
  assert.equal(cases[1].id, 'trd-2');
  assert.equal(cases[1].outcome, 'WIN');

  // Empty / garbage context must not throw.
  const noCtx = buildKnowledgeCaseFromTrade({ id: 'trd-3', symbol: 'ETHUSDT', side: 'SHORT', netPnlUsdt: 0 }, null);
  assert.equal(noCtx.confidence, null);
  assert.equal(noCtx.features, null);

  fs.writeFileSync(file, '{not json');
  assert.deepEqual(loadAiTradeKnowledgeCases(file), []);
});

test('prompt block summarises stats and ranks similar losing cases first', () => {
  const cases: AiTradeKnowledgeCase[] = [
    baseCase({ id: 'btc-loss-1', symbol: 'BTCUSDT', side: 'LONG', closedAt: 5000, symbolNewsScore: -0.8, netPnlUsdt: -6.4, marketRegime: 'RANGE_CHOP', reasonRu: 'вход на отскок' }),
    baseCase({ id: 'btc-loss-2', symbol: 'BTCUSDT', side: 'LONG', closedAt: 4000, symbolNewsScore: -0.6, netPnlUsdt: -3.1 }),
    baseCase({ id: 'eth-loss', symbol: 'ETHUSDT', side: 'SHORT', closedAt: 6000, netPnlUsdt: -2.0 }),
    baseCase({ id: 'btc-win', symbol: 'BTCUSDT', side: 'LONG', closedAt: 7000, outcome: 'WIN', netPnlUsdt: 12.3, exitReason: 'TP_HIT' }),
  ];
  const block = buildKnowledgePromptBlock(cases, {
    symbol: 'BTCUSDT',
    side: 'LONG',
    marketRegime: 'RANGE_CHOP',
    symbolNewsScore: -0.87,
  });
  assert.match(block, /Всего закрытых сделок в базе: 4 шт\., winrate 25%, PnL \+0\.80 USDT/);
  assert.match(block, /По кандидату BTCUSDT LONG: 3 шт\., winrate 33%/);
  assert.match(block, /В режиме RANGE_CHOP: 1 шт\./);
  const lossSection = block.split('Похожие УБЫТОЧНЫЕ входы')[1].split('Похожие ПРИБЫЛЬНЫЕ входы')[0];
  const firstLossLine = lossSection.split('\n')[1];
  assert.match(firstLossLine, /BTCUSDT LONG/);
  assert.match(firstLossLine, /conf=0\.72/);
  assert.match(firstLossLine, /новости\(монета=-0\.80, рынок=\?\)/);
  assert.match(lossSection, /вход: «вход на отскок»/);
  assert.match(block, /Похожие ПРИБЫЛЬНЫЕ входы/);

  // No cases -> no block at all.
  assert.equal(buildKnowledgePromptBlock([], { symbol: 'BTCUSDT', side: 'LONG' }), '');

  // Same symbol+side ranks above an unrelated symbol.
  const q = { symbol: 'BTCUSDT', side: 'LONG' as const, marketRegime: 'RANGE_CHOP' };
  assert.ok(
    knowledgeSimilarity(cases[0], q) > knowledgeSimilarity(cases[2], q),
    'same symbol/side/regime must outrank unrelated case'
  );
});

test('backfill joins closed trades to journal APPROVEs within one hour', () => {
  const closedTrades = [
    { id: 'trd-a', symbol: 'BTCUSDT', side: 'LONG', openedAt: 10 * 60_000, closedAt: 20 * 60_000, exitReason: 'SL_HIT', netPnlUsdt: -6, leverage: 4, botId: 'b1', botName: 'B1', mode: 'LIVE' },
    { id: 'trd-b', symbol: 'ETHUSDT', side: 'SHORT', openedAt: 10 * 60_000, closedAt: 15 * 60_000, exitReason: 'TP_HIT', netPnlUsdt: 4, leverage: 4, botId: 'b1', botName: 'B1', mode: 'LIVE' },
  ];
  const journal = [
    { ts: 9 * 60_000, symbol: 'BTCUSDT', side: 'LONG', decision: 'APPROVE', confidence: 0.7, reasonRu: 'сигнал', marketRegime: 'RANGE_CHOP' },
    { ts: 9 * 60_000, symbol: 'BTCUSDT', side: 'LONG', decision: 'REJECT', confidence: 0.3, reasonRu: 'не то' },
  ];
  const merged = backfillKnowledgeCasesFromHistory({ closedTrades, conductorJournal: journal, existingCases: [] });
  assert.equal(merged.length, 2);
  const btc = merged.find((c) => c.id === 'trd-a')!;
  assert.equal(btc.confidence, 0.7);
  assert.equal(btc.reasonRu, 'сигнал');
  assert.equal(btc.marketRegime, 'RANGE_CHOP');
  const eth = merged.find((c) => c.id === 'trd-b')!;
  assert.equal(eth.confidence, null, 'no journal APPROVE for ETHUSDT -> context stays null');

  // Existing ids are not duplicated on a second backfill.
  const again = backfillKnowledgeCasesFromHistory({ closedTrades, conductorJournal: journal, existingCases: merged });
  assert.equal(again.length, 2);
});

test('feature vector: identical setups are cosine ~1, opposite side is negative, missing dims are skipped', () => {
  const view = {
    side: 'LONG' as const,
    marketRegime: 'RANGE_CHOP',
    symbolNewsScore: -0.87,
    marketNewsScore: -0.2,
    confidence: 0.7,
    compositeScore: 0.4,
    slDistancePct: 0.8,
    tpDistancePct: 1.5,
    features: { obi: 0.3, rsi14: 61, emaTrendBps: 12, vwapDevPct: 0.4, atrPct: 1.1, spreadBps: 2 },
  };
  const v = encodeKnowledgeVector(view);
  assert.ok(Math.abs(cosineSimilarity(v, v) - 1) < 1e-9);
  const shortView = encodeKnowledgeVector({ ...view, side: 'SHORT' });
  assert.ok(cosineSimilarity(v, shortView) < cosineSimilarity(v, v), 'opposite direction must reduce cosine');

  // Sparse candidate (only side + news) still compares without throwing.
  const sparse = encodeKnowledgeVector({ side: 'LONG', symbolNewsScore: -0.8, confidence: 0.7, features: { rsi14: 61 } });
  const sim = cosineSimilarity(v, sparse);
  assert.ok(Number.isFinite(sim) && sim > 0, `expected positive similarity, got ${sim}`);
});

test('insights are re-derived from data, respect min sample and evolve when trades change', () => {
  const losses: AiTradeKnowledgeCase[] = [1, 2, 3].map((i) =>
    baseCase({ id: `l${i}`, symbol: 'BTCUSDT', side: 'LONG', closedAt: i * 1000, symbolNewsScore: -0.8, netPnlUsdt: -5 })
  );
  const onlyTwo = deriveKnowledgeInsights(losses.slice(0, 2));
  assert.equal(onlyTwo.length, 0, '2 trades are not enough for a conclusion');

  const insFail = deriveKnowledgeInsights(losses);
  const symSide = insFail.find((i) => i.key === 'SYMBOL_SIDE:BTCUSDT:LONG')!;
  assert.equal(symSide.verdict, 'FAILS');
  assert.equal(symSide.winRatePct, 0);
  assert.match(symSide.statement, /3 сделок, прибыльных 0%, итог -15\.00 USDT — паттерн убыточен/);
  const newsBias = insFail.find((i) => i.key === 'NEWS_BIAS:LONG:NEG')!;
  assert.equal(newsBias.trades, 3);

  // Conclusions change once fresh evidence arrives: 3 wins flip the verdict.
  const wins: AiTradeKnowledgeCase[] = [4, 5, 6].map((i) =>
    baseCase({ id: `w${i}`, symbol: 'BTCUSDT', side: 'LONG', closedAt: i * 1000, outcome: 'WIN', exitReason: 'TP_HIT', symbolNewsScore: -0.8, netPnlUsdt: 12 })
  );
  const insMixed = deriveKnowledgeInsights([...losses, ...wins]);
  const updated = insMixed.find((i) => i.key === 'SYMBOL_SIDE:BTCUSDT:LONG')!;
  assert.equal(updated.trades, 6);
  assert.equal(updated.winRatePct, 50);
  assert.equal(updated.verdict, 'NEUTRAL');
});

test('relevant insights for a candidate include its symbol/side, regime, news bucket and confidence', () => {
  const cases: AiTradeKnowledgeCase[] = [
    ...['a', 'b', 'c'].map((id) => baseCase({ id, symbol: 'BTCUSDT', side: 'LONG', symbolNewsScore: -0.8, confidence: 0.7, marketRegime: 'RANGE_CHOP', netPnlUsdt: -5 })),
    ...['d', 'e', 'f'].map((id) => baseCase({ id, symbol: 'ETHUSDT', side: 'SHORT', symbolNewsScore: 0.6, netPnlUsdt: 8 })),
  ];
  const insights = deriveKnowledgeInsights(cases);
  const picked = selectRelevantInsights(insights, {
    symbol: 'BTCUSDT',
    side: 'LONG',
    marketRegime: 'RANGE_CHOP',
    symbolNewsScore: -0.87,
    confidence: 0.7,
  });
  const keys = picked.map((i) => i.key);
  assert.ok(keys.includes('SYMBOL_SIDE:BTCUSDT:LONG'));
  assert.ok(keys.includes('REGIME:RANGE_CHOP'));
  assert.ok(keys.includes('NEWS_BIAS:LONG:NEG'));
  assert.ok(keys.includes('CONFIDENCE:0.65–0.75'));
  assert.ok(!keys.includes('SYMBOL_SIDE:ETHUSDT:SHORT'), 'other coin conclusions stay out of the prompt');

  const block = buildKnowledgePromptBlock(cases, { symbol: 'BTCUSDT', side: 'LONG', marketRegime: 'RANGE_CHOP', symbolNewsScore: -0.87, confidence: 0.7 }, insights);
  assert.match(block, /ВЫВОДЫ ПО НАКОПЛЕННЫМ СДЕЛКАМ/);
  assert.match(block, /BTCUSDT LONG: 3 сделок/);
  assert.match(block, /векторная близость/);
});

test('record persists derived insights in the store alongside cases', () => {
  const file = tmpFile('knowledge-store.json');
  for (const id of ['t1', 't2', 't3']) {
    recordAiTradeKnowledgeCase(
      baseCase({ id, symbol: 'BTCUSDT', side: 'LONG', symbolNewsScore: -0.7, confidence: 0.68, marketRegime: 'RANGE_CHOP', closedAt: Number(id.slice(1)) * 1000 }),
      { filePath: file }
    );
  }
  const store = loadAiTradeKnowledgeStore(file);
  assert.equal(store.cases.length, 3);
  assert.ok(store.insightsComputedAt > 0);
  const symSide = store.insights.find((i) => i.key === 'SYMBOL_SIDE:BTCUSDT:LONG')!;
  assert.equal(symSide.trades, 3);
  assert.equal(symSide.verdict, 'FAILS');
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  assert.equal(raw.version, 2);
  assert.equal(raw.insights.length, store.insights.length);
});


test('verdict requires winrate and PnL to agree; disagreement is NEUTRAL with a warning', () => {
  // 1 big win + 2 losses: 33% winrate, positive net -> risky, not "fails"
  const lowWrPositive: AiTradeKnowledgeCase[] = [
    baseCase({ id: 'w', symbol: 'SOLUSDT', side: 'LONG', outcome: 'WIN', exitReason: 'TP_HIT', netPnlUsdt: 30 }),
    baseCase({ id: 'l1', symbol: 'SOLUSDT', side: 'LONG', netPnlUsdt: -5 }),
    baseCase({ id: 'l2', symbol: 'SOLUSDT', side: 'LONG', netPnlUsdt: -5 }),
  ];
  const a = deriveKnowledgeInsights(lowWrPositive).find((i) => i.key === 'SYMBOL_SIDE:SOLUSDT:LONG')!;
  assert.equal(a.verdict, 'NEUTRAL');
  assert.match(a.statement, /винрейт низкий, но итог в плюсе/);

  // 2 small wins + 1 big loss: 67% winrate, negative net -> not "works"
  const highWrNegative: AiTradeKnowledgeCase[] = [
    baseCase({ id: 'w1', symbol: 'XRPUSDT', side: 'LONG', outcome: 'WIN', exitReason: 'TP_HIT', netPnlUsdt: 2 }),
    baseCase({ id: 'w2', symbol: 'XRPUSDT', side: 'LONG', outcome: 'WIN', exitReason: 'TP_HIT', netPnlUsdt: 2 }),
    baseCase({ id: 'l1', symbol: 'XRPUSDT', side: 'LONG', netPnlUsdt: -20 }),
  ];
  const b = deriveKnowledgeInsights(highWrNegative).find((i) => i.key === 'SYMBOL_SIDE:XRPUSDT:LONG')!;
  assert.equal(b.verdict, 'NEUTRAL');
  assert.match(b.statement, /винрейт высокий, но итог в минусе/);

  // Stored insights from an older rules version are re-derived on load.
  const file = tmpFile('knowledge-old-version.json');
  for (const c of lowWrPositive) recordAiTradeKnowledgeCase(c, { filePath: file });
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  raw.insightsVersion = 1;
  raw.insights = raw.insights.map((i: any) => ({ ...i, verdict: 'FAILS', statement: 'stale' }));
  fs.writeFileSync(file, JSON.stringify(raw));
  const reloaded = loadAiTradeKnowledgeStore(file);
  assert.equal(reloaded.insights.find((i) => i.key === 'SYMBOL_SIDE:SOLUSDT:LONG')!.verdict, 'NEUTRAL');
});

test('adaptive confidence floor: a failing low-confidence band lifts the floor only with enough evidence above', () => {
  const mk = (n: number, confidence: number, pnl: number, prefix: string): AiTradeKnowledgeCase[] =>
    Array.from({ length: n }, (_, i) =>
      baseCase({
        id: `${prefix}${i}`,
        symbol: 'BTCUSDT',
        side: 'LONG',
        confidence,
        netPnlUsdt: pnl,
        outcome: pnl >= 0 ? 'WIN' : 'LOSS',
        exitReason: pnl >= 0 ? 'TP_HIT' : 'SL_HIT',
        closedAt: i * 1000,
      })
    );

  // 9 losses at 0.60 (FAILS) + 8 wins at 0.70 (WORKS): floor rises from 0.55 to 0.65
  const strong = deriveKnowledgeInsights([...mk(9, 0.6, -5, 'l'), ...mk(8, 0.7, 4, 'w')]);
  assert.equal(adaptiveMinConfidence(strong, 0.55), 0.65);
  // base already higher is never lowered
  assert.equal(adaptiveMinConfidence(strong, 0.75), 0.75);

  // The band above has only 5 trades: not enough evidence, floor stays.
  const thin = deriveKnowledgeInsights([...mk(9, 0.6, -5, 'l'), ...mk(5, 0.7, 4, 'w')]);
  assert.equal(adaptiveMinConfidence(thin, 0.55), 0.55);

  // The band above is failing too: raising would be arbitrary, floor stays.
  const bothBad = deriveKnowledgeInsights([...mk(9, 0.6, -5, 'l'), ...mk(8, 0.7, -3, 'w')]);
  assert.equal(adaptiveMinConfidence(bothBad, 0.55), 0.55);

  // No insights at all: base floor.
  assert.equal(adaptiveMinConfidence([], 0.65), 0.65);
});



test('wilson win-rate interval: brackets the estimate and narrows with the sample', () => {
  assert.deepEqual(wilsonWinRateIntervalPct(3, 3), [44, 100]);
  assert.deepEqual(wilsonWinRateIntervalPct(5, 10), [24, 76]);
  assert.deepEqual(wilsonWinRateIntervalPct(0, 0), [0, 100]);
  const wide = wilsonWinRateIntervalPct(5, 10);
  const narrow = wilsonWinRateIntervalPct(500, 1000);
  assert.ok(narrow[1] - narrow[0] < wide[1] - wide[0]);

  const cases = Array.from({ length: 10 }, (_, i) =>
    baseCase({ id: `w${i}`, symbol: 'SOLUSDT', side: 'LONG', netPnlUsdt: 3, outcome: 'WIN', exitReason: 'TP_HIT' })
  );
  const ins = deriveKnowledgeInsights(cases).find((x) => x.key === 'SYMBOL_SIDE:SOLUSDT:LONG')!;
  assert.ok(typeof ins.winRateLowPct === 'number' && typeof ins.winRateHighPct === 'number');
  assert.ok(ins.winRateLowPct! <= ins.winRatePct && ins.winRatePct <= ins.winRateHighPct!);
  assert.match(ins.statement, /95% ДИ винрейта/);
});
