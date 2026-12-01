import {
  DEFAULT_LIMITS,
  normalizePlate,
  isInventoryId,
  STASH_NAME,
  stashInventoryId,
  trunkInventoryId,
} from '../../shared/inventories';
import {
  EVENTS,
  MAX_STACK_COUNT,
  REACH_DISTANCE,
  VEHICLE_REACH_DISTANCE,
  type DropMarker,
} from '../../shared/protocol';
import { describePlayer, onNetGuarded } from '../core/guard';
import { custom, int } from '../core/validation';
import type { Changes, InventoryError, InventoryService, Result } from './inventory.service';

const ERROR_TEXT: Record<InventoryError, string> = {
  not_loaded: 'Игрок не найден или ещё загружается',
  forbidden: 'Нет доступа к этому инвентарю',
  locked: 'Сейчас этим пользуется другой игрок',
  unknown_inventory: 'Такого инвентаря нет',
  unknown_player: 'Игрок не найден',
  self: 'Нельзя самому себе',
  invalid_item: 'Такого предмета нет',
  invalid_count: `Количество: от 1 до ${MAX_STACK_COUNT}`,
  invalid_metadata: 'Некорректные данные предмета',
  invalid_reason: 'Некорректная причина операции',
  not_usable: 'Этот предмет нельзя использовать',
  stale: 'Инвентарь изменился, обновляю',
  no_inventory: 'Такого инвентаря нет',
  invalid_slot: 'Недопустимый слот',
  empty_slot: 'В слоте ничего нет',
  not_enough: 'Недостаточно предметов',
  slot_occupied: 'Слот занят другим предметом',
  stack_full: 'Стак переполнится',
  no_space: 'Нет свободного места',
  overweight: 'Слишком тяжело',
};

const MOVE_RATE = { limit: 20, windowMs: 5000 };
const OPEN_RATE = { limit: 5, windowMs: 5000 };
const MAX_SLOT = 199;
const MAX_VERSION = 0xffffffff;

/** A drop nobody collects is deleted at the next resource start after this long. */
export const DROP_LIFETIME_HOURS = 6;

const inventoryId = custom<string>(isInventoryId);
const slot = int(0, MAX_SLOT);
const count = int(1, MAX_STACK_COUNT);
const version = int(0, MAX_VERSION);

type Vec = [number, number, number];

function position(src: number): Vec {
  const [x = 0, y = 0, z = 0] = GetEntityCoords(GetPlayerPed(String(src)));
  return [x, y, z];
}

const distance = (a: Vec, b: Vec) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function isChanges(value: unknown): value is Changes {
  return typeof value === 'object' && value !== null && 'inventories' in value && 'removed' in value;
}

