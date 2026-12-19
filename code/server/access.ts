import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { IncomingMessage } from 'node:http';
import { DbError, transaction } from './db/index.js';

const digest = (text: string) => createHash('sha256').update(text).digest();
const secret = () => randomBytes(32).toString('base64url');
const valid = /^[\w-]{43}$/;
const denied = () => new DbError(403, '请从有效的专属体验链接进入。已有作品仍可查看。');

export async function issueInvite(pool: Pool, hours: number, devices: number, maxTasks: number) {
  if (
    ![hours, devices, maxTasks].every(Number.isInteger) ||
    hours < 1 ||
    hours > 720 ||
    devices < 1 ||
    devices > 50 ||
    maxTasks < 1 ||
    maxTasks > 300
  )
    throw new Error('Invalid invitation settings');
  const code = secret();
  const { rows } = await pool.query(
    `INSERT INTO proof_invites(token_hash,expires_at,devices,max_tasks) VALUES ($1,clock_timestamp()+$2 * interval '1 hour',$3,$4) RETURNING id,expires_at`,
    [digest(code), hours, devices, maxTasks],
  );
  return { ...rows[0], code };
}
export async function revokeInvite(pool: Pool, id: string) {
  const { rowCount } = await pool.query(
    'UPDATE proof_invites SET revoked_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL',
    [id],
  );
  return rowCount === 1;
}
function cookieName(secure: boolean) {
  return secure ? '__Host-proof' : 'proof_local_invite';
}
function cookieHash(req: IncomingMessage, secure: boolean) {
  const key = cookieName(secure) + '=';
  const entries = (req.headers.cookie || '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.startsWith(key));
  if (entries.length !== 1) return;
  const token = entries[0].slice(key.length);
  if (valid.test(token)) return digest(token);
}

export type Guest = { inviteId: string; sessionId: string };
export async function session(pool: Pool, req: IncomingMessage, secure: boolean): Promise<Guest | undefined> {
  const hash = cookieHash(req, secure);
  if (!hash) return;
  const { rows } = await pool.query<Guest>(
    `SELECT s.id AS "sessionId",i.id AS "inviteId" FROM proof_sessions s JOIN proof_invites i ON i.id=s.invite_id WHERE s.token_hash=$1 AND s.expires_at>clock_timestamp() AND i.expires_at>clock_timestamp() AND i.revoked_at IS NULL`,
    [hash],
  );
  return rows[0];
}

export async function exchange(pool: Pool, req: IncomingMessage, secure: boolean, code: string) {
  if (!valid.test(code)) throw denied();
  return transaction(pool, async (client) => {
    const {
      rows: [invite],
    } = await client.query(
      `SELECT id,devices FROM proof_invites WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`,
      [digest(code)],
    );
    if (!invite) throw denied();
    const previous = cookieHash(req, secure);
    const active = await client.query(
      `SELECT token_hash=$2 AS same FROM proof_sessions WHERE invite_id=$1 AND expires_at > clock_timestamp()`,
      [invite.id, previous ?? null],
    );
    if (active.rows.some((s) => s.same)) return; // reopening on this browser does not use another seat
    if (active.rows.length >= invite.devices)
      throw new DbError(403, '这份邀请的可用设备数已满，请联系邀请人。');
    const token = secret();
    await client.query(
      `INSERT INTO proof_sessions(token_hash,invite_id,expires_at)
      SELECT $1,id,least(expires_at,clock_timestamp()+interval '24 hours') FROM proof_invites WHERE id=$2`,
      [digest(token), invite.id],
    );
    return (
      cookieName(secure) +
      '=' +
      token +
      '; Max-Age=86400; Path=/; HttpOnly; SameSite=Strict' +
      (secure ? '; Secure' : '')
    );
  });
}

// Lock the grant in the same transaction that allocates a project or a task.
// Device changes and different project IDs cannot reset the counters.
export async function claim(client: PoolClient, g: Guest, projectId?: string) {
  const gate = await client.query('SELECT 1 FROM proof_controls WHERE singleton AND tasks FOR SHARE');
  if (!gate.rowCount) throw new DbError(503, '新任务已暂停。');
  const {
    rows: [i],
  } = await client.query(
    `SELECT i.id,i.max_tasks FROM proof_invites i JOIN proof_sessions s ON i.id=s.invite_id 
 WHERE i.id=$1 AND s.id=$2 AND s.expires_at>clock_timestamp() AND i.expires_at>clock_timestamp() AND i.revoked_at IS NULL
 FOR UPDATE OF i`,
    [g.inviteId, g.sessionId],
  );
  if (!i) throw denied();
  if (!projectId) {
    const {
      rows: [count],
    } = await client.query(
      `SELECT count(*) AS total FROM projects WHERE invite_id=$1 AND created_at>clock_timestamp()-interval '24 hours'`,
      [i.id],
    );
    if (Number(count.total) >= 20) throw new DbError(429, '今天创建的项目已达上限，请从已有项目继续。');
    return;
  }
  await matchProject(client, projectId, g);
  const {
    rows: [n],
  } = await client.query(
    `SELECT count(*) AS total,
  count(*) FILTER(WHERE created_at>clock_timestamp()-interval '1 hour') AS hourly,
  count(*) FILTER(WHERE created_at>clock_timestamp()-interval '24 hours') AS daily
  FROM runs WHERE invite_id=$1`,
    [i.id],
  );
  if (Number(n.total) >= i.max_tasks) throw new DbError(429, '本次邀请的制作次数已用完。');
  if (Number(n.daily) >= 15 || Number(n.hourly) >= 5)
    throw new DbError(429, '这份邀请最近使用较多，请稍后再试。每小时最多 5 次，每 24 小时最多 15 次。');
}

export async function matchProject(client: PoolClient | Pool, id: string, g: Guest) {
  const { rowCount } = await client.query(`SELECT 1 FROM projects WHERE id=$1 AND invite_id=$2`, [
    id,
    g.inviteId,
  ]);
  if (!rowCount) throw new DbError(404, '内容不存在或访问凭证已失效。');
}

// Bounded in-memory edge guard. The monetary and invitation limits live in PG.
export function trafficGuard() {
  const windows = new Map<string, { until: number; count: number }>();
  return (ip: string, kind: 'redeem' | 'write' | 'read' | 'media', now = Date.now()) => {
    const max = { redeem: 12, write: 60, read: 300, media: 240 }[kind];
    const bucket = ip + '-' + kind;
    let value = windows.get(bucket);
    if (!value || value.until <= now) {
      if (windows.size >= 8192) {
        for (const [key, v] of windows) if (v.until <= now) windows.delete(key);
        if (windows.size >= 8192) throw new DbError(429, '请求过于频繁，请稍后再试。');
      }
      value = { until: now + 60000, count: 0 };
      windows.set(bucket, value);
    }
    if (++value.count > max) throw new DbError(429, '请求过于频繁，请稍后再试。');
  };
}
