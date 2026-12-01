import { randomUUID } from 'node:crypto';
import {
  dropInventoryId,
  inventoryKind,
  isInventoryId,
  playerInventoryId,
  DEFAULT_LIMITS,
} from '../../shared/inventories';
import { isItemId, itemDef, type ItemId } from '../../shared/items';
import {
  MAX_STACK_COUNT,
  type InventoryView,
  type ItemMetadata,
  type OpenPayload,
  type SlotRow,
} from '../../shared/protocol';
import { isMetadata } from '../core/validation';
import type { Audit, Coords, Expect, InventorySpec, Outcome, PlacedInventory } from './inventory.repository';
import type { LockManager } from './lock-manager';
import { exceedsWeight, planAdd, unitWeight } from './rules';

// What the service needs from storage; InventoryRepository implements it, tests pass a fake.
export interface InventoryStore {
  ensureCharacter(license: string, name: string): Promise<number>;
  ensureInventory(spec: InventorySpec): Promise<void>;
  load(id: string): Promise<InventoryView | null>;
  placed(): Promise<PlacedInventory[]>;
  slotAt(inventoryId: string, slot: number): Promise<SlotRow | null>;
  countOf(inventoryId: string, item: ItemId): Promise<number>;
  move(args: {
    from: string;
    fromSlot: number;
    to: string;
    toSlot: number;
    count: number;
    expect?: Expect;
    audit: Audit;
  }): Promise<Outcome>;
  give(args: {
    from: string;
    fromSlot: number;
    to: string;
    count: number;
    expect?: Expect;
    audit: Audit;
  }): Promise<Outcome>;
  drop(args: {
    from: string;
    fromSlot: number;
    count: number;
    dropId: string;
    coords: Coords;
    expect?: Expect;
    audit: Audit;
  }): Promise<Outcome>;
  add(args: {
    inventory: string;
    item: ItemId;
    count: number;
    metadata: ItemMetadata | null;
    audit: Audit;
  }): Promise<Outcome>;
  removeItem(args: { inventory: string; item: ItemId; count: number; audit: Audit }): Promise<Outcome>;
  removeFromSlot(args: {
    inventory: string;
    slot: number;
    item: ItemId;
    count: number;
    expect?: Expect;
    audit: Audit;
  }): Promise<Outcome>;
  deleteDropIfEmpty(id: string): Promise<boolean>;
  purgeDropsOlderThan(hours: number): Promise<number>;
}

export type InventoryError =
  | Exclude<Outcome, 'ok'>
  | 'not_loaded'
  | 'forbidden'
  | 'locked'
  | 'unknown_inventory'
  | 'unknown_player'
  | 'self'
  | 'invalid_item'
  | 'invalid_count'
  | 'invalid_metadata'
  | 'invalid_reason'
  | 'not_usable';

export type Result<T = undefined> = { ok: true; value: T } | { ok: false; error: InventoryError };

const fail = (error: InventoryError): { ok: false; error: InventoryError } => ({ ok: false, error });
const done = <T>(value: T): Result<T> => ({ ok: true, value });

/** What a successful operation changed, so the caller can push fresh snapshots to whoever is looking. */
export interface Changes {
  inventories: string[];
  /** Drops that became empty and were deleted. */
  removed: string[];
}

export interface MoveRequest {
  from: string;
  fromSlot: number;
  to: string;
  toSlot: number;
  count: number;
  fromVersion: number;
  toVersion: number;
}

export interface UsedItem {
  item: ItemId;
  slot: number;
  metadata: ItemMetadata | null;
}

// Reasons end up in inventory_log; other resources pass them through exports.
const REASON = /^[a-z][a-z_]{1,31}$/;

const isValidCount = (count: unknown): count is number =>
  typeof count === 'number' && Number.isInteger(count) && count > 0 && count <= MAX_STACK_COUNT;

export class InventoryService {
  // FXServer source id -> inventory_characters.id. Filled on join, emptied on drop.
  private readonly characters = new Map<number, number>();
  // Containers standing in the world (drops, stashes): who is near what is decided from these coordinates.
  private readonly world = new Map<string, PlacedInventory>();

  constructor(
    private readonly store: InventoryStore,
    private readonly locks: LockManager,
  ) {}

  /** Removes stale drops and loads the containers that stand in the world. */
  async start(dropLifetimeHours: number): Promise<void> {
    await this.store.purgeDropsOlderThan(dropLifetimeHours);
    for (const placed of await this.store.placed()) this.world.set(placed.id, placed);
  }

  placed(): ReadonlyMap<string, PlacedInventory> {
    return this.world;
  }

  async join(src: number, license: string, name: string): Promise<InventoryView> {
    const characterId = await this.store.ensureCharacter(license, name);
    const id = playerInventoryId(characterId);
    await this.store.ensureInventory({ id, kind: 'player', ...DEFAULT_LIMITS.player });
    this.characters.set(src, characterId);
    const view = await this.store.load(id);
    if (!view) throw new Error(`Inventory ${id} missing right after creation`);
    return view;
  }

