// Trading metrics for the operator: computed from the append-only ledger
// (never reset) plus the AI trade knowledge base. Pure read; no state mutation.
import {
  loadAiTradeKnowledgeStore,
  wilsonWinRateIntervalPct,
  type AiTradeKnowledgeCase,
  type KnowledgeInsight,
} from './ai-trade-knowledge.ts';
import {
  CONFIDENCE_CALIBRATION_MIN_SAMPLE,
  extractCalibrationSamples,
  fitConfidenceCalibration,
  type ConfidenceCalibration,
} from './confidence-calibration.ts';
import { readLedgerEntries, type LedgerDecisionEvent, type LedgerTradeEvent } from './trade-ledger.ts';
import {
  computeCounterfactualStats,
  loadCounterfactualLabels,
  type CounterfactualLabel,
  type CounterfactualStats,
} from './counterfactual-labels.ts';

export interface DecisionBucketMetrics {
  decisions: number;
  approve: number;
  accepted: number;
}

export interface TradeSummaryMetrics {
  count: number;
  wins: number;
  losses: number;
  winRatePct: number;
  winRateLowPct: number;
  winRateHighPct: number;
  netPnlUsdt: number;
  grossPnlUsdt: number;
  feesUsdt: number;
  fundingUsdt: number;
  avgWinUsdt: number;
  avgLossUsdt: number;
  profitFactor: number | null;
  expectancyUsdt: number;
}

export interface TradingMetrics {
  generatedAt: number;
  ledger: {
    decisions: { total: number; approve: number; reject: number; accepted: number };
    decisionsByConfidence: Record<string, DecisionBucketMetrics>;
    trades: TradeSummaryMetrics;
    byBot: Record<string, { trades: number; wins: number; winRatePct: number; netPnlUsdt: number }>;
    byExitReason: Record<string, { count: number; netPnlUsdt: number }>;
  };
  /** Platt calibration fitted on the knowledge cases; null while the sample is too small. */
  calibration: ConfidenceCalibration | null;
  calibrationMinSample: number;
  knowledge: {
    cases: number;
    wins: number;
    losses: number;
    insights: KnowledgeInsight[];
    insightsComputedAt: number;
  };
  /** Counterfactual outcomes of REJECTED decisions (virtual TP/SL path, no trades placed). */
  counterfactual: CounterfactualStats;
}

function confidenceBucket(conf: number): string {
  if (conf < 0.55) return '<0.55';
  if (conf < 0.65) return '0.55–0.65';
  if (conf < 0.75) return '0.65–0.75';
  return '0.75+';
}

const round2 = (n: number): number => Number((Number.isFinite(n) ? n : 0).toFixed(2));

export function summarizeTrades(trades: LedgerTradeEvent[]): TradeSummaryMetrics {
  const n = trades.length;
  const wins = trades.filter((t) => (Number(t.netPnlUsdt) || 0) > 0);
  const losses = trades.filter((t) => (Number(t.netPnlUsdt) || 0) <= 0);
  const net = round2(trades.reduce((a, t) => a + (Number(t.netPnlUsdt) || 0), 0));
  const gross = round2(trades.reduce((a, t) => a + (Number(t.grossPnlUsdt) || 0), 0));
  const fees = round2(trades.reduce((a, t) => a + (Number(t.feeUsdt) || 0), 0));
  const funding = round2(trades.reduce((a, t) => a + (Number(t.fundingUsdt) || 0), 0));
  const winSum = wins.reduce((a, t) => a + (Number(t.netPnlUsdt) || 0), 0);
  const lossSum = losses.reduce((a, t) => a + (Number(t.netPnlUsdt) || 0), 0);
  const winRatePct = n ? Math.round((wins.length / n) * 100) : 0;
  const [winRateLowPct, winRateHighPct] = n ? wilsonWinRateIntervalPct(wins.length, n) : [0, 100];
  return {
    count: n,
    wins: wins.length,
    losses: losses.length,
    winRatePct,
    winRateLowPct,
    winRateHighPct,
    netPnlUsdt: net,
    grossPnlUsdt: gross,
    feesUsdt: fees,
    fundingUsdt: funding,
    avgWinUsdt: wins.length ? round2(winSum / wins.length) : 0,
    avgLossUsdt: losses.length ? round2(lossSum / losses.length) : 0,
    profitFactor: lossSum < 0 ? round2(winSum / Math.abs(lossSum)) : null,
    expectancyUsdt: n ? round2(net / n) : 0,
  };
}

