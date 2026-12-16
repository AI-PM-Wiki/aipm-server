import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { test } from 'node:test';
import { discoverModels } from '../annotation-server/src/model-catalog.ts';
import { quotePrices, priceVendors, unitPrice, usageCharge } from '../annotation-server/src/model-pricing.ts';
import { Platform, type PlatformSeed } from '../annotation-server/src/platform.ts';

test('已授权的模型服务返回可选择的文本模型，响应不包含密钥', async () => {
  const { AIPM_REAL_MODEL_BASE_URL: baseUrl, AIPM_REAL_MODEL_API_KEY: apiKey, AIPM_REAL_MODEL_NAME: model } = process.env;
  assert(baseUrl && apiKey && model);
  const result = await discoverModels({ baseUrl, apiKey, protocol: 'anthropic' });
  assert(result.models.length > 0 && !JSON.stringify(result).includes(apiKey));
  assert(result.models.some(entry => entry.id === model));
  assert.equal(new Set(result.models.map(entry => entry.id)).size, result.models.length);
  assert.equal(new URL(result.endpoint).origin, new URL(baseUrl).origin);
});

test('DeepSeek 官网的峰谷与缓存单价按请求时间生效', async () => {
  const book = await quotePrices({ baseUrl: 'https://api.deepseek.com/anthropic',
    priceSync: { source: 'deepseek' }, models: ['deepseek-flash', 'deepseek-v4-pro'] });
  assert.equal(book.rates.length, 2);
  const rate = book.rates[0]!;
  const peak = unitPrice(rate, new Date('2026-12-15T01:00:00Z'), 1000);
  const regular = unitPrice(rate, new Date('2026-12-15T04:00:00Z'), 1000);
  assert(peak.inputCostPerMtok > regular.inputCostPerMtok);
  for (const date of ['2026-12-12T01:30:00Z', '2026-10-01T06:00:00Z']) {
    assert.deepEqual(unitPrice(rate, new Date(date), 1000), regular);
  }
  assert(usageCharge(peak, 1000, 100, 750) < usageCharge(peak, 1000, 100));
});

test('OpenRouter 官方目录提供计价数据', async () => {
  const book = await quotePrices({ baseUrl: 'https://openrouter.ai/api/v1',
    priceSync: { source: 'openrouter' }, models: ['openai/gpt-4o', 'openai/gpt-4o-mini'] });
  assert(book.rates.length > 0 && book.rates.every(rate => rate.inputCostPerMtok > 0));
  const short = await quotePrices({ baseUrl: 'https://openrouter.ai/api/v1',
    priceSync: { source: 'openrouter' }, models: ['gpt-4o'] });
  assert.equal(short.rates[0]?.sourceModel, 'openai/gpt-4o');
  assert.equal(short.rates[0]?.model, 'gpt-4o');
});

test('models.dev 只使用指定厂商的同名模型', async () => {
  const vendors = await priceVendors('modelsdev');
  assert(vendors.some(v => v.id === 'deepseek'));
  const book = await quotePrices({ baseUrl: 'https://api.deepseek.com',
    priceSync: { source: 'modelsdev', vendor: 'deepseek' }, models: ['deepseek-flash', 'openai/gpt-4o'] });
  assert.equal(book.rates.length, 1);
  assert.deepEqual(book.missing, ['openai/gpt-4o']);
});

test('BaseLLM 使用 New API 同源的厂商价格和汇率，区分高峰时段', async () => {
  const vendors = await priceVendors('basellm');
  assert(vendors.some(v => v.id === 'deepseek'));
  const book = await quotePrices({ baseUrl: 'https://api.deepseek.com',
    priceSync: { source: 'basellm', vendor: 'deepseek' }, models: ['deepseek-flash'] });
  assert.equal(book.rates.length, 1);
  const rate = book.rates[0]!;
  assert(unitPrice(rate, new Date('2026-12-15T06:30:00Z'), 1000).inputCostPerMtok > rate.inputCostPerMtok);
});

for (const source of ['modelsdev', 'basellm']) {
  test(source + ' 在同一服务中按模型识别厂商', async () => {
    const models = ['claude-opus-4-7', 'openai/gpt-4o', 'deepseek-flash'];
    const book = await quotePrices({ baseUrl: 'https://api.nvc.ac', priceSync: { source }, models });
    assert.deepEqual(book.rates.map(r => r.model), models);
    assert.deepEqual(book.rates.map(r => r.vendor), ['anthropic', 'openai', 'deepseek']);
    assert(book.rates.every(rate => rate.inputCostPerMtok > 0 && rate.outputCostPerMtok > 0));
  });
}

