// AI trade knowledge base: every closed real trade is stored together with the
// conductor verdict that opened it (confidence, reason, news scores, regime,
// features, exit, PnL). The conductor prompt receives a compact slice of
// similar past cases, so the model learns from its own approvals and mistakes.
import fs from 'node:fs';
import path from 'node:path';

export interface AiTradeKnowledgeCase {
  id: string;
  decisionId?: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  botId: string;
  botName: string;
  openedAt: number;
  closedAt: number;
  exitReason: string;
  netPnlUsdt: number;
  outcome: 'WIN' | 'LOSS';
  leverage?: number;
  /** Conductor context captured at entry (null for trades opened before this base existed). */
  confidence?: number | null;
  modelUsed?: string | null;
  reasonRu?: string | null;
  riskNoteRu?: string | null;
  marketRegime?: string | null;
  marketNewsScore?: number | null;
  symbolNewsScore?: number | null;
  topNews?: string | null;
  compositeScore?: number | null;
  slDistancePct?: number | null;
  tpDistancePct?: number | null;
  features?: {
    obi?: number;
    rsi14?: number;
    emaTrendBps?: number;
    vwapDevPct?: number;
    atrPct?: number;
    spreadBps?: number;
  } | null;
}

export interface KnowledgeInsight {
  key: string;
  kind: 'SYMBOL_SIDE' | 'REGIME' | 'NEWS_BIAS' | 'CONFIDENCE';
  label: string;
  side?: 'LONG' | 'SHORT';
  symbol?: string;
  trades: number;
  wins: number;
  winRatePct: number;
  /** 95% Wilson score interval of the win rate, percent. Shows how much the sample can be trusted. */
  winRateLowPct?: number;
  winRateHighPct?: number;
  netPnlUsdt: number;
  verdict: 'WORKS' | 'FAILS' | 'NEUTRAL';
  /** Ready-to-prompt Russian conclusion. Re-derived from the cases on every save. */
  statement: string;
  updatedAt: number;
}

export interface AiTradeKnowledgeStore {
  cases: AiTradeKnowledgeCase[];
  insights: KnowledgeInsight[];
  insightsComputedAt: number;
}

interface AiTradeKnowledgeFile {
  version: 1 | 2;
  updatedAt: number;
  insights?: KnowledgeInsight[];
  insightsComputedAt?: number;
  insightsVersion?: number;
  cases: AiTradeKnowledgeCase[];
}

export const AI_TRADE_KNOWLEDGE_MAX_CASES = 300;
/** Minimum closed trades before a grouping is stated as a conclusion. */
export const KNOWLEDGE_INSIGHT_MIN_SAMPLE = 3;
/** Bump when the conclusion rules change: stored insights are then re-derived. */
export const KNOWLEDGE_INSIGHTS_VERSION = 3;

/** 95% Wilson score interval for a win rate (wins out of trades), in percent. */
export function wilsonWinRateIntervalPct(wins: number, trades: number, z = 1.96): [number, number] {
  if (!Number.isFinite(wins) || !Number.isFinite(trades) || trades <= 0) return [0, 100];
  const p = Math.min(1, Math.max(0, wins / trades));
  const z2 = z * z;
  const denom = 1 + z2 / trades;
  const centre = (p + z2 / (2 * trades)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / trades + z2 / (4 * trades * trades))) / denom;
  return [Math.round(Math.max(0, centre - half) * 100), Math.round(Math.min(1, centre + half) * 100)];
}

export function aiTradeKnowledgeFilePath(): string {
  const envPath = (process.env.ZIMA_AI_KNOWLEDGE_FILE || '').trim();
  return envPath ? envPath : path.resolve(process.cwd(), 'data', 'ai-trade-knowledge.json');
}

