import { beforeEach, describe, expect, it, vi } from 'vitest';

// oxmysql only exists inside FXServer; its startTransaction is replaced with a stand-in that behaves
// like the real one read from its source: false or a thrown error both roll back and resolve false.
const startTransaction = vi.fn();
vi.mock('@overextended/oxmysql', () => ({ oxmysql: { startTransaction, query: vi.fn() } }));

const { oxmysqlSql } = await import('../../../src/server/core/sql');

beforeEach(() => {
  startTransaction.mockImplementation(async (work: (query: () => Promise<unknown>) => Promise<boolean>) => {
    try {
      return (await work(async () => ({ affectedRows: 1 }))) !== false;
    } catch {
      return false;
    }
  });
});

describe('oxmysqlSql.transaction', () => {
  it('resolves true on commit', async () => {
    await expect(oxmysqlSql.transaction(async () => true)).resolves.toBe(true);
  });

  it('resolves false when the work refuses (a business "no")', async () => {
    await expect(oxmysqlSql.transaction(async () => false)).resolves.toBe(false);
  });

  it('turns an error that oxmysql swallowed back into a rejection', async () => {
    await expect(
      oxmysqlSql.transaction(async () => {
        throw new Error('deadlock');
      }),
    ).rejects.toThrow('oxmysql transaction failed');
  });
});
