import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { forward, RequestMeter } from './bridge/index.ts';
import { Platform, PlatformError, summaryViews, type SummaryView, type CallType, type PlatformSeed,
  type ResolvedModel, type ScorerInput } from './annotation-server/src/platform.ts';
import { createScorer, testScorer } from './scoring.ts';
import { LlmJudge } from './annotation-server/src/highlight/llm-provider.ts';
import type { Config as HighlightConfig } from './annotation-server/src/config.ts';
import type { Config } from './agent-server/src/config.ts';
import { ArticleSummaryService, summaryRevision, type ArticleSummary } from './agent-server/src/article-summary.ts';
import type { SummaryArticle } from './agent-server/src/search.ts';
import { DailyBudget } from './agent-server/src/budget.ts';
import { Semaphore } from './agent-server/src/rate-limit.ts';
import { unitPrice } from './annotation-server/src/model-pricing.ts';

export function initialModels(config: Config, annotations: HighlightConfig): PlatformSeed {
  const h = annotations.highlight;
  const models = [...new Set([config.model, config.summary.model, h.llmModel])];
  const providers: PlatformSeed['providers'] = [];
  const configured = !!config.anthropicApiKey;
  if (configured) {
    const baseUrl = config.anthropicBaseUrl ?? 'https://api.anthropic.com';
    const origin = new URL(baseUrl).origin;
    providers.push({
      id: 'default', name: new URL(baseUrl).hostname, baseUrl, models,
      priceSync: origin === 'https://api.deepseek.com' ? { source: 'deepseek' }
        : origin === 'https://api.nvc.ac' ? { source: 'newapi' }
        : origin === 'https://openrouter.ai' ? { source: 'openrouter' }
        : origin === 'https://api.anthropic.com' ? { source: 'basellm', vendor: 'anthropic' } : undefined,
      protocol: 'anthropic', apiKey: config.anthropicApiKey, enabled: true,
      autoDiscover: ['https://api.deepseek.com', 'https://api.anthropic.com', 'https://openrouter.ai', 'https://api.nvc.ac'].includes(origin),
      inputCostPerMtok: config.summary.inputCostPerMtok, outputCostPerMtok: config.summary.outputCostPerMtok,
      timeoutMs: Math.min(180_000, config.maxRunMs),
    });
  }
  if (h.jevApiKey) providers.push({
    id: 'jev', name: 'TypeSafe Jev', baseUrl: h.jevBaseUrl, models: [h.jevModel],
    protocol: 'jev', apiKey: h.jevApiKey, enabled: h.primary === 'jev', inputCostPerMtok: h.jevInputCostPerMtok,
    ...(new URL(h.jevBaseUrl).origin === 'https://api.nvc.ac' && { priceSync: { source: 'newapi' }, autoDiscover: true }),
    outputCostPerMtok: 0, timeoutMs: h.jevTimeoutMs,
  });
  const choose = (model: string) => ({
    providerId: configured ? 'default' : '', model: configured ? model : '',
    allowSelection: true, allowPersonal: true,
  });
  return {
    providers,
    features: { assistant: choose(config.model), summary: choose(config.summary.model), highlight: choose(h.llmModel) },
    limits: { dailyBudgetUsd: config.dailyBudgetUsd, requestsPerMinute: 60, concurrency: 8 },
  };
}

