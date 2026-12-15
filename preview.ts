import { join } from 'node:path';
import { start } from './main.ts';

const env = process.env;
const site = new URL(env.PREVIEW_SITE ?? 'http://127.0.0.1:8036');
if (site.hostname !== '127.0.0.1') throw new Error('预览站点只能使用本机地址。');
const name = env.AIPM_REAL_MODEL_NAME;
const stop = await start({
  HOST: '127.0.0.1', PORT: env.PREVIEW_PORT ?? '8787',
  SITE_BASE: site.origin, ALLOWED_ORIGINS: site.origin, RETURN_ORIGINS: site.origin,
  SEARCH_INDEX_URL: new URL('/search/search_index.json', site).href,
  DATA_DIR: join(process.cwd(), 'meta', 'preview-data'),
  GITHUB_CLIENT_ID: env.AIPM_REAL_GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET: env.AIPM_REAL_GITHUB_CLIENT_SECRET,
  ANTHROPIC_API_KEY: env.AIPM_REAL_MODEL_API_KEY, ANTHROPIC_BASE_URL: env.AIPM_REAL_MODEL_BASE_URL,
  MODEL: name, SUMMARY_MODEL: name, HIGHLIGHT_MODEL: name,
  TYPESAFE_API_KEY: env.AIPM_REAL_JEV_API_KEY, TYPESAFE_BASE_URL: env.AIPM_REAL_JEV_BASE_URL,
  JEV_MODEL: env.AIPM_REAL_JEV_MODEL,
});
const shutdown = () => {
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
  void stop();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
