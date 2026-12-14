// Conductor entry decider: the LLM conductor is the ONLY entry decision-maker.
// Deterministic code may block (hard safety gates) but never opens a trade by itself.
// Fail-safe: no valid LLM verdict -> no trade.

export interface ConductorCandidateInput {
  symbol: string;
  side: 'LONG' | 'SHORT';
  botId: string;
  botName: string;
  engineType: string;
  compositeScore: number;
  confidenceThreshold: number;
  slDistancePct: number;
  features: {
    obi: number;
    rsi14: number;
    emaTrendBps: number;
    vwapDeviationPct: number;
    spreadBps: number;
    atrPct: number;
    sentimentSignal: number;
    fundingRatePct?: number | null;
  };
  contributions?: Array<{ factor?: string; label?: string; value?: number; score?: number }> | Record<string, number>;
}

export interface ConductorNewsItemInput {
  symbol?: string;
  sentiment?: string;
  sentimentScore?: number;
  strength?: number;
  headline?: string;
  sourceHandle?: string;
  ageMinutes?: number;
}

export interface ConductorMarketContextInput {
  regime?: string | null;
  regimeTitleRu?: string | null;
  marketBreadthPct?: number | null;
  avgAtrPct?: number | null;
  btcChange24hPct?: number | null;
  ethChange24hPct?: number | null;
  solChange24hPct?: number | null;
  primaryEvent?: string | null;
  allowedDirectionMode?: string | null;
  blockedSymbols?: string[];
  policyAdvisories?: string[]; // deterministic policy vetoes demoted to advice for the conductor
  orderFlowAdvisories?: string[]; // public flow slices (liquidations/taker flow/OI/smartmoney), advisory only
  marketNewsScore?: number | null;
  strongestNews?: ConductorNewsItemInput[];
  openPositionsCount: number;
  maxConcurrentPositions?: number | null;
}

export interface ConductorVerdict {
  decision: 'APPROVE' | 'REJECT';
  symbol: string;
  side: 'LONG' | 'SHORT';
  confidence: number; // 0..1
  reasonRu: string;
  riskNoteRu?: string;
  modelUsed?: string;
  rawSource?: string;
  fromCache?: boolean; // true when served from the verdict cooldown cache (no LLM call made)
}

export const CONDUCTOR_MIN_CONFIDENCE = 0.55;

