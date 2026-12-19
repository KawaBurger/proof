import { isIP } from 'node:net';
import { exchange, session, trafficGuard, matchProject, type Guest } from './access.js';
import { showcase } from './showcase.js';
import { budgetStatus } from './budget.js';
import { imageStore, owns, resumeDesign } from './images/store.js';
import { qwenImageMicro } from './images/providers.js';
import { containsProviderKey } from './credentials.js';
import type { MediaApi } from './images/service.js';
import { inspectFrames } from './inspect.js';
import { restoreVersion, publishVersion, unpublishVersion, resolvePublication } from './versions.js';
import type { Acceptance } from './acceptance/review.js';
import { evidenceStore } from './acceptance/evidence.js';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { Generator } from './agent/generate.js';
import { snapshots } from './snapshots.js';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Pool } from 'pg';
import { z } from 'zod';
import { artifacts, previewTickets } from './artifacts.js';
import type { Config } from './config.js';
import {
  answerRun,
  authorize,
  cancelRun,
  createProject,
  DbError,
  listEvents,
  readProject,
  recoverStaleRuns,
  startRun,
  transaction,
} from './db/index.js';
import { isBuilderReady, type buildApp } from './executor/index.js';
import { coffeeFiles, createJobs } from './jobs.js';

// Refuse accidental pastes of provider credentials before creating a message.
const userText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !containsProviderKey(value) && !value.includes('\0'));

async function streamEvents(
  res: ServerResponse,
  read: (after: number) => ReturnType<typeof listEvents>,
  after: number,
  caughtUp: (cursor: number) => Promise<boolean>,
) {
  // Authenticate and validate the cursor before committing HTTP headers.
  let events = await read(after);
  if (res.destroyed) return;
  const disconnected = new AbortController();
  const { signal } = disconnected;
  res.once('close', () => disconnected.abort());
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'X-Accel-Buffering': 'no',
    'Cache-Control': 'no-cache, no-transform',
  });
  res.write(': connected\n\n');
  let ping = Date.now();
  const terminal = new Set([
    'run.waiting',
    'run.succeeded',
    'run.failed',
    'run.interrupted',
    'run.cancelled',
  ]);
  try {
    while (!signal.aborted) {
      for (const event of events) {
        if (signal.aborted) return;
        after = event.seq;
        if (!res.write('id: ' + event.seq + '\ndata: ' + JSON.stringify(event) + '\n\n'))
          await once(res, 'drain', { signal });
      }
      const last = events.at(-1);
      if (events.length < 200 && last && terminal.has(last.type)) break;
      if (!events.length && (await caughtUp(after))) break;
      if (Date.now() - ping >= 12_000) {
        res.write(': keep-alive\n\n');
        ping = Date.now();
      }
      if (events.length < 200) await delay(400, undefined, { signal });
      events = await read(after);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    res.end();
  }
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function parseBody<T>(req: IncomingMessage, schema: z.ZodType<T>) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new DbError(400, '需要 JSON 请求。');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 48 * 1024) throw new DbError(400, '请求过大。');
    chunks.push(chunk);
  }
  try {
    return schema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    throw new DbError(400, '请求内容无效。');
  }
}

const notFound = (res: ServerResponse) => json(res, 404, { error: '内容不存在或访问凭证已失效。' });

function listener(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    // The development servers accept loopback hosts only, including on rebinds.
    if (req.headers.host !== '127.0.0.1:' + req.socket.localPort || !req.url?.startsWith('/')) {
      return notFound(res);
    }
    handler(req, res).catch((error) => {
      if (res.headersSent) return res.destroy();
      if (error instanceof DbError) return json(res, error.statusCode, { error: error.message });
      json(res, 500, { error: '服务暂时不可用，请稍后重试。' });
    });
  });
}

const origin = (server: Server) => {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Server is not listening');
  return 'http://127.0.0.1:' + address.port;
};

function listen(server: Server, port: number) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function serveWeb(res: ServerResponse, root: string, path: string) {
  const mime: Record<string, string> = {
    html: 'text/html',
    js: 'text/javascript',
    css: 'text/css',
    svg: 'image/svg+xml',
  };
  const file = path === '/' ? 'index.html' : path.slice(1);
  if (!/^(index\.html|press\.svg|assets\/[a-zA-Z0-9_.-]+\.(js|css|svg))$/.test(file)) return notFound(res);
  const body = await readFile(join(root, file)).catch(() => null);
  if (!body) return notFound(res);
  res.writeHead(200, { 'Content-Type': mime[file.split('.').at(-1)!] + '; charset=utf-8' });
  res.end(body);
}

