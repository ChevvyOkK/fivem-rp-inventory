import { oxmysql } from '@overextended/oxmysql';

// What the repository needs from a database. In FXServer it's oxmysql; the integration tests plug in
// mysql2 with the same transaction semantics, so the SQL is verified against a real MariaDB.

export interface WriteResult {
  affectedRows: number;
  insertId: number;
}

export interface SqlRunner {
  /** SELECT returns rows, INSERT/UPDATE/DELETE return a WriteResult. */
  query<T>(sql: string, params?: unknown[]): Promise<T>;
}

export interface Sql extends SqlRunner {
  /**
   * Runs `work` in one transaction. Returning false rolls everything back (a business refusal,
   * e.g. not enough money); throwing rolls back too and rejects.
   */
  transaction(work: (tx: SqlRunner) => Promise<boolean>): Promise<boolean>;
}

export const oxmysqlSql: Sql = {
  query: <T>(sql: string, params: unknown[] = []) => oxmysql.query<T>(sql, params),

  // startTransaction keeps one connection for the whole callback (an interactive transaction, unlike
  // oxmysql's batch transaction()): it commits, or rolls back when the callback returns false.
  // Its catch: an error inside the callback is logged and swallowed, and the call resolves false,
  // exactly like a refusal. Callers would then report "ok" for a failed transfer, so an unexplained
  // false is turned back into an error here.
  async transaction(work) {
    let refused = false;
    const committed = await oxmysql.startTransaction(async (query) => {
      const keep = await work({ query: (sql, params = []) => query(sql, params) });
      if (!keep) refused = true;
      return keep;
    });
    if (!committed && !refused) {
      throw new Error('oxmysql transaction failed (details in the oxmysql:error log)');
    }
    return committed;
  },
};