export async function connectModels(platform: Platform, config: Config, annotations: HighlightConfig) {
  const routes = new Map<string, {feature: CallType; model: ResolvedModel}>();
  const bridge = createServer(async (req, res) => {
    const key = req.headers['x-api-key'];
    const route = typeof key === 'string' ? routes.get(key) : undefined;
    if (!route || req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/messages' || req.headers.origin) {
      res.writeHead(403).end();
      return;
    }
    const meter = new RequestMeter();
    let finish: ReturnType<Platform['begin']> | undefined;
    try {
      const { feature, model } = route;
      await forward(req, res, model, (bytes, tokens) => {
        const price = model.rate ? unitPrice(model.rate, new Date(), bytes) : model;
        const inputPrice = Math.max(price.inputCostPerMtok, price.cacheWriteCostPerMtok ?? 0, price.cacheReadCostPerMtok ?? 0);
        const estimate = (bytes * inputPrice + tokens * price.outputCostPerMtok) / 1_000_000;
        finish = platform.begin(feature, model, estimate);
      }, meter);
      finish!({ ok: true, ...meter });
    } catch (err) {
      const limited = err instanceof PlatformError;
      finish?.({ ok: false, ...meter, errorCode: limited ? err.code : 'model_request_failed' });
      if (!res.headersSent) {
        res.writeHead(limited ? err.status : 502, {'Content-Type': 'application/json'}).end(JSON.stringify({
          type: 'error', error: {type: limited ? 'rate_limit_error' : 'api_error',
            message: limited ? err.message : '模型请求失败。'},
        }));
      } else if (!res.writableEnded) res.destroy();
    }
  });
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  const address = bridge.address();
  if (!address || typeof address === 'string') throw new Error('模型连接未能启动。');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  function connect(feature: CallType, model: ResolvedModel) {
    const key = randomBytes(32).toString('hex');
    routes.set(key, {feature, model});
    return {
      key, close: () => { routes.delete(key); },
      config: { ...config, anthropicBaseUrl: baseUrl, anthropicApiKey: key, model: model.model,
        summary: { ...config.summary, model: model.model,
          inputCostPerMtok: model.inputCostPerMtok, outputCostPerMtok: model.outputCostPerMtok,
          cacheDir: join(config.summary.cacheDir, model.cacheNamespace) } },
    };
  }
  const pending = new Map<string, Promise<ArticleSummary>>();
  const budget = new DailyBudget(0);
  const semaphore = new Semaphore(config.concurrencyLimit, {
    queueLimit: config.queueLimit, waitMs: config.queueWaitMs,
  });
  function summaries(req: IncomingMessage) {
    const headers = { 'x-aipm-summary': req.headers['x-aipm-summary'] };
    async function load(article: SummaryArticle, revision?: string) {
      const { base: model, choices } = await platform.summaryModels(headers);
      const labels: Partial<Record<SummaryView, string>> = {};
      const assigned = summaryViews.filter(view => choices[view] !== undefined);
      for (const view of assigned) labels[view] = choices[view]!.model;
      const namespace = assigned.length ? createHash('sha256').update(JSON.stringify([
        model.cacheNamespace, ...summaryViews.map(k => choices[k]?.cacheNamespace),
      ])).digest('hex') : model.cacheNamespace;
      const version = summaryRevision(article, model.model, assigned.length ? labels : undefined);
      const id = namespace + ':' + version;
      if (!revision && pending.has(id)) return pending.get(id)!;
      const conn = connect('summary', model);
      conn.config.summary.cacheDir = join(config.summary.cacheDir, namespace);
      const connections = new Map([[model.cacheNamespace, conn]]);
      const views: Partial<Record<SummaryView, Config>> = {};
      for (const view of assigned) {
        const selected = choices[view]!;
        const active = connections.get(selected.cacheNamespace) ?? connect('summary', selected);
        connections.set(selected.cacheNamespace, active);
        views[view] = active.config;
      }
      const close = () => connections.forEach(c => c.close());
      const service = new ArticleSummaryService(conn.config, budget, semaphore, views, platform.concurrency);
      if (revision) return service.readCached(article, revision).finally(close);
      const task = (async () => {
        const cached = await service.readCached(article, version);
        if (cached) {
          platform.recordCache('summary', model);
          return cached;
        }
        const combined = (choices.brief ?? model).cacheNamespace === (choices.reading ?? model).cacheNamespace;
        platform.checkRequestCapacity(combined ? 2 : 3);
        return service.get(article);
      })();
      pending.set(id, task);
      return task.finally(() => { pending.delete(id); close(); });
    }
    return {
      readCached: (article: SummaryArticle, revision: string) => load(article, revision),
      get: async (article: SummaryArticle) => {
        const summary = await load(article);
        if (!summary) throw new Error('未生成文章摘要。');
        return summary;
      },
    };
  }
  return {
    platform, summaries,
    error: (err: unknown) => err instanceof PlatformError ? err : null,
    close: () => { routes.clear(); bridge.close(); },
    assistant: async (req: IncomingMessage) => connect('assistant', await platform.resolve('assistant', req.headers)),
    highlight(model: ResolvedModel) {
      const conn = connect('highlight', model);
      const { inputCostPerMtok, outputCostPerMtok, personal, cacheNamespace } = model;
      const scorer = !personal && platform.scorer();
      return { close: conn.close, selection: {
        jev: scorer ? createScorer(scorer, platform) : null,
        llm: new LlmJudge({
          baseUrl, apiKey: conn.key, model: model.model, mode: 'json',
          maxTokens: annotations.highlight.llmMaxTokens, timeoutMs: model.timeoutMs,
          inputCostPerMtok, outputCostPerMtok,
        }),
        model: model.model, inputCostPerMtok, outputCostPerMtok, personal, cacheNamespace,
        concurrency: platform.concurrency,
      }};
    },
    async test(model: ResolvedModel | ScorerInput) {
      if (model.protocol === 'jev') return testScorer(model, platform);
      const conn = connect('test', model);
      try {
        const response = await fetch(baseUrl + '/v1/messages', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(model.timeoutMs + 1000),
          headers: { 'x-api-key': conn.key, 'content-type': 'application/json' },
          body: JSON.stringify({ model: model.model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply OK' }] }),
        });
        const result = await response.json();
        if (!response.ok || !result || typeof result !== 'object' || !('type' in result) ||
            result.type !== 'message' || !('content' in result) || !Array.isArray(result.content)) {
          throw new PlatformError(response.status === 429 ? 429 : 502, 'connection_failed',
            response.status === 429 ? '请求频率或用量已达上限。' : '测试失败，请检查服务地址、模型和密钥。');
        }
      } finally {
        conn.close();
      }
    },
  };
}
