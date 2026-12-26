import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createOkxInstrumentRegistry,
  ingestOkxSwapCatalogRows,
  resolveInstrumentForOrder,
} from './okx-instrument-registry.ts';
import { okxPublicRequestHeaders } from './okx-market.ts';

const row = (instId: string) => ({
  instId,
  instCategory: '1',
  ctVal: '1',
  lotSz: '0.01',
  minSz: '0.01',
  tickSz: '0.01',
  lever: '20',
});

test('OKX registry: a symbol missing from the newest full catalog is pruned (live-only coins in demo)', () => {
  const reg = createOkxInstrumentRegistry();
  const t1 = 1_760_000_000_000;
  // Live catalog lists BTC and HYPE.
  assert.equal(ingestOkxSwapCatalogRows(reg, [row('BTC-USDT-SWAP'), row('HYPE-USDT-SWAP')], t1), 2);
  assert.equal(
    resolveInstrumentForOrder({ state: reg, symbol: 'HYPEUSDT', mode: 'LIVE', activeExchange: 'OKX', nowTs: t1 + 1 }).ok,
    true
  );
  // Demo catalog (same refresh path) has no HYPE: it must disappear, BTC stays.
  const t2 = t1 + 60_000;
  assert.equal(ingestOkxSwapCatalogRows(reg, [row('BTC-USDT-SWAP')], t2), 1);
  const hype = resolveInstrumentForOrder({ state: reg, symbol: 'HYPEUSDT', mode: 'LIVE', activeExchange: 'OKX', nowTs: t2 + 1 });
  assert.equal(hype.ok, false);
  assert.equal(hype.reason, 'OKX_LIVE_UNKNOWN_INSTRUMENT:HYPEUSDT');
  assert.equal(
    resolveInstrumentForOrder({ state: reg, symbol: 'BTCUSDT', mode: 'LIVE', activeExchange: 'OKX', nowTs: t2 + 1 }).ok,
    true
  );
});

test('OKX catalog request: demo trading asks the demo instrument list', () => {
  assert.equal(okxPublicRequestHeaders(true)['x-simulated-trading'], '1');
  assert.equal(okxPublicRequestHeaders(false)['x-simulated-trading'], undefined);
  assert.ok(okxPublicRequestHeaders(false)['Accept']);
});
