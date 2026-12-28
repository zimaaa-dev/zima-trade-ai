// Counterfactual labelling of REJECTED conductor decisions.
// For every REJECT in the append-only ledger the OKX price path after the decision
// is checked: would the trade have reached TP or SL first within the horizon?
// No trades are placed and nothing here feeds live trading — it measures missed
// signals and multiplies the labelled history (~30× more labels than closed trades).
// Virtual outcomes ignore slippage and fees, so they are never mixed into the
// real-PnL statistics or the confidence calibration.
import fs from 'fs';
import path from 'path';
import { readLedgerEntries } from './trade-ledger.ts';
import { fetchOkxPublicJson, toOkxSwapInstId } from './okx-market.ts';

export type CounterfactualOutcome = 'TP_FIRST' | 'SL_FIRST' | 'NO_HIT';

export interface CounterfactualBar {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface CounterfactualLabel {
  id: string;
  ts: number;
  symbol: string;
  side: 'LONG' | 'SHORT';
  confidence: number | null;
  slDistancePct: number;
  tpDistancePct: number;
  entryPrice: number;
  outcome: CounterfactualOutcome;
  barsObserved: number;
  evaluatedAt: number;
}

export interface CounterfactualConfidenceBucket {
  bucket: string;
  evaluated: number;
  tpFirst: number;
  slFirst: number;
}

export interface CounterfactualStats {
  evaluated: number;
  tpFirst: number;
  slFirst: number;
  noHit: number;
  /** TP-first share among decisions that reached one of the two barriers (missed winners). */
  missedWinRatePct: number | null;
  byConfidence: CounterfactualConfidenceBucket[];
}

export interface CounterfactualLabelStore {
  version: 1;
  updatedAt: number;
  labels: Record<string, CounterfactualLabel>;
}

/** How long after the decision the price path is followed (longest observed real hold ≈ 19 h). */
export const COUNTERFACTUAL_HORIZON_MS = 24 * 3600_000;
/** Decisions younger than this are not evaluated yet: the horizon has not elapsed. */
export const COUNTERFACTUAL_MIN_AGE_MS = COUNTERFACTUAL_HORIZON_MS + 5 * 60_000;
export const COUNTERFACTUAL_MAX_LABELS = 20_000;
export const COUNTERFACTUAL_LOOKBACK_MS = 14 * 24 * 3600_000;
const SYMBOLS_PER_RUN = 4;
const BAR_MS = 5 * 60_000;
const OKX_HISTORY_BAR = '5m';
const PAGE_LIMIT = 100;
const MAX_PAGES = 80;
const PAGE_DELAY_MS = 160;
const CONFIDENCE_BUCKETS: Array<[string, number, number]> = [
  ['<0.50', 0, 0.5],
  ['0.50-0.65', 0.5, 0.65],
  ['>=0.65', 0.65, 1.01],
];

export function counterfactualLabelsFilePath(): string {
  const envPath = (process.env.ZIMA_COUNTERFACTUAL_FILE || '').trim();
  return envPath ? envPath : path.resolve(process.cwd(), 'data', 'counterfactual-labels.json');
}

export function loadCounterfactualLabels(filePath: string = counterfactualLabelsFilePath()): Record<string, CounterfactualLabel> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const labels = parsed && typeof parsed.labels === 'object' && parsed.labels ? parsed.labels : {};
    return labels as Record<string, CounterfactualLabel>;
  } catch {
    return {};
  }
}

