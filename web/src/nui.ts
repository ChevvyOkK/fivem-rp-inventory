import type { InventoryView, OpenPayload } from '../../src/shared/protocol';

declare global {
  interface Window {
    GetParentResourceName?: () => string;
  }
}

export type Intent =
  | { name: 'close' }
  | {
      name: 'move';
      from: string;
      fromSlot: number;
      to: string;
      toSlot: number;
      count: number;
      fromVersion: number;
      toVersion: number;
    }
  | { name: 'give' | 'drop'; slot: number; count: number; version: number }
  | { name: 'use'; slot: number; version: number };

export type ServerMessage =
  | { type: 'open'; payload: OpenPayload }
  | { type: 'update'; view: InventoryView }
  | { type: 'error'; text: string }
  | { type: 'close' };

export const insideGame = typeof window.GetParentResourceName === 'function';

// An intention is all the page can send; the server decides and answers with a fresh snapshot.
export function send(intent: Intent): void {
  if (!insideGame) {
    console.info('[nui] intent', intent);
    return;
  }
  const { name, ...data } = intent;
  void fetch(`https://${window.GetParentResourceName!()}/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(data),
  });
}
