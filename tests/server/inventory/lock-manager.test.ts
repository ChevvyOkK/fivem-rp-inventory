import { beforeEach, describe, expect, it } from 'vitest';
import { LockManager } from '../../../src/server/inventory/lock-manager';

let now = 0;
let locks: LockManager;

beforeEach(() => {
  now = 1000;
  locks = new LockManager(60_000, () => now);
});

describe('LockManager', () => {
  it('lets one player hold a container and refuses a second', () => {
    expect(locks.tryAcquire('trunk:ABC', 1)).toBe(true);
    expect(locks.tryAcquire('trunk:ABC', 2)).toBe(false);
    expect(locks.holder('trunk:ABC')).toBe(1);
    expect(locks.holds('trunk:ABC', 2)).toBe(false);
  });

  it('is re-entrant for the holder', () => {
    locks.tryAcquire('trunk:ABC', 1);
    expect(locks.tryAcquire('trunk:ABC', 1)).toBe(true);
  });

  it('expires after the TTL, so a crashed client does not hold a trunk forever', () => {
    locks.tryAcquire('trunk:ABC', 1);
    now += 60_000;
    expect(locks.holder('trunk:ABC')).toBeUndefined();
    expect(locks.tryAcquire('trunk:ABC', 2)).toBe(true);
  });

  it('touch keeps an active holder alive', () => {
    locks.tryAcquire('trunk:ABC', 1);
    now += 50_000;
    locks.touch('trunk:ABC', 1);
    now += 50_000;
    expect(locks.holds('trunk:ABC', 1)).toBe(true);
  });

  it('touch by someone who is not the holder changes nothing', () => {
    locks.tryAcquire('trunk:ABC', 1);
    now += 50_000;
    locks.touch('trunk:ABC', 2);
    now += 10_000;
    expect(locks.holder('trunk:ABC')).toBeUndefined();
  });

  it('only the holder can release', () => {
    locks.tryAcquire('trunk:ABC', 1);
    expect(locks.release('trunk:ABC', 2)).toBe(false);
    expect(locks.release('trunk:ABC', 1)).toBe(true);
    expect(locks.tryAcquire('trunk:ABC', 2)).toBe(true);
  });

  it('releaseAll frees everything a disconnected player held and reports it', () => {
    locks.tryAcquire('trunk:ABC', 1);
    locks.tryAcquire('stash:bank', 1);
    locks.tryAcquire('trunk:XYZ', 2);
    expect(locks.releaseAll(1).sort()).toEqual(['stash:bank', 'trunk:ABC']);
    expect(locks.holder('trunk:ABC')).toBeUndefined();
    expect(locks.holder('trunk:XYZ')).toBe(2);
  });

  it('releaseAll does not report locks that had already expired', () => {
    locks.tryAcquire('trunk:ABC', 1);
    now += 60_000;
    expect(locks.releaseAll(1)).toEqual([]);
  });
});
