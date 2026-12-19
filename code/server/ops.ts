import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { loadConfig, openDatabase } from './config.js';
import { issueInvite, revokeInvite } from './access.js';
import { budgetStatus } from './budget.js';
import { prepareShowcase } from './showcase.js';
import { recoverStaleRuns } from './db/index.js';

async function main() {
  const [action, first, second, third] = process.argv.slice(2);
  const cfg = loadConfig();
  if (cfg.mode === 'local') throw new Error('local');
  const pool = openDatabase();
  try {
    if (action === 'invite') {
      const dir = resolve(dirname(cfg.storeRoot), 'invites');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const grant = await issueInvite(pool, Number(first ?? 72), Number(second ?? 5), Number(third ?? 30));
      const path = join(dir, grant.id + '.txt');
      const home = cfg.origins?.studio ?? 'http://127.0.0.1:' + cfg.apiPort;
      try {
        await writeFile(path, home + '/#invite/' + grant.code + '\n', { mode: 0o600, flag: 'wx' });
      } catch (err) {
        await revokeInvite(pool, grant.id);
        throw err;
      }
      console.log('邀请已生成，链接仅保存在 ' + path + '，有效至 ' + grant.expires_at.toISOString());
    } else if (action === 'revoke') {
      if (!(await revokeInvite(pool, first))) throw new Error();
      await recoverStaleRuns(pool);
      console.log('邀请已撤销。');
    } else if (action === 'status') {
      console.log(await budgetStatus(pool));
      const result = await pool.query(
        `SELECT i.id,i.expires_at,i.revoked_at,i.max_tasks,(SELECT count(*) FROM runs r WHERE r.invite_id=i.id) AS used FROM proof_invites i ORDER BY i.created_at DESC LIMIT 20`,
      );
      console.table(result.rows);
    } else if (
      action === 'switch' &&
      ['paid', 'images', 'tasks'].includes(first) &&
      ['on', 'off'].includes(second)
    ) {
      const { rowCount } = await pool.query('UPDATE proof_controls SET ' + first + '=$1 WHERE singleton', [
        second === 'on',
      ]);
      if (!rowCount) throw new Error();
      console.log(first + ' ' + second);
    } else if (action === 'limits') {
      const limits = [first, second, third].map(Number);
      if (!limits.every((n) => Number.isInteger(n) && n >= 0 && n <= 1_000_000)) throw new Error();
      const { rowCount } = await pool.query(
        'UPDATE proof_controls SET run_limit_fen=$1,day_limit_fen=$2,total_limit_fen=$3 WHERE singleton',
        limits,
      );
      if (!rowCount) throw new Error();
      console.log('预算已更新（分）', limits);
    } else if (action === 'demo') {
      await prepareShowcase(pool, cfg.storeRoot);
      console.log('固定样例已通过，公开预览与录像已更新。');
    } else throw new Error('invalid operation');
  } finally {
    await pool.end();
  }
}
main().catch(() => {
  console.error('管理命令未完成，请检查参数、邀请模式、迁移和服务状态。');
  process.exitCode = 1;
});