test('Nvc 目录区分倍率、分级价格与 TypeSafe 评分价格', async () => {
  const input = { baseUrl: 'https://api.nvc.ac', priceSync: { source: 'newapi' } };
  const book = await quotePrices({ ...input,
    models: ['deepseek-v4.1-flash', 'claude-opus-4-7', 'gpt-6-sol', 'deepseek-v4-pro', 'jev-1.14'] });
  assert.deepEqual(book.missing, ['jev-1.14']);
  assert.deepEqual(book.rates.map(r => r.inputCostPerMtok), [0.04, 5, 2, 0.66]);
  assert.equal(book.rates[0]?.outputCostPerMtok, 0.16);
  assert.equal(unitPrice(book.rates[3]!, new Date('2026-12-15T06:30:00Z'), 1000).inputCostPerMtok, 1.32);
  assert.equal(unitPrice(book.rates[2]!, new Date(), 272001).inputCostPerMtok, 4);
  const jev = await quotePrices({ ...input, protocol: 'jev', models: ['jev-1.14'] });
  assert.equal(jev.rates[0]?.inputCostPerMtok, 0.042);
  assert.equal(jev.rates[0]?.outputCostPerMtok, 0);
});

test('管理员可从 Nvc 公开目录读取 Jev 型号与价格，无需提交密钥', async () => {
  const policy = { providerId: '', model: '', allowSelection: false, allowPersonal: false };
  mkdirSync('meta/platform-tests', { recursive: true });
  const platform = new Platform({ dataDir: mkdtempSync('meta/platform-tests/catalog-'),
    seed: { providers: [], features: { assistant: policy, highlight: policy, summary: policy } } });
  try {
    const request = { protocol: 'jev', baseUrl: 'https://api.nvc.ac', publicPricing: true };
    await assert.rejects(platform.discover(request, false), { code: 'forbidden' });
    const result = await platform.discover(request, true);
    assert(result.models.some(entry => entry.id === 'jev-1.14'));
    assert(!result.models.some(entry => entry.id === 'deepseek-v4.1-flash'));
    assert.deepEqual(platform.adminConfig().providers, []);
  } finally { platform.close(); }
});

test('models.dev 的套餐零价不作为按量单价', async () => {
  const book = await quotePrices({ baseUrl: 'https://api.nvc.ac', priceSync: { source: 'modelsdev',
    vendor: 'volcengine-coding-plan' }, models: ['deepseek-v4.1-flash'] });
  assert.deepEqual(book.missing, ['deepseek-v4.1-flash']);
  assert.equal(book.rates.length, 0);
});

test('Jev 服务与模型可独立选择、切换和关闭，重启后保留选择', async () => {
  const { AIPM_REAL_JEV_API_KEY: apiKey, AIPM_REAL_JEV_BASE_URL: baseUrl, AIPM_REAL_JEV_MODEL: model } = process.env;
  assert(apiKey && baseUrl && model);
  const service = { id: 'jev', name: 'TypeSafe', protocol: 'jev' as const, apiKey, baseUrl, enabled: true,
    models: [model, 'jev-latest'], inputCostPerMtok: 0.042, outputCostPerMtok: 0, timeoutMs: 20000 };
  const policy = { providerId: '', model: '', allowSelection: true, allowPersonal: true };
  const seed = { providers: [service], features: { assistant: policy, highlight: policy, summary: policy } };
  mkdirSync('meta/platform-tests', { recursive: true });
  const options = { dataDir: mkdtempSync('meta/platform-tests/scoring-'), seed };
  const platform = new Platform(options);
  try {
    const original = platform.publicConfig().scorerRevision;
    assert(original);
    const edit = platform.adminConfig();
    const second = { ...service, id: 'latest', models: ['jev-latest', model],
      manualPrices: [{ model, inputCostPerMtok: 0.05, outputCostPerMtok: 0 }] };
    const config = await platform.update({ ...edit, providers: [...edit.providers, second] }, 'system');
    assert.equal(platform.publicConfig().scorerRevision, original);
    await platform.update({ ...config, scorer: { providerId: second.id, model } }, 'system');
    assert.equal(platform.scorer()?.id, second.id);
    assert.equal(platform.scorer()?.model, model);
    assert.equal(platform.scorer()?.inputCostPerMtok, 0.05);
    assert.notEqual(platform.publicConfig().scorerRevision, original);
    assert.deepEqual(platform.publicConfig().providers, []);
    assert.equal((await platform.testModel({ providerId: second.id, model }, true)).inputCostPerMtok, 0.05);
    const draft = { billing: 'site', providerId: second.id, model, timeoutMs: 20000,
      inputCostPerMtok: 0.042, outputCostPerMtok: 0, protocol: 'jev', baseUrl, apiKey };
    await assert.rejects(platform.testModel(draft, false), { code: 'forbidden' });
    assert.equal((await platform.testModel(draft, true)).protocol, 'jev');
    const revision = platform.publicConfig().scorerRevision;
    const changed = await platform.update({ ...platform.adminConfig(),
      scorer: { providerId: second.id, model: 'jev-latest' } }, 'system');
    assert.notEqual(platform.publicConfig().scorerRevision, revision);
    assert.equal(platform.scorer()?.model, 'jev-latest');
    assert.equal(platform.scorer()?.inputCostPerMtok, 0.042);
    assert.equal(changed.scorer?.model, 'jev-latest');
    await assert.rejects(platform.update({ ...platform.adminConfig(), providers: edit.providers }, 'system'),
      { code: 'invalid_config' });
  } finally { platform.close(); }
  const reopened = new Platform(options);
  try {
    assert.equal(reopened.scorer()?.id, 'latest');
    assert.equal(reopened.scorer()?.model, 'jev-latest');
    const config = await reopened.update({ ...reopened.adminConfig(), scorer: null }, 'system');
    assert.equal(reopened.scorer(), undefined);
    assert.equal(config.providers.length, 2);
  } finally { reopened.close(); }
});

