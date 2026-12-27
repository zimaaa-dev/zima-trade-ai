// Append-only ledger of conductor decisions and closed trades.
// Unlike statistics (reset on every deploy), this history is never cleared: it is the
// data set for confidence calibration, drift detection and offline evaluation.
import fs from 'node:fs';
import path from 'node:path';

export interface LedgerDecisionEvent {
  /** Decision id (xaiDecisionId / journal id). */
  id: string;
  ts: number;
  symbol: string;
  side: 'LONG' | 'SHORT';
  decision: 'APPROVE' | 'REJECT';
  confidence: number;
  modelUsed?: string | null;
  reasonRu?: string | null;
  compositeScore?: number | null;
  slDistancePct?: number | null;
  tpDistancePct?: number | null;
  botId?: string | null;
  botName?: string | null;
  marketRegime?: string | null;
  symbolNewsScore?: number | null;
  marketNewsScore?: number | null;
  /** Confidence floor in force at the moment of the decision. */
  confidenceFloor?: number | null;
  /** Calibrated win probability (Platt-scaled confidence); equals confidence while uncalibrated. */
  calibratedWinProb?: number | null;
  /** Number of closed trades the calibration was fitted on (0 = identity fallback). */
  calibrationSample?: number | null;
  /** True when the verdict passed every gate and a real order was attempted. */
  accepted?: boolean;
}

export interface LedgerTradeEvent {
  id: string;
  closedAt: number;
  symbol: string;
  side: 'LONG' | 'SHORT';
  exitReason?: string | null;
  netPnlUsdt?: number | null;
  grossPnlUsdt?: number | null;
  feeUsdt?: number | null;
  fundingUsdt?: number | null;
  roePct?: number | null;
  leverage?: number | null;
  qty?: number | null;
  entryPrice?: number | null;
  exitPrice?: number | null;
  openedAt?: number | null;
  botId?: string | null;
  botName?: string | null;
  exitType?: string | null;
  fillSource?: string | null;
  exchangeFillPrice?: number | null;
  xaiDecisionId?: string | null;
  /** Conductor / news context captured at entry. */
  aiContext?: Record<string, unknown> | null;
}

export type LedgerEntry =
  | ({ kind: 'decision' } & LedgerDecisionEvent)
  | ({ kind: 'trade_closed' } & LedgerTradeEvent);

export function tradeLedgerDir(): string {
  const raw = process.env.ZIMA_LEDGER_DIR;
  return raw && raw.trim() ? raw.trim() : path.join(process.cwd(), 'data', 'ledger');
}

/** Monthly file: ledger-YYYY-MM.jsonl (UTC). */
export function ledgerFilePath(nowMs: number, dir: string = tradeLedgerDir()): string {
  const d = new Date(nowMs);
  const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  return path.join(dir, `ledger-${ym}.jsonl`);
}

/** Appends one JSON line. Never throws: a ledger failure must not affect trading. */
export function appendLedgerEntry(entry: LedgerEntry, dir: string = tradeLedgerDir()): boolean {
  try {
    const at = entry.kind === 'decision' ? entry.ts : entry.closedAt;
    const file = ledgerFilePath(at || Date.now(), dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf-8');
    return true;
  } catch {
    return false;
  }
}

export function appendLedgerDecision(input: LedgerDecisionEvent, dir: string = tradeLedgerDir()): boolean {
  return appendLedgerEntry({ kind: 'decision', ...input }, dir);
}

export function appendLedgerTrade(input: LedgerTradeEvent, dir: string = tradeLedgerDir()): boolean {
  return appendLedgerEntry({ kind: 'trade_closed', ...input }, dir);
}

/** Reads ledger entries (all files in the directory, oldest first). Skips malformed lines. */
// A repeated fresh APPROVE verdict for the same candidate (the order never opened:
// slots full, exchange rejection, order error) must not inflate the "accepted"
// counter in metrics. One accepted episode per symbol+side per window, in memory.
const acceptedEpisodeTs = new Map<string, number>();

export function noteAcceptedEpisode(
  symbol: string,
  side: string,
  nowMs: number,
  windowMs: number
): boolean {
  const key = `${String(symbol || '').toUpperCase()}:${String(side || '').toUpperCase()}`;
  const last = acceptedEpisodeTs.get(key);
  if (last !== undefined && nowMs - last < windowMs) return false;
  if (acceptedEpisodeTs.size > 500) {
    for (const [k, t] of acceptedEpisodeTs) {
      if (nowMs - t >= windowMs) acceptedEpisodeTs.delete(k);
    }
  }
  acceptedEpisodeTs.set(key, nowMs);
  return true;
}

export function resetAcceptedEpisodes(): void {
  acceptedEpisodeTs.clear();
}

export function readLedgerEntries(dir: string = tradeLedgerDir()): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  try {
    if (!fs.existsSync(dir)) return out;
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^ledger-\d{4}-\d{2}\.jsonl$/.test(f))
      .sort();
    for (const f of files) {
      const text = fs.readFileSync(path.join(dir, f), 'utf-8');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object') out.push(parsed as LedgerEntry);
        } catch {
          // skip a torn line
        }
      }
    }
  } catch {
    // best effort
  }
  return out;
}
