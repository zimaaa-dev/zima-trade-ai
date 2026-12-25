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
  knowledgeRelevance,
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
    knowledgeRelevance(cases[0], q) > knowledgeRelevance(cases[2], q),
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