export function loadAiTradeKnowledgeStore(filePath?: string): AiTradeKnowledgeStore {
  const file = filePath || aiTradeKnowledgeFilePath();
  const empty: AiTradeKnowledgeStore = { cases: [], insights: [], insightsComputedAt: 0 };
  try {
    if (!fs.existsSync(file)) return empty;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<AiTradeKnowledgeFile>;
    const cases = Array.isArray(parsed?.cases)
      ? parsed.cases.filter((c) => c && typeof c.symbol === 'string' && typeof c.id === 'string')
      : [];
    const stored = Array.isArray(parsed?.insights) ? (parsed.insights as KnowledgeInsight[]) : [];
    // Conclusions are refreshable: re-derive them when they are missing or stale.
    const computedAt = typeof parsed?.insightsComputedAt === 'number' ? parsed.insightsComputedAt : 0;
    const fresh =
      stored.length > 0 &&
      computedAt > 0 &&
      parsed?.insightsVersion === KNOWLEDGE_INSIGHTS_VERSION &&
      Number(parsed?.updatedAt) >= computedAt
        ? stored
        : deriveKnowledgeInsights(cases);
    return { cases, insights: fresh, insightsComputedAt: computedAt };
  } catch (err) {
    console.warn('[AI knowledge] file unreadable, starting empty:', err);
    return empty;
  }
}

export function loadAiTradeKnowledgeCases(filePath?: string): AiTradeKnowledgeCase[] {
  return loadAiTradeKnowledgeStore(filePath).cases;
}

