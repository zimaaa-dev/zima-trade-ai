import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeGigaChatAuthKey,
  buildGigaChatOAuthHeaders,
  GigaChatTokenCache,
  GIGACHAT_CHAT_BASES,
  GIGACHAT_MODELS,
  callZhipuCompletion,
  resolveZhipuBases,
  ZHIPU_FREE_MODELS,
} from './direct-ru-llm';

test('normalizeGigaChatAuthKey handles raw base64, Basic prefix, clientId:secret pairs, and rejects placeholders', () => {
  const b64 = Buffer.from('my-client-id:my-client-secret', 'utf8').toString('base64');
  assert.equal(normalizeGigaChatAuthKey(b64), b64);
  assert.equal(normalizeGigaChatAuthKey(`Basic ${b64}`), b64);
  assert.equal(normalizeGigaChatAuthKey('my-client-id:my-client-secret'), b64);
  assert.equal(normalizeGigaChatAuthKey('your_placeholder_key'), '');
  assert.equal(normalizeGigaChatAuthKey('short'), '');
});

test('GigaChatTokenCache reuses token until 60s before expiry and isolates by key fingerprint', () => {
  const cache = new GigaChatTokenCache();
  const keyA = 'MDE5YzA0M2ItMDAwMC03MDAwLWEwMDAtMTExMTExMTExMTEx';
  const keyB = 'MDE5YzA0M2ItMDAwMC03MDAwLWEwMDAtMjIyMjIyMjIyMjIy';
  const now = 1_000_000;

  cache.setToken(keyA, 'tok-a', now + 300_000, 'GIGACHAT_API_PERS');
  assert.deepEqual(cache.getValidToken(keyA, now + 100_000), {
    token: 'tok-a',
    scope: 'GIGACHAT_API_PERS',
  });
  // Different key must miss cache
  assert.equal(cache.getValidToken(keyB, now + 100_000), null);
  // Within 60s of expiry must miss cache
  assert.equal(cache.getValidToken(keyA, now + 245_000), null);
});

test('buildGigaChatOAuthHeaders and resolveZhipuBases produce valid headers and non-Cloudflare endpoints', () => {
  const headers = buildGigaChatOAuthHeaders('BASE64KEY', 'req-uuid-123');
  assert.equal(headers.Authorization, 'Basic BASE64KEY');
  assert.equal(headers.RqUID, 'req-uuid-123');
  assert.equal(headers['Content-Type'], 'application/x-www-form-urlencoded');

  const bases = resolveZhipuBases('https://api.z.ai/api/paas/v4/');
  assert.equal(bases[0], 'https://api.z.ai/api/paas/v4');
  assert.ok(bases.includes('https://open.bigmodel.cn/api/paas/v4'));
  assert.ok(ZHIPU_FREE_MODELS.includes('glm-4.5-flash'));
  // These two codes answer 1211 Unknown Model on Zhipu since the GLM-5 era (checked 28.12.2026).
  assert.ok(!ZHIPU_FREE_MODELS.includes('glm-4-flash' as any));
  assert.ok(!ZHIPU_FREE_MODELS.includes('glm-4-flash-250414' as any));
});

test('callZhipuCompletion sends glm-4.5-flash with thinking disabled and returns the content', async () => {
  const realFetch = globalThis.fetch;
  let seenUrl = '';
  let seen: any = null;
  globalThis.fetch = (async (input: any, init: any) => {
    seenUrl = String(input);
    seen = JSON.parse(String(init?.body || '{}'));
    return new Response(
      JSON.stringify({
        model: 'glm-4.5-flash',
        choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;
  try {
    const result = await callZhipuCompletion('test-key-123456', 'Reply with OK', { timeoutMs: 5000, maxTokens: 32 });
    assert.equal(result.ok, true);
    assert.equal(result.text, 'OK');
    assert.equal(result.baseUsed, 'https://open.bigmodel.cn/api/paas/v4');
    assert.equal(seenUrl, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
    assert.equal(seen.model, 'glm-4.5-flash');
    assert.deepEqual(seen.thinking, { type: 'disabled' });
    assert.equal(seen.max_tokens, 32);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('GigaChat chat API targets api.giga.chat first and keeps the legacy host as fallback', () => {
  // gigachat.devices.sberbank.ru/api/v1 answers 502 on every path (verified 28.12.2026), api.giga.chat works with the same OAuth token.
  assert.equal(GIGACHAT_CHAT_BASES[0], 'https://api.giga.chat/v1');
  assert.ok(GIGACHAT_CHAT_BASES.includes('https://gigachat.devices.sberbank.ru/api/v1'));
  for (const base of GIGACHAT_CHAT_BASES) assert.match(base, /^https:\/\/[^/]+\/(?:api\/)?v1$/);
  // First model must be one that exists on api.giga.chat (GET /v1/models lists GigaChat-2, GigaChat-2-Pro, ...).
  assert.equal(GIGACHAT_MODELS[0], 'GigaChat-2');
});
