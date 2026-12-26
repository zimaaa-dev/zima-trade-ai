// Macro backdrop for the entry conductor: Fear & Greed index, DXY, VIX, S&P 500.
// Advisory context only. It is fetched from public, keyless endpoints in the
// background and cached; the engine cycle never waits on these endpoints and a
// missing value is simply omitted (fail-open).

export interface MacroQuote {
  last: number;
  changePct?: number | null;
}

export interface MacroInputs {
  fearGreed?: { value: number; label?: string } | null;
  dxy?: MacroQuote | null;
  vix?: MacroQuote | null;
  spx?: MacroQuote | null;
}

export const MACRO_BACKDROP_TTL_MS = 15 * 60_000;
export const MACRO_FETCH_TIMEOUT_MS = 3_000;

export function formatMacroBackdrop(inputs: MacroInputs): string | null {
  const parts: string[] = [];
  const fg = inputs.fearGreed;
  if (fg && Number.isFinite(fg.value)) {
    parts.push(`Fear&Greed=${Math.round(fg.value)}${fg.label ? ` (${fg.label})` : ''}`);
  }
  const add = (name: string, q: MacroQuote | null | undefined) => {
    if (!q || !(q.last > 0) || !Number.isFinite(q.last)) return;
    const ch =
      typeof q.changePct === 'number' && Number.isFinite(q.changePct)
        ? ` (${q.changePct > 0 ? '+' : ''}${q.changePct.toFixed(2)}% за день)`
        : '';
    parts.push(`${name}=${q.last.toFixed(2)}${ch}`);
  };
  add('DXY', inputs.dxy);
  add('VIX', inputs.vix);
  add('S&P500', inputs.spx);
  return parts.length > 0 ? parts.join('; ') : null;
}

/** alternative.me Fear & Greed JSON -> {value,label}; null on any odd shape. */
export function parseFearGreed(data: unknown): { value: number; label?: string } | null {
  const row = Array.isArray((data as any)?.data) ? (data as any).data[0] : null;
  const value = Number(row?.value);
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  const label = typeof row?.value_classification === 'string' ? row.value_classification : undefined;
  return { value, label };
}

/** Yahoo Finance chart JSON -> {last, changePct} vs the previous daily close. */
export function parseYahooQuote(data: unknown): MacroQuote | null {
  const result = (data as any)?.chart?.result?.[0];
  if (!result) return null;
  const meta = result.meta || {};
  const closesRaw: unknown[] = result.indicators?.quote?.[0]?.close || [];
  const closes = closesRaw.map((c) => Number(c)).filter((c) => Number.isFinite(c) && c > 0);
  const last = Number(meta.regularMarketPrice) > 0 ? Number(meta.regularMarketPrice) : closes[closes.length - 1];
  if (!Number.isFinite(last) || last <= 0) return null;
  const metaPrev = Number(meta.chartPreviousClose) > 0 ? Number(meta.chartPreviousClose) : Number(meta.previousClose);
  const prev = metaPrev > 0 ? metaPrev : closes.length >= 2 ? closes[closes.length - 2] : NaN;
  const changePct = Number.isFinite(prev) && prev > 0 ? ((last - prev) / prev) * 100 : null;
  return { last, changePct };
}

async function fetchJson(url: string): Promise<unknown> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ZimaTradeAI/1.0)' },
      signal: AbortSignal.timeout(MACRO_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

const YAHOO_BASE = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const YAHOO_SYMBOLS = { dxy: 'DX-Y.NYB', vix: '%5EVIX', spx: '%5EGSPC' } as const;

export async function fetchMacroBackdrop(): Promise<string | null> {
  const [fgData, dxyData, vixData, spxData] = await Promise.all([
    fetchJson('https://api.alternative.me/fng/?limit=1'),
    fetchJson(`${YAHOO_BASE}${YAHOO_SYMBOLS.dxy}?range=5d&interval=1d`),
    fetchJson(`${YAHOO_BASE}${YAHOO_SYMBOLS.vix}?range=5d&interval=1d`),
    fetchJson(`${YAHOO_BASE}${YAHOO_SYMBOLS.spx}?range=5d&interval=1d`),
  ]);
  return formatMacroBackdrop({
    fearGreed: parseFearGreed(fgData),
    dxy: parseYahooQuote(dxyData),
    vix: parseYahooQuote(vixData),
    spx: parseYahooQuote(spxData),
  });
}

let macroCache: { at: number; text: string | null } = { at: 0, text: null };
let macroRefreshInFlight: Promise<void> | null = null;

/**
 * Cached macro line for the conductor prompt; returns immediately (last known
 * value or null) and refreshes in the background when the cache is stale.
 */
export function getMacroBackdropAdvisory(nowMs: number = Date.now()): string | null {
  if (nowMs - macroCache.at > MACRO_BACKDROP_TTL_MS && !macroRefreshInFlight) {
    macroRefreshInFlight = fetchMacroBackdrop()
      .then((text) => {
        // Keep the last good text if this refresh yielded nothing.
        macroCache = { at: Date.now(), text: text ?? macroCache.text };
      })
      .catch(() => {
        macroCache = { at: Date.now(), text: macroCache.text };
      })
      .finally(() => {
        macroRefreshInFlight = null;
      });
  }
  return macroCache.text;
}

/** Exposed for tests: drop the cached macro line and any in-flight refresh. */
export function resetMacroBackdropCache(): void {
  macroCache = { at: 0, text: null };
  macroRefreshInFlight = null;
}
