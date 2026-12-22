import test from 'node:test';
import assert from 'node:assert/strict';
import { systemState } from './runtime-state.ts';
import { readCurrentGitCommit, resetStatsOnVersionChange, resetTradingStatistics } from './stats-reset.ts';

test('resetTradingStatistics zeroes all trading statistics but keeps settings and capital', () => {
  systemState.capitalUsdt = 1000;
  systemState.botTradingEnabled = true;
  const firstAgent = systemState.agents[0];
  const brainBefore = JSON.stringify(firstAgent.brain);
  const enabledBefore = firstAgent.isEnabled;
  const thresholdBefore = firstAgent.brain.confidenceThreshold;

  systemState.agents = [
    { ...firstAgent, tradesCount: 42, profitFactor: 1.9, sharpeRatio: 2.1, maxDrawdownPct: 7.5, virtualBalance: 1500 },
  ];
  systemState.closedTrades = [{ id: 't1', netPnlUsdt: 5.5 } as any];
  systemState.xaiDecisions = [{ id: 'x1' } as any];
  systemState.conductorJournal = [{ id: 'j1' } as any];
  systemState.aiConductorHistory = [{ id: 'h1' } as any];
  systemState.botTradeLogs = [{ id: 'l1' } as any];
  systemState.totalRealizedPnlUsdt = -100;
  systemState.rolling24hPnlUsdt = -10;
  systemState.dailyPeakPnlUsdt = 50;
  systemState.drawdownThrottleLevel = 'YELLOW_THROTTLE';
  systemState.policyStats = { totalChecks: 100, allowedCount: 5, blockedByAiPolicy: 3, blockedByNews: 1, blockedByRules: 2, blockedBySettings: 0 };
  systemState.metaFilterStats = { totalEvaluated: 10, passedCount: 2, rejectedCount: 8 };
  systemState.makerExecutionStats = { makerFillsCount: 3, takerFallbacksCount: 2, directMarketCount: 1, estimatedFeeSavedUsdt: 0.5 };
  systemState.shadowTrades = [{ id: 's1' } as any];
  systemState.shadowEvaluations = [{ id: 'se1' } as any];
  systemState.shadowCandidates = [{ id: 'sc1' } as any];
  systemState.shadowOpenPositions = [{ id: 'so1' } as any];
  systemState.riskEvents = [{ id: 'r1' } as any];
  systemState.exchangeFills = [{ id: 'f1' } as any];
  systemState.portfolioLedger = [{ id: 'p1' } as any];
  systemState.virtualPortfolios = [
    {
      ...systemState.virtualPortfolios[0],
      allocatedCapitalUsdt: 200,
      freeCapitalUsdt: 1,
      reservedMarginUsdt: 3,
      realizedPnlUsdt: 12,
      unrealizedPnlUsdt: 4,
      feesPaidUsdt: 2,
      fundingPaidUsdt: 1,
      peakEquityUsdt: 250,
      drawdownPct: 5,
      closedTradesCount: 4,
      winningTradesCount: 2,
      decisionLog: [{ timestamp: 1, strategyId: 'x', symbol: 'BTCUSDT', action: 'a', note: 'n' }],
    },
  ];

  const before = Date.now();
  resetTradingStatistics('unit-test', { persist: false });

  assert.equal(systemState.capitalUsdt, 1000);
  assert.equal(systemState.botTradingEnabled, true);
  assert.deepEqual(systemState.closedTrades, []);
  assert.deepEqual(systemState.xaiDecisions, []);
  assert.deepEqual(systemState.conductorJournal, []);
  assert.deepEqual(systemState.aiConductorHistory, []);
  assert.equal(systemState.totalRealizedPnlUsdt, 0);
  assert.equal(systemState.rolling24hPnlUsdt, 0);
  assert.equal(systemState.dailyPeakPnlUsdt, 0);
  assert.equal(systemState.drawdownThrottleLevel, 'NORMAL');
  assert.ok((systemState.recalibrationCutoffTs || 0) >= before);
  assert.deepEqual(systemState.policyStats, {
    totalChecks: 0,
    allowedCount: 0,
    blockedByAiPolicy: 0,
    blockedByNews: 0,
    blockedByRules: 0,
    blockedBySettings: 0,
  });
  assert.deepEqual(systemState.metaFilterStats, { totalEvaluated: 0, passedCount: 0, rejectedCount: 0 });
  assert.deepEqual(systemState.makerExecutionStats, {
    makerFillsCount: 0,
    takerFallbacksCount: 0,
    directMarketCount: 0,
    estimatedFeeSavedUsdt: 0,
  });
  assert.deepEqual(systemState.shadowTrades, []);
  assert.deepEqual(systemState.shadowEvaluations, []);
  assert.deepEqual(systemState.shadowCandidates, []);
  assert.deepEqual(systemState.shadowOpenPositions, []);
  assert.deepEqual(systemState.riskEvents, []);
  assert.deepEqual(systemState.exchangeFills, []);
  assert.deepEqual(systemState.portfolioLedger, []);
  assert.equal(systemState.virtualPortfolios[0].realizedPnlUsdt, 0);
  assert.equal(systemState.virtualPortfolios[0].closedTradesCount, 0);
  assert.equal(systemState.virtualPortfolios[0].freeCapitalUsdt, 200);
  assert.deepEqual(systemState.virtualPortfolios[0].decisionLog, []);
  assert.equal(systemState.agents[0].tradesCount, 0);
  assert.equal(systemState.agents[0].profitFactor, 0);
  assert.equal(systemState.agents[0].maxDrawdownPct, 0);
  assert.equal(systemState.agents[0].isEnabled, enabledBefore);
  assert.equal(JSON.stringify(systemState.agents[0].brain), brainBefore);
  assert.equal(systemState.agents[0].brain.confidenceThreshold, thresholdBefore);
  assert.equal(systemState.walletLedger.length, 1);
  // one log line about the reset itself is kept
  assert.equal(systemState.botTradeLogs.length, 1);
  assert.match(systemState.botTradeLogs[0].message, /Статистика обнулена/);
});

test('resetStatsOnVersionChange resets only when the git commit changed', () => {
  const commit = readCurrentGitCommit();
  assert.ok(commit.length > 0, 'expected a git commit hash in the repo checkout');

  systemState.closedTrades = [{ id: 't1', netPnlUsdt: 1 } as any];
  systemState.lastBootCommitHash = commit;
  const same = resetStatsOnVersionChange({ persist: false });
  assert.equal(same.changed, false);
  assert.equal(systemState.closedTrades.length, 1);

  systemState.lastBootCommitHash = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
  const changed = resetStatsOnVersionChange({ persist: false });
  assert.equal(changed.changed, true);
  assert.equal(changed.commit, commit);
  assert.equal(changed.previousCommit, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
  assert.equal(systemState.closedTrades.length, 0);
  assert.equal(systemState.lastBootCommitHash, commit);
});