  /** Forgets the player and frees whatever they had open. */
  leave(src: number): string[] {
    this.characters.delete(src);
    return this.locks.releaseAll(src);
  }

  ownId(src: number): string | undefined {
    const characterId = this.characters.get(src);
    return characterId === undefined ? undefined : playerInventoryId(characterId);
  }

  /** Who sees this inventory on screen: its owner, or whoever has the container open. */
  viewerOf(id: string): number | undefined {
    if (inventoryKind(id) !== 'player') return this.locks.holder(id);
    for (const [src, characterId] of this.characters) {
      if (playerInventoryId(characterId) === id) return src;
    }
    return undefined;
  }

  view(id: string): Promise<InventoryView | null> {
    return this.store.load(id);
  }

  ensure(spec: InventorySpec): Promise<void> {
    return this.store.ensureInventory(spec).then(() => {
      if (spec.coords) this.world.set(spec.id, { id: spec.id, kind: spec.kind, ...spec.coords });
    });
  }

  /** Opens the player's own inventory and, if given, a container next to it (taking its lock). */
  async open(src: number, otherId: string | null): Promise<Result<OpenPayload>> {
    const own = this.ownId(src);
    if (!own) return fail('not_loaded');
    // One thing open at a time: opening the next one closes the previous.
    this.locks.releaseAll(src);
    if (otherId !== null) {
      // Other players' inventories are never opened, only handed things through `give`.
      if (!isInventoryId(otherId) || inventoryKind(otherId) === 'player') return fail('forbidden');
      if (!this.locks.tryAcquire(otherId, src)) return fail('locked');
    }
    const [ownView, otherView] = await Promise.all([
      this.store.load(own),
      otherId !== null ? this.store.load(otherId) : Promise.resolve(null),
    ]);
    if (!ownView) return fail('not_loaded');
    if (otherId !== null && !otherView) {
      this.locks.release(otherId, src);
      return fail('unknown_inventory');
    }
    return done({ own: ownView, other: otherView });
  }

  close(src: number): string[] {
    return this.locks.releaseAll(src);
  }

  async move(src: number, request: MoveRequest): Promise<Result<Changes>> {
    if (!isValidCount(request.count)) return fail('invalid_count');
    const denied = this.deny(src, [request.from, request.to]);
    if (denied) return fail(denied);
    // Moving inside one inventory: two different versions for it can't both be current.
    if (request.from === request.to && request.fromVersion !== request.toVersion) return fail('stale');

    const outcome = await this.store.move({
      from: request.from,
      fromSlot: request.fromSlot,
      to: request.to,
      toSlot: request.toSlot,
      count: request.count,
      expect: { [request.from]: request.fromVersion, [request.to]: request.toVersion },
      audit: { actor: this.characters.get(src) ?? null, reason: null },
    });
    if (outcome !== 'ok') return fail(outcome);
    return done(await this.afterChange(src, [request.from, request.to]));
  }

  /** Hand part of a stack to another loaded player. Whether they stand close enough is checked by the caller. */
  async give(
    src: number,
    target: number,
    slot: number,
    count: number,
    version: number,
  ): Promise<Result<Changes>> {
    if (!isValidCount(count)) return fail('invalid_count');
    const from = this.ownId(src);
    if (!from) return fail('not_loaded');
    const to = this.ownId(target);
    if (!to) return fail('unknown_player');
    if (src === target) return fail('self');

    const outcome = await this.store.give({
      from,
      fromSlot: slot,
      to,
      count,
      expect: { [from]: version },
      audit: { actor: this.characters.get(src) ?? null, reason: null },
    });
    if (outcome !== 'ok') return fail(outcome);
    return done(await this.afterChange(src, [from, to]));
  }

  async drop(
    src: number,
    slot: number,
    count: number,
    version: number,
    coords: Coords,
  ): Promise<Result<Changes>> {
    if (!isValidCount(count)) return fail('invalid_count');
    const from = this.ownId(src);
    if (!from) return fail('not_loaded');

    const dropId = dropInventoryId(randomUUID());
    const outcome = await this.store.drop({
      from,
      fromSlot: slot,
      count,
      dropId,
      coords,
      expect: { [from]: version },
      audit: { actor: this.characters.get(src) ?? null, reason: null },
    });
    if (outcome !== 'ok') return fail(outcome);
    this.world.set(dropId, { id: dropId, kind: 'drop', ...coords });
    return done(await this.afterChange(src, [from]));
  }

  /** Validates and spends the item; the caller then tells other resources via the `used` event. */
  async use(src: number, slot: number, version: number): Promise<Result<UsedItem>> {
    const own = this.ownId(src);
    if (!own) return fail('not_loaded');
    const row = await this.store.slotAt(own, slot);
    if (!row) return fail('empty_slot');
    const def = itemDef(row.item);
    if (!def.usable) return fail('not_usable');

    if (def.consumeOnUse) {
      // Spent first, announced after: a crash in between loses one bandage, never gives a free use.
      const outcome = await this.store.removeFromSlot({
        inventory: own,
        slot,
        item: row.item,
        count: 1,
        expect: { [own]: version },
        audit: { actor: this.characters.get(src) ?? null, reason: 'use' },
      });
      if (outcome !== 'ok') return fail(outcome);
    }
    return done({ item: row.item, slot, metadata: row.metadata });
  }

