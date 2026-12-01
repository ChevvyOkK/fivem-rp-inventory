import { beforeEach, describe, expect, it } from 'vitest';
import type { ItemId } from '../../../src/shared/items';
import type { InventoryView, SlotRow } from '../../../src/shared/protocol';
import type { Outcome } from '../../../src/server/inventory/inventory.repository';
import { InventoryService, type InventoryStore } from '../../../src/server/inventory/inventory.service';
import { LockManager } from '../../../src/server/inventory/lock-manager';

const view = (id: string, items: SlotRow[] = [], weight = 0): InventoryView => ({
  id,
  kind: id.slice(0, id.indexOf(':')) as InventoryView['kind'],
  slots: 10,
  maxWeight: 10_000,
  weight,
  version: 3,
  items,
});

// Records what reaches storage. Rules and authorization are tested here; the SQL and its races run on MariaDB.
class FakeStore implements InventoryStore {
  readonly calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  outcome: Outcome = 'ok';
  slot: SlotRow | null = null;
  views = new Map<string, InventoryView>();
  emptyDrops = new Set<string>();

  private record(method: string, args: Record<string, unknown>) {
    this.calls.push({ method, args });
    return Promise.resolve(this.outcome);
  }
  last(method: string) {
    return this.calls.filter((call) => call.method === method).at(-1)?.args;
  }

  async ensureCharacter(license: string) {
    return license === 'license:a' ? 1 : 2;
  }
  async ensureInventory() {}
  async load(id: string): Promise<InventoryView | null> {
    return this.views.get(id) ?? view(id);
  }
  async placed() {
    return [];
  }
  async slotAt() {
    return this.slot;
  }
  async countOf() {
    return 0;
  }
  move(args: Record<string, unknown>) {
    return this.record('move', args);
  }
  give(args: Record<string, unknown>) {
    return this.record('give', args);
  }
  drop(args: Record<string, unknown>) {
    return this.record('drop', args);
  }
  add(args: Record<string, unknown>) {
    return this.record('add', args);
  }
  removeItem(args: Record<string, unknown>) {
    return this.record('removeItem', args);
  }
  removeFromSlot(args: Record<string, unknown>) {
    return this.record('removeFromSlot', args);
  }
  async deleteDropIfEmpty(id: string) {
    return this.emptyDrops.has(id);
  }
  async purgeDropsOlderThan() {
    return 0;
  }
}

let store: FakeStore;
let service: InventoryService;

const TRUNK = 'trunk:ABC 123';
const move = (overrides: Partial<Parameters<InventoryService['move']>[1]> = {}) => ({
  from: 'player:1',
  fromSlot: 0,
  to: 'player:1',
  toSlot: 1,
  count: 1,
  fromVersion: 3,
  toVersion: 3,
  ...overrides,
});

beforeEach(async () => {
  store = new FakeStore();
  service = new InventoryService(store, new LockManager(60_000));
  await service.join(10, 'license:a', 'Alice');
  await service.join(20, 'license:b', 'Bob');
});

describe('join and identity', () => {
  it('maps the server id to the character inventory and back', () => {
    expect(service.ownId(10)).toBe('player:1');
    expect(service.ownId(20)).toBe('player:2');
    expect(service.ownId(99)).toBeUndefined();
    expect(service.viewerOf('player:2')).toBe(20);
  });

  it('refuses work for a player that has not loaded', async () => {
    expect(await service.move(99, move())).toEqual({ ok: false, error: 'not_loaded' });
  });
});

describe('open and locks', () => {
  it('only one player can have a trunk open', async () => {
    expect((await service.open(10, TRUNK)).ok).toBe(true);
    expect(await service.open(20, TRUNK)).toEqual({ ok: false, error: 'locked' });
  });

  it('frees the trunk when the holder leaves', async () => {
    await service.open(10, TRUNK);
    service.leave(10);
    expect((await service.open(20, TRUNK)).ok).toBe(true);
  });

  it('opening something else closes the previous container', async () => {
    await service.open(10, TRUNK);
    await service.open(10, 'stash:bank');
    expect((await service.open(20, TRUNK)).ok).toBe(true);
  });

  it('never opens another player inventory, nor anything that is not a valid id', async () => {
    expect(await service.open(10, 'player:2')).toEqual({ ok: false, error: 'forbidden' });
    expect(await service.open(10, 'garbage')).toEqual({ ok: false, error: 'forbidden' });
  });

  it('releases the lock again when the container turns out not to exist', async () => {
    store.load = async (id) => (id === TRUNK ? null : view(id));
    expect(await service.open(10, TRUNK)).toEqual({ ok: false, error: 'unknown_inventory' });
    store.load = async (id) => view(id);
    expect((await service.open(20, TRUNK)).ok).toBe(true);
  });

  it('returns the own inventory alone when nothing is nearby', async () => {
    const result = await service.open(10, null);
    expect(result.ok && result.value.other).toBeNull();
  });
});