test('站点模型发现、同步价格与手动单价经重启仍然有效', async () => {
  const { AIPM_REAL_MODEL_BASE_URL: baseUrl, AIPM_REAL_MODEL_API_KEY: apiKey, AIPM_REAL_MODEL_NAME: model } = process.env;
  assert(baseUrl && apiKey && model);
  const providerId = 'default';
  const policy = { providerId, model, allowSelection: true, allowPersonal: true };
  const seed: PlatformSeed = {
    providers: [{ id: providerId, name: new URL(baseUrl).hostname, baseUrl, apiKey,
      protocol: 'anthropic', models: [model], enabled: true, autoDiscover: true, timeoutMs: 60_000,
      inputCostPerMtok: 1, outputCostPerMtok: 5 }],
    features: { assistant: policy, highlight: policy, summary: policy },
  };
  mkdirSync('meta/platform-tests', { recursive: true });
  const options = { dataDir: mkdtempSync('meta/platform-tests/pricing-'), seed };
  const platform = new Platform(options);
  try {
    platform.startModelSync();
    await assert.rejects(platform.discover({ providerId }, false), { code: 'forbidden' });
    const { models } = await platform.discover({ providerId, cached: true }, true);
    assert(models.some(entry => entry.id === model));
    const edit = platform.adminConfig();
    const draft = edit.providers[0]!;
    assert.equal(draft.catalogStatus?.count, models.length);
    assert.equal(draft.catalogStatus?.additional, models.length - 1);
    assert.deepEqual(draft.catalogStatus?.missing, []);
    assert.deepEqual(platform.publicConfig().providers[0]!.models, [model]);
    draft.priceSync = { source: 'deepseek' };
    draft.models = models.map(m => m.id);
    const config = await platform.update(edit, 'system');
    assert.equal(config.providers[0]!.catalogStatus?.additional, 0);
    const prices = config.providers[0]!.priceBook!;
    const official = prices.rates.find(item => item.model === model);
    assert(official);
    const current = await platform.resolve('assistant', {});
    assert.equal(current.inputCostPerMtok, unitPrice(official, new Date(), 0).inputCostPerMtok);
    assert(!JSON.stringify(config).includes(apiKey));
    assert(!('priceBook' in platform.publicConfig().providers[0]!));
    assert(!('catalogStatus' in platform.publicConfig().providers[0]!));
    config.providers[0]!.manualPrices = [{ model, inputCostPerMtok: 2, outputCostPerMtok: 6, cacheReadCostPerMtok: 0.5 }];
    const next = await platform.update(config, 'system');
    const refreshed = await platform.refreshPrices(providerId);
    assert(refreshed.rates.length > 0);
    assert.equal(platform.adminConfig().version, next.version);
    assert.equal((await platform.resolve('summary', {})).inputCostPerMtok, 2);
    assert.equal((await platform.resolve('highlight', {})).cacheNamespace, current.cacheNamespace);
  } finally {
    platform.close();
  }
  const reopened = new Platform(options);
  try {
    const selected = await reopened.resolve('assistant', {});
    assert.equal(selected.cacheReadCostPerMtok, 0.5);
    assert.equal(selected.outputCostPerMtok, 6);
    const saved = reopened.adminConfig();
    assert(saved.providers[0]!.priceBook?.rates.some(item => item.model === model));
    saved.providers[0]!.manualPrices = [];
    await reopened.update(saved, 'system');
    const synced = await reopened.resolve('summary', {});
    assert(synced.rate?.tiers?.length);
  } finally {
    reopened.close();
  }
});
