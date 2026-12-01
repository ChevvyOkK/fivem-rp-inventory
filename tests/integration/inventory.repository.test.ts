import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { dropInventoryId } from '../../src/shared/inventories';
import type { ItemId } from '../../src/shared/items';
import type { ItemMetadata } from '../../src/shared/protocol';
import {
  InventoryRepository,
  type Audit,
  type Outcome,
} from '../../src/server/inventory/inventory.repository';
import { createTestSql, testDatabaseUrl } from './mysql-sql';

const { sql, pool } = createTestSql(testDatabaseUrl());
const repo = new InventoryRepository(sql);
const AUDIT: Audit = { actor: 1, reason: null };

beforeEach(async () => {
  await pool.query('DELETE FROM inventory_log');
  await pool.query('DELETE FROM inventory_items');
  await pool.query('DELETE FROM inventory_inventories');
  await pool.query('DELETE FROM inventory_characters');
});

afterAll(() => pool.end());

async function inventory(id: string, slots = 30, maxWeight = 1_000_000): Promise<string> {
  const kind = id.slice(0, id.indexOf(':')) as 'player' | 'trunk' | 'stash' | 'drop';
  await repo.ensureInventory({ id, kind, slots, maxWeight });
  return id;
}

async function stock(id: string, item: ItemId, count: number, metadata: ItemMetadata | null = null) {
  const outcome = await repo.add({
    inventory: id,
    item,
    count,
    metadata,
    audit: { actor: null, reason: 'seed' },
  });
  expect(outcome).toBe('ok');
}

async function slots(id: string): Promise<Array<{ slot: number; item: string; count: number }>> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT slot, item, count FROM inventory_items WHERE inventory_id = ? ORDER BY slot',
    [id],
  );
  return rows.map((r) => ({ slot: r.slot, item: r.item, count: r.count }));
}

async function versionOf(id: string): Promise<number> {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT version FROM inventory_inventories WHERE id = ?', [
    id,
  ]);
  return rows[0]?.version;
}

// The invariant behind "no dupes": moves and hand-overs never create or destroy items, so the sum per item
// over every inventory is the same before and after.
async function totals(): Promise<Record<string, number>> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT item, SUM(count) AS total FROM inventory_items GROUP BY item',
  );
  return Object.fromEntries(rows.map((r) => [r.item, Number(r.total)]));
}

const countOutcomes = (outcomes: Outcome[]) =>
  outcomes.reduce<Record<string, number>>((acc, o) => ({ ...acc, [o]: (acc[o] ?? 0) + 1 }), {});

describe('add and remove', () => {
  it('tops up stacks, then fills free slots, and logs it', async () => {
    const a = await inventory('player:1');
    await stock(a, 'water', 25);

    expect(await slots(a)).toEqual([
      { slot: 0, item: 'water', count: 20 },
      { slot: 1, item: 'water', count: 5 },
    ]);
    expect(await versionOf(a)).toBe(1);

    await stock(a, 'water', 18); // 15 more fit into slot 1, 3 go to slot 2
    expect(await slots(a)).toEqual([
      { slot: 0, item: 'water', count: 20 },
      { slot: 1, item: 'water', count: 20 },
      { slot: 2, item: 'water', count: 3 },
    ]);
  });

  it('refuses what does not fit by weight or by slots and writes nothing', async () => {
    const light = await inventory('player:1', 30, 2_000); // 4 bottles of water
    expect(await repo.add({ inventory: light, item: 'water', count: 5, metadata: null, audit: AUDIT })).toBe(
      'overweight',
    );
    const small = await inventory('player:2', 1);
    await stock(small, 'water', 20);
    expect(await repo.add({ inventory: small, item: 'water', count: 1, metadata: null, audit: AUDIT })).toBe(
      'no_space',
    );

    expect(await slots(light)).toEqual([]);
    expect(await versionOf(light)).toBe(0);
    const [logRows] = await pool.query<RowDataPacket[]>(
      'SELECT 1 FROM inventory_log WHERE inventory_id = ?',
      [light],
    );
    expect(logRows).toHaveLength(0);
  });

  it('refuses to add to an inventory that does not exist', async () => {
    expect(
      await repo.add({ inventory: 'player:404', item: 'water', count: 1, metadata: null, audit: AUDIT }),
    ).toBe('no_inventory');
  });

  it('removes across stacks, lowest slot first, and refuses to remove more than owned', async () => {
    const a = await inventory('player:1');
    await stock(a, 'water', 30); // 20 + 10
    expect(await repo.removeItem({ inventory: a, item: 'water', count: 25, audit: AUDIT })).toBe('ok');
    expect(await slots(a)).toEqual([{ slot: 1, item: 'water', count: 5 }]);

    expect(await repo.removeItem({ inventory: a, item: 'water', count: 6, audit: AUDIT })).toBe('not_enough');
    expect(await slots(a)).toEqual([{ slot: 1, item: 'water', count: 5 }]);
  });

  it('spends one unit of a slot only if the slot still holds the item the caller saw', async () => {
    const a = await inventory('player:1');
    await stock(a, 'bandage', 2);
    const args = { inventory: a, slot: 0, count: 1, audit: AUDIT };
    expect(await repo.removeFromSlot({ ...args, item: 'water' })).toBe('empty_slot');
    expect(await repo.removeFromSlot({ ...args, item: 'bandage' })).toBe('ok');
    expect(await slots(a)).toEqual([{ slot: 0, item: 'bandage', count: 1 }]);
  });
});

