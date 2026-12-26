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
  kronosAdvisory?: string | null; // Kronos K-line model forecast line (sidecar), advisory only
  macroAdvisory?: string | null; // macro backdrop (Fear&Greed, DXY, VIX, S&P500), advisory only
  marketNewsScore?: number | null;
  /** Compact summary of similar past real trades (AI trade knowledge base). */
  knowledgeBlock?: string | null;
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

// Confidence threshold for an APPROVE verdict. Overridable via ZIMA_CONDUCTOR_MIN_CONFIDENCE so the
// threshold can be recalibrated from .env after accumulating a decision window without a code change.
// 0.65 default: own trade history shows the 0.55–0.65 confidence band is loss-making
// (17% wins, -21 USDT) while 0.75+ is profitable (60% wins, +32 USDT).
const envMinConfidence = Number(process.env.ZIMA_CONDUCTOR_MIN_CONFIDENCE);
export const CONDUCTOR_MIN_CONFIDENCE =
  Number.isFinite(envMinConfidence) && envMinConfidence > 0 && envMinConfidence < 1 ? envMinConfidence : 0.65;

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
    `confidence — уверенность по шкале 0..1: ${CONDUCTOR_MIN_CONFIDENCE.toFixed(2)} и выше — достаточно оснований для входа; ниже — выбирай REJECT.`,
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
    m.kronosAdvisory
      ? `ПРОГНОЗ KRONOS (модель, обученная на свечах; справочно): ${m.kronosAdvisory}`
      : 'прогноза Kronos по кандидату нет',
    m.macroAdvisory
      ? `МАКРО-ФОН (справочно, общерыночный контекст): ${m.macroAdvisory}`
      : 'макро-фон недоступен',
    `открыто позиций: ${m.openPositionsCount} (лимит ${m.maxConcurrentPositions ?? '?'})`,
    `новостной скор рынка=${m.marketNewsScore ?? '?'}`,
    '',
    'СИЛЬНЕЙШИЕ СВЕЖИЕ НОВОСТИ (сортировка по силе, не терялись при сканировании):',
    newsLines || 'нет',
    ...(m.knowledgeBlock
      ? [
          '',
          'БАЗА ЗНАНИЙ: ПРОШЛЫЕ РЕШЕНИЯ И РЕАЛЬНЫЕ СДЕЛКИ (учись на них, не повторяй убыточные входы):',
          m.knowledgeBlock,
        ]
      : []),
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
 * journaled/paper-tracked only (verdict stats keep learning, no capital at risk).
 * 0.5 is the data-collection default: a 0.75 gate let only ~5 orders through in
 * two days, too few to tell anything. Override with ZIMA_REAL_MIN_CONFIDENCE. */
export const CONDUCTOR_REAL_ENTRY_MIN_CONFIDENCE = 0.5;

export function realEntryMinConfidence(): number {
  const raw = Number(process.env.ZIMA_REAL_MIN_CONFIDENCE);
  return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : CONDUCTOR_REAL_ENTRY_MIN_CONFIDENCE;
}

export function confidenceAllowsRealEntry(
  confidence: number,
  minConfidence: number = CONDUCTOR_REAL_ENTRY_MIN_CONFIDENCE
): boolean {
  return Number.isFinite(confidence) && confidence >= minConfidence;
}

export function confidenceRiskMultiplier(confidence: number): number {
  if (!Number.isFinite(confidence)) return 0.5;
  if (confidence >= 0.8) return 1;
  if (confidence >= 0.65) return 0.75;
  return 0.5;
}

// Very-high conductor confidence unlocks 10x leverage. Measured GigaChat APPROVE
// confidences top out near 0.79, so 0.75 is the top tier in practice; override
// with ZIMA_HIGH_CONF_LEVERAGE_MIN. Sizing stays risk-based — leverage only
// lowers the margin a position locks, never its stop risk.
export const CONDUCTOR_HIGH_CONF_LEVERAGE_MIN = 0.75;
export const CONDUCTOR_HIGH_CONF_LEVERAGE = 10;

export function highConfidenceLeverageMin(): number {
  const raw = Number(process.env.ZIMA_HIGH_CONF_LEVERAGE_MIN);
  return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : CONDUCTOR_HIGH_CONF_LEVERAGE_MIN;
}