export function buildTradingMetrics(options?: {
  ledgerDir?: string;
  cases?: AiTradeKnowledgeCase[];
  insights?: KnowledgeInsight[];
  insightsComputedAt?: number;
  counterfactualLabels?: CounterfactualLabel[];
  nowMs?: number;
}): TradingMetrics {
  const entries = readLedgerEntries(options?.ledgerDir);
  const decisions = entries.filter((e): e is { kind: 'decision' } & LedgerDecisionEvent => e.kind === 'decision');
  const trades = entries.filter((e): e is { kind: 'trade_closed' } & LedgerTradeEvent => e.kind === 'trade_closed');

  const decisionsByConfidence: Record<string, DecisionBucketMetrics> = {};
  let approve = 0;
  let reject = 0;
  let accepted = 0;
  for (const d of decisions) {
    const bucket = confidenceBucket(Number(d.confidence) || 0);
    const row = (decisionsByConfidence[bucket] ||= { decisions: 0, approve: 0, accepted: 0 });
    row.decisions++;
    if (d.decision === 'APPROVE') {
      approve++;
      row.approve++;
    } else {
      reject++;
    }
    if (d.accepted) {
      accepted++;
      row.accepted++;
    }
  }

  const byBot: TradingMetrics['ledger']['byBot'] = {};
  const byExitReason: TradingMetrics['ledger']['byExitReason'] = {};
  for (const t of trades) {
    const bot = String(t.botId || 'unknown');
    const row = (byBot[bot] ||= { trades: 0, wins: 0, winRatePct: 0, netPnlUsdt: 0 });
    row.trades++;
    if ((Number(t.netPnlUsdt) || 0) > 0) row.wins++;
    row.netPnlUsdt = round2(row.netPnlUsdt + (Number(t.netPnlUsdt) || 0));
    const reason = String(t.exitReason || 'UNKNOWN');
    const er = (byExitReason[reason] ||= { count: 0, netPnlUsdt: 0 });
    er.count++;
    er.netPnlUsdt = round2(er.netPnlUsdt + (Number(t.netPnlUsdt) || 0));
  }
  for (const row of Object.values(byBot)) {
    row.winRatePct = row.trades ? Math.round((row.wins / row.trades) * 100) : 0;
  }

  let cases = options?.cases;
  let insights = options?.insights;
  let insightsComputedAt = options?.insightsComputedAt ?? 0;
  if (!cases) {
    try {
      const store = loadAiTradeKnowledgeStore();
      cases = store.cases;
      insights = store.insights;
      insightsComputedAt = store.insightsComputedAt;
    } catch {
      cases = [];
      insights = [];
    }
  }
  const caseList = cases || [];
  const wins = caseList.filter((c) => c.outcome === 'WIN').length;
  const counterfactual = computeCounterfactualStats(
    options?.counterfactualLabels ?? Object.values(loadCounterfactualLabels())
  );

  return {
    generatedAt: options?.nowMs ?? Date.now(),
    ledger: {
      decisions: { total: decisions.length, approve, reject, accepted },
      decisionsByConfidence,
      trades: summarizeTrades(trades),
      byBot,
      byExitReason,
    },
    calibration: fitConfidenceCalibration(extractCalibrationSamples(caseList)),
    calibrationMinSample: CONFIDENCE_CALIBRATION_MIN_SAMPLE,
    knowledge: {
      cases: caseList.length,
      wins,
      losses: caseList.length - wins,
      insights: insights || [],
      insightsComputedAt,
    },
    counterfactual,
  };
}
