import assert from 'node:assert/strict';
import { Pool } from 'pg';

export async function isolatedPool(connectionString: string | undefined, schema: string) {
  if (!connectionString) throw new Error('DATABASE_URL is required for database tests');
  const url = new URL(connectionString);
  // pg gives options inside the URL priority over settings on the Pool.
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = new Pool({ connectionString: url.href });
  try {
    const check = await pool.query('SELECT current_schema AS name');
    assert.equal(check.rows[0].name, schema);
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}
