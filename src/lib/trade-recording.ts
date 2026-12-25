// Trade recording: closed-trade bookkeeping (closedTrades, walletLedger, cooldowns,
// online RL brain update, virtual portfolios, shadow outcomes) and bot trade log.
// Extracted verbatim from server.ts.
import {
  systemState,
  savePersistedState,
  recalculateRolling24hPnl,
  syncVirtualPortfolioAndOwnershipState,
  symbolCooldowns,
  botReentryCooldowns,
  sanitizeBotName,
  sanitizeCleanText,
  type BotLogEntry,
} from './runtime-state.ts';
import {
  calculateClosedTradeMetrics,
  resolveHonestExitReason,
  type ClosedTradeRecord,
  type ClosedTradeExitType,
} from './wallet-math.ts';
import {
  createDefaultBotBrain,
  updateBotBrainOnline,
  type BotBrainState,
  recordBotReentryCooldown,
} from './bot-learning-math.ts';
import { envPositiveNumber } from './runtime-config.ts';
import {
  applyVirtualPortfolioTradeClose,
  createDefaultVirtualPortfolios,
  resolvePortfolioIdForStrategy,
  type VirtualPortfolio,
} from './virtual-portfolio.ts';
import { createPortfolioLedgerEntry } from './portfolio-ledger.ts';
import { releasePositionOwnership } from './position-ownership.ts';
import {
  simulateShadowTradeResult,
  evaluateShadowCandidate,
  type ShadowTradeRecord,
} from './shadow-learning.ts';
import { emitAppNotificationViaHook } from './runtime-hooks.ts';
import { buildKnowledgeCaseFromTrade, recordAiTradeKnowledgeCase } from './ai-trade-knowledge.ts';
import { appendLedgerTrade } from './trade-ledger.ts';

