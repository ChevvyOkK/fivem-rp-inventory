import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../../src/shared/inventories';
import { isItemId, ITEMS } from '../../src/shared/items';
import { MAX_STACK_COUNT } from '../../src/shared/protocol';

// The catalog is code, so its invariants are tests: a typo here would otherwise surface as a dupe or a crash in game.
describe('item catalog', () => {
  const entries = Object.entries(ITEMS);

  it('uses ids that fit the database column', () => {
    for (const [id] of entries) expect(id).toMatch(/^[a-z][a-z0-9_]{0,31}$/);
  });

  it('has positive integer weights and stack sizes within the CHECK constraint', () => {
    for (const [, def] of entries) {
      expect(Number.isInteger(def.weight) && def.weight > 0).toBe(true);
      expect(Number.isInteger(def.maxStack) && def.maxStack >= 1 && def.maxStack <= MAX_STACK_COUNT).toBe(
        true,
      );
    }
  });

  it('keeps unique items to one per slot', () => {
    for (const [, def] of entries) if (def.unique) expect(def.maxStack).toBe(1);
  });

  it('only consumes items that can be used', () => {
    for (const [, def] of entries) if (def.consumeOnUse) expect(def.usable).toBe(true);
  });

  it('lets every single item fit into every kind of container', () => {
    for (const [, def] of entries) {
      for (const limits of Object.values(DEFAULT_LIMITS))
        expect(def.weight).toBeLessThanOrEqual(limits.maxWeight);
    }
  });

  it('recognises only its own ids, not inherited object properties', () => {
    expect(isItemId('water')).toBe(true);
    expect(isItemId('toString')).toBe(false);
    expect(isItemId('__proto__')).toBe(false);
    expect(isItemId(5)).toBe(false);
  });
});
