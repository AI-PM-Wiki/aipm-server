import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig as loadAgent } from '../agent-server/src/config.ts';
import { loadConfig as loadAnnotations } from '../annotation-server/src/config.ts';
import { Platform, type PlatformSeed } from '../annotation-server/src/platform.ts';
import { start } from '../main.ts';
import { connectModels } from '../models.ts';

const env = process.env;
const baseUrl = env.AIPM_REAL_MODEL_BASE_URL;
const apiKey = env.AIPM_REAL_MODEL_API_KEY;
const model = env.AIPM_REAL_MODEL_NAME;
const origin = env.PREVIEW_SITE ?? 'http://127.0.0.1:8036';
const port = env.AIPM_TEST_PLATFORM_PORT ?? '27981';
const url = 'http://127.0.0.1:' + port;
assert.equal(new URL(origin).hostname, '127.0.0.1');
assert.ok(baseUrl && apiKey && model && env.AIPM_REAL_GITHUB_CLIENT_ID && env.AIPM_REAL_GITHUB_CLIENT_SECRET);
const provider = { protocol: 'anthropic' as const, baseUrl, apiKey, model };
const settings = { providerId: 'default', model, allowPersonal: true, allowSelection: true };
const seed: PlatformSeed = { providers: [{
  id: 'default', name: new URL(baseUrl).hostname, protocol: provider.protocol, baseUrl,
  apiKey, models: [model], enabled: true, inputCostPerMtok: 1, outputCostPerMtok: 5, timeoutMs: 90000,
}], features: { assistant: settings, summary: settings, highlight: settings } };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

mkdirSync('meta/platform-tests', { recursive: true });
const dataDir = mkdtempSync('meta/platform-tests/live-');
const options = { dataDir, seed };
const config = {
  HOST: '127.0.0.1', PORT: port, SITE_BASE: origin, ALLOWED_ORIGINS: origin, DATA_DIR: dataDir,
  SEARCH_INDEX_URL: origin + '/search/search_index.json',
  GITHUB_CLIENT_ID: env.AIPM_REAL_GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET: env.AIPM_REAL_GITHUB_CLIENT_SECRET,
};

