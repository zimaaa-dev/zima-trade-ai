import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordOiSample, oiHistoryCache, OI_HISTORY_MAX_AGE_MS } from './conductor-runtime';

test('OI sampling: one sample per minute, old samples pruned, invalid readings ignored', () => {
  const sym = 'TESTUSDT';
  const T = 2_000_000_000_000;
  oiHistoryCache.delete(sym);
  recordOiSample(sym, '1000', T);
  recordOiSample(sym, '1100', T + 30_000); // same minute -> ignored
  recordOiSample(sym, '1200', T + 60_000);
  assert.deepEqual(oiHistoryCache.get(sym), [
    { ts: T, oiUsd: 1000 },
    { ts: T + 60_000, oiUsd: 1200 },
  ]);
  recordOiSample(sym, 'abc', T + 120_000); // junk -> ignored
  recordOiSample(sym, -5, T + 120_001);
  recordOiSample(sym, '1300', T + 180_000);
  assert.equal(oiHistoryCache.get(sym)!.length, 3);
  const late = T + OI_HISTORY_MAX_AGE_MS + 180_001; // all earlier samples are older than 6h now
  recordOiSample(sym, '1400', late);
  assert.deepEqual(oiHistoryCache.get(sym), [{ ts: late, oiUsd: 1400 }]);
  oiHistoryCache.delete(sym);
});
