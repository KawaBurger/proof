import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  authorize,
  DbError,
  transaction,
  versionFields,
  withDate,
  type Version,
  type VersionRow,
} from './db/index.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const missing = () => new DbError(404, '找不到已通过验收的版本。');

async function accepted(client: PoolClient, projectId: string, versionId: string) {
  if (!uuid.test(versionId)) throw missing();
  const { rows } = await client.query<{ id: string; build_id: string; snapshot_id: string }>(
    'SELECT id, build_id, snapshot_id FROM accepted_versions WHERE project_id=$1 AND id=$2',
    [projectId, versionId],
  );
  if (!rows[0]) throw missing();
  return rows[0];
}

// Restoring is a copy of immutable references. The new version deliberately
// keeps the original review on its original run, even across repeated restores.
export async function restoreVersion(
  pool: Pool,
  projectId: string,
  token: string,
  versionId: string,
  expectedHeadId: string,
): Promise<Version> {
  return transaction(pool, async (client) => {
    const project = await authorize(client, projectId, token, 'edit');
    const source = await accepted(client, projectId, versionId);
    if (!expectedHeadId || project.currentVersionId !== expectedHeadId)
      throw new DbError(409, '当前版本已变化，请刷新后再恢复。');
    const active = await client.query(
      "SELECT 1 FROM runs WHERE project_id=$1 AND status IN ('running','waiting')",
      [projectId],
    );
    if (active.rowCount) throw new DbError(409, '请先完成或停止当前任务，再恢复版本。');
    const { rows } = await client.query<VersionRow>(
      `INSERT INTO versions(project_id, number, source_version_id, snapshot_id, build_id, restored)
       SELECT $1, COALESCE(max(number),0)+1, $2, $3, $4, true FROM versions WHERE project_id=$1
       RETURNING ${versionFields}`,
      [projectId, source.id, source.snapshot_id, source.build_id],
    );
    const version = rows[0];
    await client.query('UPDATE projects SET current_version_id=$2, working_build_id=$3 WHERE id=$1', [
      projectId,
      version.id,
      version.buildId,
    ]);
    return withDate(version);
  });
}

export async function publishVersion(pool: Pool, projectId: string, token: string, versionId: string) {
  return transaction(pool, async (client) => {
    const project = await authorize(client, projectId, token, 'publish');
    const source = await accepted(client, projectId, versionId);
    // Keep a URL stable across updates. Unpublishing revokes it permanently.
    const publicationKey = project.publicationKey ?? randomBytes(24).toString('base64url');
    await client.query('UPDATE projects SET published_version_id=$2, publication_key=$3 WHERE id=$1', [
      projectId,
      source.id,
      publicationKey,
    ]);
    return { publishedVersionId: source.id, publicationKey };
  });
}

export async function unpublishVersion(pool: Pool, projectId: string, token: string) {
  return transaction(pool, async (client) => {
    await authorize(client, projectId, token, 'publish');
    await client.query('UPDATE projects SET published_version_id=NULL, publication_key=NULL WHERE id=$1', [
      projectId,
    ]);
    return { publishedVersionId: null, publicationKey: null };
  });
}

// The public origin can resolve only a static artifact, never a project,
// capability for the studio, source snapshot, acceptance report or conversation.
export async function resolvePublication(pool: Pool, publicationKey: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{32}$/.test(publicationKey)) return null;
  const { rows } = await pool.query<{ digest: string }>(
    `SELECT v.digest FROM projects p JOIN accepted_versions v
     ON v.project_id=p.id AND v.id=p.published_version_id WHERE p.publication_key=$1`,
    [publicationKey],
  );
  return rows[0]?.digest ?? null;
}
