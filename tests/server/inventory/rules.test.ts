import { describe, expect, it } from 'vitest';
import type { SlotRow } from '../../../src/shared/protocol';
import {
  canStack,
  exceedsWeight,
  moveWeightDeltas,
  planAdd,
  planMove,
  planRemove,
  weightOf,
  type Stack,
} from '../../../src/server/inventory/rules';

const water = (count: number): Stack => ({ item: 'water', count, metadata: null });
const pistol = (serial: string): Stack => ({ item: 'pistol', count: 1, metadata: { serial } });
const row = (slot: number, stack: Stack): SlotRow => ({ slot, ...stack });

describe('weight', () => {
  it('sums unit weight times count', () => {
    // water 500 g, bandage 100 g
    expect(weightOf([water(3), { item: 'bandage', count: 5, metadata: null }])).toBe(2000);
    expect(weightOf([])).toBe(0);
  });

  it('only an increase can exceed the limit', () => {
    expect(exceedsWeight(900, 100, 1000)).toBe(false);
    expect(exceedsWeight(900, 101, 1000)).toBe(true);
    // Already over the limit (e.g. an item got heavier): taking weight out must still work.
    expect(exceedsWeight(1200, -300, 1000)).toBe(false);
    expect(exceedsWeight(1200, 0, 1000)).toBe(false);
  });
});

describe('canStack', () => {
  it('merges equal ordinary items only', () => {
    expect(canStack(water(1), water(5))).toBe(true);
    expect(canStack(water(1), { item: 'bandage', count: 1, metadata: null })).toBe(false);
  });

  it('never merges unique items, even of the same kind', () => {
    expect(canStack(pistol('A'), pistol('A'))).toBe(false);
  });
});

describe('planMove', () => {
  it('places into an empty slot (also a split of a stack)', () => {
    expect(planMove(water(10), undefined, 4)).toEqual({ ok: true, plan: 'place' });
    expect(planMove(water(10), undefined, 10)).toEqual({ ok: true, plan: 'place' });
  });

  it('merges equal stacks up to the max stack', () => {
    expect(planMove(water(5), water(15), 5)).toEqual({ ok: true, plan: 'merge' });
    expect(planMove(water(5), water(16), 5)).toEqual({ ok: false, error: 'stack_full' });
  });

  it('swaps different items only when the whole stack moves', () => {
    const bandages: Stack = { item: 'bandage', count: 2, metadata: null };
    expect(planMove(water(5), bandages, 5)).toEqual({ ok: true, plan: 'swap' });
    expect(planMove(water(5), bandages, 2)).toEqual({ ok: false, error: 'slot_occupied' });
  });

  it('swaps two unique items of the same kind instead of merging them', () => {
    expect(planMove(pistol('A'), pistol('B'), 1)).toEqual({ ok: true, plan: 'swap' });
  });

  it('refuses to move more than the stack holds or less than one', () => {
    expect(planMove(water(5), undefined, 6)).toEqual({ ok: false, error: 'not_enough' });
    expect(planMove(water(5), undefined, 0)).toEqual({ ok: false, error: 'not_enough' });
  });
});

describe('moveWeightDeltas', () => {
  it('moves weight from the source to the destination', () => {
    expect(moveWeightDeltas('place', water(10), undefined, 4)).toEqual({ src: -2000, dst: 2000 });
    expect(moveWeightDeltas('merge', water(10), water(1), 10)).toEqual({ src: -5000, dst: 5000 });
  });

  it('a swap changes each side by the difference between the two stacks', () => {
    const bandages: Stack = { item: 'bandage', count: 2, metadata: null }; // 200 g
    // source gives 5 water (2500 g) and receives 200 g
    expect(moveWeightDeltas('swap', water(5), bandages, 5)).toEqual({ src: -2300, dst: 2300 });
  });
});

describe('planAdd', () => {
  it('tops up existing stacks first, then uses free slots in order', () => {
    const rows = [row(0, water(18)), row(2, water(20))];
    // slot 0 takes 2 (max 20), the remaining 25 go to free slots 1 (20) and 3 (5)
    expect(planAdd(rows, 10, 'water', 27)).toEqual([
      { slot: 0, count: 2, existing: true },
      { slot: 1, count: 20, existing: false },
      { slot: 3, count: 5, existing: false },
    ]);
  });

  it('returns null when there are not enough slots', () => {
    expect(planAdd([row(0, water(20))], 1, 'water', 1)).toBeNull();
    expect(planAdd([], 2, 'water', 41)).toBeNull();
  });

  it('puts a unique item in its own slot and never stacks it', () => {
    expect(planAdd([row(0, pistol('A'))], 3, 'pistol', 1)).toEqual([{ slot: 1, count: 1, existing: false }]);
  });
});

describe('planRemove', () => {
  it('takes from the lowest slots first', () => {
    const rows = [row(3, water(5)), row(1, water(4)), row(2, { item: 'bandage', count: 9, metadata: null })];
    expect(planRemove(rows, 'water', 6)).toEqual([
      { slot: 1, count: 4 },
      { slot: 3, count: 2 },
    ]);
  });

  it('returns null when the owner has fewer', () => {
    expect(planRemove([row(0, water(3))], 'water', 4)).toBeNull();
    expect(planRemove([], 'water', 1)).toBeNull();
  });
});