describe('move', () => {
  const move = (
    from: string,
    fromSlot: number,
    to: string,
    toSlot: number,
    count: number,
    expect?: Record<string, number>,
  ) => repo.move({ from, fromSlot, to, toSlot, count, expect, audit: AUDIT });

  it('moves a whole stack, splits one and merges stacks back', async () => {
    const a = await inventory('player:1');
    await stock(a, 'water', 10);

    expect(await move(a, 0, a, 5, 4)).toBe('ok'); // split
    expect(await slots(a)).toEqual([
      { slot: 0, item: 'water', count: 6 },
      { slot: 5, item: 'water', count: 4 },
    ]);

    expect(await move(a, 5, a, 0, 4)).toBe('ok'); // merge
    expect(await slots(a)).toEqual([{ slot: 0, item: 'water', count: 10 }]);

    expect(await move(a, 0, a, 7, 10)).toBe('ok'); // whole stack
    expect(await slots(a)).toEqual([{ slot: 7, item: 'water', count: 10 }]);
  });

  it('refuses a merge that would exceed the max stack and changes nothing', async () => {
    const a = await inventory('player:1');
    await stock(a, 'water', 20);
    await stock(a, 'water', 5);
    expect(await move(a, 1, a, 0, 5)).toBe('stack_full');
    expect(await slots(a)).toEqual([
      { slot: 0, item: 'water', count: 20 },
      { slot: 1, item: 'water', count: 5 },
    ]);
  });

  it('swaps whole stacks of different items between two inventories', async () => {
    const a = await inventory('player:1');
    const b = await inventory('trunk:ABC 123');
    await stock(a, 'water', 3);
    await stock(b, 'bandage', 7);
    const before = await totals();

    expect(await move(a, 0, b, 0, 3)).toBe('ok');
    expect(await slots(a)).toEqual([{ slot: 0, item: 'bandage', count: 7 }]);
    expect(await slots(b)).toEqual([{ slot: 0, item: 'water', count: 3 }]);
    expect(await totals()).toEqual(before);
  });

  it('refuses to swap when only part of a stack moves', async () => {
    const a = await inventory('player:1');
    await stock(a, 'water', 3);
    await stock(a, 'bandage', 7);
    expect(await move(a, 0, a, 1, 2)).toBe('slot_occupied');
    expect(await slots(a)).toHaveLength(2);
  });

  it('keeps a unique item metadata through a move between inventories', async () => {
    const a = await inventory('player:1');
    const b = await inventory('stash:safe');
    await stock(a, 'pistol', 1, { serial: 'A1B2', ammo: 12 });
    expect(await move(a, 0, b, 3, 1)).toBe('ok');

    const view = await repo.load(b);
    expect(view?.items).toEqual([
      { slot: 3, item: 'pistol', count: 1, metadata: { serial: 'A1B2', ammo: 12 } },
    ]);
  });

  it('refuses a move that overloads the destination, rolling everything back', async () => {
    const a = await inventory('player:1');
    const b = await inventory('trunk:ABC 123', 30, 4_000);
    await stock(a, 'scrap', 10); // 10 kg
    const versions = [await versionOf(a), await versionOf(b)];

    expect(await move(a, 0, b, 0, 5)).toBe('overweight'); // 5 kg into 4 kg
    expect(await slots(a)).toEqual([{ slot: 0, item: 'scrap', count: 10 }]);
    expect(await slots(b)).toEqual([]);
    expect([await versionOf(a), await versionOf(b)]).toEqual(versions);
  });

  it('refuses slots outside the inventory, an empty source and the same slot', async () => {
    const a = await inventory('player:1', 5);
    await stock(a, 'water', 1);
    expect(await move(a, 0, a, 5, 1)).toBe('invalid_slot');
    expect(await move(a, 0, a, 0, 1)).toBe('invalid_slot');
    expect(await move(a, 3, a, 4, 1)).toBe('empty_slot');
    expect(await move(a, 0, a, 1, 2)).toBe('not_enough');
  });

  it('refuses an inventory that does not exist', async () => {
    const a = await inventory('player:1');
    await stock(a, 'water', 1);
    expect(await move(a, 0, 'player:404', 0, 1)).toBe('no_inventory');
    expect(await slots(a)).toEqual([{ slot: 0, item: 'water', count: 1 }]);
  });
});