export function resolveEntryLeverage(params: {
  confidence: number | null;
  baseLeverage: number;
  instrumentMaxLeverage?: number;
  highConfidenceMin?: number;
}): number {
  const base = Math.max(1, Math.min(20, Math.round(Number(params.baseLeverage) || 4)));
  const threshold = params.highConfidenceMin ?? highConfidenceLeverageMin();
  const conf = params.confidence;
  if (conf == null || !Number.isFinite(conf) || conf < threshold) return base;
  const instCap = Math.max(1, Math.floor(Number(params.instrumentMaxLeverage) || CONDUCTOR_HIGH_CONF_LEVERAGE));
  return Math.max(base, Math.min(CONDUCTOR_HIGH_CONF_LEVERAGE, instCap));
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
  /** Paper outcomes of TP/SL-ratio variants (key = tpSlRatio, e.g. '1.5'); all share the bot's SL distance. */
  variantOutcomes?: Record<string, ConductorPaperOutcome>;
  /** Market regime tag at verdict time (primaryEvent) for trend-alignment slicing. */
  marketRegime?: string;
  /** Kronos sidecar forecast the conductor saw (numbers only) — lets the policy lab test its value. */
  kronosExpectedMovePct?: number;
  kronosProbUpPct?: number;
  kronosDirection?: 'UP' | 'DOWN' | 'FLAT';
}

export const CONDUCTOR_PAPER_TTL_MS = 24 * 60 * 60 * 1000;

export function paperPnlPct(side: 'LONG' | 'SHORT', entryPrice: number, price: number): number {
  if (!(entryPrice > 0) || !(price > 0)) return 0;
  const raw = ((price - entryPrice) / entryPrice) * 100;
  return side === 'LONG' ? raw : -raw;
}

// TP/SL-ratio variants of the same paper entry: same SL distance, different TP
// multiple. One verdict then answers "what if TP were 1.0R / 2.5R" without extra trades.
export const CONDUCTOR_PAPER_TP_SL_VARIANTS = [1.0, 1.5, 2.0, 2.5] as const;

export function createPaperVariantOutcomes(): Record<string, ConductorPaperOutcome> {
  const out: Record<string, ConductorPaperOutcome> = {};
  for (const r of CONDUCTOR_PAPER_TP_SL_VARIANTS) out[String(r)] = 'OPEN';
  return out;
}

/** True while the base entry or any of its ratio variants is still unresolved. */
export function paperEntryStillTracking(entry: ConductorJournalEntry): boolean {
  if (entry.outcome === 'OPEN') return true;
  return Boolean(entry.variantOutcomes && Object.values(entry.variantOutcomes).some((v) => v === 'OPEN'));
}

function advancePaperVariants(entry: ConductorJournalEntry, pnl: number, nowMs: number): boolean {
  if (!entry.variantOutcomes) return false;
  const expired = nowMs - entry.ts >= CONDUCTOR_PAPER_TTL_MS;
  let changed = false;
  for (const r of CONDUCTOR_PAPER_TP_SL_VARIANTS) {
    const key = String(r);
    const cur = entry.variantOutcomes[key];
    if (cur && cur !== 'OPEN') continue;
    const tpDistance = entry.slDistancePct * r;
    if (entry.slDistancePct > 0 && pnl <= -entry.slDistancePct) entry.variantOutcomes[key] = 'SL';
    else if (tpDistance > 0 && pnl >= tpDistance) entry.variantOutcomes[key] = 'TP';
    else if (expired) entry.variantOutcomes[key] = 'EXPIRED';
    else continue;
    changed = true;
  }
  return changed;
}

