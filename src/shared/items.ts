// Item definitions: shared by the server (rules) and the NUI (labels, weights). Behaviour lives in code.

export interface ItemDef {
  label: string;
  /** Grams per unit. */
  weight: number;
  maxStack: number;
  /** Can be used from the inventory; other resources react to the `used` event. */
  usable: boolean;
  /** One unit is spent when used. */
  consumeOnUse: boolean;
  /** Weapons, documents: one per slot (maxStack 1), carries metadata such as a serial number. */
  unique: boolean;
}

export const ITEMS = {
  water: { label: 'Вода', weight: 500, maxStack: 20, usable: true, consumeOnUse: true, unique: false },
  sandwich: { label: 'Сэндвич', weight: 300, maxStack: 20, usable: true, consumeOnUse: true, unique: false },
  bandage: { label: 'Бинт', weight: 100, maxStack: 30, usable: true, consumeOnUse: true, unique: false },
  lockpick: { label: 'Отмычка', weight: 250, maxStack: 10, usable: true, consumeOnUse: false, unique: false },
  scrap: {
    label: 'Металлолом',
    weight: 1000,
    maxStack: 50,
    usable: false,
    consumeOnUse: false,
    unique: false,
  },
  phone: { label: 'Телефон', weight: 200, maxStack: 1, usable: true, consumeOnUse: false, unique: true },
  id_card: { label: 'Паспорт', weight: 10, maxStack: 1, usable: true, consumeOnUse: false, unique: true },
  pistol: { label: 'Пистолет', weight: 1100, maxStack: 1, usable: true, consumeOnUse: false, unique: true },
} as const satisfies Record<string, ItemDef>;

export type ItemId = keyof typeof ITEMS;

export function isItemId(value: unknown): value is ItemId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ITEMS, value);
}

export function itemDef(id: ItemId): ItemDef {
  return ITEMS[id];
}