describe('stale client state', () => {
  it('rejects a version that is no longer current, leaving everything as it was', async () => {
    const a = await inventory('player:1');
    const b = await inventory('trunk:ABC 123');
    await stock(a, 'water', 10);
    const seen = await versionOf(a);

    // Another action changes the inventory after the client took its snapshot.
    expect(await repo.move({ from: a, fromSlot: 0, to: a, toSlot: 1, count: 1, audit: AUDIT })).toBe('ok');

    const outcome = await repo.move({
      from: a,
      fromSlot: 0,
      to: b,
      toSlot: 0,
      count: 5,
      expect: { [a]: seen, [b]: 0 },
      audit: AUDIT,
    });
    expect(outcome).toBe('stale');
    expect(await slots(b)).toEqual([]);
    expect(await slots(a)).toEqual([
      { slot: 0, item: 'water', count: 9 },
      { slot: 1, item: 'water', count: 1 },
    ]);
  });

  it('rejects when only the second inventory changed', async () => {
    const a = await inventory('player:1');
    const b = await inventory('trunk:ABC 123');
    await stock(a, 'water', 2);
    await stock(b, 'bandage', 1);
    const [va, vb] = [await versionOf(a), await versionOf(b)];
    await stock(b, 'bandage', 1);

    expect(
      await repo.move({
        from: a,
        fromSlot: 0,
        to: b,
        toSlot: 5,
        count: 1,
        expect: { [a]: va, [b]: vb },
        audit: AUDIT,
      }),
    ).toBe('stale');
  });

  it('accepts the current versions and bumps them', async () => {
    const a = await inventory('player:1');
    const b = await inventory('trunk:ABC 123');
    await stock(a, 'water', 2);
    const [va, vb] = [await versionOf(a), await versionOf(b)];

    expect(
      await repo.move({
        from: a,
        fromSlot: 0,
        to: b,
        toSlot: 0,
        count: 1,
        expect: { [a]: va, [b]: vb },
        audit: AUDIT,
      }),
    ).toBe('ok');
    expect([await versionOf(a), await versionOf(b)]).toEqual([va + 1, vb + 1]);
  });

  it('lets exactly one of 20 concurrent requests built on the same snapshot through', async () => {
    const a = await inventory('player:1');
    const b = await inventory('trunk:ABC 123');
    await stock(a, 'scrap', 50);
    const seen = { [a]: await versionOf(a), [b]: await versionOf(b) };

    const outcomes = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        repo.move({ from: a, fromSlot: 0, to: b, toSlot: i, count: 1, expect: seen, audit: AUDIT }),
      ),
    );
    expect(countOutcomes(outcomes)).toEqual({ ok: 1, stale: 19 });
    expect(await totals()).toEqual({ scrap: 50 });
  });
});