export function registerInventory(inventory: InventoryService): void {
  const error = (src: number, text: string) => emitNet(EVENTS.error, src, text);

  const dropMarkers = (): DropMarker[] =>
    [...inventory.placed().values()]
      .filter((p) => p.kind === 'drop')
      .map(({ id, x, y, z }) => ({ id, x, y, z }));
  const broadcastDrops = () => emitNet(EVENTS.drops, -1, dropMarkers());

  // Full snapshots to whoever is looking at the inventory: the client never patches its own state.
  async function push(ids: string[]): Promise<void> {
    for (const id of ids) {
      const viewer = inventory.viewerOf(id);
      if (viewer === undefined) continue;
      const view = await inventory.view(id);
      if (view) emitNet(EVENTS.update, viewer, view);
    }
  }

  async function announce(changes: Changes): Promise<void> {
    await push(changes.inventories);
    if (changes.removed.length > 0) broadcastDrops();
  }

  async function finish(src: number, result: Result<Changes>, resync: string[]): Promise<boolean> {
    if (result.ok) {
      await announce(result.value);
      return true;
    }
    error(src, ERROR_TEXT[result.error]);
    // Any refusal may mean the client's picture is out of date: show it the truth again.
    if (result.error !== 'forbidden') await push(resync);
    return false;
  }

  async function join(src: number): Promise<void> {
    const license = GetPlayerIdentifierByType(String(src), 'license');
    if (!license) {
      DropPlayer(String(src), 'Не удалось определить Rockstar license');
      return;
    }
    await inventory.join(src, license, GetPlayerName(String(src)));
    emitNet(EVENTS.drops, src, dropMarkers());
  }

  on('playerJoining', () => {
    const src = source;
    join(src).catch((err: unknown) =>
      console.error(`[inventory] join of ${describePlayer(src)} failed`, err),
    );
  });
  on('playerDropped', () => inventory.leave(source));

  // A resource restart doesn't fire playerJoining for players already on the server.
  for (const id of getPlayers()) {
    join(Number(id)).catch((err: unknown) => console.error(`[inventory] reload of player ${id} failed`, err));
  }

  // --- client events: intentions only ---

  // What is next to the player: the nearest drop, stash or vehicle trunk. Decided from server positions.
  async function openTarget(src: number): Promise<string | null> {
    const here = position(src);
    const candidates: Array<{ id: string; distance: number }> = [];

    for (const placed of inventory.placed().values()) {
      const d = distance(here, [placed.x, placed.y, placed.z]);
      if (d <= REACH_DISTANCE) candidates.push({ id: placed.id, distance: d });
    }
    for (const vehicle of GetAllVehicles() as number[]) {
      const plate = normalizePlate(GetVehicleNumberPlateText(vehicle));
      const [x = 0, y = 0, z = 0] = GetEntityCoords(vehicle);
      const d = distance(here, [x, y, z]);
      if (plate && d <= VEHICLE_REACH_DISTANCE) candidates.push({ id: trunkInventoryId(plate), distance: d });
    }

    candidates.sort((a, b) => a.distance - b.distance);
    const nearest = candidates[0];
    if (!nearest) return null;
    if (nearest.id.startsWith('trunk:')) {
      await inventory.ensure({ id: nearest.id, kind: 'trunk', ...DEFAULT_LIMITS.trunk });
    }
    return nearest.id;
  }

  onNetGuarded(EVENTS.open, { args: [], rateLimit: OPEN_RATE }, async (src) => {
    const result = await inventory.open(src, await openTarget(src));
    if (result.ok) emitNet(EVENTS.show, src, result.value);
    else error(src, ERROR_TEXT[result.error]);
  });

  onNetGuarded(EVENTS.close, { args: [], rateLimit: OPEN_RATE }, (src) => {
    inventory.close(src);
  });

  onNetGuarded(
    EVENTS.move,
    { args: [inventoryId, slot, inventoryId, slot, count, version, version], rateLimit: MOVE_RATE },
    async (src, from, fromSlot, to, toSlot, amount, fromVersion, toVersion) => {
      const request = { from, fromSlot, to, toSlot, count: amount, fromVersion, toVersion };
      await finish(src, await inventory.move(src, request), [from, to]);
    },
  );

  onNetGuarded(
    EVENTS.give,
    { args: [slot, count, version], rateLimit: MOVE_RATE },
    async (src, fromSlot, amount, ver) => {
      // The receiver is chosen by the server from positions: the client can't name anyone.
      const here = position(src);
      const near = getPlayers()
        .map(Number)
        .filter((id) => id !== src)
        .map((id) => ({ id, distance: distance(here, position(id)) }))
        .filter((candidate) => candidate.distance <= REACH_DISTANCE)
        .sort((a, b) => a.distance - b.distance);
      const target = near[0];
      if (!target) return error(src, 'Рядом никого нет');

      const own = inventory.ownId(src);
      const result = await inventory.give(src, target.id, fromSlot, amount, ver);
      if (await finish(src, result, own ? [own] : [])) {
        error(target.id, `${GetPlayerName(String(src))} передал вам предмет`);
      }
    },
  );

  onNetGuarded(
    EVENTS.drop,
    { args: [slot, count, version], rateLimit: MOVE_RATE },
    async (src, fromSlot, amount, ver) => {
      const [x, y, z] = position(src);
      const own = inventory.ownId(src);
      const result = await inventory.drop(src, fromSlot, amount, ver, { x, y, z });
      if (await finish(src, result, own ? [own] : [])) broadcastDrops();
    },
  );

  onNetGuarded(EVENTS.use, { args: [slot, version], rateLimit: MOVE_RATE }, async (src, fromSlot, ver) => {
    const own = inventory.ownId(src);
    const result = await inventory.use(src, fromSlot, ver);
    if (!result.ok) {
      error(src, ERROR_TEXT[result.error]);
      if (own) await push([own]);
      return;
    }
    if (own) await push([own]);
    // Other resources decide what the item does; this one only guarantees it was really owned and spent.
    emit(EVENTS.used, src, result.value.item, result.value.slot, result.value.metadata);
  });

  // --- exports for other resources (shops, jobs, crafting) ---
  // The last argument is a callback: it works from Lua and C# resources too, where a JS Promise
  // returned across the runtime boundary can't be awaited reliably.

  type Callback = (result: unknown) => void;
  const respond = <T>(
    promise: Promise<Result<T>>,
    cb: unknown,
    shape: (value: T) => unknown = () => undefined,
  ) =>
    promise
      .then(async (result) => {
        if (result.ok && isChanges(result.value)) await announce(result.value);
        if (typeof cb === 'function') {
          (cb as Callback)(result.ok ? { ok: true, value: shape(result.value) } : result);
        }
      })
      .catch((err: unknown) => console.error('[inventory] export failed', err));

  exports(
    'AddItem',
    (
      target: number | string,
      item: string,
      itemCount: number,
      metadata: unknown,
      reason: string,
      cb: unknown,
    ) => respond(inventory.addItem(target, item, itemCount, metadata, reason), cb),
  );
  exports(
    'RemoveItem',
    (target: number | string, item: string, itemCount: number, reason: string, cb: unknown) =>
      respond(inventory.removeItem(target, item, itemCount, reason), cb),
  );
  exports('GetItemCount', (target: number | string, item: string, cb: unknown) =>
    respond(inventory.itemCount(target, item), cb, (total) => total),
  );
  exports('CanCarry', (target: number | string, item: string, itemCount: number, cb: unknown) =>
    respond(inventory.canCarry(target, item, itemCount), cb, (fits) => fits),
  );

  // A stash is a container fixed in the world; its coordinates are stored, so it survives restarts.
  exports(
    'RegisterStash',
    (name: string, slots: number, maxWeight: number, x: number, y: number, z: number, cb: unknown) => {
      const valid =
        typeof name === 'string' &&
        STASH_NAME.test(name) &&
        int(1, 200)(slots) &&
        int(1, 10_000_000)(maxWeight) &&
        [x, y, z].every((n) => typeof n === 'number' && Number.isFinite(n));
      const registered: Promise<Result<undefined>> = valid
        ? inventory
            .ensure({ id: stashInventoryId(name), kind: 'stash', slots, maxWeight, coords: { x, y, z } })
            .then(() => ({ ok: true as const, value: undefined }))
        : Promise.resolve({ ok: false as const, error: 'invalid_item' as const });
      return respond(registered, cb);
    },
  );
}
