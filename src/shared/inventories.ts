// Inventory identifiers and the size of each kind of container.

export const INVENTORY_KINDS = ['player', 'trunk', 'stash', 'drop'] as const;
export type InventoryKind = (typeof INVENTORY_KINDS)[number];

export interface InventoryLimits {
  slots: number;
  /** Grams. */
  maxWeight: number;
}

export const DEFAULT_LIMITS: Record<InventoryKind, InventoryLimits> = {
  player: { slots: 30, maxWeight: 30_000 },
  trunk: { slots: 30, maxWeight: 60_000 },
  stash: { slots: 40, maxWeight: 100_000 },
  drop: { slots: 20, maxWeight: 50_000 },
};

// What a client may name. Anything else is rejected before it gets near the database.
const ID_PATTERN = /^(?:player:\d{1,10}|trunk:[A-Z0-9 ]{1,8}|stash:[a-z0-9_-]{1,32}|drop:[0-9a-f-]{36})$/;

export function isInventoryId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

export function inventoryKind(id: string): InventoryKind {
  return id.slice(0, id.indexOf(':')) as InventoryKind;
}

export const playerInventoryId = (characterId: number) => `player:${characterId}`;
export const trunkInventoryId = (plate: string) => `trunk:${plate}`;
export const stashInventoryId = (name: string) => `stash:${name}`;
export const dropInventoryId = (uuid: string) => `drop:${uuid}`;

/** Plates are what the vehicle shows: upper case, at most 8 characters, trimmed. */
export function normalizePlate(raw: string): string | null {
  const plate = raw.trim().toUpperCase();
  return /^[A-Z0-9 ]{1,8}$/.test(plate) ? plate : null;
}

export const STASH_NAME = /^[a-z0-9_-]{1,32}$/;
