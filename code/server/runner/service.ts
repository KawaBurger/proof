import { once } from 'node:events';
import { chmod } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { z } from 'zod';
import { BuildError, buildInDocker, dockerBuilderReady } from '../executor/index.js';
import {
  actionSchema,
  dockerVerifierReady,
  openInDocker,
  VerifierError,
  type Session,
} from '../verifier/index.js';
import { channel, privateDirectory } from './transport.js';

// Never pass a peer-provided options object to child_process or Docker.
const first = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('ready'), target: z.enum(['builder', 'verifier']) }),
  z.strictObject({
    op: z.literal('build'),
    files: z.custom<Record<string, string>>((v) => v !== null && typeof v === 'object' && !Array.isArray(v)),
    timeoutMs: z.number().int().min(1).max(60_000),
  }),
  z.strictObject({
    op: z.literal('start'),
    html: z
      .string()
      .min(1)
      .max(2 * 1024 * 1024),
  }),
]);
const step = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('observe') }),
  z.strictObject({ op: z.literal('checkpoint') }),
  z.strictObject({ op: z.literal('visual') }),
  z.strictObject({ op: z.literal('act'), action: actionSchema }),
  z.strictObject({ op: z.literal('finish') }),
  z.strictObject({ op: z.literal('close') }),
]);

const docker = {
  ready: (target: 'builder' | 'verifier') =>
    target === 'builder' ? dockerBuilderReady() : dockerVerifierReady(true),
  build: buildInDocker,
  open: (html: string, signal: AbortSignal) => openInDocker(html, signal, true),
};

export async function startRunner(path: string, backend = docker) {
  const parent = await privateDirectory(path);
  if (parent.uid !== process.getuid?.() || parent.gid !== process.getgid?.())
    throw new Error('执行服务目录必须由执行账户和通信组持有。');

  const jobs = new Map<Socket, Promise<void>>();
  let busy = false;
  async function serve(socket: Socket) {
    const link = channel(socket);
    const controller = new AbortController();
    const expiry = setTimeout(link.close, 300_000);
    socket.once('close', () => {
      clearTimeout(expiry);
      controller.abort();
    });
    let claimed = false;
    let session: Session | undefined;
    try {
      const request = first.parse(await link.read(4 * 1024 * 1024 + 4096, 5000));
      if (request.op === 'ready') {
        link.write({ ready: await backend.ready(request.target) });
        return;
      }
      if (busy) return link.write({ error: 'busy' });
      busy = claimed = true;
      const { signal } = controller;
      if (request.op === 'build') {
        const { html } = await backend.build({ files: request.files, timeoutMs: request.timeoutMs, signal });
        link.write({ html });
        return;
      }
      session = await backend.open(request.html, signal);
      link.write({ ready: true });
      for (let count = 0; count < 100; count++) {
        const message = step.parse(await link.read(4096, 300_000));
        if (message.op === 'observe') {
          link.write(await session.observe());
        } else if (message.op === 'act' || message.op === 'visual' || message.op === 'checkpoint') {
          try {
            if (message.op === 'checkpoint') {
              if (!session.checkpoint) throw new VerifierError('target');
              const { screenshot, observation, sensitive } = await session.checkpoint();
              link.write({ observation, sensitive, screenshot: screenshot.toString('base64') });
            } else if (message.op === 'visual') {
              if (!session.visual) throw new VerifierError('target');
              const captures = await session.visual();
              link.write(
                captures.map(({ view, screenshot, sensitive, issues }) => ({
                  view,
                  screenshot: screenshot.toString('base64'),
                  sensitive,
                  issues: issues.map(({ kind, box }) => ({ kind, box })),
                })),
              );
            } else {
              const { screenshot, atMs, observation, sensitive } = await session.act(message.action);
              link.write({ atMs, observation, sensitive, screenshot: screenshot.toString('base64') });
            }
          } catch (error) {
            if (!(error instanceof VerifierError) || error.code !== 'target') throw error;
            link.write({ error: 'target' });
          }
        } else if (message.op === 'close') {
          await session.close();
          session = undefined;
          return link.write({ closed: true });
        } else {
          const { video, durationMs } = await session.finish();
          return link.write({ durationMs, video: video.toString('base64') });
        }
      }
      link.write({ error: 'limit' });
    } catch (error) {
      if (error instanceof BuildError) link.write({ error: error.code, message: error.message });
      else if (error instanceof VerifierError) link.write({ error: error.code });
      else link.write({ error: 'invalid' });
    } finally {
      try {
        await session?.close();
      } finally {
        if (claimed) busy = false;
        socket.end();
        socket.setTimeout(15_000, link.close);
      }
    }
  }

  const server = createServer((socket) => {
    jobs.set(
      socket,
      serve(socket)
        .catch(() => {
          socket.destroy();
        })
        .finally(() => jobs.delete(socket)),
    );
  });
  server.maxConnections = 8;
  // Refuse to unlink an existing path, including a live or stale socket.
  server.listen(path);
  await once(server, 'listening');
  try {
    await chmod(path, 0o660);
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    async close() {
      const stopped = once(server, 'close');
      server.close();
      for (const socket of jobs.keys()) socket.destroy();
      await Promise.all([stopped, ...jobs.values()]);
    },
  };
}
