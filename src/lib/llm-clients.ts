// LLM clients: Ollama Cloud engine, OpenRouter key pool and the free-cloud fallback chain.
// Extracted verbatim from server.ts.
import {
  OllamaCloudEngine,
  OLLAMA_CLOUD_MODELS,
  type OllamaCloudModel,
} from './ollama-cloud-engine.ts';
import { GoogleGenAI } from '@google/genai';
import { GeminiQuotaGuard } from './gemini-quota-guard.ts';
import { isKeyValid } from './telegram-defaults.ts';
import {
  normalizeGigaChatAuthKey,
  callGigaChatCompletion,
  callZhipuCompletion,
} from './direct-ru-llm.ts';
import {
  OpenRouterKeyPool,
  OPENROUTER_FREE_MODELS,
  buildAiProviderBases,
  extractOpenRouterReplyText,
} from './openrouter-key-pool.ts';
import { ProviderCircuitBreaker } from './provider-circuit-breaker.ts';

// Shared breaker for the whole LLM fallback chain: after 2 consecutive failures a
// provider is skipped for 90 s so one verdict does not walk the whole chain at
// full timeout cost every cycle.
export const llmProviderBreaker = new ProviderCircuitBreaker({ failureThreshold: 2, cooldownMs: 90_000 });

export const initialOllamaKeys = [
  process.env.OLLAMA_API_KEYS,
  process.env.OLLAMA_API_KEY,
  process.env.OLLAMA_KEY,
  process.env.OLLAMA_TOKEN,
  process.env.OLLAMA_CLOUD_KEY,
]
  .filter(Boolean)
  .join(',');

export const ollamaCloud = new OllamaCloudEngine({
  host: process.env.OLLAMA_HOST || 'https://ollama.com',
  keys: initialOllamaKeys,
  defaultModel: (process.env.OLLAMA_MODEL as OllamaCloudModel) || 'gpt-oss:20b',
});

// OpenRouter Multi-Key Pool (round-robin across 1..N accounts -> 50 free req/day per account)
export const initialOpenRouterKeys = [
  process.env.OPENROUTER_API_KEYS,
  process.env.OPENROUTER_API_KEY,
]
  .filter(Boolean)
  .join(',');

export const openRouterPool = new OpenRouterKeyPool(initialOpenRouterKeys);
export let groqGeoBlockedUntil = 0;

// Ollama Cloud Client Helper with resilient multi-key rotation
export async function callOllamaCloud(
  prompt: string,
  model?: OllamaCloudModel,
  timeoutMs?: number
): Promise<{ text: string; latencyMs: number; ok: boolean; modelUsed?: string; keyMasked?: string }> {
  const res = await ollamaCloud.generate(prompt, { model, timeoutMs });
  if (res.ok && res.text) llmProviderBreaker.recordSuccess('OLLAMA_AI');
  else llmProviderBreaker.recordFailure('OLLAMA_AI');
  return {
    text: res.text,
    latencyMs: res.latencyMs,
    ok: res.ok,
    modelUsed: res.model,
    keyMasked: res.keyMasked,
  };
}

