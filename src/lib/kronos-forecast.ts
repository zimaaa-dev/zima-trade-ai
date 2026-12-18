// Kronos K-line forecast (sidecar): pure parsing/formatting helpers.
// The forecast is an advisory feature for the conductor and the paper journal — never a trade signal by itself.

export type KronosDirection = 'UP' | 'DOWN' | 'FLAT';

export interface KronosForecast {
  symbol: string;
  atMs: number;
  model: string;
  device: string | null;
  bars: number;
  predLenBars: number;
  lastClose: number;
  predictedClose: number;
  expectedMovePct: number;
  probUpPct: number;
  direction: KronosDirection;
  samples: number;
  latencyMs: number;
}

export const KRONOS_MAX_PRED_LEN = 64;
export const KRONOS_MAX_SAMPLES = 8;

function finiteNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeSymbol(value: unknown): string {
  return String(value ?? '').trim().toUpperCase();
}

function deriveDirection(expectedMovePct: number, probUpPct: number): KronosDirection {
  if (Math.abs(expectedMovePct) < 0.05) return 'FLAT';
  if (probUpPct >= 60) return 'UP';
  if (probUpPct <= 40) return 'DOWN';
  return 'FLAT';
}

/** Validate the sidecar /forecast JSON. Returns null on any malformed or mismatched response. */
export function parseKronosForecastResponse(
  raw: unknown,
  expectedSymbol: string,
  atMs: number = Date.now()
): KronosForecast | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.ok !== true) return null;
  const symbol = normalizeSymbol(obj.symbol);
  if (!symbol || symbol !== normalizeSymbol(expectedSymbol)) return null;
  const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : '';
  if (!model) return null;
  const predictedClose = finiteNumber(obj.predicted_close);
  const lastClose = finiteNumber(obj.last_close);
  const expectedMovePct = finiteNumber(obj.expected_move_pct);
  const probUpPct = finiteNumber(obj.prob_up_pct);
  const predLenBars = finiteNumber(obj.pred_len);
  const samples = finiteNumber(obj.samples);
  const bars = finiteNumber(obj.bars);
  if (
    predictedClose === null ||
    lastClose === null ||
    lastClose <= 0 ||
    expectedMovePct === null ||
    probUpPct === null ||
    probUpPct < 0 ||
    probUpPct > 100 ||
    predLenBars === null ||
    predLenBars < 1 ||
    predLenBars > KRONOS_MAX_PRED_LEN ||
    samples === null ||
    samples < 1 ||
    samples > KRONOS_MAX_SAMPLES ||
    bars === null ||
    bars < 1
  ) {
    return null;
  }
  const rawDirection = String(obj.direction ?? '').toUpperCase();
  const direction: KronosDirection =
    rawDirection === 'UP' || rawDirection === 'DOWN' || rawDirection === 'FLAT'
      ? (rawDirection as KronosDirection)
      : deriveDirection(expectedMovePct, probUpPct);
  return {
    symbol,
    atMs,
    model,
    device: typeof obj.device === 'string' ? obj.device : null,
    bars: Math.round(bars),
    predLenBars: Math.round(predLenBars),
    lastClose,
    predictedClose,
    expectedMovePct,
    probUpPct,
    direction,
    samples: Math.round(samples),
    latencyMs: Math.max(0, Math.round(finiteNumber(obj.latency_ms) ?? 0)),
  };
}

/** One-line advisory for the conductor prompt. Null when there is no forecast. */
export function formatKronosAdvisory(f: KronosForecast | null): string | null {
  if (!f) return null;
  const move = `${f.expectedMovePct >= 0 ? '+' : ''}${f.expectedMovePct.toFixed(2)}%`;
  const dirRu = f.direction === 'UP' ? 'вверх' : f.direction === 'DOWN' ? 'вниз' : 'боковик/неопределённо';
  return (
    `Kronos (${f.model}, ${f.predLenBars} баров, ${f.samples} путей): ожидаемое движение ${move}, ` +
    `вверх ${f.probUpPct.toFixed(0)}% путей, направление: ${dirRu}.`
  );
}

/** JSON fields stored in the conductor journal entry (numbers only, no model text). */
export function kronosJournalFields(f: KronosForecast | null): {
  kronosExpectedMovePct?: number;
  kronosProbUpPct?: number;
  kronosDirection?: KronosDirection;
} {
  if (!f) return {};
  return {
    kronosExpectedMovePct: f.expectedMovePct,
    kronosProbUpPct: f.probUpPct,
    kronosDirection: f.direction,
  };
}
