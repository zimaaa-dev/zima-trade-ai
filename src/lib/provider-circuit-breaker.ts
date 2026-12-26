// Per-provider circuit breaker for the LLM fallback chain.
// A provider that keeps failing (timeout, 5xx, quota) is skipped for a cooldown
// instead of charging the chain its full timeout on every single verdict.

export interface ProviderBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  now?: () => number;
}

export interface ProviderBreakerSnapshot {
  failures: number;
  openForMs: number;
}

export class ProviderCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly state = new Map<string, { failures: number; openUntil: number }>();

  constructor(options: ProviderBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, Math.floor(options.failureThreshold ?? 2));
    this.cooldownMs = Math.max(0, Math.floor(options.cooldownMs ?? 90_000));
    this.now = options.now ?? (() => Date.now());
  }

  /** True while the provider may be called (closed, or cooldown has expired). */
  canAttempt(provider: string): boolean {
    const s = this.state.get(provider);
    return !s || s.openUntil <= this.now();
  }

  recordSuccess(provider: string): void {
    this.state.delete(provider);
  }

  recordFailure(provider: string): void {
    const cur = this.state.get(provider);
    const failures = (cur?.failures ?? 0) + 1;
    const openUntil = failures >= this.failureThreshold ? this.now() + this.cooldownMs : 0;
    this.state.set(provider, { failures, openUntil });
  }

  snapshot(): Record<string, ProviderBreakerSnapshot> {
    const out: Record<string, ProviderBreakerSnapshot> = {};
    const now = this.now();
    for (const [name, s] of this.state) {
      out[name] = { failures: s.failures, openForMs: Math.max(0, s.openUntil - now) };
    }
    return out;
  }
}
