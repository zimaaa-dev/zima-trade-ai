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

interface AiTradeKnowledgeFile {
  version: 1;
  updatedAt: number;
  cases: AiTradeKnowledgeCase[];
}

export const AI_TRADE_KNOWLEDGE_MAX_CASES = 300;

export function aiTradeKnowledgeFilePath(): string {
  const envPath = (process.env.ZIMA_AI_KNOWLEDGE_FILE || '').trim();
  return envPath ? envPath : path.resolve(process.cwd(), 'data', 'ai-trade-knowledge.json');
}

export function loadAiTradeKnowledgeCases(filePath?: string): AiTradeKnowledgeCase[] {
  const file = filePath || aiTradeKnowledgeFilePath();
  try {
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<AiTradeKnowledgeFile>;
    return Array.isArray(parsed?.cases)
      ? parsed.cases.filter((c) => c && typeof c.symbol === 'string' && typeof c.id === 'string')
      : [];
  } catch (err) {
    console.warn('[AI knowledge] file unreadable, starting empty:', err);
    return [];
  }
}

function writeAiTradeKnowledgeCases(cases: AiTradeKnowledgeCase[], filePath?: string): void {
  const file = filePath || aiTradeKnowledgeFilePath();
  const payload: AiTradeKnowledgeFile = { version: 1, updatedAt: Date.now(), cases };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmpFile = `${file}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf-8');
  fs.renameSync(tmpFile, file);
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
    writeAiTradeKnowledgeCases(cases, options?.filePath);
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
    writeAiTradeKnowledgeCases(cases, filePath);
  } catch (err) {
    console.warn('[AI knowledge] failed to save backfill:', err);
  }
}

export interface KnowledgeQuery {
  symbol: string;
  side: 'LONG' | 'SHORT';
  marketRegime?: string | null;
  marketNewsScore?: number | null;
  symbolNewsScore?: number | null;
}

export function knowledgeRelevance(c: AiTradeKnowledgeCase, q: KnowledgeQuery): number {
  let score = 0;
  if (c.symbol === q.symbol) score += c.side === q.side ? 4 : 2;
  if (q.marketRegime && c.marketRegime === q.marketRegime) score += 2;
  if (c.side === q.side) score += 1;
  const qNews = q.symbolNewsScore ?? q.marketNewsScore;
  const cNews = c.symbolNewsScore ?? c.marketNewsScore;
  if (typeof qNews === 'number' && typeof cNews === 'number' && qNews !== 0 && cNews !== 0 && Math.sign(qNews) === Math.sign(cNews)) {
    score += 1;
  }
  return score;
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

/**
 * Builds the "past decisions" block injected into the conductor prompt.
 * Empty string when there is nothing to learn from yet.
 */
export function buildKnowledgePromptBlock(cases: AiTradeKnowledgeCase[], q: KnowledgeQuery): string {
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

  const rank = (list: AiTradeKnowledgeCase[]): AiTradeKnowledgeCase[] =>
    list
      .map((c) => ({ c, rel: knowledgeRelevance(c, q) }))
      .sort((a, b) => b.rel - a.rel || (b.c.closedAt || 0) - (a.c.closedAt || 0))
      .slice(0, 3)
      .map((x) => x.c);

  const losers = rank(pool.filter((c) => c.outcome === 'LOSS'));
  if (losers.length > 0) {
    lines.push('Похожие УБЫТОЧНЫЕ входы (не повторяй эти ошибки):');
    for (const c of losers) lines.push(`  - ${describeCaseLine(c)}`);
  }

  const winners = rank(pool.filter((c) => c.outcome === 'WIN')).slice(0, 2);
  if (winners.length > 0) {
    lines.push('Похожие ПРИБЫЛЬНЫЕ входы (этот паттерн сработал):');
    for (const c of winners) lines.push(`  - ${describeCaseLine(c)}`);
  }

  lines.push(
    'Правило: если кандидат похож на убыточный кейс (тот же символ/сторона/режим, негативный новостной фон, слабый compositeScore) — требуй более сильного подтверждения или выбирай REJECT.'
  );
  return lines.join('\n');
}
