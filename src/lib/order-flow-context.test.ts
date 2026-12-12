import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLiquidationAdvisory,
  buildTakerFlowAdvisory,
  buildOpenInterestAdvisory,
  parseSmartMoneyOverview,
  buildOrderFlowAdvisories,
} from './order-flow-context.ts';

const NOW = 1_800_000_000_000;

test('liquidations: aggregates by liquidated side within window', () => {
  const rows = [
    { posSide: 'long', side: 'sell', sz: '2', bkPx: '60000', time: String(NOW - 60_000) }, // 120k longs
    { posSide: 'long', side: 'sell', sz: '1', bkPx: '60000', time: String(NOW - 120_000) }, // 60k
    { posSide: 'short', side: 'buy', sz: '0.5', bkPx: '60000', time: String(NOW - 30_000) }, // 30k shorts
    { posSide: 'long', side: 'sell', sz: '10', bkPx: '60000', time: String(NOW - 60 * 60_000) }, // stale, ignored
  ];
  const s = buildLiquidationAdvisory(rows, NOW);
  assert.ok(s, 'expected advisory');
  assert.match(s!, /лонгов \$180k/);
  assert.match(s!, /шортов \$30k/);
  assert.match(s!, /снятие лонгов/);
});

test('liquidations: noise floor and empty inputs return null', () => {
  assert.equal(buildLiquidationAdvisory([], NOW), null);
  assert.equal(buildLiquidationAdvisory(undefined, NOW), null);
  assert.equal(
    buildLiquidationAdvisory([{ posSide: 'long', sz: '0.1', bkPx: '60000', time: String(NOW) }], NOW),
    null
  );
});

test('taker flow: buy share from explicit trade sides', () => {
  const trades = [
    ...Array.from({ length: 8 }, () => ({ side: 'buy', sz: '1', px: '60000' })),
    ...Array.from({ length: 4 }, () => ({ side: 'sell', sz: '1', px: '60000' })),
  ];
  const s = buildTakerFlowAdvisory(trades);
  assert.ok(s);
  assert.match(s!, /покупки 67%/);
  assert.match(s!, /перекос в покупки/);
  assert.equal(buildTakerFlowAdvisory(trades.slice(0, 5)), null);
});

test('oi advisory formatting', () => {
  assert.match(buildOpenInterestAdvisory('1534154530')!, /\$1\.53B/);
  assert.equal(buildOpenInterestAdvisory(undefined), null);
  assert.equal(buildOpenInterestAdvisory('0'), null);
});

test('smartmoney: matches instrument and formats consensus', () => {
  const data = [
    { ccy: 'ETH-USDT-SWAP', longTraders: 5, shortTraders: 9, notional: { longNotionalUsdt: '100000', shortNotionalUsdt: '300000' } },
    { ccy: 'BTC-USDT-SWAP', longTraders: 40, shortTraders: 12, notional: { longNotionalUsdt: '5000000', shortNotionalUsdt: '1000000' } },
  ];
  const s = parseSmartMoneyOverview(data, 'BTC-USDT-SWAP');
  assert.ok(s);
  assert.match(s!, /лонг 40 \/ шорт 12/);
  assert.match(s!, /нетто-нотионал \$4\.0M/);
  assert.match(s!, /перекос в лонг/);
  assert.equal(parseSmartMoneyOverview(data, 'SOL-USDT-SWAP'), null);
  assert.equal(parseSmartMoneyOverview(null, 'BTC-USDT-SWAP'), null);
  assert.equal(parseSmartMoneyOverview([{ ccy: 'BTC-USDT-SWAP' }], 'BTC-USDT-SWAP'), null);
});

test('combined advisories keep flow-first order and skip nulls', () => {
  const out = buildOrderFlowAdvisories({
    nowMs: NOW,
    liquidations: [{ posSide: 'short', sz: '2', bkPx: '60000', time: String(NOW - 1000) }],
    trades: Array.from({ length: 12 }, () => ({ side: 'sell', sz: '1', px: '60000' })),
    oiUsd: '2000000000',
    smartMoney: 'Smartmoney OKX (пул топ-трейдеров): лонг 3 / шорт 7 трейдеров',
  });
  assert.equal(out.length, 4);
  assert.match(out[0], /Ликвидации/);
  assert.match(out[1], /покупки 0%/);
  assert.match(out[2], /Открытый интерес/);
  assert.match(out[3], /Smartmoney/);
});
