import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../../../src/server/core/rate-limit';

describe('RateLimiter', () => {
  it('allows the limit per window per player, then refuses until the window ends', () => {
    let now = 0;
    const limiter = new RateLimiter({ limit: 2, windowMs: 1000 }, () => now);

    expect([limiter.tryConsume(1), limiter.tryConsume(1), limiter.tryConsume(1)]).toEqual([
      true,
      true,
      false,
    ]);
    expect(limiter.tryConsume(2)).toBe(true);
    now = 1000;
    expect(limiter.tryConsume(1)).toBe(true);
  });

  it('forgets a player who left', () => {
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000 }, () => 0);
    limiter.tryConsume(1);
    limiter.forget(1);
    expect(limiter.tryConsume(1)).toBe(true);
  });
});