export async function callFreeCloudLlmFallback(
  prompt: string,
  options?: {
    timeoutMs?: number;
    /** Wall-clock budget for the whole fallback chain; defaults to timeoutMs + 2s. */
    totalTimeoutMs?: number;
    jsonMode?: boolean;
    systemInstruction?: string;
    isBackgroundConductor?: boolean;
  }
): Promise<{
  ok: boolean;
  text: string;
  source: 'GEMINI_AI' | 'GIGACHAT_AI' | 'ZHIPU_AI' | 'GROQ_AI' | 'OPENROUTER_AI';
  modelUsed: string;
  latencyMs: number;
} | null> {
  const timeoutMs = options?.timeoutMs || 14000;
  const startedAt = Date.now();
  // Total budget for the whole chain: a slowly failing provider must not let the
  // sum of per-provider timeouts outlive the caller's cycle budget.
  const totalDeadline = startedAt + (options?.totalTimeoutMs ?? timeoutMs + 2_000);
  const remainingBudgetMs = () => totalDeadline - Date.now();
  const hasBudget = (minMs: number) => remainingBudgetMs() >= minMs;
  const providerTimeout = (requestedMs: number, minMs = 1_500) =>
    Math.max(minMs, Math.min(requestedMs, remainingBudgetMs()));

  // 0a. Sber GigaChat (direct Russian servers, ~5ms from Cloud.ru, zero geo-blocks)
  const gigaAuthKey = normalizeGigaChatAuthKey(process.env.GIGACHAT_AUTH_KEY);
  if (gigaAuthKey && llmProviderBreaker.canAttempt('GIGACHAT_AI') && hasBudget(1_500)) {
    const gigaRes = await callGigaChatCompletion(gigaAuthKey, prompt, {
      systemInstruction: options?.systemInstruction,
      model: process.env.GIGACHAT_MODEL,
      scope: process.env.GIGACHAT_SCOPE,
      timeoutMs: providerTimeout(timeoutMs),
    });
    if (gigaRes.ok && gigaRes.text) {
      llmProviderBreaker.recordSuccess('GIGACHAT_AI');
      return {
        ok: true,
        text: gigaRes.text,
        source: 'GIGACHAT_AI',
        modelUsed: gigaRes.modelUsed || 'GigaChat-2',
        latencyMs: gigaRes.latencyMs,
      };
    }
    llmProviderBreaker.recordFailure('GIGACHAT_AI');
  }

  // 0b. Zhipu AI / Z.AI GLM-4.5-Flash (free tier, non-Cloudflare China/Alibaba servers, works directly from RU VPS)
  if (
    isKeyValid(process.env.ZHIPU_API_KEY) &&
    llmProviderBreaker.canAttempt('ZHIPU_AI') &&
    hasBudget(1_500)
  ) {
    const zhipuRes = await callZhipuCompletion(process.env.ZHIPU_API_KEY!, prompt, {
      systemInstruction: options?.systemInstruction,
      model: process.env.ZHIPU_MODEL,
      explicitBase: process.env.ZHIPU_API_BASE,
      timeoutMs: providerTimeout(Math.max(timeoutMs, 15000)),
    });
    if (zhipuRes.ok && zhipuRes.text) {
      llmProviderBreaker.recordSuccess('ZHIPU_AI');
      return {
        ok: true,
        text: zhipuRes.text,
        source: 'ZHIPU_AI',
        modelUsed: zhipuRes.modelUsed || 'glm-4.5-flash',
        latencyMs: zhipuRes.latencyMs,
      };
    }
    llmProviderBreaker.recordFailure('ZHIPU_AI');
  }

  // 1. Google Gemini API (gemini-4-hydrogen -> gemini-3.1-flash-lite with 429 quota cooldown guard)
  if (llmProviderBreaker.canAttempt('GEMINI_AI') && hasBudget(1_500)) {
    const geminiRes = await callGeminiWithQuotaGuard(prompt, {
      systemInstruction: options?.systemInstruction,
      jsonMode: options?.jsonMode,
      timeoutMs: providerTimeout(timeoutMs),
      isBackground: options?.isBackgroundConductor,
    });
    if (geminiRes && geminiRes.ok && geminiRes.text) {
      llmProviderBreaker.recordSuccess('GEMINI_AI');
      return {
        ok: true,
        text: geminiRes.text,
        source: 'GEMINI_AI',
        modelUsed: geminiRes.modelUsed,
        latencyMs: geminiRes.latencyMs,
      };
    }
    if (geminiRes) llmProviderBreaker.recordFailure('GEMINI_AI');
  }

  // 2. Groq Cloud Free API (skipped temporarily for 15m if VPS IP is geo-blocked with HTTP 403)
  if (
    isKeyValid(process.env.GROQ_API_KEY) &&
    Date.now() >= groqGeoBlockedUntil &&
    llmProviderBreaker.canAttempt('GROQ_AI') &&
    hasBudget(1_500)
  ) {
    const groqCandidates = Array.from(
      new Set([
        ...(process.env.GROQ_MODEL ? [process.env.GROQ_MODEL.trim()] : []),
        'qwen/qwen3.8-27b',
        'openai/gpt-oss-20b',
        'openai/gpt-oss-120b',
      ])
    );
    const groqBases = buildAiProviderBases('groq', {
      explicitBase: process.env.GROQ_API_BASE,
      aiProxyUrl: process.env.AI_PROXY_URL,
    });
    const messages = options?.systemInstruction
      ? [
          { role: 'system', content: options.systemInstruction },
          { role: 'user', content: prompt },
        ]
      : [{ role: 'user', content: prompt }];

    let allBasesGeoBlocked = true;
    for (const base of groqBases) {
      let baseGeoBlocked = false;
      for (const groqModel of groqCandidates) {
        try {
          const res = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${process.env.GROQ_API_KEY!.trim()}`,
            },
            body: JSON.stringify({
              model: groqModel,
              messages,
              temperature: 0.2,
              ...(options?.jsonMode ? { response_format: { type: 'json_object' } } : {}),
            }),
            signal: AbortSignal.timeout(providerTimeout(timeoutMs)),
          });
          if (res.ok) {
            const data = (await res.json()) as any;
            const text = String(data?.choices?.[0]?.message?.content || '').trim();
            if (text) {
              groqGeoBlockedUntil = 0;
              llmProviderBreaker.recordSuccess('GROQ_AI');
              return {
                ok: true,
                text,
                source: 'GROQ_AI',
                modelUsed: groqModel,
                latencyMs: Date.now() - startedAt,
              };
            }
          }
          if (res.status === 403 || res.status === 451) {
            baseGeoBlocked = true;
            break; // try next base
          }
          allBasesGeoBlocked = false;
        } catch (err: any) {
          allBasesGeoBlocked = false;
          console.warn(`Groq Cloud AI (${groqModel} via ${base}) warning:`, err?.message || err);
        }
      }
      if (!baseGeoBlocked) {
        allBasesGeoBlocked = false;
        break;
      }
    }
    if (allBasesGeoBlocked) {
      groqGeoBlockedUntil = Date.now() + 15 * 60_000;
    }
    llmProviderBreaker.recordFailure('GROQ_AI');
  }

  // 3. OpenRouter Free Models API (multi-key round-robin pool with automatic 429 cooldown rotation)
  if (openRouterPool.hasKeys() && llmProviderBreaker.canAttempt('OPENROUTER_AI') && hasBudget(1_500)) {
    const orModels = Array.from(
      new Set([
        ...(process.env.OPENROUTER_MODEL ? [process.env.OPENROUTER_MODEL.trim()] : []),
        ...OPENROUTER_FREE_MODELS.slice(0, 4),
      ])
    );
    const orBases = buildAiProviderBases('openrouter', {
      explicitBase: process.env.OPENROUTER_API_BASE,
      aiProxyUrl: process.env.AI_PROXY_URL,
    });
    const messages = options?.systemInstruction
      ? [
          { role: 'system', content: options.systemInstruction },
          { role: 'user', content: prompt },
        ]
      : [{ role: 'user', content: prompt }];

    const keySlots = openRouterPool.getAttemptOrder();
    for (const slot of keySlots) {
      for (const base of orBases) {
        let baseGeoBlocked = false;
        let keyExhausted = false;
        for (const orModel of orModels) {
          try {
            const res = await fetch(`${base}/chat/completions`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${slot.key}`,
                'HTTP-Referer': 'https://zima-trade-watchdog.zimaaa-lab.workers.dev',
                'X-Title': 'ZimaTrade AI',
              },
              body: JSON.stringify({
                model: orModel,
                messages,
                temperature: 0.2,
              }),
              signal: AbortSignal.timeout(providerTimeout(Math.max(timeoutMs, 18000))),
            });
            if (res.ok) {
              const data = (await res.json()) as any;
              const text = extractOpenRouterReplyText(data);
              if (text) {
                openRouterPool.markSuccess(slot.key);
                llmProviderBreaker.recordSuccess('OPENROUTER_AI');
                const resolvedModel = String(data?.model || orModel);
                return {
                  ok: true,
                  text,
                  source: 'OPENROUTER_AI',
                  modelUsed: `${resolvedModel} (${slot.masked})`,
                  latencyMs: Date.now() - startedAt,
                };
              }
            } else if (res.status === 403 || res.status === 451) {
              baseGeoBlocked = true;
              break;
            } else if (res.status === 401 || res.status === 402) {
              openRouterPool.markRateLimited(slot.key, 30 * 60_000, `HTTP ${res.status}`);
              keyExhausted = true;
              break;
            } else if (res.status === 429) {
              const bodyTxt = await res.text().catch(() => '');
              const isDailyLimit = /daily|free-models-per-day|limit/i.test(bodyTxt) && !/upstream/i.test(bodyTxt);
              if (isDailyLimit) {
                openRouterPool.markRateLimited(slot.key, 60 * 60_000, 'HTTP 429 Daily Free Limit');
                keyExhausted = true;
                break;
              }
              // Upstream model 429 -> try next free model on the same key
              continue;
            }
          } catch (err: any) {
            console.warn(`OpenRouter AI (${orModel}, ${slot.masked}) warning:`, err?.message || err);
          }
        }
        if (keyExhausted || !baseGeoBlocked) {
          break;
        }
      }
    }
    llmProviderBreaker.recordFailure('OPENROUTER_AI');
  }

  return null;
}

