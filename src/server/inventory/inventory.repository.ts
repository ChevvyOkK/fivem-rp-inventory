import { DEFAULT_LIMITS, type InventoryKind } from '../../shared/inventories';
import { isItemId, itemDef, type ItemId } from '../../shared/items';
import type { InventoryView, ItemMetadata, SlotRow } from '../../shared/protocol';
import type { Sql, SqlRunner, WriteResult } from '../core/sql';
import {
  exceedsWeight,
  moveWeightDeltas,
  planAdd,
  planMove,
  planRemove,
  unitWeight,
  weightOf,
  type Placement,
  type Stack,
} from './rules';

export type Outcome =
  | 'ok'
  | 'stale'
  | 'no_inventory'
  | 'invalid_slot'
  | 'empty_slot'
  | 'not_enough'
  | 'slot_occupied'
  | 'stack_full'
  | 'no_space'
  | 'overweight';

export interface Coords {
  x: number;
  y: number;
  z: number;
}

export interface InventorySpec {
  id: string;
  kind: InventoryKind;
  slots: number;
  maxWeight: number;
  coords?: Coords;
}

export interface PlacedInventory extends Coords {
  id: string;
  kind: InventoryKind;
}

/** Inventory id -> the version the caller last saw. Any mismatch refuses the whole operation. */
export type Expect = Record<string, number>;

/** Who caused a change; goes into inventory_log. */
export interface Audit {
  actor: number | null;
  reason: string | null;
}

type LogAction = 'add' | 'remove' | 'move' | 'give' | 'drop' | 'use';

interface Locked {
  id: string;
  kind: InventoryKind;
  slots: number;
  maxWeight: number;
  version: number;
}

// Every operation:
// 1. locks the inventory rows involved with SELECT ... FOR UPDATE, always in `ORDER BY id`
//    (A->B and B->A take the locks in the same order: no deadlock);
// 2. refuses when a version the client saw is no longer current;
// 3. reads the slots (no other transaction can change them: it would need the row lock first),
//    plans the change with the pure rules, and writes it with conditional statements
//    (`... AND count > ?`, `... AND count + ? <= max`) that match no row instead of corrupting one;
// 4. bumps the versions and appends to inventory_log, all in the same transaction.
export class InventoryRepository {
  constructor(private readonly sql: Sql) {}

  async ensureCharacter(license: string, name: string): Promise<number> {
    await this.sql.query(
      'INSERT INTO inventory_characters (license, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)',
      [license, name],
    );
    const [row] = await this.sql.query<Array<{ id: number }>>(
      'SELECT id FROM inventory_characters WHERE license = ?',
      [license],
    );
    if (!row) throw new Error('Character was not created');
    return row.id;
  }

  /** Creates the container if it doesn't exist; an existing one only gets its coordinates updated. */
  async ensureInventory(spec: InventorySpec): Promise<void> {
    const { x = null, y = null, z = null } = spec.coords ?? {};
    await this.sql.query(
      `INSERT INTO inventory_inventories (id, kind, slots, max_weight, x, y, z) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE x = COALESCE(VALUES(x), x), y = COALESCE(VALUES(y), y), z = COALESCE(VALUES(z), z)`,
      [spec.id, spec.kind, spec.slots, spec.maxWeight, x, y, z],
    );
  }

  /** One statement, so the snapshot is consistent: version and items can't come from different commits. */
  async load(id: string): Promise<InventoryView | null> {
    const rows = await this.sql.query<LoadRow[]>(
      `SELECT i.id, i.kind, i.slots, i.max_weight AS maxWeight, i.version, t.slot, t.item, t.count, t.metadata
       FROM inventory_inventories i LEFT JOIN inventory_items t ON t.inventory_id = i.id
       WHERE i.id = ? ORDER BY t.slot`,
      [id],
    );
    const [first] = rows;
    if (!first) return null;
    const items = rows.filter((row) => row.slot !== null).map(toSlotRow);
    return {
      id: first.id,
      kind: first.kind,
      slots: first.slots,
      maxWeight: first.maxWeight,
      weight: weightOf(items),
      version: first.version,
      items,
    };
  }