export function buildConductorDecisionPrompt(input: {
  candidate: ConductorCandidateInput;
  market: ConductorMarketContextInput;
}): string {
  const c = input.candidate;
  const m = input.market;
  const newsLines = (m.strongestNews || [])
    .slice(0, 8)
    .map((n, i) => {
      const head = (n.headline || '').slice(0, 180);
      return `${i + 1}. [${n.sourceHandle || '?'}] ${n.symbol || ''} ${n.sentiment || ''} score=${n.sentimentScore ?? '?'} strength=${n.strength ?? '?'} ageMin=${Math.round(n.ageMinutes ?? 0)} — ${head}`;
    })
    .join('\n');
  const contrib = Array.isArray(c.contributions)
    ? c.contributions
        .map((x) => `${x.factor || x.label || '?'}: value=${x.value ?? '?'}, score=${x.score ?? '?'}`)
        .join('; ')
    : c.contributions
      ? JSON.stringify(c.contributions).slice(0, 400)
      : 'нет данных';

  return [
    'Ты — ИИ-дирижёр торговой системы. Ты ЕДИНСТВЕННЫЙ, кто решает, входить ли в сделку.',
    'Детерминированные правила лишь отобрали кандидата и посчитали факторы; они НЕ принимают решение.',
    'Оцени кандидата по всем данным ниже: факторы, режим рынка, новости, открытые позиции.',
    'Сильные свежие новости по этому символу — весомый аргумент; слабый/противоречивый контекст — повод отказать.',
    'Отвечай ТОЛЬКО одним JSON-объектом, без текста вокруг:',
    '{"decision":"APPROVE|REJECT","symbol":"<символ кандидата>","side":"LONG|SHORT","confidence":0.0-1.0,"reasonRu":"кратко по-русски, почему так","riskNoteRu":"главный риск сделки по-русски"}',
    'APPROVE разрешён только для данного символа и стороны. При сомнении — REJECT.',
    '',
    `КАНДИДАТ: ${c.symbol} ${c.side} (стратегия ${c.botName} [${c.engineType}], бот ${c.botId})`,
    `compositeScore=${c.compositeScore.toFixed(3)} порогСтратегии=${c.confidenceThreshold.toFixed(3)} slDistancePct=${c.slDistancePct}`,
    `OBI=${c.features.obi.toFixed(3)} RSI14=${c.features.rsi14.toFixed(1)} EMAtrendBps=${c.features.emaTrendBps.toFixed(1)} VWAPdevPct=${c.features.vwapDeviationPct.toFixed(2)} spreadBps=${c.features.spreadBps.toFixed(1)} atrPct=${c.features.atrPct.toFixed(2)} sentimentSignal=${c.features.sentimentSignal.toFixed(2)} fundingPct=${c.features.fundingRatePct ?? 'n/a'}`,
    `вклады факторов: ${contrib}`,
    '',
    `РЫНОК: режим=${m.regime || '?'} (${m.regimeTitleRu || ''}), событие=${m.primaryEvent || '?'} допустимыеНаправления=${m.allowedDirectionMode || '?'}`,
    `ширина рынка=${m.marketBreadthPct ?? '?'}% среднийATR=${m.avgAtrPct ?? '?'}% BTC24h=${m.btcChange24hPct ?? '?'}% ETH24h=${m.ethChange24hPct ?? '?'}% SOL24h=${m.solChange24hPct ?? '?'}%`,
    `заблокированные символы по политике дирижёра: ${(m.blockedSymbols || []).join(', ') || 'нет'}`,
    (m.policyAdvisories && m.policyAdvisories.length > 0)
      ? `ПРЕДУПРЕЖДЕНИЯ детерминированных фильтров по этому кандидату (учти при решении, но решение — за тобой): ${m.policyAdvisories.join('; ')}`
      : 'предупреждений детерминированных фильтров по кандидату нет',
    (m.orderFlowAdvisories && m.orderFlowAdvisories.length > 0)
      ? `ПОТОК И КОНСЕНСУС (публичные данные OKX по кандидату, справочно): ${m.orderFlowAdvisories.join('; ')}`
      : 'потоковых данных по кандидату нет',
    `открыто позиций: ${m.openPositionsCount} (лимит ${m.maxConcurrentPositions ?? '?'})`,
    `новостной скор рынка=${m.marketNewsScore ?? '?'}`,
    '',
    'СИЛЬНЕЙШИЕ СВЕЖИЕ НОВОСТИ (сортировка по силе, не терялись при сканировании):',
    newsLines || 'нет',
  ].join('\n');
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1));
          return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function parseConductorVerdict(
  text: string,
  expected: { symbol: string; side: 'LONG' | 'SHORT' },
  meta?: { modelUsed?: string; source?: string }
): ConductorVerdict | null {
  const obj = extractJsonObject(String(text || ''));
  if (!obj) return null;
  const decisionRaw = String(obj.decision || '').toUpperCase().trim();
  if (decisionRaw !== 'APPROVE' && decisionRaw !== 'REJECT') return null;
  const symbol = String(obj.symbol || '').toUpperCase().trim();
  const sideRaw = String(obj.side || '').toUpperCase().trim();
  if (sideRaw !== 'LONG' && sideRaw !== 'SHORT') return null;
  const confRaw = Number(obj.confidence);
  const confidence = Number.isFinite(confRaw) ? Math.min(1, Math.max(0, confRaw)) : 0;
  const reasonRu = String(obj.reasonRu || obj.reason || '').slice(0, 300);
  const riskNoteRu = obj.riskNoteRu ? String(obj.riskNoteRu).slice(0, 300) : undefined;
  // A verdict for another instrument/direction is never applied to this candidate.
  if (symbol && symbol !== expected.symbol.toUpperCase()) return null;
  if (sideRaw !== expected.side) return null;
  return {
    decision: decisionRaw,
    symbol: expected.symbol.toUpperCase(),
    side: sideRaw,
    confidence,
    reasonRu: reasonRu || (decisionRaw === 'APPROVE' ? 'Дирижёр одобрил вход' : 'Дирижёр отклонил вход'),
    riskNoteRu,
    modelUsed: meta?.modelUsed,
    rawSource: meta?.source,
  };
}

