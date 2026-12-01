interface Window {
  count: number;
  resetAt: number;
}

export interface RateLimit {
  limit: number;
  windowMs: number;
}

// Fixed window counter per player. In memory: a player is connected to exactly one FXServer, the
// check runs on every event, and losing the counters on restart is harmless.
export class RateLimiter {
  private readonly windows = new Map<number, Window>();

  constructor(
    private readonly rule: RateLimit,
    private readonly now: () => number = Date.now,
  ) {}

  tryConsume(key: number): boolean {
    const now = this.now();
    const window = this.windows.get(key);
    if (!window || now >= window.resetAt) {
      this.windows.set(key, { count: 1, resetAt: now + this.rule.windowMs });
      return true;
    }
    if (window.count >= this.rule.limit) return false;
    window.count++;
    return true;
  }

  forget(key: number): void {
    this.windows.delete(key);
  }
}