  async placed(): Promise<PlacedInventory[]> {
    return this.sql.query<PlacedInventory[]>(
      'SELECT id, kind, x, y, z FROM inventory_inventories WHERE x IS NOT NULL AND y IS NOT NULL AND z IS NOT NULL',
    );
  }

  async slotAt(inventoryId: string, slot: number): Promise<SlotRow | null> {
    const [row] = await this.sql.query<ItemRow[]>(
      'SELECT slot, item, count, metadata FROM inventory_items WHERE inventory_id = ? AND slot = ?',
      [inventoryId, slot],
    );
    return row ? toSlotRow(row) : null;
  }

  async countOf(inventoryId: string, item: ItemId): Promise<number> {
    const [row] = await this.sql.query<Array<{ total: number | string }>>(
      'SELECT COALESCE(SUM(count), 0) AS total FROM inventory_items WHERE inventory_id = ? AND item = ?',
      [inventoryId, item],
    );
    return Number(row?.total ?? 0);
  }

  /** Slot to slot, inside one inventory or between two: split, merge, swap or plain move. */
  move(args: {
    from: string;
    fromSlot: number;
    to: string;
    toSlot: number;
    count: number;
    expect?: Expect;
    audit: Audit;
  }): Promise<Outcome> {
    return this.run(async (tx) => {
      const locked = await lockInventories(tx, [args.from, args.to], args.expect);
      if (typeof locked === 'string') return locked;
      return moveBetween(tx, locked.get(args.from)!, args.fromSlot, locked.get(args.to)!, args.toSlot, {
        count: args.count,
        action: 'move',
        audit: args.audit,
      });
    });
  }

  /** Hand `count` of a slot to another inventory; the receiver's slots are chosen by the rules. */
  give(args: {
    from: string;
    fromSlot: number;
    to: string;
    count: number;
    expect?: Expect;
    audit: Audit;
  }): Promise<Outcome> {
    return this.run(async (tx) => {
      if (args.from === args.to) return 'invalid_slot';
      const locked = await lockInventories(tx, [args.from, args.to], args.expect);
      if (typeof locked === 'string') return locked;
      const from = locked.get(args.from)!;
      const to = locked.get(args.to)!;

      if (args.fromSlot >= from.slots) return 'invalid_slot';
      const src = (await readSlots(tx, from.id)).find((row) => row.slot === args.fromSlot);
      if (!src) return 'empty_slot';
      if (args.count < 1 || args.count > src.count) return 'not_enough';

      const dstRows = await readSlots(tx, to.id);
      const placements = planAdd(dstRows, to.slots, src.item, args.count);
      if (!placements) return 'no_space';
      if (exceedsWeight(weightOf(dstRows), unitWeight(src.item) * args.count, to.maxWeight))
        return 'overweight';

      await take(tx, from.id, src, args.count);
      await applyPlacements(tx, to.id, src.item, src.metadata, placements);
      await bumpVersions(tx, [from.id, to.id]);
      await logMove(
        tx,
        from.id,
        to.id,
        src.item,
        args.count,
        args.fromSlot,
        placements[0]!.slot,
        'give',
        args.audit,
      );
      return 'ok';
    });
  }

  /** Puts a stack on the ground: a new drop inventory is created in the same transaction. */
  drop(args: {
    from: string;
    fromSlot: number;
    count: number;
    dropId: string;
    coords: Coords;
    expect?: Expect;
    audit: Audit;
  }): Promise<Outcome> {
    return this.run(async (tx) => {
      const locked = await lockInventories(tx, [args.from], args.expect);
      if (typeof locked === 'string') return locked;
      const limits = DEFAULT_LIMITS.drop;
      await tx.query(
        'INSERT INTO inventory_inventories (id, kind, slots, max_weight, x, y, z) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [args.dropId, 'drop', limits.slots, limits.maxWeight, args.coords.x, args.coords.y, args.coords.z],
      );
      const drop: Locked = { id: args.dropId, kind: 'drop', ...limits, version: 0 };
      return moveBetween(tx, locked.get(args.from)!, args.fromSlot, drop, 0, {
        count: args.count,
        action: 'drop',
        audit: args.audit,
      });
    });
  }

