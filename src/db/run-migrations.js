import { readdir, readFile } from 'node:fs/promises';

const migrationDirectory = new URL('./migrations/', import.meta.url);
const migrationPattern = /^\d{3}_[\w-]+\.sql$/;

export async function runMigrations(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const files = (await readdir(migrationDirectory))
    .filter((file) => migrationPattern.test(file))
    .sort();

  for (const file of files) {
    const version = file.slice(0, -4);
    const applied = await client.query(
      'SELECT 1 FROM schema_migrations WHERE version = $1',
      [version],
    );

    if (applied.rowCount > 0) {
      continue;
    }

    const sql = await readFile(new URL(file, migrationDirectory), 'utf8');
    await client.query('BEGIN');

    try {
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (version) VALUES ($1)',
        [version],
      );
      await client.query('COMMIT');
      console.log(`Applied migration ${version}`);
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Migration rollback failed:', rollbackError.message);
      }

      throw error;
    }
  }
}
