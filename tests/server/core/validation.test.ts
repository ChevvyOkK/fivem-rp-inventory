import { describe, expect, it } from 'vitest';
import { isInventoryId, normalizePlate } from '../../../src/shared/inventories';
import { checkArgs, custom, int, isMetadata, str } from '../../../src/server/core/validation';

describe('int', () => {
  const check = int(1, 1000);

  it('accepts integers inside the range', () => {
    expect([1, 500, 1000].every(check)).toBe(true);
  });

  it('rejects everything else a client could send', () => {
    for (const bad of [0, 1001, 1.5, NaN, Infinity, -1, '5', null, undefined, {}, [], 2 ** 60]) {
      expect(check(bad)).toBe(false);
    }
  });
});

describe('checkArgs', () => {
  const checks = [custom<string>(isInventoryId), int(0, 199)] as const;

  it('requires the exact number of arguments', () => {
    expect(checkArgs(['player:1', 3], [...checks])).toBe(true);
    expect(checkArgs(['player:1'], [...checks])).toBe(false);
    expect(checkArgs(['player:1', 3, 'extra'], [...checks])).toBe(false);
  });

  it('rejects a wrong type in any position', () => {
    expect(checkArgs([5, 3], [...checks])).toBe(false);
    expect(checkArgs(['player:1', '3'], [...checks])).toBe(false);
  });
});

describe('str', () => {
  it('checks length bounds', () => {
    expect(str(1, 3)('ab')).toBe(true);
    expect(str(1, 3)('')).toBe(false);
    expect(str(1, 3)('abcd')).toBe(false);
    expect(str(1, 3)(12)).toBe(false);
  });
});

describe('isInventoryId', () => {
  it('accepts the four kinds', () => {
    expect(isInventoryId('player:12')).toBe(true);
    expect(isInventoryId('trunk:AB 123')).toBe(true);
    expect(isInventoryId('stash:police-armory_1')).toBe(true);
    expect(isInventoryId('drop:3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b')).toBe(true);
  });

  it('rejects anything that could be an injection or a made-up kind', () => {
    for (const bad of [
      'player:',
      'player:-1',
      "player:1' OR '1'='1",
      'trunk:lowercase',
      'trunk:TOOLONGPLATE',
      'stash:UPPER',
      'drop:not-a-uuid',
      'admin:1',
      '',
      42,
      null,
    ]) {
      expect(isInventoryId(bad)).toBe(false);
    }
  });
});

describe('normalizePlate', () => {
  it('trims and upper-cases', () => {
    expect(normalizePlate(' ab 123 ')).toBe('AB 123');
  });

  it('refuses plates that are not what a vehicle can show', () => {
    expect(normalizePlate('')).toBeNull();
    expect(normalizePlate('TOOLONG123')).toBeNull();
    expect(normalizePlate("A'B")).toBeNull();
  });
});

describe('isMetadata', () => {
  it('accepts a flat object of primitives', () => {
    expect(isMetadata({ serial: 'A1', ammo: 12, suppressed: false })).toBe(true);
    expect(isMetadata({})).toBe(true);
  });

  it('rejects nesting, arrays, non-finite numbers and oversize payloads', () => {
    expect(isMetadata({ nested: { a: 1 } })).toBe(false);
    expect(isMetadata([1, 2])).toBe(false);
    expect(isMetadata(null)).toBe(false);
    expect(isMetadata({ n: NaN })).toBe(false);
    expect(isMetadata({ big: 'x'.repeat(600) })).toBe(false);
    expect(isMetadata(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 1])))).toBe(false);
  });
});