  /** For other resources: put items into any inventory wherever they fit. */
  add(args: {
    inventory: string;
    item: ItemId;
    count: number;
    metadata: ItemMetadata | null;
    audit: Audit;
  }): Promise<Outcome> {
    return this.run(async (tx) => {
      const locked = await lockInventories(tx, [args.inventory]);
      if (typeof locked === 'string') return locked;
      const inv = locked.get(args.inventory)!;
      const rows = await readSlots(tx, inv.id);
      const placements = planAdd(rows, inv.slots, args.item, args.count);
      if (!placements) return 'no_space';
      if (exceedsWeight(weightOf(rows), unitWeight(args.item) * args.count, inv.maxWeight))
        return 'overweight';

      await applyPlacements(tx, inv.id, args.item, args.metadata, placements);
      await bumpVersions(tx, [inv.id]);
      await log(tx, inv.id, 'add', args.item, args.count, placements[0]!.slot, null, args.audit);
      return 'ok';
    });
  }

  /** For other resources: take items from wherever they are, lowest slots first. */
  removeItem(args: { inventory: string; item: ItemId; count: number; audit: Audit }): Promise<Outcome> {
    return this.run(async (tx) => {
      const locked = await lockInventories(tx, [args.inventory]);
      if (typeof locked === 'string') return locked;
      const rows = await readSlots(tx, args.inventory);
      const removals = planRemove(rows, args.item, args.count);
      if (!removals) return 'not_enough';

      for (const removal of removals) {
        await take(
          tx,
          args.inventory,
          rows.find((row) => row.slot === removal.slot)!,
          removal.count,
        );
      }
      await bumpVersions(tx, [args.inventory]);
      await log(tx, args.inventory, 'remove', args.item, -args.count, removals[0]!.slot, null, args.audit);
      return 'ok';
    });
  }

  /** Spends units of one specific slot (using a consumable); the item must still be what the caller saw. */
  removeFromSlot(args: {
    inventory: string;
    slot: number;
    item: ItemId;
    count: number;
    expect?: Expect;
    audit: Audit;
  }): Promise<Outcome> {
    return this.run(async (tx) => {
      const locked = await lockInventories(tx, [args.inventory], args.expect);
      if (typeof locked === 'string') return locked;
      const row = (await readSlots(tx, args.inventory)).find((r) => r.slot === args.slot);
      if (!row || row.item !== args.item) return 'empty_slot';
      if (row.count < args.count) return 'not_enough';

      await take(tx, args.inventory, row, args.count);
      await bumpVersions(tx, [args.inventory]);
      await log(tx, args.inventory, 'use', args.item, -args.count, args.slot, null, args.audit);
      return 'ok';
    });
  }

  /** An empty drop is garbage. The row lock makes "empty" and "deleted" one step: nobody can add in between. */
  async deleteDropIfEmpty(id: string): Promise<boolean> {
    let deleted = false;
    await this.sql.transaction(async (tx) => {
      const [row] = await tx.query<Array<{ id: string }>>(
        "SELECT id FROM inventory_inventories WHERE id = ? AND kind = 'drop' FOR UPDATE",
        [id],
      );
      if (!row) return true;
      const [item] = await tx.query<Array<{ one: number }>>(
        'SELECT 1 AS one FROM inventory_items WHERE inventory_id = ? LIMIT 1',
        [id],
      );
      if (item) return true;
      await tx.query('DELETE FROM inventory_inventories WHERE id = ?', [id]);
      deleted = true;
      return true;
    });
    return deleted;
  }

  /** Drops nobody collected. Their items go with them; inventory_log keeps the history. */
  async purgeDropsOlderThan(hours: number): Promise<number> {
    const result = await this.sql.query<WriteResult>(
      "DELETE FROM inventory_inventories WHERE kind = 'drop' AND created_at < NOW() - INTERVAL ? HOUR",
      [hours],
    );
    return result.affectedRows;
  }

