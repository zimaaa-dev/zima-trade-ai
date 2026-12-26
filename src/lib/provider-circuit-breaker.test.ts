import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProviderCircuitBreaker } from './provider-circuit-breaker.ts';

test('circuit breaker: opens after the failure threshold, skips the provider during cooldown, closes on success', () => {
  let now = 1_000_000;
  const b = new ProviderCircuitBreaker({ failureThreshold: 2, cooldownMs: 60_000, now: () => now });
  assert.equal(b.canAttempt('GIGACHAT_AI'), true);
  b.recordFailure('GIGACHAT_AI');
  assert.equal(b.canAttempt('GIGACHAT_AI'), true); // one failure is not enough
  b.recordFailure('GIGACHAT_AI');
  assert.equal(b.canAttempt('GIGACHAT_AI'), false); // open
  assert.equal(b.canAttempt('ZHIPU_AI'), true); // other providers unaffected
  assert.deepEqual(b.snapshot(), { GIGACHAT_AI: { failures: 2, openForMs: 60_000 } });
  now += 59_999;
  assert.equal(b.canAttempt('GIGACHAT_AI'), false);
  now += 1;
  assert.equal(b.canAttempt('GIGACHAT_AI'), true); // cooldown expired
  b.recordFailure('GIGACHAT_AI'); // a failing probe re-opens immediately
  assert.equal(b.canAttempt('GIGACHAT_AI'), false);
  b.recordSuccess('GIGACHAT_AI');
  assert.equal(b.canAttempt('GIGACHAT_AI'), true);
  assert.deepEqual(b.snapshot(), {});
});

test('circuit breaker: success resets the failure count before the threshold', () => {
  const b = new ProviderCircuitBreaker({ failureThreshold: 3, cooldownMs: 5_000, now: () => 500 });
  b.recordFailure('X');
  b.recordFailure('X');
  b.recordSuccess('X');
  b.recordFailure('X');
  assert.equal(b.canAttempt('X'), true);
  assert.deepEqual(b.snapshot(), { X: { failures: 1, openForMs: 0 } });
});