describe('move', () => {
  it('works inside the own inventory without opening anything', async () => {
    const result = await service.move(10, move());
    expect(result.ok).toBe(true);
    expect(store.last('move')).toMatchObject({ from: 'player:1', to: 'player:1', count: 1 });
  });

  it('refuses a container the player does not hold, without touching storage', async () => {
    expect(await service.move(10, move({ to: TRUNK }))).toEqual({ ok: false, error: 'forbidden' });
    expect(store.calls).toHaveLength(0);
  });

  it('refuses a container held by somebody else', async () => {
    await service.open(20, TRUNK);
    expect(await service.move(10, move({ to: TRUNK }))).toEqual({ ok: false, error: 'forbidden' });
  });

  it('refuses another player inventory even if the client names it', async () => {
    expect(await service.move(10, move({ from: 'player:2' }))).toEqual({ ok: false, error: 'forbidden' });
  });

  it('passes the versions the client saw, so storage can refuse a stale request', async () => {
    await service.open(10, TRUNK);
    await service.move(10, move({ to: TRUNK, fromVersion: 5, toVersion: 7 }));
    expect(store.last('move')?.expect).toEqual({ 'player:1': 5, [TRUNK]: 7 });
  });

  it('treats two different versions of one inventory as stale', async () => {
    expect(await service.move(10, move({ fromVersion: 1, toVersion: 2 }))).toEqual({
      ok: false,
      error: 'stale',
    });
    expect(store.calls).toHaveLength(0);
  });

  it('rejects counts outside 1..1000 before storage', async () => {
    for (const count of [0, -1, 1001, 1.5]) {
      expect(await service.move(10, move({ count }))).toEqual({ ok: false, error: 'invalid_count' });
    }
    expect(store.calls).toHaveLength(0);
  });

  it('reports the storage refusal as is', async () => {
    store.outcome = 'overweight';
    expect(await service.move(10, move())).toEqual({ ok: false, error: 'overweight' });
  });

  it('keeps the holder lock alive on every successful action', async () => {
    let now = 0;
    const clocked = new InventoryService(store, new LockManager(1000, () => now));
    await clocked.join(10, 'license:a', 'Alice');
    await clocked.open(10, TRUNK);
    now = 800;
    await clocked.move(10, move({ to: TRUNK }));
    now = 1500;
    expect((await clocked.move(10, move({ to: TRUNK }))).ok).toBe(true);
  });

  it('reports a drop that became empty as removed and stops tracking it', async () => {
    const drop = 'drop:3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b';
    await service.ensure({
      id: drop,
      kind: 'drop',
      slots: 20,
      maxWeight: 50_000,
      coords: { x: 1, y: 2, z: 3 },
    });
    await service.open(10, drop);
    store.emptyDrops.add(drop);

    const result = await service.move(10, move({ from: drop, to: 'player:1' }));
    expect(result.ok && result.value).toEqual({ inventories: ['player:1'], removed: [drop] });
    expect(service.placed().has(drop)).toBe(false);
  });
});

describe('give and drop', () => {
  it('hands over between two loaded players', async () => {
    const result = await service.give(10, 20, 2, 5, 3);
    expect(result.ok && result.value.inventories.sort()).toEqual(['player:1', 'player:2']);
    expect(store.last('give')).toMatchObject({ from: 'player:1', to: 'player:2', fromSlot: 2, count: 5 });
  });

  it('refuses itself, an unknown target and a bad count', async () => {
    expect(await service.give(10, 10, 0, 1, 3)).toEqual({ ok: false, error: 'self' });
    expect(await service.give(10, 99, 0, 1, 3)).toEqual({ ok: false, error: 'unknown_player' });
    expect(await service.give(10, 20, 0, 0, 3)).toEqual({ ok: false, error: 'invalid_count' });
  });

  it('drop registers the new container in the world at the given position', async () => {
    const result = await service.drop(10, 0, 2, 3, { x: 5, y: 6, z: 7 });
    expect(result.ok).toBe(true);
    const placed = [...service.placed().values()];
    expect(placed).toHaveLength(1);
    expect(placed[0]).toMatchObject({ kind: 'drop', x: 5, y: 6, z: 7 });
  });

  it('a refused drop leaves nothing in the world', async () => {
    store.outcome = 'stale';
    await service.drop(10, 0, 2, 3, { x: 5, y: 6, z: 7 });
    expect(service.placed().size).toBe(0);
  });
});

