import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { testDatabaseUrl } from './mysql-sql';

// Recreates the tables from the same sql/install.sql a server owner imports, so the tests run
// against the real schema with its CHECK and foreign keys, not a copy of it.
export default async function setup(): Promise<void> {
  const connection = await mysql.createConnection({ uri: testDatabaseUrl(), multipleStatements: true });
  try {
    await connection.query(
      'DROP TABLE IF EXISTS inventory_log, inventory_items, inventory_inventories, inventory_characters',
    );
    await connection.query(await readFile('sql/install.sql', 'utf8'));
  } finally {
    await connection.end();
  }
}
