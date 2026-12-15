import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { loadConfig as loadAgent } from './agent-server/src/config.ts';
import { WikiIndex } from './agent-server/src/search.ts';
import { createApp as createAgent } from './agent-server/src/server.ts';
import { loadConfig as loadAnnotations } from './annotation-server/src/config.ts';
import { createApp as createAnnotations } from './annotation-server/src/server.ts';
import { AuthService } from './annotation-server/src/auth.ts';
import { AnnotationStore } from './annotation-server/src/store.ts';
import { PageTextIndex } from './annotation-server/src/index-store.ts';
import { HighlightService } from './annotation-server/src/highlight/index.ts';
import { JevJudge } from './annotation-server/src/highlight/jev-provider.ts';
import { LlmJudge } from './annotation-server/src/highlight/llm-provider.ts';
import { Platform } from './annotation-server/src/platform.ts';
import { connectModels, initialModels } from './models.ts';

export function loadServiceConfig(env: NodeJS.ProcessEnv) {
  const port = Number(env.PORT ?? 8787);
  const local = 'http://127.0.0.1:' + port;
  const annotation = loadAnnotations({
    OAUTH_CALLBACK_URL: local + '/api/auth/github/callback', HIGHLIGHT_MODEL: env.MODEL,
    ...env, PORT: String(port),
  });
  const agentEnv: NodeJS.ProcessEnv = { SUMMARY_MODEL: env.MODEL, ...env };
  for (const key of ['API_KEY', 'ALLOWED_ORIGINS', 'RATE_LIMIT_MAX', 'RATE_LIMIT_WINDOW_MS',
    'CONCURRENCY_LIMIT', 'QUEUE_LIMIT', 'QUEUE_WAIT_MS', 'BODY_LIMIT_BYTES', 'BODY_TIMEOUT_MS']) {
    const value = env['AGENT_' + key];
    if (value !== undefined) agentEnv[key] = value;
  }
  const agent = loadAgent({
    ...agentEnv, ANNOTATION_API_BASE: local, ANNOTATION_API_KEY: annotation.apiKey,
    SCRATCH_DIR: join(annotation.dataDir, 'assistant-workspace'),
    SUMMARY_CACHE_DIR: env.SUMMARY_CACHE_DIR ?? join(annotation.dataDir, 'summaries'),
  }, true);
  const adminIds = new Set((env.ADMIN_GITHUB_IDS ?? '213062039').split(',').map(Number));
  if (![...adminIds].every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('ADMIN_GITHUB_IDS 无效。');
  if (annotation.devAuthBypass && adminIds.has(1)) throw new Error('开发登录不能授予管理权限。');
  return { port, local, annotation, agent, adminIds };
}

export async function start(env: NodeJS.ProcessEnv) {
  const { port, local, annotation, agent, adminIds } = loadServiceConfig(env);
  await mkdir(join(annotation.dataDir, 'runtime'), { recursive: true, mode: 0o700 });
  const store = new AnnotationStore(annotation.dataDir);
  const wiki = new WikiIndex(agent.searchIndexUrl, agent.indexRefreshMs, agent.siteBase);
  const index = new PageTextIndex(annotation.searchIndexUrl, annotation.indexRefreshMs);
  await Promise.all([store.load(), wiki.load(), index.load()]);
  const platform = new Platform({
    dataDir: annotation.dataDir, seed: initialModels(agent, annotation), encryptionKey: env.PLATFORM_ENCRYPTION_KEY,
  });
  const h = annotation.highlight;
  const highlight = new HighlightService({
    config: { ...annotation, highlight: { ...h, dailyBudgetUsd: 0 } }, index,
    cachePath: join(annotation.dataDir, 'highlight-quotes.json'),
    judges: {
      jev: new JevJudge({ apiKey: h.jevApiKey, baseUrl: h.jevBaseUrl, model: h.jevModel,
        timeoutMs: h.jevTimeoutMs, inputCostPerMtok: h.jevInputCostPerMtok }),
      llm: new LlmJudge({ apiKey: h.llmApiKey, baseUrl: h.llmBaseUrl, model: h.llmModel, mode: h.llmMode,
        timeoutMs: h.llmTimeoutMs, maxTokens: h.llmMaxTokens,
        inputCostPerMtok: h.llmInputCostPerMtok, outputCostPerMtok: h.llmOutputCostPerMtok }),
    },
  });
  await highlight.loadCache();
  const models = await connectModels(platform, agent, annotation);
  const annotations = createAnnotations({
    store, auth: new AuthService(annotation, store), index, highlight, config: annotation,
    management: { ...models, adminIds },
  });
  const assistant = createAgent({ config: { ...agent, dailyBudgetUsd: 0 }, index: wiki, models });
  const agentPaths = new Set(['/api/chat', '/api/summary', '/api/related']);
  const server = createServer({ maxHeaderSize: 32768 }, (req, res) => {
    const path = req.url?.split('?')[0] ?? '/';
    if (!path.startsWith('/') || path.startsWith('//') || /[\\]/.test(path) || !URL.canParse(req.url ?? '/', local)) {
      res.writeHead(400).end();
      return;
    }
    if (path === '/healthz') {
      const docs = wiki.getStats();
      const pages = index.getStats();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, indexDocs: docs.docCount, indexPages: pages.pageCount,
        stale: docs.stale || pages.stale, concurrencyActive: assistant.semaphore.activeCount }));
      return;
    }
    const handler = agentPaths.has(path) ? assistant : annotations;
    handler.server.emit('request', req, res);
  });
  server.listen(port, annotation.host);
  await once(server, 'listening');
  wiki.startAutoRefresh();
  index.startAutoRefresh();
  platform.startModelSync();
  console.log('AI-PM API listening at ' + annotation.host + ':' + port + ' (' + wiki.getStats().docCount + ' documents)');
  return async () => {
    const closed = once(server, 'close');
    server.close();
    wiki.stop();
    index.stop();
    await closed;
    annotations.server.emit('close');
    await Promise.all([store.flush(), highlight.flushCache()]);
    models.close();
    platform.close();
  };
}

if (import.meta.main) {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const stop = await start(process.env);
  const shutdown = () => {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    void stop();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
