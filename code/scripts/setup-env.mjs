import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// Do not print credentials or replace a previously configured database.
const password = randomBytes(32).toString('hex');
const config = readFileSync('.env.example', 'utf8')
  .replace(/^POSTGRES_PASSWORD=$/m, 'POSTGRES_PASSWORD=' + password)
  .replace(/^DATABASE_URL=$/m, 'DATABASE_URL=postgres://proof:' + password + '@127.0.0.1:55438/proof');
try {
  writeFileSync('.env', config, { flag: 'wx', mode: 0o600 });
  console.log('已创建本地 .env，模型密钥可留空。');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('已保留现有 .env。');
}
