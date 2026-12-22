// Statistics reset: zeroes all trading/decision statistics while keeping
// configuration (capital, enabled strategies, brains, exchange keys).
// Called manually (POST /api/system/reset-stats) and automatically on boot
// when the running git commit changed since the previous boot.
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { getMskDayWindow } from './engine-math.ts';
import { PERSIST_FILE, savePersistedState, systemState } from './runtime-state.ts';
import { addBotLog } from './trade-recording.ts';

export function readCurrentGitCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function archiveStatsSnapshot(tag: string): string | null {
  try {
    const dir = path.join(process.cwd(), 'data', 'stats-archive');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(dir, `stats-${stamp}-${tag || 'reset'}.json`);
    if (!fs.existsSync(PERSIST_FILE)) return null;
    fs.copyFileSync(PERSIST_FILE, dest);
    return dest;
  } catch {
    return null;
  }
}

export function resetTradingStatistics(reason = 'manual', options: { persist?: boolean } = {}): void {
  const now = Date.now();
  const capital = systemState.capitalUsdt;
  if (options.persist !== false) archiveStatsSnapshot(`v-${(systemState.lastBootCommitHash || 'pre').slice(0, 7)}`);

  systemState.closedTrades = [];
  systemState.xaiDecisions = [];
  systemState.conductorJournal = [];
  systemState.aiConductorHistory = [];
  systemState.botTradeLogs = [];
  systemState.totalRealizedPnlUsdt = 0;
  systemState.rolling24hPnlUsdt = 0;
  systemState.dailyPeakPnlUsdt = 0;
  systemState.dailyPeakMskDate = getMskDayWindow().mskDateKey;
  systemState.drawdownThrottleLevel = 'NORMAL';
  systemState.recalibrationCutoffTs = now;

  systemState.policyStats = {
    totalChecks: 0,
    allowedCount: 0,
    blockedByAiPolicy: 0,
    blockedByNews: 0,
    blockedByRules: 0,
    blockedBySettings: 0,
  };
  systemState.metaFilterStats = { totalEvaluated: 0, passedCount: 0, rejectedCount: 0 };
  systemState.makerExecutionStats = {
    makerFillsCount: 0,
    takerFallbacksCount: 0,
    directMarketCount: 0,
    estimatedFeeSavedUsdt: 0,
  };

  systemState.shadowTrades = [];
  systemState.shadowEvaluations = [];
  systemState.shadowCandidates = [];
  systemState.shadowOpenPositions = [];
  systemState.riskEvents = [];
  systemState.exchangeFills = [];
  systemState.portfolioLedger = [];

  systemState.virtualPortfolios = (systemState.virtualPortfolios || []).map((p) => ({
    ...p,
    freeCapitalUsdt: p.allocatedCapitalUsdt,
    reservedMarginUsdt: 0,
    realizedPnlUsdt: 0,
    unrealizedPnlUsdt: 0,
    feesPaidUsdt: 0,
    fundingPaidUsdt: 0,
    peakEquityUsdt: p.allocatedCapitalUsdt,
    drawdownPct: 0,
    closedTradesCount: 0,
    winningTradesCount: 0,
    decisionLog: [],
    updatedAt: now,
  }));

  // Keep brains (learned weights/config) and enabled flags; zero only counters.
  systemState.agents = systemState.agents.map((agent) => ({
    ...agent,
    tradesCount: 0,
    profitFactor: 0,
    sharpeRatio: 0,
    maxDrawdownPct: 0,
    virtualBalance: capital,
  }));

  systemState.walletLedger = [
    {
      id: `led-stats-reset-${now}`,
      timestamp: now,
      type: 'DEPOSIT_RESET',
      amountUsdt: capital,
      balanceAfterUsdt: capital,
      description: `Обнуление статистики (${reason}). Баланс ${capital.toFixed(2)} USDT сохранён.`,
      mode: systemState.mode,
    },
  ];

  addBotLog({
    botId: 'system',
    botName: 'Ядро управления',
    action: 'SCAN_PASS',
    symbol: 'SYSTEM',
    message: `Статистика обнулена (${reason}): сделки, журналы решений и счётчики очищены, баланс ${capital.toFixed(2)} USDT сохранён.`,
    rttMs: systemState.pings?.bybit || 0,
  });

  // Cooldown / pause maps are intentionally not cleared: they protect against
  // immediate re-entry right after a reset.
  if (options.persist !== false) savePersistedState(true);
}

export interface VersionChangeCheck {
  changed: boolean;
  commit: string;
  previousCommit: string;
}

// Boot-time check: if the git HEAD differs from the commit recorded at the
// previous boot, the code was updated -> statistics start from zero.
export function resetStatsOnVersionChange(options: { persist?: boolean } = {}): VersionChangeCheck {
  const commit = readCurrentGitCommit();
  const previousCommit = systemState.lastBootCommitHash || '';
  if (!commit) return { changed: false, commit, previousCommit };
  if (previousCommit === commit) {
    if (options.persist !== false) savePersistedState(true);
    return { changed: false, commit, previousCommit };
  }
  const persist = options.persist !== false;
  if (persist) archiveStatsSnapshot(`v-${(previousCommit || 'initial').slice(0, 7)}`);
  resetTradingStatistics(
    previousCommit ? `обновление ${previousCommit.slice(0, 7)} → ${commit.slice(0, 7)}` : `версия ${commit.slice(0, 7)}`,
    { persist: false }
  );
  systemState.lastBootCommitHash = commit;
  if (persist) savePersistedState(true);
  return { changed: true, commit, previousCommit };
}