// Updates extremes and resolves the paper entry when TP/SL/TTL is hit.
// Returns true when anything changed (base resolution or variant progress) so
// the caller knows to persist state.
export function updatePaperEntry(entry: ConductorJournalEntry, price: number, nowMs: number): boolean {
  const pnl = paperPnlPct(entry.side, entry.entryPrice, price);
  let changed = false;
  if (entry.outcome === 'OPEN') {
    entry.bestPnlPct = Math.max(entry.bestPnlPct, pnl);
    entry.worstPnlPct = Math.min(entry.worstPnlPct, pnl);
    let outcome: ConductorPaperOutcome | null = null;
    if (entry.tpDistancePct > 0 && pnl >= entry.tpDistancePct) outcome = 'TP';
    else if (entry.slDistancePct > 0 && pnl <= -entry.slDistancePct) outcome = 'SL';
    else if (nowMs - entry.ts >= CONDUCTOR_PAPER_TTL_MS) outcome = 'EXPIRED';
    if (outcome) {
      entry.outcome = outcome;
      entry.resolvedAt = nowMs;
      entry.exitPrice = price;
      entry.pnlPct = pnl;
      changed = true;
    }
  }
  if (advancePaperVariants(entry, pnl, nowMs)) changed = true;
  return changed;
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

// Policy lab: replays every paper-tracked APPROVE across a grid of
// (confidence threshold x TP/SL ratio) variants and trend alignment, so the
// winning policy is read off data instead of guessed.
const CONDUCTOR_BULLISH_REGIMES = new Set(['BULL_EXPANSION', 'BTC_BOUNCE_REVERSAL']);
const CONDUCTOR_BEARISH_REGIMES = new Set(['MARKET_FLUSH_SHORT']);

export function conductorTrendAlignment(
  side: 'LONG' | 'SHORT',
  regime?: string
): 'aligned' | 'counter' | null {
  if (!regime) return null;
  const bullish = CONDUCTOR_BULLISH_REGIMES.has(regime);
  const bearish = CONDUCTOR_BEARISH_REGIMES.has(regime);
  if (side === 'LONG') return bullish ? 'aligned' : bearish ? 'counter' : null;
  return bearish ? 'aligned' : bullish ? 'counter' : null;
}

export const CONDUCTOR_POLICY_LAB_THRESHOLDS = [0.5, 0.6, 0.7, 0.75] as const;

export interface ConductorPolicyLabRow {
  threshold: number;
  tpSlRatio: number;
  trades: number;
  tp: number;
  sl: number;
  winRatePct: number | null;
  /** Mean gross result per trade: +SL*ratio on TP, -SL on SL (fees excluded). */
  expectancyPct: number | null;
}

export interface ConductorPolicyLabTrendRow {
  mode: 'aligned' | 'counter';
  tpSlRatio: number;
  trades: number;
  tp: number;
  sl: number;
  winRatePct: number | null;
}

export interface ConductorPolicyLab {
  thresholds: number[];
  ratios: number[];
  rows: ConductorPolicyLabRow[];
  trendRows: ConductorPolicyLabTrendRow[];
  entriesWithVariants: number;
}

function tallyVariantOutcomes(
  entries: ConductorJournalEntry[],
  ratio: number
): { trades: number; tp: number; sl: number; winRatePct: number | null; expectancyPct: number | null } {
  let tp = 0;
  let sl = 0;
  let pnlSum = 0;
  for (const e of entries) {
    if (e.decision !== 'APPROVE') continue;
    const out = e.variantOutcomes?.[String(ratio)];
    if (out === 'TP') {
      tp += 1;
      pnlSum += e.slDistancePct * ratio;
    } else if (out === 'SL') {
      sl += 1;
      pnlSum -= e.slDistancePct;
    }
  }
  const trades = tp + sl;
  return {
    trades,
    tp,
    sl,
    winRatePct: trades > 0 ? Number(((tp / trades) * 100).toFixed(1)) : null,
    expectancyPct: trades > 0 ? Number((pnlSum / trades).toFixed(2)) : null,
  };
}

export function summarizeConductorPolicyLab(entries: ConductorJournalEntry[]): ConductorPolicyLab {
  const tracked = entries.filter((e) => e.variantOutcomes);
  const rows: ConductorPolicyLabRow[] = [];
  for (const threshold of CONDUCTOR_POLICY_LAB_THRESHOLDS) {
    const pool = tracked.filter((e) => e.confidence >= threshold);
    for (const ratio of CONDUCTOR_PAPER_TP_SL_VARIANTS) {
      rows.push({ threshold, tpSlRatio: ratio, ...tallyVariantOutcomes(pool, ratio) });
    }
  }
  const baseThreshold = CONDUCTOR_POLICY_LAB_THRESHOLDS[0];
  const basePool = tracked.filter((e) => e.confidence >= baseThreshold);
  const trendRows: ConductorPolicyLabTrendRow[] = [];
  for (const mode of ['aligned', 'counter'] as const) {
    const pool = basePool.filter((e) => conductorTrendAlignment(e.side, e.marketRegime) === mode);
    for (const ratio of CONDUCTOR_PAPER_TP_SL_VARIANTS) {
      const t = tallyVariantOutcomes(pool, ratio);
      trendRows.push({ mode, tpSlRatio: ratio, trades: t.trades, tp: t.tp, sl: t.sl, winRatePct: t.winRatePct });
    }
  }
  return {
    thresholds: [...CONDUCTOR_POLICY_LAB_THRESHOLDS],
    ratios: [...CONDUCTOR_PAPER_TP_SL_VARIANTS],
    rows,
    trendRows,
    entriesWithVariants: tracked.length,
  };
}
