// Order-flow context for the entry conductor: public OKX flow slices
// (recent liquidations, taker buy/sell flow, open interest) plus the
// smartmoney consensus from OKX journal endpoints. Everything here is
// advisory context for the LLM decision — never a hard gate. All builders
// are pure and fail-open (null on missing/noisy data).

export interface LiquidationRowInput {
  posSide?: unknown;
  side?: unknown;
  sz?: unknown;
  bkPx?: unknown;
  time?: unknown;
}

export interface TradeRowInput {
  side?: unknown;
  sz?: unknown;
  px?: unknown;
}

function toNum(v: unknown): number {
  const n = typeof v === 'string' ? parseFloat(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : 0;
}

function fmtUsd(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `$${Math.round(n / 1_000)}k`;
  return `$${Math.round(n)}`;
}

/**
 * Aggregate filled liquidation orders inside the window by liquidated side.
 * Longs liquidated (posSide=long) = forced selling; shorts = forced buying.
 */
export function buildLiquidationAdvisory(
  rows: LiquidationRowInput[] | null | undefined,
  nowMs: number,
  windowMs = 15 * 60_000
): string | null {
  if (!rows || rows.length === 0) return null;
  let longUsd = 0;
  let shortUsd = 0;
  let count = 0;
  for (const r of rows) {
    const t = toNum(r.time);
    if (t > 0 && nowMs - t > windowMs) continue;
    const notional = toNum(r.sz) * toNum(r.bkPx);
    if (!(notional > 0)) continue;
    const posSide = String(r.posSide ?? '').toLowerCase();
    if (posSide === 'long') longUsd += notional;
    else if (posSide === 'short') shortUsd += notional;
    else continue;
    count += 1;
  }
  const total = longUsd + shortUsd;
  if (count === 0 || total < 25_000) return null; // noise floor
  const mins = Math.max(1, Math.round(windowMs / 60_000));
  const skew =
    longUsd > shortUsd * 1.5
      ? ' — преобладает снятие лонгов (вынужденные продажи)'
      : shortUsd > longUsd * 1.5
        ? ' — преобладает снятие шортов (вынужденные покупки)'
        : '';
  return `Ликвидации за ${mins} мин: лонгов ${fmtUsd(longUsd)}, шортов ${fmtUsd(shortUsd)}${skew}`;
}

/** Taker buy/sell split over the most recent trades (side is explicit in OKX trade rows). */
export function buildTakerFlowAdvisory(trades: TradeRowInput[] | null | undefined): string | null {
  if (!trades || trades.length < 10) return null;
  let buyUsd = 0;
  let sellUsd = 0;
  for (const t of trades) {
    const notional = toNum(t.sz) * toNum(t.px);
    if (!(notional > 0)) continue;
    const side = String(t.side ?? '').toLowerCase();
    if (side === 'buy') buyUsd += notional;
    else if (side === 'sell') sellUsd += notional;
  }
  const total = buyUsd + sellUsd;
  if (!(total > 0)) return null;
  const buyPct = Math.round((buyUsd / total) * 100);
  const skew = buyPct >= 62 ? ' (перекос в покупки)' : buyPct <= 38 ? ' (перекос в продажи)' : '';
  return `Taker flow по последним сделкам: покупки ${buyPct}% объёма${skew}`;
}

export interface OiSample {
  ts: number;
  oiUsd: number;
}

/** Minimum age of the oldest sample before a change % is quoted. */
export const OI_DELTA_MIN_AGE_MS = 10 * 60_000;

export function buildOpenInterestAdvisory(oiUsd: unknown, history?: OiSample[] | null): string | null {
  const n = toNum(oiUsd);
  if (!(n > 0)) return null;
  const base = `Открытый интерес (OKX SWAP): ${fmtUsd(n)}`;
  if (!history || history.length < 2) return base;
  const oldest = history[0];
  const latestTs = history[history.length - 1].ts;
  if (!(oldest.oiUsd > 0) || latestTs - oldest.ts < OI_DELTA_MIN_AGE_MS) return base;
  const deltaPct = ((n - oldest.oiUsd) / oldest.oiUsd) * 100;
  const sign = deltaPct > 0 ? '+' : '';
  const ageMin = Math.round((latestTs - oldest.ts) / 60_000);
  return `${base} (${sign}${deltaPct.toFixed(2)}% за ${ageMin} мин)`;
}

/**
 * Parse the smartmoney overview payload (array of per-instrument items with
 * longTraders/shortTraders and notional group). Defensive: unknown shapes
 * yield null rather than garbage.
 */
export function parseSmartMoneyOverview(data: unknown, ccy: string): string | null {
  const items: any[] = Array.isArray(data)
    ? data
    : Array.isArray((data as any)?.rows)
      ? (data as any).rows
      : [];
  if (items.length === 0) return null;
  const item =
    items.find((i) => String(i?.ccy ?? '') === ccy) ||
    (items.length === 1 ? items[0] : null);
  if (!item) return null;
  const longTraders = Math.trunc(toNum(item.longTraders));
  const shortTraders = Math.trunc(toNum(item.shortTraders));
  const notional = item.notional && typeof item.notional === 'object' ? item.notional : {};
  const longUsd = toNum(notional.longNotionalUsdt);
  const shortUsd = toNum(notional.shortNotionalUsdt);
  const hasCounts = longTraders > 0 || shortTraders > 0;
  const hasNotional = longUsd > 0 || shortUsd > 0;
  if (!hasCounts && !hasNotional) return null;
  const net = longUsd - shortUsd;
  const skew =
    hasNotional && Math.abs(net) > Math.max(longUsd, shortUsd) * 0.4
      ? net > 0
        ? ' (перекос в лонг)'
        : ' (перекос в шорт)'
      : '';
  const parts: string[] = ['Smartmoney OKX (пул топ-трейдеров)'];
  if (hasCounts) parts.push(`лонг ${longTraders} / шорт ${shortTraders} трейдеров`);
  if (hasNotional) parts.push(`нетто-нотионал ${fmtUsd(net)}${skew}`);
  return parts.join(': ');
}

/**
 * Parse OKX Orbit currency-sentiment-ranking payload: data[0].details rows keyed
 * by ccy with a sentiment sub-object (bullishRatio/bearishRatio/...). This is
 * CROWD mood (mentions), not smartmoney — the line says so explicitly.
 * Defensive: unknown shapes yield null.
 */
export function parseOrbitSentiment(data: unknown, ccy: string): string | null {
  const top: any = Array.isArray(data) ? data[0] : data;
  const rows: any[] = Array.isArray(top?.details) ? top.details : Array.isArray(top?.rows) ? top.rows : Array.isArray(data) ? (data as any[]) : [];
  const row = rows.find((r) => String(r?.ccy ?? '') === ccy);
  if (!row) return null;
  const s = row.sentiment && typeof row.sentiment === 'object' ? row.sentiment : {};
  const pct = (v: unknown): number => {
    const n = toNum(v);
    if (n <= 0) return 0;
    return Math.round(n <= 1 ? n * 100 : n);
  };
  let bull = pct(s.bullishRatio);
  let bear = pct(s.bearishRatio);
  let neut = pct(s.neutralRatio);
  if (bull + bear + neut <= 0) {
    const bc = toNum(s.bullishCnt ?? row.bullishCnt);
    const sc = toNum(s.bearishCnt ?? row.bearishCnt);
    const nc = toNum(s.neutralCnt ?? row.neutralCnt);
    const tot = bc + sc + nc;
    if (tot <= 0) return null;
    bull = Math.round((bc / tot) * 100);
    bear = Math.round((sc / tot) * 100);
    neut = Math.round((nc / tot) * 100);
  } else if (bear <= 0 && neut > 0 && bull + neut < 100) {
    bear = 100 - bull - neut;
  }
  if (bull + bear + neut <= 0) return null;
  const mentions = Math.trunc(toNum(row.mentionCnt));
  const mentionsPart = mentions > 0 ? ` (упоминаний: ${mentions})` : '';
  return `OKX Orbit настроение толпы (24ч): бычьих ${bull}% / медвежьих ${bear}% / нейтральных ${neut}%${mentionsPart}`;
}

export interface OrderFlowParts {
  liquidations?: LiquidationRowInput[] | null;
  trades?: TradeRowInput[] | null;
  oiUsd?: unknown;
  /** Chronological OI samples for this symbol; the last one is the current reading. */
  oiHistory?: OiSample[] | null;
  smartMoney?: string | null;
  nowMs: number;
}

/** Combine the slices into prompt-ready advisory lines (order matters: flow first). */
export function buildOrderFlowAdvisories(parts: OrderFlowParts): string[] {
  const out: string[] = [];
  const liq = buildLiquidationAdvisory(parts.liquidations, parts.nowMs);
  if (liq) out.push(liq);
  const flow = buildTakerFlowAdvisory(parts.trades);
  if (flow) out.push(flow);
  const oi = buildOpenInterestAdvisory(parts.oiUsd, parts.oiHistory);
  if (oi) out.push(oi);
  if (parts.smartMoney) out.push(parts.smartMoney);
  return out;
}