describe('concurrency: nothing appears out of thin air', () => {
  it('20 concurrent moves of one stack hand out exactly what it holds', async () => {
    const a = await inventory('player:1');
    const b = await inventory('trunk:ABC 123');
    await stock(a, 'scrap', 50);
    const before = await totals();

    // 20 requests for 5 each = 100 wanted, 50 available: exactly 10 may win.
    const outcomes = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        repo.move({ from: a, fromSlot: 0, to: b, toSlot: i, count: 5, audit: AUDIT }),
      ),
    );

    expect(countOutcomes(outcomes)).toEqual({ ok: 10, empty_slot: 10 });
    expect(await slots(a)).toEqual([]);
    expect(await totals()).toEqual(before);
    expect((await slots(b)).reduce((sum, row) => sum + row.count, 0)).toBe(50);
  });

  it('20 concurrent moves into the same slot never exceed the max stack', async () => {
    const a = await inventory('player:1');
    const b = await inventory('trunk:ABC 123');
    await stock(a, 'water', 20);
    await stock(a, 'water', 20);
    await stock(a, 'water', 20);
    const before = await totals();

    const outcomes = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        repo.move({ from: a, fromSlot: i % 3, to: b, toSlot: 0, count: 5, audit: AUDIT }),
      ),
    );

    // Slot 0 of the trunk holds at most 20 water: four moves of 5 can succeed.
    expect(outcomes.filter((o) => o === 'ok')).toHaveLength(4);
    expect((await slots(b)).at(0)?.count).toBe(20);
    expect(await totals()).toEqual(before);
  });

  it('opposite hand-overs between two players finish without deadlock and keep every item', async () => {
    const a = await inventory('player:1', 50);
    const b = await inventory('player:2', 50);
    await stock(a, 'scrap', 50);
    await stock(b, 'scrap', 50);
    await stock(a, 'water', 10);
    await stock(b, 'bandage', 10);
    const before = await totals();

    const jobs = Array.from({ length: 20 }, (_, i) => [
      repo.give({ from: a, fromSlot: 0, to: b, count: 1, audit: AUDIT }),
      repo.give({ from: b, fromSlot: 0, to: a, count: 1, audit: AUDIT }),
      // Moves in both directions with explicit slots take the same two locks in the opposite roles.
      repo.move({ from: a, fromSlot: 1, to: b, toSlot: 20 + i, count: 1, audit: AUDIT }),
      repo.move({ from: b, fromSlot: 1, to: a, toSlot: 20 + i, count: 1, audit: AUDIT }),
    ]);
    const outcomes = await Promise.all(jobs.flat());

    expect(new Set(outcomes).has('ok')).toBe(true);
    for (const outcome of outcomes)
      expect(['ok', 'empty_slot', 'not_enough', 'slot_occupied']).toContain(outcome);
    expect(await totals()).toEqual(before);
  });

  it('concurrent adds and removes of one item add up exactly', async () => {
    const a = await inventory('player:1');
    await stock(a, 'bandage', 30);
    const outcomes = await Promise.all([
      ...Array.from({ length: 10 }, () =>
        repo.add({ inventory: a, item: 'bandage', count: 3, metadata: null, audit: AUDIT }),
      ),
      ...Array.from({ length: 10 }, () =>
        repo.removeItem({ inventory: a, item: 'bandage', count: 2, audit: AUDIT }),
      ),
    ]);
    expect(outcomes.every((o) => o === 'ok')).toBe(true);
    expect(await totals()).toEqual({ bandage: 30 + 30 - 20 });
  });

  it('two players cannot both take the last unit of a stack', async () => {
    const a = await inventory('player:1');
    const b = await inventory('player:2');
    const c = await inventory('player:3');
    await stock(a, 'lockpick', 1);

    const outcomes = await Promise.all([
      repo.give({ from: a, fromSlot: 0, to: b, count: 1, audit: AUDIT }),
      repo.give({ from: a, fromSlot: 0, to: c, count: 1, audit: AUDIT }),
    ]);
    expect(countOutcomes(outcomes)).toEqual({ ok: 1, empty_slot: 1 });
    expect(await totals()).toEqual({ lockpick: 1 });
  });
});

describe('give', () => {
  it('chooses the receiver slots by itself and merges into existing stacks', async () => {
    const a = await inventory('player:1');
    const b = await inventory('player:2');
    await stock(a, 'water', 10);
    await stock(b, 'water', 15);

    expect(await repo.give({ from: a, fromSlot: 0, to: b, count: 10, audit: AUDIT })).toBe('ok');
    expect(await slots(a)).toEqual([]);
    expect(await slots(b)).toEqual([
      { slot: 0, item: 'water', count: 20 },
      { slot: 1, item: 'water', count: 5 },
    ]);
  });

  it('refuses when the receiver has no room or cannot carry it, and the giver keeps the item', async () => {
    const a = await inventory('player:1');
    const full = await inventory('player:2', 1);
    const light = await inventory('player:3', 30, 1_000);
    await stock(a, 'scrap', 5);
    await stock(full, 'pistol', 1);

    expect(await repo.give({ from: a, fromSlot: 0, to: full, count: 1, audit: AUDIT })).toBe('no_space');
    expect(await repo.give({ from: a, fromSlot: 0, to: light, count: 2, audit: AUDIT })).toBe('overweight');
    expect(await slots(a)).toEqual([{ slot: 0, item: 'scrap', count: 5 }]);
  });

  it('refuses giving to oneself', async () => {
    const a = await inventory('player:1');
    await stock(a, 'water', 1);
    expect(await repo.give({ from: a, fromSlot: 0, to: a, count: 1, audit: AUDIT })).toBe('invalid_slot');
  });
});