// Only this release-owned file is public. Project recordings still use the
// authenticated evidence route and the existing coffee sample stays separate.
const tourPath = '/demo/proof-tour.mp4';
async function serveTour(req: IncomingMessage, res: ServerResponse, root: string) {
  const file = await open(join(root, tourPath), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!file) return notFound(res);
  try {
    const stat = await file.stat();
    const { size } = stat;
    if (!stat.isFile() || !size) return notFound(res);
    const modified = stat.mtime.toUTCString();
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    let start = 0;
    let end = size - 1;
    // A stale If-Range must restart the download rather than splice two releases.
    const range =
      req.method === 'GET' &&
      (!req.headers['if-range'] || req.headers['if-range'] === modified) &&
      req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
      if (match?.[1]) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      } else if (match?.[2]) {
        start = Math.max(0, size - Number(match[2]));
      } else {
        start = size;
      }
      if (start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Content-Length': 0 });
        return void res.end();
      }
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    res.writeHead(range ? 206 : 200, {
      'Content-Type': 'video/mp4',
      'Content-Length': end - start + 1,
      'Last-Modified': modified,
      'Cache-Control': 'public, max-age=300, no-transform',
    });
    if (req.method === 'HEAD') return void res.end();
    await pipeline(file.createReadStream({ start, end, autoClose: false }), res);
  } finally {
    await file.close();
  }
}