export function verdictAllowsTrade(
  verdict: ConductorVerdict | null,
  expected: { symbol: string; side: 'LONG' | 'SHORT' }
): boolean {
  if (!verdict) return false;
  return (
    verdict.decision === 'APPROVE' &&
    verdict.symbol === expected.symbol.toUpperCase() &&
    verdict.side === expected.side &&
    verdict.confidence >= CONDUCTOR_MIN_CONFIDENCE
  );
}

// Verdict cooldown cache: scans repeat every few seconds, so without it the same
// symbol+side would burn an LLM call per scan. REJECT is cached for 3 min, a missing
// verdict (LLM down/garbage) for 30 s. APPROVE is never cached: it must be fresh.
// Key is symbol|side — the verdict is market-driven, not bot-specific.
export const CONDUCTOR_REJECT_COOLDOWN_MS = 180_000;
export const CONDUCTOR_NO_VERDICT_COOLDOWN_MS = 30_000;

export interface ConductorVerdictCacheEntry {
  verdict: ConductorVerdict | null;
  expiresAt: number;
}
export type ConductorVerdictCache = Map<string, ConductorVerdictCacheEntry>;

export function createConductorVerdictCache(): ConductorVerdictCache {
  return new Map();
}

export function conductorVerdictCacheKey(symbol: string, side: 'LONG' | 'SHORT'): string {
  return `${symbol.toUpperCase()}|${side}`;
}