describe('drops', () => {
  const coords = { x: 10.5, y: -20.25, z: 30 };

  it('creates a drop with the item, which can be picked up and then deleted when empty', async () => {
    const a = await inventory('player:1');
    await stock(a, 'water', 8);
    const dropId = dropInventoryId(randomUUID());

    expect(await repo.drop({ from: a, fromSlot: 0, count: 3, dropId, coords, audit: AUDIT })).toBe('ok');
    expect(await slots(dropId)).toEqual([{ slot: 0, item: 'water', count: 3 }]);
    expect(await slots(a)).toEqual([{ slot: 0, item: 'water', count: 5 }]);
    expect((await repo.placed()).find((p) => p.id === dropId)).toMatchObject({ kind: 'drop', ...coords });

    expect(await repo.deleteDropIfEmpty(dropId)).toBe(false); // still holds water

    expect(await repo.move({ from: dropId, fromSlot: 0, to: a, toSlot: 0, count: 3, audit: AUDIT })).toBe(
      'ok',
    );
    expect(await repo.deleteDropIfEmpty(dropId)).toBe(true);
    expect(await repo.load(dropId)).toBeNull();
    expect(await slots(a)).toEqual([{ slot: 0, item: 'water', count: 8 }]);
  });

  it('a refused drop does not leave an empty drop behind', async () => {
    const a = await inventory('player:1');
    await stock(a, 'water', 1);
    const dropId = dropInventoryId(randomUUID());

    expect(await repo.drop({ from: a, fromSlot: 0, count: 5, dropId, coords, audit: AUDIT })).toBe(
      'not_enough',
    );
    expect(
      await repo.drop({ from: a, fromSlot: 0, count: 1, dropId, coords, expect: { [a]: 0 }, audit: AUDIT }),
    ).toBe('stale');
    expect(await repo.load(dropId)).toBeNull();
    expect(await slots(a)).toEqual([{ slot: 0, item: 'water', count: 1 }]);
  });

  it('removes only the drops older than the limit', async () => {
    const old = dropInventoryId(randomUUID());
    const fresh = dropInventoryId(randomUUID());
    await repo.ensureInventory({ id: old, kind: 'drop', slots: 5, maxWeight: 1000, coords });
    await repo.ensureInventory({ id: fresh, kind: 'drop', slots: 5, maxWeight: 1000, coords });
    await pool.query('UPDATE inventory_inventories SET created_at = NOW() - INTERVAL 10 HOUR WHERE id = ?', [
      old,
    ]);
    await stock(old, 'water', 1);

    expect(await repo.purgeDropsOlderThan(6)).toBe(1);
    expect(await repo.load(old)).toBeNull();
    expect(await repo.load(fresh)).not.toBeNull();
    expect(await slots(old)).toEqual([]); // the items went with it (ON DELETE CASCADE)
  });
});

