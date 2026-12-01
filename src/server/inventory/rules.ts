import { itemDef, type ItemId } from '../../shared/items';
import type { ItemMetadata, SlotRow } from '../../shared/protocol';

// Pure rules: what may stack, what fits, where things go. No database here, so every branch
// is unit-tested; the repository only applies the plan inside a locked transaction.

export interface Stack {
  item: ItemId;
  count: number;
  metadata: ItemMetadata | null;
}

export function unitWeight(item: ItemId): number {
  return itemDef(item).weight;
}

export function weightOf(rows: ReadonlyArray<Pick<Stack, 'item' | 'count'>>): number {
  return rows.reduce((sum, row) => sum + unitWeight(row.item) * row.count, 0);
}

/** Only an increase can break the limit: an inventory already over it may still lose weight. */
export function exceedsWeight(current: number, delta: number, max: number): boolean {
  return delta > 0 && current + delta > max;
}

// Two stacks merge when they are the same non-unique item. Unique items never merge: each has its own metadata.
export function canStack(a: Stack, b: Stack): boolean {
  return a.item === b.item && !itemDef(a.item).unique;
}

export type MovePlan = 'place' | 'merge' | 'swap';
export type MoveError = 'not_enough' | 'slot_occupied' | 'stack_full';

/** What moving `count` of `src` onto the slot holding `dst` (or nothing) does. */
export function planMove(
  src: Stack,
  dst: Stack | undefined,
  count: number,
): { ok: true; plan: MovePlan } | { ok: false; error: MoveError } {
  if (count < 1 || count > src.count) return { ok: false, error: 'not_enough' };
  if (!dst) return { ok: true, plan: 'place' };
  if (canStack(src, dst)) {
    return dst.count + count <= itemDef(src.item).maxStack
      ? { ok: true, plan: 'merge' }
      : { ok: false, error: 'stack_full' };
  }
  // Different items: a swap is only meaningful for whole stacks.
  return count === src.count ? { ok: true, plan: 'swap' } : { ok: false, error: 'slot_occupied' };
}

/** Weight change of the source and destination inventories for a planned move. */
export function moveWeightDeltas(
  plan: MovePlan,
  src: Stack,
  dst: Stack | undefined,
  count: number,
): { src: number; dst: number } {
  if (plan === 'swap' && dst) {
    const diff = weightOf([dst]) - weightOf([src]);
    return { src: diff, dst: -diff };
  }
  const moved = unitWeight(src.item) * count;
  return { src: -moved, dst: moved };
}

export interface Placement {
  slot: number;
  /** Units to put there. */
  count: number;
  /** True: add to the stack already in the slot; false: a new row. */
  existing: boolean;
}

/**
 * Where `count` units of an item go: first top up existing stacks in slot order, then fill
 * free slots in ascending order. Null when there is no room.
 */
export function planAdd(
  rows: readonly SlotRow[],
  slots: number,
  item: ItemId,
  count: number,
): Placement[] | null {
  const { maxStack, unique } = itemDef(item);
  const placements: Placement[] = [];
  let left = count;

  if (!unique) {
    for (const row of [...rows].sort((a, b) => a.slot - b.slot)) {
      if (left === 0) break;
      if (row.item !== item || row.count >= maxStack) continue;
      const take = Math.min(left, maxStack - row.count);
      placements.push({ slot: row.slot, count: take, existing: true });
      left -= take;
    }
  }

  const used = new Set(rows.map((row) => row.slot));
  for (let slot = 0; slot < slots && left > 0; slot++) {
    if (used.has(slot)) continue;
    const take = Math.min(left, maxStack);
    placements.push({ slot, count: take, existing: false });
    left -= take;
  }
  return left === 0 ? placements : null;
}

export interface Removal {
  slot: number;
  count: number;
}

/** Which stacks `count` units of an item are taken from (lowest slots first). Null when there are fewer. */
export function planRemove(rows: readonly SlotRow[], item: ItemId, count: number): Removal[] | null {
  const removals: Removal[] = [];
  let left = count;
  for (const row of [...rows].sort((a, b) => a.slot - b.slot)) {
    if (left === 0) break;
    if (row.item !== item) continue;
    const take = Math.min(left, row.count);
    removals.push({ slot: row.slot, count: take });
    left -= take;
  }
  return left === 0 ? removals : null;
}