export async function startStudio(
  pool: Pool,
  config: Config,
  compile?: typeof buildApp,
  generate?: Generator,
  engine?: Acceptance,
  media?: MediaApi,
) {
  await recoverStaleRuns(pool);
  const store = artifacts(config.storeRoot);
  const tickets = previewTickets();
  const frames = inspectFrames();
  const pictures = imageStore(join(config.storeRoot, 'images'));
  const sources = snapshots(join(config.storeRoot, 'sources'));
  const evidence = evidenceStore(join(config.storeRoot, 'evidence'));
  const jobs = createJobs(
    pool,
    store,
    sources,
    compile,
    generate,
    engine && { engine, evidence },
    media && { api: media, store: pictures, qwenRegion: config.qwenRegion },
    config.mode !== 'local',
  );

  const gated = config.mode !== 'local';
  const edge = config.origins;
  const home = () => edge?.studio ?? origin(api);
  const frameSite = () => edge?.preview ?? origin(preview);
  const released = () => edge?.apps ?? origin(preview);
  const limit = trafficGuard();
  const source = (req: IncomingMessage, site: string) => {
    const ip = req.headers['x-proof-client'];
    if (edge) {
      // Only the loopback reverse proxy can reach the service. It overwrites
      // both headers and routes each external host to its allowed paths.
      if (req.headers['x-proof-site'] !== site || typeof ip !== 'string' || !isIP(ip))
        throw new DbError(403, '入口无效。');
      return ip;
    }
    if (
      [
        'x-proof-client',
        'x-proof-site',
        'x-forwarded-host',
        'x-forwarded-for',
        'forwarded',
        'x-forwarded-proto',
      ].some((k) => req.headers[k] !== undefined)
    )
      throw new DbError(403, '本地服务不接受代理请求。');
    return req.socket.remoteAddress || 'loopback';
  };
  const preview = listener(async (req, res) => {
    const link = /^\/(p|i|app)\/([a-zA-Z0-9_-]{32})$/.exec(req.url!);
    const sample = gated && req.url === '/showcase';
    if ((!link && !sample) || req.method !== 'GET') return notFound(res);
    const [, mode, token] = link ?? ['', 'sample', ''];
    const ip = source(req, mode === 'app' ? released() : frameSite());
    if (gated) limit(ip, 'media');
    const frame = mode === 'i' ? frames.preview(token, home()) : undefined;
    const digest = sample
      ? (await showcase(pool))?.digest
      : mode === 'app'
        ? await resolvePublication(pool, token)
        : mode === 'p'
          ? tickets.resolve(token)
          : frame?.digest;
    if (!digest) return notFound(res);
    const html = await store.read(digest).catch(() => null);
    if (!html) return notFound(res);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': [
        'sandbox allow-scripts',
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        'img-src data: blob:',
        'font-src data:',
        "connect-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        mode === 'app' ? "frame-ancestors 'none'" : 'frame-ancestors ' + home(),
      ].join('; '),
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    });
    res.end(frame ? frame.wrap(html) : html);
  });

  let cached: { until: number; value: ReturnType<typeof checkServices> } | undefined;
  async function checkServices() {
    const [database, builder, verifier] = await Promise.all([
      pool.query('SELECT 1').then(
        () => true,
        () => false,
      ),
      isBuilderReady().catch(() => false),
      engine?.ready().catch(() => false),
    ]);
    return { database, builder, verifier, ready: database && builder && (!edge || !!verifier) };
  }
  const api = listener(async (req, res) => {
    const ip = source(req, home());
    const url = new URL(req.url!, home());
    const get = req.method === 'GET';
    const post = req.method === 'POST';
    if (
      url.origin !== home() ||
      (req.headers.origin && req.headers.origin !== home()) ||
      (gated && post && req.headers.origin !== home())
    ) {
      return json(res, 403, { error: '请求来源无效。' });
    }
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; frame-src " +
        frameSite(),
    );
    const path = url.pathname;
    if (gated) limit(ip, post ? (path === '/api/invite' ? 'redeem' : 'write') : 'read');
    if (path === tourPath && (get || req.method === 'HEAD')) return serveTour(req, res, config.webRoot);
    if (!path.startsWith('/api/')) return get ? serveWeb(res, config.webRoot, path) : notFound(res);
    if (gated && post && path === '/api/invite') {
      const { code } = await parseBody(req, z.strictObject({ code: z.string().regex(/^[\w-]{43}$/) }));
      const cookie = await exchange(pool, req, !!edge, code);
      if (cookie) res.setHeader('Set-Cookie', cookie);
      return json(res, 200, { ok: true });
    }
    if (gated && get && path === '/api/demo/video') {
      const demo = await showcase(pool);
      if (!demo) return notFound(res);
      const video = await evidence.read(demo.video).catch(() => null);
      if (video?.type !== 'video/webm') return notFound(res);
      res.writeHead(200, {
        'Content-Type': video.type,
        'Content-Length': video.bytes.length,
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      return void res.end(video.bytes);
    }
    if (get && path === '/api/health') {
      if (!cached || cached.until <= Date.now())
        cached = { until: Date.now() + 5000, value: checkServices() };
      const info = await cached.value;
      const controls = gated && info.database ? await budgetStatus(pool) : undefined;
      const access = gated && info.database ? await session(pool, req, !!edge) : undefined;
      const demo = gated && info.database ? await showcase(pool) : undefined;
      const unlocked = !!access && !!controls?.tasks;
      const ai = !!generate && (!gated || !!controls?.paid);
      const images = !!media?.draw && (!gated || (!!controls?.images && ai));
      return json(res, info.ready ? 200 : 503, {
        ...info,
        ...(gated
          ? {
              access: !access ? 'guest' : unlocked ? 'invited' : 'paused',
              demoUrl: demo ? frameSite() + '/showcase' : null,
              online: !!edge,
            }
          : {}),
        ...(media && { images, pixabay: !!media.search }),
        ...(images && { qwenImageMicro: qwenImageMicro(config.qwenRegion) }),
        modelConfigured: ai,
        mode: ai ? 'agent' : 'fixture',
      });
    }
    let guest: Guest | undefined;
    // Reading existing evidence and cancelling/unpublishing remain possible
    // with the project's capability, even when new work is suspended.
    const protectedWrite =
      gated &&
      post &&
      !/^\/api\/projects\/[a-f0-9-]+\/(?:unpublish|runs\/[a-f0-9-]+\/cancel|builds\/[a-f0-9-]+\/preview)$/.test(
        path,
      );
    if (protectedWrite) {
      guest = await session(pool, req, !!edge);
      if (!guest) throw new DbError(403, '请从有效的专属体验链接进入。已有作品仍可查看。');
    }
    const controls = protectedWrite ? await budgetStatus(pool) : undefined;
    if (controls && !controls.tasks && (path === '/api/projects' || path.endsWith('/runs')))
      throw new DbError(503, '新任务已暂停，已有作品可继续查看。');
    if (post && path === '/api/projects') {
      const { name } = await parseBody(req, z.strictObject({ name: userText(100) }));
      return json(res, 201, await createProject(pool, name, guest));
    }

    const match = /^\/api\/projects\/([a-f0-9-]+)(\/.*)?$/.exec(path);
    if (!match) return notFound(res);
    const [, projectId, action = ''] = match;
    const token = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token) return notFound(res);
    if (guest) {
      if (!z.uuid().safeParse(projectId).success) return notFound(res);
      await matchProject(pool, projectId, guest);
    }
    const published = (key: string | null) => (key ? released() + '/app/' + key : null);
    if (get && !action) {
      const state = await readProject(pool, projectId, token);
      return json(res, 200, { ...state, publicationUrl: published(state.publicationKey) });
    }
    const version = /^\/versions\/([a-f0-9-]+)\/(publish|restore)$/.exec(action);
    if (post && version) {
      if (version[2] === 'restore') {
        const { expectedHeadId } = await parseBody(req, z.strictObject({ expectedHeadId: z.uuid() }));
        return json(res, 200, await restoreVersion(pool, projectId, token, version[1], expectedHeadId));
      }
      await parseBody(req, z.strictObject({}));
      const pointer = await publishVersion(pool, projectId, token, version[1]);
      return json(res, 200, { ...pointer, url: published(pointer.publicationKey) });
    }
    if (post && action === '/unpublish') {
      await parseBody(req, z.strictObject({}));
      return json(res, 200, { ...(await unpublishVersion(pool, projectId, token)), url: null });
    }
    const image = /^\/images\/([a-f0-9]{64})$/.exec(action);
    if (get && image) {
      // Opening a gallery must not reload all messages and reports for each thumbnail.
      await transaction(pool, (client) => authorize(client, projectId, token), true);
      if (!(await owns(pool, projectId, image[1]))) return notFound(res);
      const bytes = await pictures.read(image[1]).catch(() => null);
      if (!bytes) return notFound(res);
      res.writeHead(200, {
        'Content-Type': 'image/webp',
        'Content-Length': bytes.length,
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      return void res.end(bytes);
    }
    const choice = /^\/runs\/([a-f0-9-]{36})\/design$/.exec(action);
    if (post && choice) {
      if (!z.uuid().safeParse(choice[1]).success) return notFound(res);
      const body = await parseBody(
        req,
        z.strictObject({
          batch: z.uuid(),
          action: z.enum(['select', 'skip', 'auto', 'regenerate', 'retry']),
          optionId: z.uuid().optional(),
          feedback: userText(1000).optional(),
        }),
      );
      if (!generate) return json(res, 503, { error: '请先配置制作模型。' });
      if (controls && (!controls.paid || (!controls.images && ['retry', 'regenerate'].includes(body.action))))
        throw new DbError(503, '相关模型调用已暂停，请稍后再试。');
      const run = await resumeDesign(pool, projectId, token, choice[1], body);
      jobs.launch(run.id, 'generate');
      return json(res, 202, run);
    }
    if (get && action === '/events') {
      const cursor = url.searchParams.get('after') ?? req.headers['last-event-id'] ?? '0';
      if (typeof cursor !== 'string' || !/^\d+$/.test(cursor)) throw new DbError(400, '事件序号无效。');
      const read = (after: number) => listEvents(pool, projectId, token, after);
      if (req.headers.accept?.includes('text/event-stream')) {
        return streamEvents(res, read, Number(cursor), async (after) => {
          const { rows } = await pool.query(
            "SELECT last_seq <= $2 AND NOT EXISTS (SELECT 1 FROM runs WHERE project_id=$1 AND status='running') AS idle FROM projects WHERE id=$1",
            [projectId, after],
          );
          return rows[0]?.idle;
        });
      }
      return json(res, 200, await read(Number(cursor)));
    }
    if (post && action === '/runs') {
      const input = await parseBody(
        req,
        z.union([
          z.strictObject({ template: z.enum(['coffee', 'coffee-repair']) }),
          z.strictObject({ action: z.enum(['recheck', 'repair']), baseBuildId: z.uuid() }),
          z.strictObject({
            prompt: userText(8000),
            baseBuildId: z.uuid().nullable(),
            fromVersionId: z.uuid().optional(),
            design: z.boolean().optional(),
            assets: z.boolean().optional(),
            search: z.boolean().optional(),
            selection: z
              .strictObject({
                ticket: z.string().regex(/^[a-zA-Z0-9_-]{32}$/),
                token: z.string().regex(/^[a-zA-Z0-9_-]{32}$/),
                scope: z.enum(['one', 'all']),
                replaceImage: z.boolean().optional(),
              })
              .optional(),
          }),
        ]),
      );
      const sample = 'template' in input;
      if (controls && !controls.paid && (!sample || input.template !== 'coffee'))
        throw new DbError(503, '付费调用已暂停。');
      if ((!sample || input.template === 'coffee-repair') && !generate)
        return json(res, 503, { error: '尚未配置 DeepSeek 密钥，请先试用固定示例。' });
      if ('action' in input) {
        if (!engine) throw new DbError(503, '验收服务尚未启用。');
        const run = await startRun(pool, {
          guest,
          projectId,
          token,
          prompt: input.action === 'recheck' ? '重新验收' : '立即修复',
          baseBuildId: input.baseBuildId,
          metadata: { action: input.action },
        });
        jobs.launch(run.id, 'generate');
        return json(res, 202, run);
      }
      if (!sample) {
        if (/跳过(?:设计)?选稿|不用选稿|无需选稿|不要(?:出|生成)设计稿|直接(?:开始)?制作/.test(input.prompt))
          input.design = false;
        if (input.design && input.baseBuildId) throw new DbError(400, '设计选稿只用于新项目。');
        if (
          (input.design || input.assets || input.selection?.replaceImage) &&
          (!media?.draw || controls?.images === false)
        )
          return json(res, 503, { error: '请先配置千问生图或关闭图片选项。' });
        if (input.search && !media?.search) return json(res, 503, { error: '请先配置 Pixabay 或关闭搜图。' });
      }
      const run = await startRun(pool, {
        guest,
        projectId,
        token,
        ...(sample
          ? {
              prompt:
                input.template === 'coffee-repair'
                  ? '修复演练：移除冰美式后，优惠应随之取消'
                  : '构建「周末咖啡摊」固定示例',
            }
          : {
              prompt: input.prompt,
              baseBuildId: input.baseBuildId,
              fromVersionId: input.fromVersionId,
              metadata: {
                wantDesign: input.design,
                assets: input.assets,
                search: input.search,
                ...(input.selection ? frames.resolve(projectId, input.baseBuildId, input.selection) : {}),
              },
            }),
      });
      jobs.launch(run.id, sample ? input.template : 'generate');
      return json(res, 202, run);
    }
    const answer = /^\/runs\/([a-f0-9-]+)\/answer$/.exec(action);
    if (post && answer) {
      if (controls && !controls.paid) throw new DbError(503, '付费调用已暂停。');
      const reply = await parseBody(req, z.strictObject({ answer: userText(8000) }));
      const run = await answerRun(pool, projectId, token, answer[1], reply.answer);
      jobs.launch(run.id, 'generate');
      return json(res, 202, run);
    }
    const asset = /^\/evidence\/([a-f0-9]{64})$/.exec(action);
    if (get && asset) {
      const project = await readProject(pool, projectId, token);
      const digest = asset[1];
      if (
        !project.runs.some((r) =>
          r.attempts.some(
            (a) =>
              a.video === digest ||
              a.steps.some(
                (s) =>
                  s.screenshot === digest || s.judgment?.before === digest || s.judgment?.after === digest,
              ) ||
              a.visual?.frames.some((frame) => frame.screenshot === digest),
          ),
        )
      )
        return notFound(res);
      const media = await evidence.read(digest).catch(() => null);
      if (!media) return notFound(res);
      res.writeHead(200, {
        'Content-Type': media.type,
        'Content-Length': media.bytes.length,
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      return void res.end(media.bytes);
    }
    const cancel = /^\/runs\/([a-f0-9-]+)\/cancel$/.exec(action);
    if (post && cancel) {
      const run = await cancelRun(pool, projectId, token, cancel[1]);
      jobs.abort(run.id);
      return json(res, 200, run);
    }
    const ticket = /^\/builds\/([a-f0-9-]+)\/preview$/.exec(action);
    if (post && ticket) {
      const request =
        req.headers['content-length'] === '0' ||
        (!req.headers['content-length'] && !req.headers['transfer-encoding'])
          ? {}
          : await parseBody(req, z.strictObject({ inspect: z.boolean().optional() }));
      const project = await readProject(pool, projectId, token);
      const build = project.builds.find((b) => b.id === ticket[1]);
      if (!build) return notFound(res);
      await store.read(build.digest);
      if ('inspect' in request && request.inspect) {
        const { rows } = await pool.query(
          'SELECT s.digest FROM snapshots s JOIN builds b ON b.project_id=s.project_id AND b.snapshot_id=s.id WHERE b.id=$1 AND b.project_id=$2',
          [build.id, projectId],
        );
        const files = rows[0] ? await sources.read(rows[0].digest) : await coffeeFiles();
        const access = frames.issue(projectId, build.id, build.digest, files);
        return json(res, 200, { url: frameSite() + '/i/' + access.ticket, ...access });
      }
      return json(res, 200, { url: frameSite() + '/p/' + tickets.issue(build.digest) });
    }
    return notFound(res);
  });

  async function close() {
    await Promise.all(
      [api, preview]
        .filter((s) => s.listening)
        .map(
          (s) =>
            new Promise<void>((resolve) => {
              s.close(() => resolve());
              s.closeAllConnections();
            }),
        ),
    );
    await jobs.close();
  }
  try {
    await listen(preview, config.previewPort);
    await listen(api, config.apiPort);
    return { url: origin(api), previewUrl: origin(preview), close };
  } catch (error) {
    await close();
    throw error;
  }
}
