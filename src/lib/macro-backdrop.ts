// Macro backdrop for the entry conductor: Fear & Greed index, DXY, VIX, S&P 500,
// total crypto market cap / BTC dominance, DeFi TVL and BTC fee rate.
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
  crypto?: { mcapUsd?: number | null; changePct24h?: number | null; btcDominancePct?: number | null } | null;
  defiTvl?: { tvlUsd?: number | null; changePct24h?: number | null } | null;
  btcFees?: { fastestFee?: number | null; halfHourFee?: number | null } | null;
}

export const MACRO_BACKDROP_TTL_MS = 15 * 60_000;
export const MACRO_FETCH_TIMEOUT_MS = 5_000;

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
  const usd = (v: number) => (v >= 1e12 ? `$${(v / 1e12).toFixed(2)}T` : `$${(v / 1e9).toFixed(1)}B`);
  const pct = (v: number | null | undefined) =>
    typeof v === 'number' && Number.isFinite(v) ? ` (24h ${v > 0 ? '+' : ''}${v.toFixed(1)}%)` : '';
  const c = inputs.crypto;
  if (c) {
    const bits: string[] = [];
    if (typeof c.mcapUsd === 'number' && c.mcapUsd > 0) bits.push(`${usd(c.mcapUsd)}${pct(c.changePct24h)}`);
    if (typeof c.btcDominancePct === 'number' && c.btcDominancePct > 0) {
      bits.push(`BTCdom=${c.btcDominancePct.toFixed(1)}%`);
    }
    if (bits.length > 0) parts.push(`CryptoMcap=${bits.join(', ')}`);
  }
  const d = inputs.defiTvl;
  if (d && typeof d.tvlUsd === 'number' && d.tvlUsd > 0) {
    parts.push(`DeFiTVL=${usd(d.tvlUsd)}${pct(d.changePct24h)}`);
  }
  const f = inputs.btcFees;
  if (f && typeof f.fastestFee === 'number' && f.fastestFee > 0) {
    parts.push(`BTCfee=${Math.round(f.fastestFee)}sat/vB`);
  }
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

/** CoinGecko /global -> total crypto market cap, its 24h change and BTC dominance. */
export function parseCoinGeckoGlobal(data: unknown): NonNullable<MacroInputs['crypto']> | null {
  const d = (data as any)?.data;
  if (!d || typeof d !== 'object') return null;
  const mcapRaw = Number(d.total_market_cap?.usd);
  const changeRaw = Number(d.market_cap_change_percentage_24h_usd);
  const domRaw = Number(d.market_cap_percentage?.btc);
  const mcapUsd = Number.isFinite(mcapRaw) && mcapRaw > 0 ? mcapRaw : null;
  const btcDominancePct = Number.isFinite(domRaw) && domRaw > 0 && domRaw <= 100 ? domRaw : null;
  if (mcapUsd === null && btcDominancePct === null) return null;
  return {
    mcapUsd,
    changePct24h: Number.isFinite(changeRaw) ? changeRaw : null,
    btcDominancePct,
  };
}

/** DefiLlama historicalChainTvl ([{date: sec, tvl}]) -> last TVL and its 24h change. */
export function parseDefiLlamaTvl(data: unknown): NonNullable<MacroInputs['defiTvl']> | null {
  if (!Array.isArray(data) || data.length === 0) return null;
  const rows = data
    .map((r) => ({ date: Number((r as any)?.date), tvl: Number((r as any)?.tvl) }))
    .filter((r) => Number.isFinite(r.date) && Number.isFinite(r.tvl) && r.tvl > 0);
  if (rows.length === 0) return null;
  const last = rows[rows.length - 1];
  const targetTs = last.date - 86_400;
  let past: { date: number; tvl: number } | null = null;
  for (let i = rows.length - 2; i >= 0; i--) {
    if (rows[i].date <= targetTs) {
      past = rows[i];
      break;
    }
  }
  const changePct24h = past && past.tvl > 0 ? ((last.tvl - past.tvl) / past.tvl) * 100 : null;
  return { tvlUsd: last.tvl, changePct24h };
}

/** mempool.space /fees/recommended -> fastest / half-hour fee rate in sat/vB. */
export function parseMempoolFees(data: unknown): NonNullable<MacroInputs['btcFees']> | null {
  if (!data || typeof data !== 'object') return null;
  const fastest = Number((data as any).fastestFee);
  const halfHour = Number((data as any).halfHourFee);
  const fastestFee = Number.isFinite(fastest) && fastest > 0 ? fastest : null;
  const halfHourFee = Number.isFinite(halfHour) && halfHour > 0 ? halfHour : null;
  if (fastestFee === null && halfHourFee === null) return null;
  return { fastestFee, halfHourFee };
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
  const [fgData, dxyData, vixData, spxData, cgData, tvlData, feeData] = await Promise.all([
    fetchJson('https://api.alternative.me/fng/?limit=1'),
    fetchJson(`${YAHOO_BASE}${YAHOO_SYMBOLS.dxy}?range=5d&interval=1d`),
    fetchJson(`${YAHOO_BASE}${YAHOO_SYMBOLS.vix}?range=5d&interval=1d`),
    fetchJson(`${YAHOO_BASE}${YAHOO_SYMBOLS.spx}?range=5d&interval=1d`),
    fetchJson('https://api.coingecko.com/api/v3/global'),
    fetchJson('https://api.llama.fi/v2/historicalChainTvl'),
    fetchJson('https://mempool.space/api/v1/fees/recommended'),
  ]);
  return formatMacroBackdrop({
    fearGreed: parseFearGreed(fgData),
    dxy: parseYahooQuote(dxyData),
    vix: parseYahooQuote(vixData),
    spx: parseYahooQuote(spxData),
    crypto: parseCoinGeckoGlobal(cgData),
    defiTvl: parseDefiLlamaTvl(tvlData),
    btcFees: parseMempoolFees(feeData),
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