export const geminiQuotaGuard = new GeminiQuotaGuard(90 * 60_000);
export let cachedGeminiApiKey = '';
export let cachedGeminiClient: GoogleGenAI | null = null;

export function getGeminiClient(): GoogleGenAI | null {
  const key = String(process.env.GEMINI_API_KEY || '').trim();
  if (!isKeyValid(key)) {
    cachedGeminiApiKey = '';
    cachedGeminiClient = null;
    return null;
  }
  if (cachedGeminiClient && cachedGeminiApiKey === key) {
    return cachedGeminiClient;
  }
  cachedGeminiApiKey = key;
  cachedGeminiClient = new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedGeminiClient;
}

export async function callGeminiWithQuotaGuard(
  contents: any,
  options?: {
    systemInstruction?: string;
    jsonMode?: boolean;
    timeoutMs?: number;
    isBackground?: boolean;
  }
): Promise<{ ok: true; text: string; modelUsed: string; latencyMs: number } | null> {
  const client = getGeminiClient();
  if (!client) return null;

  const nowTs = Date.now();
  const candidates = geminiQuotaGuard.getAvailableModels({
    isBackground: options?.isBackground,
    nowTs,
  });
  if (candidates.length === 0) {
    return null;
  }

  geminiQuotaGuard.recordAttempt({ isBackground: options?.isBackground, nowTs });
  const timeoutMs = options?.timeoutMs || 14000;
  const startedAt = Date.now();

  for (const modelName of candidates) {
    try {
      const genRes = await Promise.race([
        client.models.generateContent({
          model: modelName,
          contents,
          config: {
            ...(options?.systemInstruction ? { systemInstruction: options.systemInstruction } : {}),
            ...(options?.jsonMode ? { responseMimeType: 'application/json' } : {}),
          },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Gemini timeout')), timeoutMs)
        ),
      ]);
      const text = String(genRes?.text || '').trim();
      if (text) {
        return {
          ok: true,
          text,
          modelUsed: modelName,
          latencyMs: Date.now() - startedAt,
        };
      }
    } catch (err: any) {
      const info = geminiQuotaGuard.recordError(modelName, err, Date.now());
      console.info(`[Gemini] ${modelName}: ${info.summary}; falling back cleanly.`);
    }
  }
  return null;
}

export function setGroqGeoBlockedUntil(ts: number): void {
  groqGeoBlockedUntil = ts;
}