  // --- for other resources (exports): the target is a player's server id or an inventory id ---

  async addItem(
    target: number | string,
    item: unknown,
    count: unknown,
    metadata: unknown,
    reason: unknown,
  ): Promise<Result<Changes>> {
    const inventory = this.resolveTarget(target);
    if (!inventory) return fail('unknown_inventory');
    if (!isItemId(item)) return fail('invalid_item');
    if (!isValidCount(count)) return fail('invalid_count');
    if (typeof reason !== 'string' || !REASON.test(reason)) return fail('invalid_reason');
    const prepared = prepareMetadata(item, count, metadata);
    if (!prepared.ok) return fail(prepared.error);

    const outcome = await this.store.add({
      inventory,
      item,
      count,
      metadata: prepared.metadata,
      audit: { actor: null, reason },
    });
    if (outcome !== 'ok') return fail(outcome);
    return done(await this.afterChange(null, [inventory]));
  }

  async removeItem(
    target: number | string,
    item: unknown,
    count: unknown,
    reason: unknown,
  ): Promise<Result<Changes>> {
    const inventory = this.resolveTarget(target);
    if (!inventory) return fail('unknown_inventory');
    if (!isItemId(item)) return fail('invalid_item');
    if (!isValidCount(count)) return fail('invalid_count');
    if (typeof reason !== 'string' || !REASON.test(reason)) return fail('invalid_reason');

    const outcome = await this.store.removeItem({ inventory, item, count, audit: { actor: null, reason } });
    if (outcome !== 'ok') return fail(outcome);
    return done(await this.afterChange(null, [inventory]));
  }

  async itemCount(target: number | string, item: unknown): Promise<Result<number>> {
    const inventory = this.resolveTarget(target);
    if (!inventory) return fail('unknown_inventory');
    if (!isItemId(item)) return fail('invalid_item');
    return done(await this.store.countOf(inventory, item));
  }

  /** Advisory: the answer can be outdated by the time the caller acts. AddItem is what decides. */
  async canCarry(target: number | string, item: unknown, count: unknown): Promise<Result<boolean>> {
    const inventory = this.resolveTarget(target);
    if (!inventory) return fail('unknown_inventory');
    if (!isItemId(item)) return fail('invalid_item');
    if (!isValidCount(count)) return fail('invalid_count');
    const view = await this.store.load(inventory);
    if (!view) return fail('unknown_inventory');
    const fits = planAdd(view.items, view.slots, item, count) !== null;
    return done(fits && !exceedsWeight(view.weight, unitWeight(item) * count, view.maxWeight));
  }

  private resolveTarget(target: number | string): string | undefined {
    if (typeof target === 'number') return this.ownId(target);
    return isInventoryId(target) ? target : undefined;
  }

  // The player works in their own inventory freely, and in anything else only while holding its lock.
  private deny(src: number, ids: string[]): 'not_loaded' | 'forbidden' | null {
    const own = this.ownId(src);
    if (!own) return 'not_loaded';
    for (const id of new Set(ids)) {
      if (id !== own && !this.locks.holds(id, src)) return 'forbidden';
    }
    return null;
  }

  private async afterChange(src: number | null, ids: string[]): Promise<Changes> {
    const inventories = [...new Set(ids)];
    const removed: string[] = [];
    if (src !== null) for (const id of inventories) this.locks.touch(id, src);
    for (const id of inventories) {
      if (inventoryKind(id) === 'drop' && (await this.store.deleteDropIfEmpty(id))) {
        removed.push(id);
        this.world.delete(id);
      }
    }
    return { inventories: inventories.filter((id) => !removed.includes(id)), removed };
  }
}

// Unique items are one per slot and always carry metadata (a serial number at least);
// ordinary items carry none, so equal stacks really are equal and can merge.
function prepareMetadata(
  item: ItemId,
  count: number,
  metadata: unknown,
): { ok: true; metadata: ItemMetadata | null } | { ok: false; error: InventoryError } {
  // An empty Lua table crosses into JS as an empty array: it means "no metadata" as well.
  const none =
    metadata === undefined || metadata === null || (Array.isArray(metadata) && metadata.length === 0);
  const given = none ? null : metadata;
  if (!itemDef(item).unique)
    return given === null ? { ok: true, metadata: null } : { ok: false, error: 'invalid_metadata' };
  if (count !== 1) return { ok: false, error: 'invalid_count' };
  if (given !== null && !isMetadata(given)) return { ok: false, error: 'invalid_metadata' };
  return { ok: true, metadata: { serial: randomUUID().slice(0, 8), ...(given ?? {}) } };
}
