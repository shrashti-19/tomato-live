import { readFile } from 'node:fs/promises';
import { pool } from '../src/db/pool.js';

const migrationUrl = new URL('../src/db/migrations/001_create_users.sql', import.meta.url);

try {
  const migration = await readFile(migrationUrl, 'utf8');
  await pool.query(migration);
  console.log('Database migrations completed.');
} catch (error) {
  console.error('Database migration failed:', error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
