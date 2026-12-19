import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { artifacts } from './artifacts.js';
import { acceptance, review } from './acceptance/review.js';
import { evidenceStore } from './acceptance/evidence.js';
import { shopChecks } from './acceptance/checks.js';
import { coffeeFiles } from './jobs.js';
import { buildApp } from './executor/index.js';

// Operator-only command. There is no HTTP route for making a demo, selecting a
// user project or starting a container for public visitors.
export async function prepareShowcase(pool: Pool, root: string) {
  const signal = AbortSignal.timeout(120000);
  const output = await buildApp({ files: await coffeeFiles(), signal });
  const store = artifacts(root),
    evidence = evidenceStore(join(root, 'evidence'));
  await store.save(output);
  const report = await review({
    signal,
    engine: acceptance(),
    evidence,
    progress: async () => {},
    usage: async () => {
      throw new Error('Sample must be offline');
    },
    build: { id: randomUUID(), digest: output.digest },
    checks: shopChecks(),
    html: output.html,
    sample: true,
  });
  if (report.status !== 'passed' || !report.video) throw new Error('Sample did not pass');
  await evidence.read(report.video);
  await pool.query(
    'INSERT INTO proof_demo (digest,video) VALUES ($1,$2) ON CONFLICT(singleton) DO UPDATE SET digest=excluded.digest,video=excluded.video',
    [output.digest, report.video],
  );
}
export async function showcase(pool: Pool) {
  const { rows } = await pool.query<{ digest: string; video: string }>(
    'SELECT digest,video FROM proof_demo WHERE singleton',
  );
  return rows[0];
}