describe('use', () => {
  const stack = (item: ItemId): SlotRow => ({ slot: 0, item, count: 3, metadata: null });

  it('spends a consumable before reporting it used', async () => {
    store.slot = stack('bandage');
    const result = await service.use(10, 0, 3);
    expect(result).toEqual({ ok: true, value: { item: 'bandage', slot: 0, metadata: null } });
    expect(store.last('removeFromSlot')).toMatchObject({
      slot: 0,
      item: 'bandage',
      count: 1,
      expect: { 'player:1': 3 },
    });
  });

  it('does not report a use when the spend was refused', async () => {
    store.slot = stack('bandage');
    store.outcome = 'stale';
    expect(await service.use(10, 0, 3)).toEqual({ ok: false, error: 'stale' });
  });

  it('keeps a reusable item and hands its metadata to the other resource', async () => {
    store.slot = { slot: 4, item: 'pistol', count: 1, metadata: { serial: 'A1' } };
    const result = await service.use(10, 4, 3);
    expect(result).toEqual({ ok: true, value: { item: 'pistol', slot: 4, metadata: { serial: 'A1' } } });
    expect(store.calls.filter((c) => c.method === 'removeFromSlot')).toHaveLength(0);
  });

  it('refuses items that are not usable and empty slots', async () => {
    store.slot = stack('scrap');
    expect(await service.use(10, 0, 3)).toEqual({ ok: false, error: 'not_usable' });
    store.slot = null;
    expect(await service.use(10, 0, 3)).toEqual({ ok: false, error: 'empty_slot' });
  });
});

describe('exports', () => {
  it('adds an ordinary item to a player by server id', async () => {
    const result = await service.addItem(10, 'water', 3, undefined, 'shop_buy');
    expect(result.ok).toBe(true);
    expect(store.last('add')).toMatchObject({
      inventory: 'player:1',
      item: 'water',
      count: 3,
      metadata: null,
    });
    expect(store.last('add')?.audit).toEqual({ actor: null, reason: 'shop_buy' });
  });

  it('adds to a container by id', async () => {
    await service.addItem(TRUNK, 'water', 1, null, 'loot');
    expect(store.last('add')).toMatchObject({ inventory: TRUNK });
  });

  it('gives a unique item a serial number unless the caller supplied metadata', async () => {
    await service.addItem(10, 'pistol', 1, undefined, 'job_reward');
    const generated = store.last('add')?.metadata as { serial: string };
    expect(generated.serial).toMatch(/^[0-9a-f]{8}$/);

    await service.addItem(10, 'id_card', 1, { name: 'Ivan' }, 'issue');
    expect(store.last('add')?.metadata).toMatchObject({ name: 'Ivan' });
    expect((store.last('add')?.metadata as { serial: string }).serial).toBeTruthy();
  });

  it('treats an empty Lua table (an empty array in JS) as no metadata', async () => {
    expect((await service.addItem(10, 'water', 1, [], 'loot')).ok).toBe(true);
  });

  it('rejects bad input before storage', async () => {
    const cases: Array<[Promise<unknown>, string]> = [
      [service.addItem(10, 'nonexistent', 1, null, 'loot'), 'invalid_item'],
      [service.addItem(10, 'water', 0, null, 'loot'), 'invalid_count'],
      [service.addItem(10, 'water', 1, null, 'Bad Reason!'), 'invalid_reason'],
      [service.addItem(10, 'water', 1, { serial: 'x' }, 'loot'), 'invalid_metadata'],
      [service.addItem(10, 'pistol', 2, null, 'loot'), 'invalid_count'],
      [service.addItem(10, 'pistol', 1, { nested: { a: 1 } }, 'loot'), 'invalid_metadata'],
      [service.addItem(99, 'water', 1, null, 'loot'), 'unknown_inventory'],
      [service.addItem('not an id', 'water', 1, null, 'loot'), 'unknown_inventory'],
    ];
    for (const [promise, error] of cases) expect(await promise).toEqual({ ok: false, error });
    expect(store.calls).toHaveLength(0);
  });

  it('removes items with a reason', async () => {
    await service.removeItem(10, 'water', 2, 'job_cost');
    expect(store.last('removeItem')).toMatchObject({ inventory: 'player:1', item: 'water', count: 2 });
    expect(await service.removeItem(10, 'water', 2, 'x')).toEqual({ ok: false, error: 'invalid_reason' });
  });

  it('canCarry accounts for free slots and weight', async () => {
    store.views.set('player:1', view('player:1', [], 9_900));
    // water is 500 g: 9900 + 500 > 10000
    expect(await service.canCarry(10, 'water', 1)).toEqual({ ok: true, value: false });
    expect(await service.canCarry(20, 'water', 1)).toEqual({ ok: true, value: true });

    const full = Array.from({ length: 10 }, (_, slot): SlotRow => ({
      slot,
      item: 'pistol',
      count: 1,
      metadata: null,
    }));
    store.views.set('player:2', view('player:2', full));
    expect(await service.canCarry(20, 'water', 1)).toEqual({ ok: true, value: false });
  });
});
