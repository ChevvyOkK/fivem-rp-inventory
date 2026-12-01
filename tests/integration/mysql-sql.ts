import mysql from 'mysql2/promise';
import type { Sql, SqlRunner } from '../../src/server/core/sql';

// The Sql interface on mysql2, with oxmysql's startTransaction semantics: one connection for the
// whole callback, READ COMMITTED (oxmysql's default), commit on true, rollback on false or on error.
// The only difference is deliberate: errors are rethrown here, which oxmysqlSql restores on its side.

export function createTestSql(url: string): { sql: Sql; pool: mysql.Pool } {
  const pool = mysql.createPool({ uri: url, connectionLimit: 10 });

  function runner(target: mysql.Pool | mysql.PoolConnection): SqlRunner {
    return {
      async query<T>(statement: string, params: unknown[] = []): Promise<T> {
        const [result] = await target.query(statement, params);
        return result as T;
      },
    };
  }

  const sql: Sql = {
    ...runner(pool),
    async transaction(work) {
      const connection = await pool.getConnection();
      try {
        await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await connection.beginTransaction();
        const keep = await work(runner(connection));
        if (keep) await connection.commit();
        else await connection.rollback();
        return keep;
      } catch (err) {
        await connection.rollback();
        throw err;
      } finally {
        connection.release();
      }
    },
  };

  return { sql, pool };
}

export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is not set (see .env.example)');
  return url;
}
