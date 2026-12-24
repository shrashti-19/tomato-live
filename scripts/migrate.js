import { pool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/run-migrations.js';

let client;
try {
  client = await pool.connect();
  await runMigrations(client);
  console.log('Database migrations completed.');
} catch (error) {
  console.error('Database migration failed:', error.message);
  process.exitCode = 1;
} finally {
  if (client) {
    client.release();
  }
  await pool.end();
}