  // Business refusals roll the transaction back and surface as the outcome; errors reject.
  private run(work: (tx: SqlRunner) => Promise<Outcome>): Promise<Outcome> {
    let outcome: Outcome = 'ok';
    return this.sql
      .transaction(async (tx) => {
        outcome = await work(tx);
        return outcome === 'ok';
      })
      .then(() => outcome);
  }
}

interface ItemRow {
  slot: number;
  item: string;
  count: number;
  metadata: string | ItemMetadata | null;
}

interface LoadRow extends Omit<ItemRow, 'slot' | 'item' | 'count'> {
  id: string;
  kind: InventoryKind;
  slots: number;
  maxWeight: number;
  version: number;
  slot: number | null;
  item: string | null;
  count: number | null;
}

function toSlotRow(row: {
  slot: number | null;
  item: string | null;
  count: number | null;
  metadata: unknown;
}): SlotRow {
  if (row.slot === null || row.count === null || !isItemId(row.item)) {
    // An item removed from items.ts while players still own it needs a migration, not a silent skip.
    throw new Error(`Unknown item "${String(row.item)}" in the database`);
  }
  const raw = row.metadata;
  const metadata = raw === null || raw === undefined ? null : typeof raw === 'string' ? JSON.parse(raw) : raw;
  return { slot: row.slot, item: row.item, count: row.count, metadata: metadata as ItemMetadata | null };
}

async function readSlots(tx: SqlRunner, inventoryId: string): Promise<SlotRow[]> {
  const rows = await tx.query<ItemRow[]>(
    'SELECT slot, item, count, metadata FROM inventory_items WHERE inventory_id = ? ORDER BY slot',
    [inventoryId],
  );
  return rows.map(toSlotRow);
}

async function lockInventories(
  tx: SqlRunner,
  ids: string[],
  expect: Expect = {},
): Promise<Map<string, Locked> | 'no_inventory' | 'stale'> {
  const unique = [...new Set(ids)];
  const rows = await tx.query<Locked[]>(
    `SELECT id, kind, slots, max_weight AS maxWeight, version FROM inventory_inventories
     WHERE id IN (${unique.map(() => '?').join(', ')}) ORDER BY id FOR UPDATE`,
    unique,
  );
  if (rows.length !== unique.length) return 'no_inventory';
  const locked = new Map(rows.map((row) => [row.id, row]));
  for (const [id, version] of Object.entries(expect)) {
    if (locked.get(id)?.version !== version) return 'stale';
  }
  return locked;
}

async function bumpVersions(tx: SqlRunner, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  await tx.query(
    `UPDATE inventory_inventories SET version = version + 1 WHERE id IN (${unique.map(() => '?').join(', ')})`,
    unique,
  );
}

async function moveBetween(
  tx: SqlRunner,
  from: Locked,
  fromSlot: number,
  to: Locked,
  toSlot: number,
  options: { count: number; action: 'move' | 'drop'; audit: Audit },
): Promise<Outcome> {
  if (fromSlot >= from.slots || toSlot >= to.slots) return 'invalid_slot';
  if (from.id === to.id && fromSlot === toSlot) return 'invalid_slot';

  const srcRows = await readSlots(tx, from.id);
  const dstRows = from.id === to.id ? srcRows : await readSlots(tx, to.id);
  const src = srcRows.find((row) => row.slot === fromSlot);
  if (!src) return 'empty_slot';
  const dst = dstRows.find((row) => row.slot === toSlot);

  const planned = planMove(src, dst, options.count);
  if (!planned.ok) return planned.error;

  // Inside one inventory the total weight doesn't change, so only a transfer between two can overflow.
  if (from.id !== to.id) {
    const delta = moveWeightDeltas(planned.plan, src, dst, options.count);
    if (
      exceedsWeight(weightOf(dstRows), delta.dst, to.maxWeight) ||
      exceedsWeight(weightOf(srcRows), delta.src, from.maxWeight)
    ) {
      return 'overweight';
    }
  }

  await take(tx, from.id, src, options.count);
  if (planned.plan === 'merge') {
    await stackOnto(tx, to.id, toSlot, src.item, options.count);
  } else {
    // Swap: the other stack leaves its slot before anything is inserted, so no key collides.
    if (planned.plan === 'swap' && dst) await take(tx, to.id, dst, dst.count);
    await insertRow(tx, to.id, toSlot, { item: src.item, count: options.count, metadata: src.metadata });
    if (planned.plan === 'swap' && dst) await insertRow(tx, from.id, fromSlot, dst);
  }

  await bumpVersions(tx, [from.id, to.id]);
  await logMove(tx, from.id, to.id, src.item, options.count, fromSlot, toSlot, options.action, options.audit);
  if (planned.plan === 'swap' && dst) {
    await logMove(tx, to.id, from.id, dst.item, dst.count, toSlot, fromSlot, options.action, options.audit);
  }
  return 'ok';
}

