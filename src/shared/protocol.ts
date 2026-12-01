import type { InventoryKind } from './inventories';
import type { ItemId } from './items';

/** Same as the CHECK constraint on inventory_items.count. */
export const MAX_STACK_COUNT = 1000;
/** Metres: how close a player must stand to open a drop or a stash, or to hand something over. */
export const REACH_DISTANCE = 3;
/** Vehicles are big: the distance is to the vehicle's origin, not to its boot. */
export const VEHICLE_REACH_DISTANCE = 5;

export type ItemMetadata = Record<string, string | number | boolean>;

export interface SlotRow {
  slot: number;
  item: ItemId;
  count: number;
  metadata: ItemMetadata | null;
}

/** What the server sends to a client: a full snapshot, never a diff. */
export interface InventoryView {
  id: string;
  kind: InventoryKind;
  slots: number;
  maxWeight: number;
  weight: number;
  version: number;
  items: SlotRow[];
}

export interface OpenPayload {
  own: InventoryView;
  other: InventoryView | null;
}

export interface DropMarker {
  id: string;
  x: number;
  y: number;
  z: number;
}

export const EVENTS = {
  // Client -> server: intentions. The server decides.
  open: 'rp-inventory:open',
  close: 'rp-inventory:close',
  move: 'rp-inventory:move',
  give: 'rp-inventory:give',
  drop: 'rp-inventory:drop',
  use: 'rp-inventory:use',
  // Server -> owner/holder client only.
  show: 'rp-inventory:show',
  update: 'rp-inventory:update',
  hide: 'rp-inventory:hide',
  error: 'rp-inventory:error',
  drops: 'rp-inventory:drops',
  // Server-local event for other resources: (src, item, slot, metadata).
  used: 'rp-inventory:used',
} as const;
