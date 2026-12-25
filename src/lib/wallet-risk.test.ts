import { test } from 'node:test';
import assert from 'node:assert/strict';
import { systemState } from './runtime-state';
import { recordRiskEvent, getEntryBlockEvents, ENTRY_BLOCK_RING_MAX } from './wallet-risk';

test('risk ring: screen-level candidate skips go to the entry-block ring, real risks stay in riskEvents', () => {
  systemState.riskEvents = [];
  const before = getEntryBlockEvents().length;

  recordRiskEvent({ severity: 'INFO', code: 'MTF_CONFLICT', reason: 'x', actionTaken: 'SKIP_CANDIDATE' });
  recordRiskEvent({ severity: 'INFO', code: 'OWNERSHIP_CONFLICT', reason: 'y', actionTaken: 'SKIP_CANDIDATE' });
  assert.equal(systemState.riskEvents.length, 0, 'screen skips must not flush the risk ring');
  assert.equal(getEntryBlockEvents().length, before + 2);
  assert.equal(getEntryBlockEvents()[0].code, 'OWNERSHIP_CONFLICT');

  recordRiskEvent({ severity: 'WARNING', code: 'RISK_FIREWALL_BLOCK', reason: 'margin', actionTaken: 'ENTRY_REJECTED' });
  assert.equal(systemState.riskEvents.length, 1);
  assert.equal(systemState.riskEvents[0].code, 'RISK_FIREWALL_BLOCK');
});

test('entry-block ring is bounded', () => {
  for (let i = 0; i < ENTRY_BLOCK_RING_MAX + 20; i++) {
    recordRiskEvent({ severity: 'INFO', code: 'MTF_CONFLICT', reason: `r${i}`, actionTaken: 'SKIP_CANDIDATE' });
  }
  assert.equal(getEntryBlockEvents().length, ENTRY_BLOCK_RING_MAX);
});