// Helper to record a closed position into closedTrades, walletLedger, and trigger Online RL Brain Adaptation
export function recordClosedPosition(
  pos: any,
  exitPrice: number,
  exitReason: 'TP_HIT' | 'SL_HIT' | 'MANUAL_CLOSE',
  options?: {
    isPartialScaleOut?: boolean;
    exitType?: ClosedTradeExitType;
    exchangeFillPrice?: number;
    okxReportedPnlUsdt?: number;
  }
): ClosedTradeRecord {
  const isPartial = options?.isPartialScaleOut === true;
  const posEx = pos.exchange || systemState.activeExchange || 'OKX';
  const metrics = calculateClosedTradeMetrics({
    side: pos.side,
    qty: pos.qty,
    entryPrice: pos.entryVwap,
    exitPrice,
    leverage: pos.leverage || 4,
    fundingUsdt: pos.fundingPaid || 0,
    takerFeeRate: posEx === 'OKX' ? 0.0005 : 0.00055,
  });

  const effectiveExitReason = resolveHonestExitReason({
    requestedReason: exitReason,
    netPnlUsdt: metrics.netPnlUsdt,
  });

  const trade: ClosedTradeRecord = {
    id: `trd-${pos.symbol.toLowerCase()}-${Date.now().toString().slice(-5)}-${Math.random().toString(36).slice(2, 5)}`,
    symbol: pos.symbol,
    side: pos.side,
    qty: pos.qty,
    leverage: pos.leverage || 10,
    entryPrice: pos.entryVwap,
    exitPrice,
    grossPnlUsdt: metrics.grossPnlUsdt,
    feeUsdt: metrics.feeUsdt,
    fundingUsdt: pos.fundingPaid || 0,
    netPnlUsdt: metrics.netPnlUsdt,
    roePct: metrics.roePct,
    mode: pos.mode || systemState.mode,
    exitReason: effectiveExitReason,
    botId: pos.botId || 'manual',
    botName: pos.botName || 'Ручной ордер (Оператор)',
    openedAt: pos.openedAt || Date.now() - 600000,
    closedAt: Date.now(),
    xaiDecisionId: pos.xaiDecisionId ? String(pos.xaiDecisionId) : undefined,
    exitType:
      options?.exitType ||
      (isPartial ? 'TP1_PARTIAL' : exitReason === 'MANUAL_CLOSE' ? 'MANUAL_CLOSE' : undefined),
    exchangeFillPrice:
      typeof options?.exchangeFillPrice === 'number' && options.exchangeFillPrice > 0
        ? options.exchangeFillPrice
        : undefined,
    fillSource:
      typeof options?.exchangeFillPrice === 'number' && options.exchangeFillPrice > 0
        ? 'OKX_POSITIONS_HISTORY'
        : 'ENGINE_PRICE',
    ...(typeof options?.okxReportedPnlUsdt === 'number' && Number.isFinite(options.okxReportedPnlUsdt)
      ? {
          okxReportedPnlUsdt: Number(options.okxReportedPnlUsdt.toFixed(2)),
          pnlDiscrepancyUsdt: Number((metrics.netPnlUsdt - options.okxReportedPnlUsdt).toFixed(2)),
        }
      : {}),
  };

  systemState.closedTrades.unshift(trade);
  if (systemState.closedTrades.length > 500) {
    systemState.closedTrades.pop();
  }

  // AI trade knowledge base: keep the closed trade together with the conductor
  // verdict / news context captured on the position at entry.
  if (!isPartial) {
    recordAiTradeKnowledgeCase(buildKnowledgeCaseFromTrade(trade, pos.aiContext));
    appendLedgerTrade({
      id: trade.id,
      closedAt: trade.closedAt,
      symbol: trade.symbol,
      side: trade.side,
      exitReason: trade.exitReason,
      netPnlUsdt: trade.netPnlUsdt,
      grossPnlUsdt: trade.grossPnlUsdt,
      feeUsdt: trade.feeUsdt,
      fundingUsdt: trade.fundingUsdt,
      roePct: trade.roePct,
      leverage: trade.leverage,
      qty: trade.qty,
      entryPrice: trade.entryPrice,
      exitPrice: trade.exitPrice,
      openedAt: trade.openedAt,
      botId: trade.botId,
      botName: trade.botName,
      exitType: trade.exitType ?? null,
      fillSource: trade.fillSource ?? null,
      exchangeFillPrice: trade.exchangeFillPrice ?? null,
      xaiDecisionId: trade.xaiDecisionId ? String(trade.xaiDecisionId) : null,
      aiContext: pos.aiContext ?? null,
    });
  }

  systemState.totalRealizedPnlUsdt = Number((systemState.totalRealizedPnlUsdt + trade.netPnlUsdt).toFixed(2));
  recalculateRolling24hPnl();

  // Update Freqtrade-inspired CooldownPeriod & StoplossGuard on full trade exit
  if (!isPartial && pos.symbol) {
    const nowTs = Date.now();
    const prevCd = symbolCooldowns[pos.symbol];
    if (effectiveExitReason === 'SL_HIT' && trade.netPnlUsdt <= 0) {
      const nextConsecutiveSl = (prevCd?.consecutiveSlCount || 0) + 1;
      // SL cooldown (15 min) and StoplossGuard after 2+ consecutive SLs on the same coin (30 min);
      // override: ZIMA_SL_COOLDOWN_MIN, ZIMA_SL2_COOLDOWN_MIN.
      const cooldownMs =
        nextConsecutiveSl >= 2
          ? envPositiveNumber('ZIMA_SL2_COOLDOWN_MIN', 30) * 60 * 1000
          : envPositiveNumber('ZIMA_SL_COOLDOWN_MIN', 15) * 60 * 1000;
      symbolCooldowns[pos.symbol] = {
        symbol: pos.symbol,
        untilTs: nowTs + cooldownMs,
        lastExitReason: 'SL_HIT',
        consecutiveSlCount: nextConsecutiveSl,
        lastClosedAt: nowTs,
      };
    } else if (effectiveExitReason === 'TP_HIT' && trade.netPnlUsdt > 0) {
      // Post-win cooldown so the same wave top is not re-entered; override: ZIMA_TP_COOLDOWN_MIN.
      symbolCooldowns[pos.symbol] = {
        symbol: pos.symbol,
        untilTs: nowTs + envPositiveNumber('ZIMA_TP_COOLDOWN_MIN', 10) * 60 * 1000,
        lastExitReason: effectiveExitReason,
        consecutiveSlCount: 0,
        lastClosedAt: nowTs,
      };
    }
  }

  const currentWalletBalance = Number((systemState.capitalUsdt + systemState.totalRealizedPnlUsdt).toFixed(2));
  const reasonLabel = isPartial
    ? 'TP1 Частичный фиксаж (60%)'
    : effectiveExitReason === 'TP_HIT'
    ? 'Take-Profit'
    : effectiveExitReason === 'SL_HIT'
    ? 'Stop-Loss'
    : 'Ручное закрытие';

  systemState.walletLedger.unshift({
    id: `led-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    timestamp: Date.now(),
    type: 'REALIZED_PNL',
    amountUsdt: trade.netPnlUsdt,
    balanceAfterUsdt: currentWalletBalance,
    symbol: trade.symbol,
    description: `${reasonLabel} ${trade.side} ${trade.symbol} ($${exitPrice.toFixed(2)}) • ${trade.botName} (комиссия -$${trade.feeUsdt.toFixed(2)})`,
    mode: trade.mode,
  });

  if (systemState.walletLedger.length > 500) {
    systemState.walletLedger.pop();
  }

  // Online Reinforcement Learning (Contextual Bandit Policy Update) for AI Bot
  const agent = systemState.agents.find((a) => a.agentId === pos.botId);
  if (agent) {
    agent.virtualBalance = Number(((agent.virtualBalance || 10) + trade.netPnlUsdt).toFixed(2));

    // Only increment tradesCount and run full RL weight update once per full position lifecycle
    if (!isPartial) {
      agent.tradesCount = (agent.tradesCount || 0) + 1;
      const combinedTradeNetPnl = Number(((pos.realizedScaleOutPnlUsdt || 0) + trade.netPnlUsdt).toFixed(2));

      if (combinedTradeNetPnl >= 0) {
        agent.profitFactor = Number(Math.min(3.5, (agent.profitFactor || 1.5) + 0.02).toFixed(2));
        agent.sharpeRatio = Number(Math.min(4.0, (agent.sharpeRatio || 1.6) + 0.015).toFixed(2));
      } else {
        agent.profitFactor = Number(Math.max(0.85, (agent.profitFactor || 1.5) - 0.015).toFixed(2));
        agent.maxDrawdownPct = Math.min(4.9, Math.max(1.0, Number(((agent.maxDrawdownPct || 3.5) + 0.1).toFixed(1))));
      }

      const currentBrain: BotBrainState =
        agent.brain || createDefaultBotBrain(agent.engineType, agent.agentId);

      const dirSign = pos.side === 'LONG' ? 1 : -1;
      const entryFeatures = pos.entryFeatures || {
        obi: 0.32 * dirSign,
        momentum: 0.28 * dirSign,
        vwap: 0.18 * dirSign,
        sentiment: 0.24 * dirSign,
      };

      const effectiveCapForRl = Math.max(1, systemState.capitalUsdt + systemState.totalRealizedPnlUsdt);
      const riskBudgetUsdt = Math.max(
        0.08,
        effectiveCapForRl * ((agent.riskPerTradePct || 1.5) / 100)
      );

      const rlUpdate = updateBotBrainOnline({
        agentId: agent.agentId,
        brain: currentBrain,
        entryFeatures,
        side: pos.side,
        netPnlUsdt: combinedTradeNetPnl,
        riskBudgetUsdt,
        symbol: pos.symbol,
      });

      // Variant 3: Record reward telemetry in history, but FREEZE weights and confidenceThreshold
      // so random short-term candles never mutate deterministic Trend-Grid rules.
      agent.brain = {
        ...rlUpdate.updatedBrain,
        weights: currentBrain.weights,
        confidenceThreshold: currentBrain.confidenceThreshold,
        atrMultiplier: currentBrain.atrMultiplier,
        lastWeightDelta: { obiWeight: 0, momentumWeight: 0, vwapWeight: 0, sentimentWeight: 0 },
      };
      agent.sha256 = rlUpdate.newSha256;

      // Attach rlOutcome to matching XAI decision record if found
      const xaiRecord = systemState.xaiDecisions.find(
        (d) =>
          (pos.xaiDecisionId && d.id === pos.xaiDecisionId) ||
          (d.botId === agent.agentId && d.symbol === pos.symbol && !d.rlOutcome)
      );
      if (xaiRecord) {
        xaiRecord.rlOutcome = {
          closedAt: Date.now(),
          exitReason: effectiveExitReason,
          netPnlUsdt: combinedTradeNetPnl,
          reward: rlUpdate.reward,
          weightDelta: { obiWeight: 0, momentumWeight: 0, vwapWeight: 0, sentimentWeight: 0 },
          newThreshold: currentBrain.confidenceThreshold,
        };
      }

      addBotLog({
        botId: agent.agentId,
        botName: agent.name,
        action: 'SCAN_PASS',
        symbol: pos.symbol,
        side: pos.side,
        pnl: combinedTradeNetPnl,
        message: `Статистика сетки [Результат ${rlUpdate.reward >= 0 ? '+' : ''}${rlUpdate.reward.toFixed(2)}R]: Веса и порог (${currentBrain.confidenceThreshold.toFixed(2)}) зафиксированы без мутации.`,
        rttMs: systemState.pings.bybit,
      });
    }
  }

  if (!isPartial) {
    const pnlSign = trade.netPnlUsdt >= 0 ? '+' : '';
    const isSL = effectiveExitReason === 'SL_HIT';
    const isTP = effectiveExitReason === 'TP_HIT' && trade.netPnlUsdt > 0;
    const actorText =
      effectiveExitReason === 'MANUAL_CLOSE'
        ? `Оператор закрыл ${trade.side} ${trade.symbol} (${trade.botName || 'OKX'})`
        : `${trade.botName || 'Оператор'} закрыл ${trade.side} ${trade.symbol}`;

    emitAppNotificationViaHook({
      category: isSL ? 'STOP_LOSS' : isTP ? 'TAKE_PROFIT' : 'TRADE_CLOSE',
      severity: isSL ? 'CRITICAL' : trade.netPnlUsdt > 0 ? 'SUCCESS' : 'WARNING',
      title: `${isSL ? '🛑 Stop-Loss' : isTP ? '💰 Take-Profit' : 'Сделка закрыта'}: ${trade.symbol}`,
      message: `${actorText}. Итог PnL: ${pnlSign}$${trade.netPnlUsdt.toFixed(2)} USDT (${pnlSign}${trade.roePct.toFixed(2)}%)`,
      symbol: trade.symbol,
      botName: trade.botName,
      pnl: trade.netPnlUsdt,
      isUrgent: isSL, // SL is critical, immediate Telegram push
    });

    // Stage 2: Update virtual portfolio ledger & release symbol ownership on full trade close
    const closedVpId = pos.virtualPortfolioId || resolvePortfolioIdForStrategy(pos.botId);
    systemState.virtualPortfolios = applyVirtualPortfolioTradeClose({
      portfolios:
        Array.isArray(systemState.virtualPortfolios) && systemState.virtualPortfolios.length > 0
          ? systemState.virtualPortfolios
          : createDefaultVirtualPortfolios(systemState.capitalUsdt),
      portfolioId: closedVpId,
      strategyId: pos.botId || 'manual',
      symbol: trade.symbol,
      realizedNetPnlUsdt: trade.netPnlUsdt,
      feeUsdt: trade.feeUsdt,
      fundingUsdt: trade.fundingUsdt,
      nowTs: trade.closedAt,
    });
    systemState.positionOwnership = releasePositionOwnership(
      systemState.positionOwnership || [],
      trade.symbol,
      trade.side
    );
    const updatedPortfolios = syncVirtualPortfolioAndOwnershipState();
    const closedVp = updatedPortfolios.find((vp) => vp.id === closedVpId);
    systemState.portfolioLedger = [
      createPortfolioLedgerEntry({
        virtualPortfolioId: closedVpId,
        strategyId: trade.botId,
        symbol: trade.symbol,
        eventType: 'REALIZED_PNL',
        amountUsdt: trade.netPnlUsdt,
        balanceAfterUsdt: closedVp?.allocatedCapitalUsdt ?? currentWalletBalance,
        description: `${reasonLabel} ${trade.side} ${trade.symbol} ($${exitPrice.toFixed(2)}) · комиссия -$${trade.feeUsdt.toFixed(2)}`,
        nowTs: trade.closedAt,
      }),
      ...(systemState.portfolioLedger || []),
    ].slice(0, 300);

    // Stage 5: Parallel isolated Shadow Learning evaluation (never mutates production parameters)
    const matchingCandidates = (systemState.shadowCandidates || []).filter(
      (cand) => cand.baseStrategyId === trade.botId
    );
    if (matchingCandidates.length > 0) {
      const regimeTag = String(systemState.currentMarketRegime || 'RANGE');
      for (const cand of matchingCandidates) {
        const simTrade = simulateShadowTradeResult({
          candidate: cand,
          symbol: trade.symbol,
          side: trade.side,
          regime: regimeTag,
          entryPrice: trade.entryPrice,
          exitPrice: trade.exitPrice,
          qty: trade.qty,
          fundingUsdt: trade.fundingUsdt,
          isOutOfSample: true,
          openedAt: trade.openedAt,
          closedAt: trade.closedAt,
        });
        systemState.shadowTrades = [simTrade, ...(systemState.shadowTrades || [])].slice(0, 300);
        const evalReport = evaluateShadowCandidate({
          candidate: cand,
          trades: systemState.shadowTrades,
          baselineCapitalUsdt: Math.max(10, systemState.capitalUsdt),
          nowTs: trade.closedAt,
        });
        cand.status =
          evalReport.recommendation === 'KEEP'
            ? 'RECOMMEND_KEEP'
            : evalReport.recommendation === 'REJECT'
            ? 'RECOMMEND_REJECT'
            : 'NEEDS_MORE_DATA';
        cand.updatedAt = trade.closedAt;
        systemState.shadowEvaluations = [
          evalReport,
          ...(systemState.shadowEvaluations || []).filter((e) => e.candidateId !== cand.id),
        ].slice(0, 40);
      }
    }
  }

  savePersistedState();
  // Same-bot re-entry cooldown: only a full close (not a partial scale-out) starts the pause.
  if (!isPartial && pos.botId) {
    const reentryCooldownMin = envPositiveNumber('ZIMA_BOT_REENTRY_COOLDOWN_MIN', 45);
    recordBotReentryCooldown(
      botReentryCooldowns,
      String(pos.botId),
      String(pos.symbol),
      Date.now(),
      Math.max(0, reentryCooldownMin) * 60_000
    );
  }

  return trade;
}

export function addBotLog(entry: {
  botId: string;
  botName: string;
  action: 'ORDER_OPEN' | 'TP_HIT' | 'SL_HIT' | 'SCAN_PASS' | 'RISK_GUARD' | 'MANUAL_CLOSE' | 'LIMIT_FILL';
  symbol: string;
  side?: 'LONG' | 'SHORT';
  price?: number;
  pnl?: number;
  message: string;
  rttMs: number;
}) {
  const item: BotLogEntry = {
    id: `log-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    timestamp: Date.now(),
    ...entry,
    botName: sanitizeBotName(entry.botId, entry.botName),
    message: sanitizeCleanText(entry.message),
  };
  systemState.botTradeLogs.unshift(item);
  if (systemState.botTradeLogs.length > 80) {
    systemState.botTradeLogs.pop();
  }
}
