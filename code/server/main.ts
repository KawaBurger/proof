import { assertWebIsolation } from './runner/client.js';
import { adapters } from './images/service.js';
import { acceptance } from './acceptance/review.js';
import { createGenerator } from './agent/generate.js';
import { deepSeek } from './agent/provider.js';
import { loadConfig, openDatabase } from './config.js';
import { migrate } from './db/index.js';
import { startStudio } from './http.js';

async function start() {
  const config = loadConfig();
  await assertWebIsolation();
  const pool = openDatabase();
  try {
    await migrate(pool);
    const provider = config.modelConfigured ? deepSeek(process.env.DEEPSEEK_API_KEY!) : undefined;
    const studio = await startStudio(
      pool,
      config,
      undefined,
      provider && createGenerator(provider),
      acceptance(provider, provider && deepSeek(process.env.DEEPSEEK_API_KEY!, 'visual')),
      adapters(provider, process.env.DASHSCOPE_API_KEY?.trim(), process.env.PIXABAY_API_KEY?.trim()),
    );
    console.log('Proof 工作台 ' + studio.url);
    console.log(provider ? '已启用 Pi 与 DeepSeek Flash。' : '未配置模型密钥，可正常构建固定示例。');
    let closing = false;
    const close = async () => {
      if (closing) return;
      closing = true;
      await studio.close();
      await pool.end();
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  } catch (error) {
    await pool.end();
    throw error;
  }
}

start().catch((error) => {
  const busy = error?.code === 'EADDRINUSE';
  console.error(
    busy
      ? '工作台或预览端口被占用，请调整 .env 的端口。'
      : '启动失败。请检查端口与数据库配置，并确认 npm run setup 已完成。',
  );
  process.exitCode = 1;
});
