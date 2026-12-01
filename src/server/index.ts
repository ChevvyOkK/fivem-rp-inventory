import { oxmysql } from '@overextended/oxmysql';
import { oxmysqlSql } from './core/sql';
import { DROP_LIFETIME_HOURS, registerInventory } from './inventory/inventory.events';
import { InventoryRepository } from './inventory/inventory.repository';
import { InventoryService } from './inventory/inventory.service';
import { LockManager } from './inventory/lock-manager';

// A container whose holder's client crashed without a disconnect frees up after this long.
const LOCK_TTL_MS = 5 * 60 * 1000;

// Composition root. Waits for oxmysql's connection so the first joining player isn't racing it.
oxmysql
  .awaitConnection()
  .then(async () => {
    const service = new InventoryService(new InventoryRepository(oxmysqlSql), new LockManager(LOCK_TTL_MS));
    await service.start(DROP_LIFETIME_HOURS);
    registerInventory(service);
    console.log(`[inventory] ready (${GetCurrentResourceName()})`);
  })
  .catch((err: unknown) => console.error('[inventory] startup failed', err));
