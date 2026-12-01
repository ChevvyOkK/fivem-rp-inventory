<script setup lang="ts">
import { computed } from 'vue';
import { ITEMS } from '../../src/shared/items';
import type { InventoryView, SlotRow } from '../../src/shared/protocol';

const props = defineProps<{ title: string; view: InventoryView }>();
const emit = defineEmits<{
  dragStart: [slot: number];
  dropOn: [slot: number, event: DragEvent];
  menu: [slot: number, event: MouseEvent];
}>();

const bySlot = computed(() => new Map<number, SlotRow>(props.view.items.map((row) => [row.slot, row])));
const slots = computed(() => Array.from({ length: props.view.slots }, (_, slot) => slot));
const percent = computed(() => Math.min(100, (props.view.weight / props.view.maxWeight) * 100));
const kg = (grams: number) => (grams / 1000).toFixed(1);
</script>

<template>
  <section class="panel">
    <header>
      <h2>{{ title }}</h2>
      <span class="weight">{{ kg(view.weight) }} / {{ kg(view.maxWeight) }} кг</span>
    </header>
    <div class="bar">
      <div class="fill" :class="{ full: percent >= 90 }" :style="{ width: percent + '%' }" />
    </div>
    <div class="grid">
      <div
        v-for="slot in slots"
        :key="slot"
        class="slot"
        :class="{ filled: bySlot.has(slot) }"
        @dragover.prevent
        @drop.prevent="emit('dropOn', slot, $event)"
        @contextmenu.prevent="bySlot.has(slot) && emit('menu', slot, $event)"
      >
        <div
          v-if="bySlot.get(slot)"
          class="item"
          draggable="true"
          :title="ITEMS[bySlot.get(slot)!.item].label"
          @dragstart="emit('dragStart', slot)"
        >
          <span class="label">{{ ITEMS[bySlot.get(slot)!.item].label }}</span>
          <span v-if="bySlot.get(slot)!.count > 1" class="count">×{{ bySlot.get(slot)!.count }}</span>
        </div>
      </div>
    </div>
  </section>
</template>
