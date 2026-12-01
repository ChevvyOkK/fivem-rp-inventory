import { ITEMS } from '../shared/items';
import { EVENTS, type DropMarker, type InventoryView, type OpenPayload } from '../shared/protocol';

// The client only draws and forwards intentions. Every number it shows came from the server, and
// every action it sends is checked there again: nothing here decides what is possible.

let isOpen = false;
let drops: DropMarker[] = [];

function showUi(payload: OpenPayload): void {
  isOpen = true;
  SetNuiFocus(true, true);
  SendNUIMessage({ type: 'open', payload, items: ITEMS });
}

function hideUi(tellServer: boolean): void {
  if (!isOpen) return;
  isOpen = false;
  SetNuiFocus(false, false);
  SendNUIMessage({ type: 'close' });
  // The server frees the container the player had open.
  if (tellServer) emitNet(EVENTS.close);
}

onNet(EVENTS.show, showUi);
onNet(EVENTS.update, (view: InventoryView) => SendNUIMessage({ type: 'update', view }));
onNet(EVENTS.error, (text: string) => SendNUIMessage({ type: 'error', text }));
onNet(EVENTS.drops, (list: DropMarker[]) => {
  drops = list;
});

// Pressing the key asks the server what is next to the player; the server answers with `show`.
RegisterCommand(
  'rp-inventory-toggle',
  () => {
    if (isOpen) hideUi(true);
    else emitNet(EVENTS.open);
  },
  false,
);
RegisterKeyMapping('rp-inventory-toggle', 'Открыть инвентарь', 'keyboard', 'F2');

// --- NUI callbacks: the page's intentions, forwarded as they are ---

type Done = (response: unknown) => void;

function nuiCallback<T>(name: string, handler: (data: T) => void): void {
  RegisterNuiCallbackType(name);
  on(`__cfx_nui:${name}`, (data: T, done: Done) => {
    handler(data);
    done({});
  });
}

nuiCallback('close', () => hideUi(true));
nuiCallback<{
  from: string;
  fromSlot: number;
  to: string;
  toSlot: number;
  count: number;
  fromVersion: number;
  toVersion: number;
}>('move', (d) =>
  emitNet(EVENTS.move, d.from, d.fromSlot, d.to, d.toSlot, d.count, d.fromVersion, d.toVersion),
);
nuiCallback<{ slot: number; count: number; version: number }>('give', (d) =>
  emitNet(EVENTS.give, d.slot, d.count, d.version),
);
nuiCallback<{ slot: number; count: number; version: number }>('drop', (d) =>
  emitNet(EVENTS.drop, d.slot, d.count, d.version),
);
nuiCallback<{ slot: number; version: number }>('use', (d) => emitNet(EVENTS.use, d.slot, d.version));

// Items lying on the ground are marked; whether the player can open one is decided by the server on F2.
const MARKER_DISTANCE = 20;
setTick(() => {
  if (drops.length === 0) return;
  const [px = 0, py = 0, pz = 0] = GetEntityCoords(PlayerPedId(), true);
  for (const drop of drops) {
    if (Math.hypot(px - drop.x, py - drop.y, pz - drop.z) > MARKER_DISTANCE) continue;
    // Type 2: an upside-down cone; the 0.9 offset puts it just above the ground the player stands on.
    DrawMarker(
      2,
      drop.x,
      drop.y,
      drop.z - 0.9,
      0,
      0,
      0,
      180,
      0,
      0,
      0.25,
      0.25,
      0.25,
      255,
      200,
      60,
      160,
      true,
      false,
      2,
      true,
      '',
      '',
      false,
    );
  }
});

on('onResourceStop', (resourceName: string) => {
  if (resourceName === GetCurrentResourceName() && isOpen) SetNuiFocus(false, false);
});
