import type { MediaApi } from '../server/images/service.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import type { Acceptance } from '../server/acceptance/review.js';
import type { Generator } from '../server/agent/generate.js';
import { loadConfig } from '../server/config.js';
import { migrate, type RunEvent } from '../server/db/index.js';
import type { buildApp } from '../server/executor/index.js';
import { startStudio } from '../server/http.js';
import { isolatedPool } from './isolated-db.js';

const connectionString = process.env.DATABASE_URL;
export const fixture = (html: string) => ({ html, digest: createHash('sha256').update(html).digest('hex') });

export async function temp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'proof-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function studio(
  t: TestContext,
  compile?: typeof buildApp,
  generate?: Generator,
  engine?: Acceptance,
  media?: MediaApi,
) {
  const root = await temp(t);
  const config = { ...loadConfig({}), apiPort: 0, previewPort: 0, storeRoot: root };
  const schema = 'http_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString, max: 1 });
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await stop?.();
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await admin.end();
    }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  const start = async () => {
    const pool = await isolatedPool(connectionString, schema);
    stop = () => pool.end();
    await migrate(pool);
    const server = await startStudio(pool, config, compile, generate, engine, media);
    stop = async () => {
      await server.close();
      await pool.end();
    };
    return { ...server, stop };
  };
  let server = await start();
  const request = (path: string, token?: string, body?: object) =>
    fetch(server.url + '/api' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
      body: body && JSON.stringify(body),
    });
  const make = async () => {
    const res = await request('/projects', undefined, { name: '咖啡摊' });
    assert.equal(res.status, 201);
    return (await res.json()) as { projectId: string; token: string };
  };
  const owner = await make();
  const base = '/projects/' + owner.projectId;
  return {
    root,
    request,
    make,
    owner,
    base,
    get url() {
      return server.url;
    },
    stream: (options: { after?: number; lastId?: number; token?: string } = {}) => {
      const query = options.after === undefined ? '' : '?after=' + options.after;
      return fetch(server.url + '/api' + base + '/events' + query, {
        headers: {
          authorization: 'Bearer ' + (options.token ?? owner.token),
          accept: 'text/event-stream',
          ...(options.lastId !== undefined && { 'last-event-id': String(options.lastId) }),
        },
        signal: AbortSignal.timeout(5000),
      });
    },
    get: async () => (await request(base, owner.token)).json(),
    restart: async () => {
      await server.stop();
      stop = undefined;
      server = await start();
    },
  };
}

export async function readStream(response: Response, token: string) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type')!, /^text\/event-stream/);
  const wire = await response.text(); // Fails on timeout if the server never closes at the terminal event.
  assert(!wire.includes(token));
  const events: RunEvent[] = [];
  for (const frame of wire.split('\n\n')) {
    if (!frame || frame.startsWith(':')) continue;
    const match = /^id: (\d+)\ndata: (.+)$/.exec(frame);
    assert.ok(match);
    const event = JSON.parse(match[2]) as RunEvent;
    assert.equal(event.seq, Number(match[1]));
    events.push(event);
  }
  return events;
}