describe('inventory_log', () => {
  it('replays to the current contents after a mix of operations', async () => {
    const a = await inventory('player:1');
    const b = await inventory('player:2');
    const t = await inventory('trunk:ABC 123');
    const dropId = dropInventoryId(randomUUID());

    await stock(a, 'water', 25);
    await stock(a, 'pistol', 1, { serial: 'X' });
    await stock(b, 'bandage', 9);
    await repo.move({ from: a, fromSlot: 0, to: t, toSlot: 4, count: 7, audit: AUDIT });
    await repo.move({ from: a, fromSlot: 1, to: a, toSlot: 0, count: 5, audit: AUDIT });
    await repo.move({ from: a, fromSlot: 2, to: b, toSlot: 0, count: 1, audit: AUDIT }); // swap pistol <-> bandage
    await repo.give({ from: a, fromSlot: 2, to: b, count: 2, audit: AUDIT });
    await repo.drop({ from: a, fromSlot: 0, count: 3, dropId, coords: { x: 0, y: 0, z: 0 }, audit: AUDIT });
    await repo.removeItem({ inventory: t, item: 'water', count: 2, audit: AUDIT });
    await repo.removeFromSlot({ inventory: b, slot: 0, item: 'pistol', count: 1, audit: AUDIT });

    const [logged] = await pool.query<RowDataPacket[]>(
      'SELECT inventory_id AS id, item, SUM(delta) AS total FROM inventory_log GROUP BY inventory_id, item HAVING total <> 0',
    );
    const [actual] = await pool.query<RowDataPacket[]>(
      'SELECT inventory_id AS id, item, SUM(count) AS total FROM inventory_items GROUP BY inventory_id, item',
    );
    const key = (r: RowDataPacket) => `${r.id}|${r.item}`;
    const asMap = (rows: RowDataPacket[]) => Object.fromEntries(rows.map((r) => [key(r), Number(r.total)]));
    // The 'use' of a pistol is not one a real client could do, but it is still a logged removal.
    expect(asMap(logged)).toEqual(asMap(actual));
  });

  it('records who did it and why', async () => {
    const a = await inventory('player:1');
    await repo.add({
      inventory: a,
      item: 'water',
      count: 2,
      metadata: null,
      audit: { actor: null, reason: 'shop_buy' },
    });
    await repo.removeItem({ inventory: a, item: 'water', count: 1, audit: { actor: 7, reason: null } });

    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT action, delta, actor_id, reason FROM inventory_log WHERE inventory_id = ? ORDER BY id',
      [a],
    );
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { action: 'add', delta: 2, actor_id: null, reason: 'shop_buy' },
      { action: 'remove', delta: -1, actor_id: 7, reason: null },
    ]);
  });
});

describe('characters and snapshots', () => {
  it('creates one character per license and keeps the id when the name changes', async () => {
    const first = await repo.ensureCharacter('license:abc', 'Old Name');
    const second = await repo.ensureCharacter('license:abc', 'New Name');
    const other = await repo.ensureCharacter('license:def', 'Someone');
    expect(second).toBe(first);
    expect(other).not.toBe(first);
    const [rows] = await pool.query<RowDataPacket[]>('SELECT name FROM inventory_characters WHERE id = ?', [
      first,
    ]);
    expect(rows[0]?.name).toBe('New Name');
  });

  it('loads a consistent snapshot with the weight and the version', async () => {
    const a = await inventory('player:1');
    await stock(a, 'water', 2); // 1000 g
    await stock(a, 'pistol', 1, { serial: 'S1' }); // 1100 g
    const view = await repo.load(a);
    expect(view).toMatchObject({ id: a, kind: 'player', slots: 30, weight: 2100, version: 2 });
    expect(view?.items.map((i) => i.item)).toEqual(['water', 'pistol']);
    expect(await repo.load('player:404')).toBeNull();
    expect(await repo.load(await inventory('player:2'))).toMatchObject({ items: [], weight: 0 });
  });

  it('counts an item across stacks', async () => {
    const a = await inventory('player:1');
    await stock(a, 'water', 45);
    expect(await repo.countOf(a, 'water')).toBe(45);
    expect(await repo.countOf(a, 'bandage')).toBe(0);
  });
});

describe('schema constraints (the last line of defence)', () => {
  const insert = (inventoryId: string, slot: number, count: number, metadata: string | null = null) =>
    pool.query(
      'INSERT INTO inventory_items (inventory_id, slot, item, count, metadata) VALUES (?, ?, ?, ?, ?)',
      [inventoryId, slot, 'water', count, metadata],
    );

  it('rejects an empty or oversized stack', async () => {
    const a = await inventory('player:1');
    await expect(insert(a, 0, 0)).rejects.toThrow();
    await expect(insert(a, 0, 1001)).rejects.toThrow();
    await expect(insert(a, 0, 1)).resolves.toBeDefined();
  });

  it('rejects a second item in an occupied slot', async () => {
    const a = await inventory('player:1');
    await insert(a, 0, 1);
    await expect(insert(a, 0, 1)).rejects.toThrow();
  });

  it('rejects items for an inventory that does not exist', async () => {
    await expect(insert('player:404', 0, 1)).rejects.toThrow();
  });

  it('rejects metadata that is not JSON', async () => {
    const a = await inventory('player:1');
    await expect(insert(a, 0, 1, '{not json')).rejects.toThrow();
  });

  it('rejects an inventory with no slots or no weight capacity', async () => {
    await expect(
      repo.ensureInventory({ id: 'stash:bad', kind: 'stash', slots: 0, maxWeight: 1000 }),
    ).rejects.toThrow();
    await expect(
      repo.ensureInventory({ id: 'stash:bad', kind: 'stash', slots: 5, maxWeight: 0 }),
    ).rejects.toThrow();
  });
});