function writeAiTradeKnowledgeStore(store: AiTradeKnowledgeStore, filePath?: string): void {
  const file = filePath || aiTradeKnowledgeFilePath();
  const payload: AiTradeKnowledgeFile = {
    version: 2,
    updatedAt: Date.now(),
    insights: store.insights,
    insightsComputedAt: store.insightsComputedAt,
    insightsVersion: KNOWLEDGE_INSIGHTS_VERSION,
    cases: store.cases,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmpFile = `${file}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf-8');
  fs.renameSync(tmpFile, file);
}


// ---------------------------------------------------------------------------
// Lightweight feature vector + cosine similarity (no dependencies, no ML
// runtime): every case and every live candidate become a ~15-dim numeric
// vector; retrieval picks past trades that look most like the current setup.
// ---------------------------------------------------------------------------
export interface KnowledgeFeatureView {
  symbol?: string;
  side: 'LONG' | 'SHORT';
  marketRegime?: string | null;
  marketNewsScore?: number | null;
  symbolNewsScore?: number | null;
  confidence?: number | null;
  compositeScore?: number | null;
  slDistancePct?: number | null;
  tpDistancePct?: number | null;
  features?: AiTradeKnowledgeCase['features'] | null;
}

export type KnowledgeVector = Array<number | null>;

const BULLISH_TREND_REGIMES = new Set(['BULL_EXPANSION', 'BTC_BOUNCE_REVERSAL']);
const BEARISH_TREND_REGIMES = new Set(['MARKET_FLUSH_SHORT']);

const clampNum = (v: unknown, lo: number, hi: number): number | null => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.max(lo, Math.min(hi, v));
};

export function encodeKnowledgeVector(input: KnowledgeFeatureView): KnowledgeVector {
  const f = input.features || {};
  const regime = input.marketRegime || null;
  const regimeDir = regime
    ? BULLISH_TREND_REGIMES.has(regime)
      ? 1
      : BEARISH_TREND_REGIMES.has(regime)
      ? -1
      : 0
    : null;
  const regimeKnown = regime ? 1 : null;
  const rsi = typeof f.rsi14 === 'number' ? clampNum((f.rsi14 - 50) / 25, -1, 1) : null;
  const ema = typeof f.emaTrendBps === 'number' ? Math.tanh(f.emaTrendBps / 25) : null;
  return [
    input.side === 'LONG' ? 1 : -1,
    typeof input.confidence === 'number' ? clampNum((input.confidence - 0.6) * 3, -1.5, 1.5) : null,
    clampNum((input.compositeScore ?? NaN) * 2, -2, 2),
    clampNum(input.symbolNewsScore, -1, 1),
    clampNum(input.marketNewsScore, -1, 1),
    clampNum(f.obi, -1, 1),
    rsi,
    ema,
    clampNum((f.vwapDevPct ?? NaN) * 2, -2, 2),
    clampNum(f.atrPct, 0, 5),
    clampNum(input.slDistancePct, 0, 5),
    clampNum(input.tpDistancePct, 0, 10),
    regimeDir,
    regimeKnown,
    clampNum(f.spreadBps !== undefined ? f.spreadBps / 5 : NaN, 0, 3),
  ];
}

export function cosineSimilarity(a: KnowledgeVector, b: KnowledgeVector): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  let shared = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const x = a[i];
    const y = b[i];
    if (typeof x !== 'number' || typeof y !== 'number') continue;
    dot += x * y;
    na += x * x;
    nb += y * y;
    shared += 1;
  }
  if (shared < 3 || na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** Case viewed as a vector input (missing fields stay null and are skipped). */
function caseFeatureView(c: AiTradeKnowledgeCase): KnowledgeFeatureView {
  return {
    symbol: c.symbol,
    side: c.side,
    marketRegime: c.marketRegime ?? null,
    marketNewsScore: c.marketNewsScore ?? null,
    symbolNewsScore: c.symbolNewsScore ?? null,
    confidence: c.confidence ?? null,
    compositeScore: c.compositeScore ?? null,
    slDistancePct: c.slDistancePct ?? null,
    tpDistancePct: c.tpDistancePct ?? null,
    features: c.features ?? null,
  };
}

/**
 * Similarity = cosine of feature vectors + small explicit bonuses for exact
 * symbol/side/regime match, so "same coin, same direction" wins ties.
 */
export function knowledgeSimilarity(c: AiTradeKnowledgeCase, q: KnowledgeQuery): number {
  const cos = cosineSimilarity(encodeKnowledgeVector(caseFeatureView(c)), encodeKnowledgeVector(q));
  let bonus = 0;
  if (c.symbol === q.symbol) bonus += c.side === q.side ? 0.25 : 0.12;
  if (q.marketRegime && c.marketRegime === q.marketRegime) bonus += 0.08;
  return cos + bonus;
}

export interface RankedKnowledgeCase {
  case: AiTradeKnowledgeCase;
  similarity: number;
}

export function rankSimilarCases(
  cases: AiTradeKnowledgeCase[],
  q: KnowledgeQuery,
  limit: number
): RankedKnowledgeCase[] {
  return cases
    .map((c) => ({ case: c, similarity: knowledgeSimilarity(c, q) }))
    .sort((a, b) => b.similarity - a.similarity || (b.case.closedAt || 0) - (a.case.closedAt || 0))
    .slice(0, Math.max(0, limit));
}


// ---------------------------------------------------------------------------
// Conclusions ("выводы"): grouped statistics re-derived from the cases on
// every save, so they refine as new trades arrive and are never frozen.
// A grouping is only stated as a conclusion once it has enough trades.
// ---------------------------------------------------------------------------
function groupInsights(
  kind: KnowledgeInsight['kind'],
  key: string,
  label: string,
  list: AiTradeKnowledgeCase[],
  extra: Partial<Pick<KnowledgeInsight, 'side' | 'symbol'>>,
  nowMs: number
): KnowledgeInsight | null {
  if (list.length < KNOWLEDGE_INSIGHT_MIN_SAMPLE) return null;
  const wins = list.filter((c) => c.outcome === 'WIN').length;
  const net = Number(list.reduce((acc, c) => acc + (Number(c.netPnlUsdt) || 0), 0).toFixed(2));
  const winRatePct = Math.round((wins / list.length) * 100);
  // Verdict needs the winrate AND the money outcome to agree: 33% wins can still be
  // profitable with wide TP, and 60% wins can still lose money. Disagreement = NEUTRAL
  // with an explicit warning instead of a false label.
  const lowWinRate = winRatePct <= 40;
  const highWinRate = winRatePct >= 60;
  const verdict: KnowledgeInsight['verdict'] =
    highWinRate && net > 0
      ? 'WORKS'
      : lowWinRate && net < 0
      ? 'FAILS'
      : 'NEUTRAL';
  const tail =
    verdict === 'WORKS'
      ? 'паттерн работает — можно входить увереннее'
      : verdict === 'FAILS'
      ? 'паттерн убыточен — избегай таких входов или требуй подтверждения'
      : lowWinRate && net >= 0
      ? 'винрейт низкий, но итог в плюсе за счёт крупных прибыльных сделок — входы рискованные, нужна сильная уверенность'
      : highWinRate && net <= 0
      ? 'винрейт высокий, но итог в минусе — прибыльные сделки мелкие, убыточные крупные, следи за TP/SL'
      : 'статистика нейтральная — решай по другим факторам';
  const [winRateLowPct, winRateHighPct] = wilsonWinRateIntervalPct(wins, list.length);
  return {
    key,
    kind,
    label,
    ...extra,
    trades: list.length,
    wins,
    winRatePct,
    winRateLowPct,
    winRateHighPct,
    netPnlUsdt: net,
    verdict,
    statement: `${label}: ${list.length} сделок, прибыльных ${winRatePct}%, итог ${fmtSigned(net)} USDT — ${tail} (95% ДИ винрейта ${winRateLowPct}–${winRateHighPct}%).`,
    updatedAt: nowMs,
  };
}

export function deriveKnowledgeInsights(
  cases: AiTradeKnowledgeCase[],
  nowMs: number = Date.now()
): KnowledgeInsight[] {
  const pool = (cases || []).filter((c) => Boolean(c && c.symbol));
  const out: KnowledgeInsight[] = [];

  // 1. Per symbol + side
  const symbolSide = new Map<string, AiTradeKnowledgeCase[]>();
  for (const c of pool) {
    const key = `${c.symbol}:${c.side}`;
    const arr = symbolSide.get(key) || [];
    arr.push(c);
    symbolSide.set(key, arr);
  }
  for (const [key, list] of symbolSide) {
    const [symbol, side] = key.split(':') as [string, 'LONG' | 'SHORT'];
    const ins = groupInsights('SYMBOL_SIDE', `SYMBOL_SIDE:${key}`, `${symbol} ${side}`, list, { symbol, side }, nowMs);
    if (ins) out.push(ins);
  }

  // 2. Per market regime
  const regime = new Map<string, AiTradeKnowledgeCase[]>();
  for (const c of pool) {
    if (!c.marketRegime) continue;
    const arr = regime.get(c.marketRegime) || [];
    arr.push(c);
    regime.set(c.marketRegime, arr);
  }
  for (const [reg, list] of regime) {
    const ins = groupInsights('REGIME', `REGIME:${reg}`, `Режим рынка ${reg}`, list, {}, nowMs);
    if (ins) out.push(ins);
  }

  // 3. News bias at entry, split by side
  for (const side of ['LONG', 'SHORT'] as const) {
    const withNews = pool.filter((c) => c.side === side && typeof c.symbolNewsScore === 'number');
    const neg = withNews.filter((c) => (c.symbolNewsScore as number) <= -0.4);
    const pos = withNews.filter((c) => (c.symbolNewsScore as number) >= 0.4);
    const mid = withNews.filter(
      (c) => (c.symbolNewsScore as number) > -0.4 && (c.symbolNewsScore as number) < 0.4
    );
    const buckets: Array<[AiTradeKnowledgeCase[], string, string]> = [
      [neg, `NEWS_BIAS:${side}:NEG`, `${side} при негативном новостном фоне по монете (score ≤ −0.40)`],
      [pos, `NEWS_BIAS:${side}:POS`, `${side} при позитивном новостном фоне по монете (score ≥ 0.40)`],
      [mid, `NEWS_BIAS:${side}:MID`, `${side} при нейтральном новостном фоне по монете`],
    ];
    for (const [list, key, label] of buckets) {
      const ins = groupInsights('NEWS_BIAS', key, label, list, { side }, nowMs);
      if (ins) out.push(ins);
    }
  }

  // 4. Conductor confidence buckets
  const confBuckets: Array<[number, number, string]> = [
    [0.55, 0.65, '0.55–0.65'],
    [0.65, 0.75, '0.65–0.75'],
    [0.75, 1.01, '0.75+'],
  ];
  for (const [lo, hi, label] of confBuckets) {
    const list = pool.filter(
      (c) => typeof c.confidence === 'number' && c.confidence >= lo && c.confidence < hi
    );
    const ins = groupInsights('CONFIDENCE', `CONFIDENCE:${label}`, `Уверенность дирижёра ${label}`, list, {}, nowMs);
    if (ins) out.push(ins);
  }

  return out.sort((a, b) => b.trades - a.trades || a.key.localeCompare(b.key));
}

/** Picks the conclusions that matter for the live candidate. */
export function selectRelevantInsights(insights: KnowledgeInsight[], q: KnowledgeQuery): KnowledgeInsight[] {
  const qSide = q.side;
  const qNews = q.symbolNewsScore;
  const qNewsBucket =
    typeof qNews === 'number' ? (qNews <= -0.4 ? 'NEG' : qNews >= 0.4 ? 'POS' : 'MID') : null;
  const picked: KnowledgeInsight[] = [];
  for (const ins of insights || []) {
    if (ins.kind === 'SYMBOL_SIDE') {
      if (ins.symbol === q.symbol && ins.side === qSide) picked.push(ins);
    } else if (ins.kind === 'REGIME') {
      if (q.marketRegime && ins.key === `REGIME:${q.marketRegime}`) picked.push(ins);
    } else if (ins.kind === 'NEWS_BIAS') {
      if (ins.side === qSide && qNewsBucket && ins.key === `NEWS_BIAS:${qSide}:${qNewsBucket}`) picked.push(ins);
    } else if (ins.kind === 'CONFIDENCE') {
      picked.push(ins);
    }
  }
  const verdictRank = { FAILS: 0, WORKS: 1, NEUTRAL: 2 } as const;
  return picked
    .sort((a, b) => verdictRank[a.verdict] - verdictRank[b.verdict] || b.trades - a.trades)
    .slice(0, 6);
}


const KNOWLEDGE_CONFIDENCE_BUCKETS: Array<[string, number, number]> = [
  ['0.55–0.65', 0.55, 0.65],
  ['0.65–0.75', 0.65, 0.75],
  ['0.75+', 0.75, 1],
];

/** Fewer closed trades than this in a confidence bucket and it cannot move the floor. */
export const KNOWLEDGE_ADAPTIVE_MIN_SAMPLE = 8;

/**
 * Confidence floor implied by the accumulated evidence: a confidence bucket concluded as
 * FAILS (with enough trades) lifts the floor to the top edge of that bucket, but only while
 * the next bucket up has enough evidence and is not itself failing. The top bucket failing
 * never blocks trading (that would be a halt switch, not a threshold).
 */
export function adaptiveMinConfidence(insights: KnowledgeInsight[], base: number): number {
  let floor = base;
  for (let i = 0; i < KNOWLEDGE_CONFIDENCE_BUCKETS.length - 1; i++) {
    const [label, , hi] = KNOWLEDGE_CONFIDENCE_BUCKETS[i];
    const ins = (insights || []).find((x) => x.key === `CONFIDENCE:${label}`);
    if (!ins || ins.verdict !== 'FAILS' || ins.trades < KNOWLEDGE_ADAPTIVE_MIN_SAMPLE) continue;
    const nextLabel = KNOWLEDGE_CONFIDENCE_BUCKETS[i + 1][0];
    const next = (insights || []).find((x) => x.key === `CONFIDENCE:${nextLabel}`);
    if (!next || next.verdict === 'FAILS' || next.trades < KNOWLEDGE_ADAPTIVE_MIN_SAMPLE) continue;
    floor = Math.max(floor, hi);
  }
  return Math.min(1, Number(floor.toFixed(4)));
}

const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const shortStr = (v: unknown, max = 400): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;

/** Appends a case (deduplicated by id), keeps the newest maxCases and persists. Never throws. */
export function recordAiTradeKnowledgeCase(
  rawCase: Omit<AiTradeKnowledgeCase, 'outcome'> & { outcome?: 'WIN' | 'LOSS' },
  options?: { filePath?: string; maxCases?: number }
): AiTradeKnowledgeCase | null {
  try {
    const entry: AiTradeKnowledgeCase = {
      ...rawCase,
      outcome: rawCase.netPnlUsdt >= 0 ? 'WIN' : 'LOSS',
    };
    const maxCases = options?.maxCases ?? AI_TRADE_KNOWLEDGE_MAX_CASES;
    const existing = loadAiTradeKnowledgeCases(options?.filePath).filter((c) => c.id !== entry.id);
    const cases = [entry, ...existing].sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0)).slice(0, maxCases);
    const now = Date.now();
    writeAiTradeKnowledgeStore(
      { cases, insights: deriveKnowledgeInsights(cases, now), insightsComputedAt: now },
      options?.filePath
    );
    return entry;
  } catch (err) {
    console.warn('[AI knowledge] failed to record case:', err);
    return null;
  }
}

/** Builds a knowledge case from a closed trade plus the aiContext captured on the position at entry. */
export function buildKnowledgeCaseFromTrade(
  trade: {
    id: string;
    xaiDecisionId?: string;
    symbol: string;
    side: 'LONG' | 'SHORT';
    botId?: string;
    botName?: string;
    openedAt?: number;
    closedAt?: number;
    exitReason?: string;
    netPnlUsdt?: number;
    leverage?: number;
  },
  aiContext?: Record<string, any> | null
): Omit<AiTradeKnowledgeCase, 'outcome'> {
  const ctx = aiContext || {};
  const feat = ctx.features && typeof ctx.features === 'object' ? ctx.features : null;
  return {
    id: String(trade.id),
    decisionId: trade.xaiDecisionId ? String(trade.xaiDecisionId) : undefined,
    symbol: String(trade.symbol || ''),
    side: trade.side === 'SHORT' ? 'SHORT' : 'LONG',
    botId: String(trade.botId || 'manual'),
    botName: String(trade.botName || ''),
    openedAt: Number(trade.openedAt) || 0,
    closedAt: Number(trade.closedAt) || Date.now(),
    exitReason: String(trade.exitReason || 'UNKNOWN'),
    netPnlUsdt: Number(Number(trade.netPnlUsdt) || 0),
    leverage: numOrNull(trade.leverage) ?? undefined,
    confidence: numOrNull(ctx.confidence),
    modelUsed: shortStr(ctx.modelUsed, 80),
    reasonRu: shortStr(ctx.reasonRu, 400),
    riskNoteRu: shortStr(ctx.riskNoteRu, 300),
    marketRegime: shortStr(ctx.marketRegime, 60),
    marketNewsScore: numOrNull(ctx.marketNewsScore),
    symbolNewsScore: numOrNull(ctx.symbolNewsScore),
    topNews: shortStr(ctx.topNews, 300),
    compositeScore: numOrNull(ctx.compositeScore),
    slDistancePct: numOrNull(ctx.slDistancePct),
    tpDistancePct: numOrNull(ctx.tpDistancePct),
    features: feat
      ? {
          obi: numOrNull(feat.obi) ?? undefined,
          rsi14: numOrNull(feat.rsi14) ?? undefined,
          emaTrendBps: numOrNull(feat.emaTrendBps) ?? undefined,
          vwapDevPct: numOrNull(feat.vwapDevPct) ?? undefined,
          atrPct: numOrNull(feat.atrPct) ?? undefined,
          spreadBps: numOrNull(feat.spreadBps) ?? undefined,
        }
      : null,
  };
}

/**
 * Backfills the knowledge base from already closed real trades, joining each
 * trade to the conductor journal APPROVE that produced it (same symbol/side,
 * nearest verdict before the trade opened within 60 minutes).
 */
export function backfillKnowledgeCasesFromHistory(params: {
  closedTrades: Array<any>;
  conductorJournal: Array<any>;
  existingCases: AiTradeKnowledgeCase[];
}): AiTradeKnowledgeCase[] {
  const have = new Set(params.existingCases.map((c) => c.id));
  const journal = (params.conductorJournal || []).filter(
    (e) => e && e.decision === 'APPROVE' && typeof e.ts === 'number'
  );
  const added: AiTradeKnowledgeCase[] = [];
  for (const t of params.closedTrades || []) {
    if (!t || !t.id || have.has(t.id) || !t.openedAt) continue;
    if (String(t.mode || 'LIVE') === 'SHADOW') continue;
    let best: any = null;
    let bestGap = 60 * 60 * 1000;
    for (const e of journal) {
      if (e.symbol !== t.symbol || e.side !== t.side) continue;
      const gap = Number(t.openedAt) - Number(e.ts);
      if (gap >= -60_000 && gap < bestGap) {
        best = e;
        bestGap = Math.abs(gap);
      }
    }
    const built = buildKnowledgeCaseFromTrade(t, best
      ? {
          confidence: best.confidence,
          modelUsed: best.modelUsed,
          reasonRu: best.reasonRu,
          riskNoteRu: best.riskNoteRu,
          marketRegime: best.marketRegime,
          compositeScore: best.compositeScore,
          slDistancePct: best.slDistancePct,
          tpDistancePct: best.tpDistancePct,
        }
      : null);
    added.push({ ...built, outcome: built.netPnlUsdt >= 0 ? 'WIN' : 'LOSS' });
  }
  const merged = [...added, ...params.existingCases].sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
  return merged.slice(0, AI_TRADE_KNOWLEDGE_MAX_CASES);
}

/** Latest stats archive snapshot (written before a statistics reset), if any. */
export function loadLatestArchivedStatsSnapshot(): { closedTrades: any[]; conductorJournal: any[] } | null {
  try {
    const dir = path.resolve(process.cwd(), 'data', 'stats-archive');
    if (!fs.existsSync(dir)) return null;
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('stats-') && f.endsWith('.json'))
      .map((f) => path.join(dir, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const file of files) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
        if (Array.isArray(parsed?.closedTrades) && parsed.closedTrades.length > 0) {
          return {
            closedTrades: parsed.closedTrades,
            conductorJournal: Array.isArray(parsed.conductorJournal) ? parsed.conductorJournal : [],
          };
        }
      } catch {
        // try the next snapshot
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function saveAiTradeKnowledgeCases(cases: AiTradeKnowledgeCase[], filePath?: string): void {
  try {
    const now = Date.now();
    writeAiTradeKnowledgeStore(
      { cases, insights: deriveKnowledgeInsights(cases, now), insightsComputedAt: now },
      filePath
    );
  } catch (err) {
    console.warn('[AI knowledge] failed to save backfill:', err);
  }
}

function formatCaseDate(ts: number): string {
  try {
    return new Date(ts).toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(ts).toISOString().slice(5, 16);
  }
}

const fmtScore = (v: number | null | undefined): string => (typeof v === 'number' ? v.toFixed(2) : '?');
const fmtSigned = (v: number, digits = 2): string => `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;
const clip = (s: string | null | undefined, max: number): string => {
  const t = (s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

function describeCaseLine(c: AiTradeKnowledgeCase): string {
  const parts: string[] = [];
  parts.push(`${formatCaseDate(c.closedAt)} ${c.symbol} ${c.side}`);
  parts.push(`conf=${typeof c.confidence === 'number' ? c.confidence.toFixed(2) : '?'}`);
  parts.push(`режим=${c.marketRegime || '?'}`);
  parts.push(`новости(монета=${fmtScore(c.symbolNewsScore)}, рынок=${fmtScore(c.marketNewsScore)})`);
  parts.push(`→ ${c.exitReason} ${fmtSigned(c.netPnlUsdt)} USDT`);
  if (c.reasonRu) parts.push(`вход: «${clip(c.reasonRu, 120)}»`);
  if (c.topNews) parts.push(`новость: «${clip(c.topNews, 90)}»`);
  return parts.join(' ');
}

export interface KnowledgeQuery extends KnowledgeFeatureView {
  symbol: string;
  side: 'LONG' | 'SHORT';
}

/**
 * Builds the "past decisions" block injected into the conductor prompt:
 * totals, relevant conclusions, vector-similar losing/winning cases and a rule.
 * Empty string when there is nothing to learn from yet.
 */
export function buildKnowledgePromptBlock(
  cases: AiTradeKnowledgeCase[],
  q: KnowledgeQuery,
  insights?: KnowledgeInsight[]
): string {
  const pool = (cases || []).filter((c) => Boolean(c && c.symbol));
  if (pool.length === 0) return '';
  const lines: string[] = [];

  const stat = (list: AiTradeKnowledgeCase[]): string => {
    const wins = list.filter((c) => c.outcome === 'WIN').length;
    const net = list.reduce((acc, c) => acc + (Number(c.netPnlUsdt) || 0), 0);
    const wr = list.length > 0 ? Math.round((wins / list.length) * 100) : 0;
    return `${list.length} шт., winrate ${wr}%, PnL ${fmtSigned(net)} USDT`;
  };

  lines.push(`Всего закрытых сделок в базе: ${stat(pool)}.`);

  const sameSymSide = pool.filter((c) => c.symbol === q.symbol && c.side === q.side);
  if (sameSymSide.length > 0) lines.push(`По кандидату ${q.symbol} ${q.side}: ${stat(sameSymSide)}.`);

  const sameSym = pool.filter((c) => c.symbol === q.symbol);
  if (sameSym.length > sameSymSide.length) lines.push(`По ${q.symbol} в обе стороны: ${stat(sameSym)}.`);

  if (q.marketRegime) {
    const regime = pool.filter((c) => c.marketRegime === q.marketRegime);
    if (regime.length > 0) lines.push(`В режиме ${q.marketRegime}: ${stat(regime)}.`);
  }

  // Conclusions derived from accumulated trades; refine on every new closed trade.
  const allInsights = Array.isArray(insights) ? insights : deriveKnowledgeInsights(pool);
  const relevantInsights = selectRelevantInsights(allInsights, q);
  if (relevantInsights.length > 0) {
    lines.push('ВЫВОДЫ ПО НАКОПЛЕННЫМ СДЕЛКАМ (авто-пересчёт; уточняются по мере новых сделок):');
    for (const ins of relevantInsights) lines.push(`  - ${ins.statement}`);
  }

  const losers = rankSimilarCases(pool.filter((c) => c.outcome === 'LOSS'), q, 3).map((r) => r.case);
  if (losers.length > 0) {
    lines.push('Похожие УБЫТОЧНЫЕ входы (векторная близость; не повторяй эти ошибки):');
    for (const c of losers) lines.push(`  - ${describeCaseLine(c)}`);
  }

  const winners = rankSimilarCases(pool.filter((c) => c.outcome === 'WIN'), q, 2).map((r) => r.case);
  if (winners.length > 0) {
    lines.push('Похожие ПРИБЫЛЬНЫЕ входы (этот паттерн сработал):');
    for (const c of winners) lines.push(`  - ${describeCaseLine(c)}`);
  }

  lines.push(
    'Правило: если кандидат похож на убыточный кейс или попадает под вывод «паттерн убыточен» — требуй более сильного подтверждения или выбирай REJECT.'
  );
  return lines.join('\n');
}
