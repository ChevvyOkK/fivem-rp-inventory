<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { ITEMS } from '../../src/shared/items';
import type { InventoryView, OpenPayload } from '../../src/shared/protocol';
import InventoryPanel from './InventoryPanel.vue';
import { insideGame, send, type ServerMessage } from './nui';

const own = ref<InventoryView | null>(null);
const other = ref<InventoryView | null>(null);
const toast = ref<string | null>(null);
const dragging = ref<{ id: string; slot: number } | null>(null);
const menu = ref<{ id: string; slot: number; x: number; y: number } | null>(null);
let toastTimer: number | undefined;

function show(text: string): void {
  toast.value = text;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.value = null), 2500);
}

// The server always sends a full snapshot; the page replaces what it had, it never patches it.
function open(payload: OpenPayload): void {
  own.value = payload.own;
  other.value = payload.other;
  menu.value = null;
}

function update(view: InventoryView): void {
  if (own.value?.id === view.id) own.value = view;
  else if (other.value?.id === view.id) other.value = view;
}

function onMessage(event: MessageEvent<ServerMessage>): void {
  const message = event.data;
  if (message.type === 'open') open(message.payload);
  else if (message.type === 'update') update(message.view);
  else if (message.type === 'error') show(message.text);
  else if (message.type === 'close') {
    own.value = null;
    other.value = null;
    menu.value = null;
  }
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' || event.key === 'F2') send({ name: 'close' });
}

const viewOf = (id: string) => (own.value?.id === id ? own.value : other.value);

function itemAt(id: string, slot: number) {
  return viewOf(id)?.items.find((row) => row.slot === slot);
}

function dropOn(toId: string, toSlot: number, event: DragEvent): void {
  const from = dragging.value;
  dragging.value = null;
  const source = from && viewOf(from.id);
  const target = viewOf(toId);
  const row = from && itemAt(from.id, from.slot);
  if (!from || !source || !target || !row) return;
  // Shift moves half of the stack: the way to split without a dialog.
  const count = event.shiftKey ? Math.max(1, Math.floor(row.count / 2)) : row.count;
  send({
    name: 'move',
    from: from.id,
    fromSlot: from.slot,
    to: toId,
    toSlot,
    count,
    fromVersion: source.version,
    toVersion: target.version,
  });
}

function openMenu(id: string, slot: number, event: MouseEvent): void {
  menu.value = { id, slot, x: event.clientX, y: event.clientY };
}

// give, drop and use work on the player's own inventory only; the server enforces it too.
function act(action: 'use' | 'give' | 'drop', count?: number): void {
  const target = menu.value;
  const inventory = own.value;
  menu.value = null;
  const row = target && itemAt(target.id, target.slot);
  if (!target || !inventory || target.id !== inventory.id || !row) return;
  if (action === 'use') send({ name: 'use', slot: target.slot, version: inventory.version });
  else send({ name: action, slot: target.slot, count: count ?? row.count, version: inventory.version });
}

function split(): void {
  const target = menu.value;
  menu.value = null;
  const view = target && viewOf(target.id);
  const row = target && itemAt(target.id, target.slot);
  if (!target || !view || !row || row.count < 2) return;
  const used = new Set(view.items.map((r) => r.slot));
  const free = Array.from({ length: view.slots }, (_, slot) => slot).find((slot) => !used.has(slot));
  if (free === undefined) return show('Нет свободного слота');
  send({
    name: 'move',
    from: view.id,
    fromSlot: target.slot,
    to: view.id,
    toSlot: free,
    count: Math.floor(row.count / 2),
    fromVersion: view.version,
    toVersion: view.version,
  });
}

const menuRow = () => (menu.value ? itemAt(menu.value.id, menu.value.slot) : undefined);
const isOwnMenu = () => menu.value !== null && menu.value.id === own.value?.id;

onMounted(() => {
  window.addEventListener('message', onMessage);
  window.addEventListener('keydown', onKey);
  window.addEventListener('click', () => (menu.value = null));
  // Outside the game (npm run dev:web) show sample data so the page can be looked at.
  if (!insideGame) {
    open({
      own: {
        id: 'player:1',
        kind: 'player',
        slots: 30,
        maxWeight: 30000,
        weight: 7600,
        version: 1,
        items: [
          { slot: 0, item: 'water', count: 12, metadata: null },
          { slot: 1, item: 'bandage', count: 5, metadata: null },
          { slot: 4, item: 'pistol', count: 1, metadata: { serial: 'A1B2C3D4' } },
        ],
      },
      other: {
        id: 'trunk:AB 123',
        kind: 'trunk',
        slots: 30,
        maxWeight: 60000,
        weight: 3000,
        version: 1,
        items: [{ slot: 2, item: 'scrap', count: 3, metadata: null }],
      },
    });
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage);
  window.removeEventListener('keydown', onKey);
});

const titles: Record<string, string> = { trunk: 'Багажник', stash: 'Хранилище', drop: 'На земле' };
</script>

<template>
  <main v-if="own" class="screen">
    <div class="panels">
      <InventoryPanel
        title="Инвентарь"
        :view="own"
        @drag-start="(slot) => (dragging = { id: own!.id, slot })"
        @drop-on="(slot, event) => dropOn(own!.id, slot, event)"
        @menu="(slot, event) => openMenu(own!.id, slot, event)"
      />
      <InventoryPanel
        v-if="other"
        :title="titles[other.kind] ?? 'Контейнер'"
        :view="other"
        @drag-start="(slot) => (dragging = { id: other!.id, slot })"
        @drop-on="(slot, event) => dropOn(other!.id, slot, event)"
        @menu="(slot, event) => openMenu(other!.id, slot, event)"
      />
    </div>
    <p class="hint">Перетащите предмет в другой слот. Shift: перенести половину. ПКМ: меню. Esc: закрыть.</p>

    <ul
      v-if="menu && menuRow()"
      class="menu"
      :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
      @click.stop
    >
      <li v-if="ITEMS[menuRow()!.item].usable && isOwnMenu()" @click="act('use')">Использовать</li>
      <li v-if="menuRow()!.count > 1" @click="split()">Разделить пополам</li>
      <template v-if="isOwnMenu()">
        <li v-if="menuRow()!.count > 1" @click="act('give', 1)">Передать 1</li>
        <li @click="act('give')">Передать {{ menuRow()!.count > 1 ? 'всё' : '' }}</li>
        <li v-if="menuRow()!.count > 1" @click="act('drop', 1)">Выбросить 1</li>
        <li @click="act('drop')">Выбросить {{ menuRow()!.count > 1 ? 'всё' : '' }}</li>
      </template>
    </ul>

    <div v-if="toast" class="toast">{{ toast }}</div>
  </main>
</template>