// A partial take updates the stack; taking the whole stack deletes the row (count >= 1 is a CHECK).
// Both statements match nothing if the stack isn't what was read: that is a bug, so it aborts.
async function take(tx: SqlRunner, inventoryId: string, row: SlotRow, count: number): Promise<void> {
  const result =
    count < row.count
      ? await tx.query<WriteResult>(
          'UPDATE inventory_items SET count = count - ? WHERE inventory_id = ? AND slot = ? AND item = ? AND count > ?',
          [count, inventoryId, row.slot, row.item, count],
        )
      : await tx.query<WriteResult>(
          'DELETE FROM inventory_items WHERE inventory_id = ? AND slot = ? AND item = ? AND count = ?',
          [inventoryId, row.slot, row.item, count],
        );
  if (result.affectedRows !== 1) throw new Error(`Slot ${row.slot} of ${inventoryId} changed under a lock`);
}

async function insertRow(tx: SqlRunner, inventoryId: string, slot: number, stack: Stack): Promise<void> {
  await tx.query(
    'INSERT INTO inventory_items (inventory_id, slot, item, count, metadata) VALUES (?, ?, ?, ?, ?)',
    [inventoryId, slot, stack.item, stack.count, stack.metadata ? JSON.stringify(stack.metadata) : null],
  );
}

async function stackOnto(
  tx: SqlRunner,
  inventoryId: string,
  slot: number,
  item: ItemId,
  count: number,
): Promise<void> {
  const result = await tx.query<WriteResult>(
    'UPDATE inventory_items SET count = count + ? WHERE inventory_id = ? AND slot = ? AND item = ? AND count + ? <= ?',
    [count, inventoryId, slot, item, count, itemDef(item).maxStack],
  );
  if (result.affectedRows !== 1) throw new Error(`Slot ${slot} of ${inventoryId} can't take ${count} more`);
}

async function applyPlacements(
  tx: SqlRunner,
  inventoryId: string,
  item: ItemId,
  metadata: ItemMetadata | null,
  placements: Placement[],
): Promise<void> {
  for (const placement of placements) {
    if (placement.existing) await stackOnto(tx, inventoryId, placement.slot, item, placement.count);
    else await insertRow(tx, inventoryId, placement.slot, { item, count: placement.count, metadata });
  }
}

async function log(
  tx: SqlRunner,
  inventoryId: string,
  action: LogAction,
  item: ItemId,
  delta: number,
  slot: number,
  other: string | null,
  audit: Audit,
): Promise<void> {
  await tx.query(
    'INSERT INTO inventory_log (inventory_id, action, item, delta, slot, other_inventory, actor_id, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [inventoryId, action, item, delta, slot, other, audit.actor, audit.reason],
  );
}

// A move touches two inventories (or one twice): the stack leaves one and enters the other.
async function logMove(
  tx: SqlRunner,
  from: string,
  to: string,
  item: ItemId,
  count: number,
  fromSlot: number,
  toSlot: number,
  action: LogAction,
  audit: Audit,
): Promise<void> {
  await log(tx, from, action, item, -count, fromSlot, to, audit);
  await log(tx, to, action, item, count, toSlot, from, audit);
}