test('真实模型与隔离数据目录的配置、权限、引文、总结、检索和助手', async () => {
  const platform = new Platform(options);
  const admin = platform.adminConfig();
  assert.ok(!JSON.stringify(admin).includes(provider.apiKey));
  assert.ok(!JSON.stringify(platform.publicConfig()).includes(provider.apiKey));
  assert.ok(admin.providers[0]!.endpoint.endsWith('/v1/messages'));
  const reference = { providerId: settings.providerId, model: settings.model };
  const revision = platform.publicConfig().providers[0]!.revision;
  const highlightNamespace = (await platform.resolve('highlight', {})).cacheNamespace;
  assert.equal((await platform.testModel({ ...reference, timeoutMs: 24000 }, true)).timeoutMs, 24000);
  const prices = { billing: 'site', inputCostPerMtok: 2, outputCostPerMtok: 8, timeoutMs: 32000 };
  const saved = await platform.testModel({ ...reference, ...prices }, true);
  assert.equal(saved.inputCostPerMtok, 2);
  assert.equal(saved.outputCostPerMtok, 8);
  const draft = { ...provider, ...prices, providerId: 'draft' };
  const selected = await platform.testModel(draft, true);
  assert.equal(selected.timeoutMs, 32000);
  assert.ok('personal' in selected && !selected.personal);
  const connections = await connectModels(platform, loadAgent(config, true), loadAnnotations(config));
  try {
    await connections.test(selected);
    const [call] = platform.adminConfig().calls;
    assert.ok(call && call.ok && call.feature === 'test' && !call.personal);
    assert.equal(call.usageStatus, 'reported');
    assert.ok(call.inputTokens > 0);
    assert.equal(call.costUsd, (call.inputTokens * 2 + call.outputTokens * 8) / 1_000_000);
    assert.equal(call.reservedUsd, 0);
  } finally {
    connections.close();
  }
  await assert.rejects(platform.testModel({ ...reference, timeoutMs: 0 }, true), { code: 'invalid_config' });
  admin.limits.concurrency = 1;
  admin.features.summary.views = { brief: reference, reading: reference, mindmap: reference };
  const edited = await platform.update(admin, 'system');
  assert.equal(edited.version, 2);
  assert.equal((await platform.resolve('highlight', {})).cacheNamespace, highlightNamespace);
  const second = await platform.summaryModels({ 'x-aipm-summary': encode(provider) });
  assert.equal(second.base.personal, true);
  assert.deepEqual(second.choices, {});
  assert.notEqual(second.base.cacheNamespace, (await platform.resolve('summary', {})).cacheNamespace);
  const redirected = platform.adminConfig();
  redirected.providers[0]!.baseUrl = new URL('/v1', provider.baseUrl).href;
  await assert.rejects(platform.update(redirected, 'system'), { code: 'invalid_config' });
  platform.close();
  const stop = await start(config);
  const get = (path: string, headers: Record<string, string> = {}) => fetch(url + path, {
    headers: { origin, ...headers }, redirect: 'error',
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(url + path, {
    method: 'POST', redirect: 'error', headers: { origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const path = '/api/summary?page=/ai/evaluation/';
  let cached = '';
  try {
    const catalog = await get('/api/models');
    assert.equal(catalog.status, 200);
    assert.deepEqual(await catalog.json(), { version: edited.version, features: edited.features,
      providers: [{ id: 'default', name: seed.providers[0]!.name, models: [model], protocol: provider.protocol, revision }] });
    assert.equal((await get('/api/admin/config')).status, 401);
    assert.equal((await post('/api/admin/config', admin)).status, 401);
    assert.equal((await get('/api/me/annotations')).status, 401);
    assert.equal((await post('/api/auth/dev', {})).status, 404);
    assert.equal((await post('/api/models/test', reference)).status, 403);
    assert.equal((await post('/api/models/test', draft)).status, 403);
    assert.equal((await post('/api/models/test', provider)).status, 200);
    assert.equal((await get(path, { 'x-aipm-summary': '%' })).status, 400);
    const blocks = [
      '评测集要与生产链路隔离，定期轮换新增。展开见下节。',
      '为每个输入标注期望行为（答案要点、禁止行为）；标注要写明「可接受的答案范围」，而非唯一答案：大模型输出天然多样。',
    ].map((text, i) => ({ id: 'b' + i, text }));
    const payload = { page: '/ai/evaluation/', title: '评估与评测', density: 'balanced', blocks,
      palette: [{id: 'yellow', label: '重点', when: '关键判断'}] };
    const request = async (density: string) => {
      const response = await post('/api/highlight/suggest', { ...payload, density }, { 'x-aipm-highlight': encode(reference) });
      assert.equal(response.status, 200);
      return await response.json() as { suggestions: { id: string; quote: string; importance: number }[];
        degraded: { id: string; reason: string }[]; cached?: boolean };
    };
    const [sparse, balanced, output] = await Promise.all([request('sparse'), request('balanced'), request('detailed')]);
    assert.equal([sparse, balanced, output].filter(r => r.cached).length, 2);
    assert.deepEqual(sparse.suggestions, output.suggestions.filter(q => q.importance === 3));
    assert.deepEqual(balanced.suggestions, output.suggestions.filter(q => q.importance >= 2));
    for (const mode of [sparse, balanced, output]) {
      for (const { id } of blocks) {
        assert.equal(mode.degraded.filter(item => item.id === id).length,
          mode.suggestions.some(item => item.id === id) ? 0 : 1);
      }
    }
    for (const item of output.suggestions) {
      const source = blocks.find(b => b.id === item.id)!.text;
      assert.ok(source.includes(item.quote) && source !== item.quote && item.quote.length > 1);
    }
    assert.equal((await request('balanced')).cached, true);
    const summaries = await Promise.all([get(path), get(path), get(path)]);
    const results = await Promise.all(summaries.map(async response => {
      assert.equal(response.status, 200);
      return response.text();
    }));
    assert.equal(new Set(results).size, 1);
    cached = results[0]!;
    const summary = JSON.parse(cached);
    assert.equal(summary.viewModels.mindmap, model);
    assert.ok(summary.reading.overview && summary.mindmap.branches.length && summary.reading.sections.length);
    const topic = await get('/api/related?page=/ai/evaluation/');
    assert.equal(topic.status, 200);
    const references = await topic.json() as {sources: {url: string}[]};
    assert.ok(references.sources.length && references.sources.every(s => new URL(s.url).protocol === 'https:'));
    const chat = await post('/api/chat', { page: payload.page, summaryRevision: summary.revision, webMode: 'always',
      message: '为什么评测集不能放进 RAG 索引？用一个例子讲明白，联网找一篇相关论文。' },
      { 'x-aipm-assistant': encode(provider) });
    assert.equal(chat.status, 200);
    const stream = await chat.text();
    assert.ok(stream.includes('event: ready') && stream.includes('event: delta') && stream.includes('event: done'));
    assert.ok(stream.includes('"input_tokens"') && stream.includes('"output_tokens"'));
    assert.ok(!stream.includes('"costUsd"') && !stream.includes('"total_cost_usd"'));
    assert.ok(stream.includes('"kind":"web"') && stream.includes('"state":"complete"'));
    assert.ok(!stream.includes(provider.apiKey));
    console.log({ quotes: output.suggestions.length, overview: summary.reading.overview.length,
      mindmap: summary.mindmap.branches.length, related: references.sources.length });
  } finally {
    await stop();
  }
  const changed = new Platform(options);
  const limits = changed.adminConfig();
  limits.limits.dailyBudgetUsd = 0.000001;
  await changed.update(limits, 'system');
  assert.equal(changed.publicConfig().providers[0]!.revision, revision);
  const limited = await connectModels(changed, loadAgent(config, true), loadAnnotations(config));
  try {
    await assert.rejects(limited.test(selected), { status: 429 });
  } finally {
    limited.close();
  }
  changed.close();
  const restarted = await start(config);
  try {
    const response = await get(path);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), cached);
  } finally {
    await restarted();
  }
  const next = new Platform(options);
  const report = next.adminConfig();
  assert.equal(report.version, 3);
  assert.equal(report.calls.filter(c => c.feature === 'test' && c.ok && !c.personal).length, 1);
  assert.equal(report.calls.filter(c => c.feature === 'test' && c.ok && c.personal).length, 1);
  assert.equal(report.calls.filter(c => c.feature === 'highlight' && !c.cached).length, 1);
  assert.equal(report.calls.filter(c => c.feature === 'summary' && !c.cached).length, 2);
  assert.ok(report.calls.some(c => c.personal && c.ok));
  assert.ok(report.calls.filter(c => c.personal).every(c => c.costUsd === 0));
  assert.ok(report.calls.some(c => !c.personal && Number(c.costUsd) > 0));
  next.close();
  const dir = join(dataDir, 'platform');
  for (const item of readdirSync(dir)) assert.ok(!readFileSync(join(dir, item)).includes(provider.apiKey));
});
