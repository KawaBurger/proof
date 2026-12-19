import { openDatabase } from './config.js';
import { migrate } from './db/index.js';

async function main() {
  const pool = openDatabase();
  try {
    await migrate(pool);
    console.log('PostgreSQL 迁移已完成。');
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  console.error('迁移失败，请检查 .env 中的数据库配置和 npm run db:up 的运行状态。');
  process.exitCode = 1;
});