// Returns undefined on cache miss/expiry, null for a cached "no verdict", or the
// cached REJECT verdict (flagged fromCache).
export function getCachedConductorVerdict(
  cache: ConductorVerdictCache,
  symbol: string,
  side: 'LONG' | 'SHORT',
  nowMs: number = Date.now()
): ConductorVerdict | null | undefined {
  const key = conductorVerdictCacheKey(symbol, side);
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (nowMs >= entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  return entry.verdict ? { ...entry.verdict, fromCache: true } : null;
}

export function rememberConductorVerdict(
  cache: ConductorVerdictCache,
  symbol: string,
  side: 'LONG' | 'SHORT',
  verdict: ConductorVerdict | null,
  nowMs: number = Date.now()
): void {
  const ttl = verdict
    ? verdict.decision === 'REJECT'
      ? CONDUCTOR_REJECT_COOLDOWN_MS
      : 0
    : CONDUCTOR_NO_VERDICT_COOLDOWN_MS;
  if (ttl <= 0) return;
  cache.set(conductorVerdictCacheKey(symbol, side), { verdict, expiresAt: nowMs + ttl });
  if (cache.size > 500) {
    for (const [k, e] of cache) if (nowMs >= e.expiresAt) cache.delete(k);
  }
}

// Risk sizing by conductor confidence: a bare-minimum APPROVE risks half,
// a confident one risks the bot's full budget.
/** Minimum conductor confidence for a REAL order. Below this an APPROVE is
 * journaled/paper-tracked only (verdict stats keep learning, no capital at risk):
 * sub-0.75 approvals sit at ~zero gross expectancy, so fees/slippage make them
 * net-negative in practice. */
export const CONDUCTOR_REAL_ENTRY_MIN_CONFIDENCE = 0.75;

export function confidenceAllowsRealEntry(confidence: number): boolean {
  return Number.isFinite(confidence) && confidence >= CONDUCTOR_REAL_ENTRY_MIN_CONFIDENCE;
}

export function confidenceRiskMultiplier(confidence: number): number {
  if (!Number.isFinite(confidence)) return 0.5;
  if (confidence >= 0.8) return 1;
  if (confidence >= 0.65) return 0.75;
  return 0.5;
}

// Verdict journal with paper tracking: every fresh verdict is recorded and its
// candidate is tracked virtually with the bot's SL/TP distances, so we can measure
// whether REJECTs actually avoid losers and APPROVEs pick winners.
export type ConductorPaperOutcome = 'OPEN' | 'TP' | 'SL' | 'EXPIRED';

export interface ConductorJournalEntry {
  id: string;
  ts: number;
  symbol: string;
  side: 'LONG' | 'SHORT';
  decision: 'APPROVE' | 'REJECT';
  confidence: number;
  reasonRu: string;
  modelUsed?: string;
  compositeScore: number;
  entryPrice: number;
  slDistancePct: number;
  tpDistancePct: number;
  outcome: ConductorPaperOutcome;
  resolvedAt?: number;
  exitPrice?: number;
  pnlPct?: number;
  bestPnlPct: number;
  worstPnlPct: number;
  policyAdvisory?: string;
  orderFlowAdvisory?: string; // joined order-flow/smartmoney slices the conductor saw (traceability)
}

export const CONDUCTOR_PAPER_TTL_MS = 24 * 60 * 60 * 1000;

export function paperPnlPct(side: 'LONG' | 'SHORT', entryPrice: number, price: number): number {
  if (!(entryPrice > 0) || !(price > 0)) return 0;
  const raw = ((price - entryPrice) / entryPrice) * 100;
  return side === 'LONG' ? raw : -raw;
}

// Updates extremes and resolves the paper entry when TP/SL/TTL is hit.
// Returns true when the entry became resolved on this tick.
export function updatePaperEntry(entry: ConductorJournalEntry, price: number, nowMs: number): boolean {
  if (entry.outcome !== 'OPEN') return false;
  const pnl = paperPnlPct(entry.side, entry.entryPrice, price);
  entry.bestPnlPct = Math.max(entry.bestPnlPct, pnl);
  entry.worstPnlPct = Math.min(entry.worstPnlPct, pnl);
  let outcome: ConductorPaperOutcome | null = null;
  if (entry.tpDistancePct > 0 && pnl >= entry.tpDistancePct) outcome = 'TP';
  else if (entry.slDistancePct > 0 && pnl <= -entry.slDistancePct) outcome = 'SL';
  else if (nowMs - entry.ts >= CONDUCTOR_PAPER_TTL_MS) outcome = 'EXPIRED';
  if (!outcome) return false;
  entry.outcome = outcome;
  entry.resolvedAt = nowMs;
  entry.exitPrice = price;
  entry.pnlPct = pnl;
  return true;
}

export interface ConductorJournalSummary {
  total: number;
  approves: number;
  rejects: number;
  open: number;
  resolved: number;
  tpCount: number;
  slCount: number;
  expiredCount: number;
  approveWinRatePct: number | null;
  rejectWouldWinRatePct: number | null;
  approveAvgPnlPct: number | null;
  rejectAvgPnlPct: number | null;
}

export function summarizeConductorJournal(entries: ConductorJournalEntry[]): ConductorJournalSummary {
  const stat = (decision: 'APPROVE' | 'REJECT') => {
    const done = entries.filter((e) => e.decision === decision && e.outcome !== 'OPEN');
    const wins = done.filter((e) => e.outcome === 'TP').length;
    const pnls = done.filter((e) => typeof e.pnlPct === 'number').map((e) => e.pnlPct as number);
    return {
      winRatePct: done.length > 0 ? Number(((wins / done.length) * 100).toFixed(1)) : null,
      avgPnlPct: pnls.length > 0 ? Number((pnls.reduce((a, b) => a + b, 0) / pnls.length).toFixed(2)) : null,
    };
  };
  const ap = stat('APPROVE');
  const rj = stat('REJECT');
  return {
    total: entries.length,
    approves: entries.filter((e) => e.decision === 'APPROVE').length,
    rejects: entries.filter((e) => e.decision === 'REJECT').length,
    open: entries.filter((e) => e.outcome === 'OPEN').length,
    resolved: entries.filter((e) => e.outcome !== 'OPEN').length,
    tpCount: entries.filter((e) => e.outcome === 'TP').length,
    slCount: entries.filter((e) => e.outcome === 'SL').length,
    expiredCount: entries.filter((e) => e.outcome === 'EXPIRED').length,
    approveWinRatePct: ap.winRatePct,
    rejectWouldWinRatePct: rj.winRatePct,
    approveAvgPnlPct: ap.avgPnlPct,
    rejectAvgPnlPct: rj.avgPnlPct,
  };
}