export function saveCounterfactualLabels(
  labels: Record<string, CounterfactualLabel>,
  filePath: string = counterfactualLabelsFilePath()
): void {
  try {
    const ordered = Object.values(labels)
      .filter((l) => l && typeof l.id === 'string')
      .sort((a, b) => (b.ts || 0) - (a.ts || 0))
      .slice(0, COUNTERFACTUAL_MAX_LABELS);
    const kept: Record<string, CounterfactualLabel> = {};
    for (const l of ordered) kept[l.id] = l;
    const payload: CounterfactualLabelStore = { version: 1, updatedAt: Date.now(), labels: kept };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpFile = `${filePath}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf-8');
    fs.renameSync(tmpFile, filePath);
  } catch (err) {
    console.warn('[counterfactual] failed to save labels:', err);
  }
}

/**
 * Checks one decision against the price path. `bars` must be sorted by ts ascending.
 * Entry is the close of the last candle that opened at or before the decision; the path
 * starts at the next candle. When TP and SL are both inside one candle the bar order is
 * unknown, so SL is assumed first (conservative).
 */
export function evaluateCounterfactualDecision(
  d: { id: string; ts: number; side: 'LONG' | 'SHORT'; slDistancePct?: number | null; tpDistancePct?: number | null },
  bars: CounterfactualBar[],
  horizonMs: number = COUNTERFACTUAL_HORIZON_MS
): { outcome: CounterfactualOutcome; entryPrice: number; barsObserved: number } | null {
  const slPct = Number(d.slDistancePct) / 100;
  const tpPct = Number(d.tpDistancePct) / 100;
  if (!(slPct > 0) || !(tpPct > 0)) return null;
  let entryIdx = -1;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].ts <= d.ts) entryIdx = i;
    else break;
  }
  if (entryIdx < 0) return null;
  const entryPrice = bars[entryIdx].close;
  if (!(entryPrice > 0)) return null;
  const tpPrice = d.side === 'LONG' ? entryPrice * (1 + tpPct) : entryPrice * (1 - tpPct);
  const slPrice = d.side === 'LONG' ? entryPrice * (1 - slPct) : entryPrice * (1 + slPct);
  const endTs = d.ts + horizonMs;
  let observed = 0;
  for (let i = entryIdx + 1; i < bars.length; i++) {
    const b = bars[i];
    if (b.ts > endTs) break;
    observed++;
    const hitTp = d.side === 'LONG' ? b.high >= tpPrice : b.low <= tpPrice;
    const hitSl = d.side === 'LONG' ? b.low <= slPrice : b.high >= slPrice;
    if (hitSl) return { outcome: 'SL_FIRST', entryPrice, barsObserved: observed };
    if (hitTp) return { outcome: 'TP_FIRST', entryPrice, barsObserved: observed };
  }
  return { outcome: 'NO_HIT', entryPrice, barsObserved: observed };
}

export function computeCounterfactualStats(labels: CounterfactualLabel[]): CounterfactualStats {
  let tpFirst = 0;
  let slFirst = 0;
  let noHit = 0;
  const byConfidence: CounterfactualConfidenceBucket[] = CONFIDENCE_BUCKETS.map(([bucket]) => ({
    bucket,
    evaluated: 0,
    tpFirst: 0,
    slFirst: 0,
  }));
  for (const l of labels) {
    if (l.outcome === 'TP_FIRST') tpFirst++;
    else if (l.outcome === 'SL_FIRST') slFirst++;
    else noHit++;
    if (typeof l.confidence === 'number' && Number.isFinite(l.confidence)) {
      const idx = CONFIDENCE_BUCKETS.findIndex(([, lo, hi]) => l.confidence! >= lo && l.confidence! < hi);
      if (idx >= 0) {
        const b = byConfidence[idx];
        b.evaluated++;
        if (l.outcome === 'TP_FIRST') b.tpFirst++;
        else if (l.outcome === 'SL_FIRST') b.slFirst++;
      }
    }
  }
  const decided = tpFirst + slFirst;
  return {
    evaluated: labels.length,
    tpFirst,
    slFirst,
    noHit,
    missedWinRatePct: decided ? Number(((tpFirst / decided) * 100).toFixed(1)) : null,
    byConfidence,
  };
}

/**
 * Pages OKX history-candles backwards from endTs and returns bars in [startTs, endTs],
 * sorted ascending. Empty array on failure (the caller retries on the next run).
 */
export async function fetchOkxHistoryBars(
  instId: string,
  startTs: number,
  endTs: number,
  fetchPage: (pathAndQuery: string) => Promise<{ ok: boolean; data: any }> = (p) => fetchOkxPublicJson(p, 6000),
  pageDelayMs: number = PAGE_DELAY_MS
): Promise<CounterfactualBar[]> {
  const byTs = new Map<number, CounterfactualBar>();
  let cursor = endTs;
  let pages = 0;
  while (cursor > startTs && pages < MAX_PAGES) {
    pages++;
    const query =
      `/api/v5/market/history-candles?instId=${encodeURIComponent(instId)}&bar=${OKX_HISTORY_BAR}` +
      `&after=${cursor}&limit=${PAGE_LIMIT}`;
    const { ok, data } = await fetchPage(query);
    const rows: string[][] = ok && Array.isArray(data?.data) ? data.data : [];
    if (!rows.length) break;
    let oldest = Infinity;
    for (const row of rows) {
      const ts = Number(row[0]);
      if (!Number.isFinite(ts)) continue;
      if (ts < oldest) oldest = ts;
      if (ts < startTs || ts > endTs) continue;
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      if (!(open > 0) || !(high > 0) || !(low > 0) || !(close > 0)) continue;
      byTs.set(ts, { ts, open, high, low, close });
    }
    if (rows.length < PAGE_LIMIT || !Number.isFinite(oldest) || oldest >= cursor) break;
    cursor = oldest;
    if (pageDelayMs > 0 && cursor > startTs) await new Promise((r) => setTimeout(r, pageDelayMs));
  }
  return [...byTs.values()].sort((a, b) => a.ts - b.ts);
}

interface PendingDecision {
  id: string;
  ts: number;
  symbol: string;
  side: 'LONG' | 'SHORT';
  confidence: number | null;
  slDistancePct: number;
  tpDistancePct: number;
}

export function collectPendingCounterfactualDecisions(
  entries: Array<{ kind?: string; [k: string]: any }>,
  labels: Record<string, CounterfactualLabel>,
  now: number
): { pending: PendingDecision[]; wheelMs: number } {
  const cutoff = now - COUNTERFACTUAL_MIN_AGE_MS;
  const oldest = now - COUNTERFACTUAL_LOOKBACK_MS;
  const pending: PendingDecision[] = [];
  let oldestMs = Infinity;
  for (const e of entries) {
    if (!e || e.kind !== 'decision' || e.decision !== 'REJECT') continue;
    const id = typeof e.id === 'string' ? e.id : '';
    const symbol = typeof e.symbol === 'string' ? e.symbol : '';
    const side = e.side === 'LONG' || e.side === 'SHORT' ? e.side : null;
    const ts = Number(e.ts);
    const sl = Number(e.slDistancePct);
    const tp = Number(e.tpDistancePct);
    if (!id || !symbol || !side || !Number.isFinite(ts) || ts > cutoff || ts < oldest) continue;
    if (!(sl > 0) || !(tp > 0)) continue;
    if (labels[id]) continue;
    const conf = Number(e.confidence);
    pending.push({
      id,
      ts,
      symbol,
      side,
      confidence: Number.isFinite(conf) ? conf : null,
      slDistancePct: sl,
      tpDistancePct: tp,
    });
    if (ts < oldestMs) oldestMs = ts;
  }
  return { pending, wheelMs: Number.isFinite(oldestMs) ? oldestMs : now };
}

let counterfactualRunActive = false;

export interface CounterfactualRunResult {
  evaluated: number;
  symbolsProcessed: number;
  pending: number;
  skipped?: string;
}

/**
 * Evaluates up to SYMBOLS_PER_RUN symbols per call (oldest pending first, batched candle
 * requests per symbol); the rest is picked up on the following runs.
 */
export async function runCounterfactualLabeling(now: number = Date.now()): Promise<CounterfactualRunResult> {
  if (counterfactualRunActive) return { evaluated: 0, symbolsProcessed: 0, pending: 0, skipped: 'busy' };
  counterfactualRunActive = true;
  try {
    const labels = loadCounterfactualLabels();
    const entries = readLedgerEntries() as Array<{ kind?: string; [k: string]: any }>;
    const { pending, wheelMs } = collectPendingCounterfactualDecisions(entries, labels, now);
    if (!pending.length) return { evaluated: 0, symbolsProcessed: 0, pending: 0 };
    const bySymbol = new Map<string, PendingDecision[]>();
    for (const d of pending) {
      const list = bySymbol.get(d.symbol);
      if (list) list.push(d);
      else bySymbol.set(d.symbol, [d]);
    }
    // Oldest pending first, so the backfill walks the ledger chronologically.
    const symbols = [...bySymbol.entries()]
      .sort((a, b) => Math.min(...a[1].map((d) => d.ts)) - Math.min(...b[1].map((d) => d.ts)))
      .slice(0, SYMBOLS_PER_RUN);
    let evaluated = 0;
    for (const [symbol, decisions] of symbols) {
      const startTs = Math.min(...decisions.map((d) => d.ts)) - 2 * BAR_MS;
      const endTs = Math.min(now, Math.max(...decisions.map((d) => d.ts)) + COUNTERFACTUAL_HORIZON_MS + BAR_MS);
      const bars = await fetchOkxHistoryBars(toOkxSwapInstId(symbol), startTs, endTs);
      if (!bars.length) continue;
      for (const d of decisions) {
        const res = evaluateCounterfactualDecision(d, bars);
        if (!res) continue;
        labels[d.id] = {
          id: d.id,
          ts: d.ts,
          symbol: d.symbol,
          side: d.side,
          confidence: d.confidence,
          slDistancePct: d.slDistancePct,
          tpDistancePct: d.tpDistancePct,
          entryPrice: res.entryPrice,
          outcome: res.outcome,
          barsObserved: res.barsObserved,
          evaluatedAt: now,
        };
        evaluated++;
      }
    }
    if (evaluated > 0) {
      saveCounterfactualLabels(labels);
      console.log(`[counterfactual] labelled ${evaluated} rejected decisions, ${pending.length - evaluated} pending (wheel ${new Date(wheelMs).toISOString()})`);
    }
    return { evaluated, symbolsProcessed: symbols.length, pending: pending.length - evaluated };
  } catch (err) {
    console.warn('[counterfactual] run failed:', err);
    return { evaluated: 0, symbolsProcessed: 0, pending: 0, skipped: 'error' };
  } finally {
    counterfactualRunActive = false;
  }
}
