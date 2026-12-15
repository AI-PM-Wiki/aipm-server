import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Platform, PlatformError, type PlatformSeed } from '../annotation-server/src/platform.ts';
import { RequestMeter } from '../bridge/index.ts';

function dataFolder() {
  mkdirSync('meta/platform-tests', { recursive: true });
  return mkdtempSync('meta/platform-tests/run-');
}

function emptyConfig(): PlatformSeed {
  const policy = { providerId: '', model: '', allowSelection: true, allowPersonal: true };
  return { providers: [], features: { assistant: policy, summary: policy, highlight: policy } };
}

const code = (value: string) => (err: unknown) => err instanceof PlatformError && err.code === value;

test('配置写入使用独立密钥，重启后恢复版本与操作记录', async () => {
  const dataDir = dataFolder();
  const options = { dataDir, seed: emptyConfig() };
  const platform = new Platform(options);
  const current = platform.adminConfig();
  assert.equal(current.version, 1);
  assert.equal(statSync(join(dataDir, 'platform', 'platform.key')).mode & 0o777, 0o600);
  const edited = await platform.update({ ...current, limits: { ...current.limits, concurrency: 3 } }, 'system');
  assert.equal(edited.version, 2);
  await assert.rejects(platform.update(current, 'system'), code('config_changed'));
  platform.close();
  const reopened = new Platform(options);
  assert.deepEqual(reopened.adminConfig(), edited);
  assert.equal(reopened.adminConfig().logs.length, 1);
  assert.ok(!('logs' in reopened.publicConfig()));
  assert.ok(!('limits' in reopened.publicConfig()));
  reopened.close();
});

test('空配置、越权选择、未知供应商与失效视图引用均被拒绝', async () => {
  const platform = new Platform({ dataDir: dataFolder(), seed: emptyConfig() });
  await assert.rejects(platform.resolve('assistant', {}), code('model_unavailable'));
  await assert.rejects(platform.resolve('assistant', { 'x-aipm-assistant': '%' }), code('invalid_config'));
  const ref = { providerId: 'default', model: 'deepseek-flash' };
  await assert.rejects(platform.testModel(ref, false), code('forbidden'));
  const config = platform.adminConfig();
  config.features.summary.views = { reading: ref };
  await assert.rejects(platform.update(config, 'system'), code('invalid_config'));
  delete config.features.summary.views;
  config.features.highlight.allowSelection = false;
  await platform.update(config, 'system');
  const encoded = Buffer.from(JSON.stringify(ref)).toString('base64url');
  await assert.rejects(platform.resolve('highlight', { 'x-aipm-highlight': encoded }), code('selection_disabled'));
  await assert.rejects(platform.resolve('summary', { 'x-aipm-summary': encoded }), code('invalid_config'));
  assert.equal(platform.adminConfig().calls.length, 0);
  platform.close();
});

test('用量限制与模型设置以密文保存在配置数据库', async () => {
  const dataDir = dataFolder();
  const platform = new Platform({ dataDir, seed: emptyConfig() });
  const saved = platform.adminConfig();
  await platform.update({ ...saved, limits: { ...saved.limits, requestsPerMinute: 321 } }, 'system');
  platform.close();
  const dir = join(dataDir, 'platform');
  for (const file of readdirSync(dir).filter(name => name.startsWith('platform.sqlite'))) {
    const bytes = readFileSync(join(dir, file));
    assert.ok(!bytes.includes('requestsPerMinute'));
    assert.ok(!bytes.includes('allowPersonal'));
  }
});

test('多视图总结在发送首个请求前核对整次生成的频率额度', async () => {
  const platform = new Platform({ dataDir: dataFolder(), seed: emptyConfig() });
  const edited = platform.adminConfig();
  edited.limits.requestsPerMinute = 2;
  edited.limits.concurrency = 1;
  await platform.update(edited, 'system');
  assert.equal(platform.concurrency, 1);
  platform.checkRequestCapacity(2);
  assert.throws(() => platform.checkRequestCapacity(3), code('rate_limited'));
  assert.equal(platform.adminConfig().calls.length, 0);
  platform.close();
});

test('请求发送状态与服务用量分别判定，流式回答使用最后一次累计用量', () => {
  const meter = new RequestMeter();
  assert.equal(meter.usageStatus, 'unsent');
  meter.sent();
  assert.equal(meter.usageStatus, 'unknown');
  meter.responded(200);
  meter.track({ input_tokens: 25, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 1 }, false);
  assert.equal(meter.usageStatus, 'unknown');
  assert.equal(meter.inputTokens, 32);
  assert.equal(meter.outputTokens, 1);
  meter.track({ output_tokens: 18 }, true);
  assert.equal(meter.usageStatus, 'reported');
  assert.equal(meter.inputTokens, 32);
  assert.equal(meter.outputTokens, 18);
  for (const status of [401, 403, 429, 529]) {
    const rejected = new RequestMeter();
    rejected.sent();
    rejected.responded(status);
    assert.equal(rejected.usageStatus, 'rejected');
  }
  for (const status of [500, 502, 504]) {
    const interrupted = new RequestMeter();
    interrupted.sent();
    interrupted.responded(status);
    assert.equal(interrupted.usageStatus, 'unknown');
  }
});

test('当日预算按用量结算，保留未确认费用，排除未发出、拒收及个人付费请求', async () => {
  const options = { dataDir: dataFolder(), seed: emptyConfig() };
  const platform = new Platform(options);
  const config = platform.adminConfig();
  config.limits.dailyBudgetUsd = 1;
  await platform.update(config, 'system');
  const pricing = { providerId: 'default', model: 'deepseek-flash', personal: false,
    inputCostPerMtok: 5, outputCostPerMtok: 10 };
  for (const usageStatus of ['unsent', 'rejected'] as const) {
    platform.begin('test', pricing, 1)({ ok: false, usageStatus });
  }
  platform.begin('test', { ...pricing, personal: true }, 1)({ ok: false, usageStatus: 'unknown' });
  const settled = platform.begin('test', pricing, 0.5);
  assert.equal(platform.adminConfig().pendingUsd, 0.5);
  settled({ ok: false, usageStatus: 'reported', inputTokens: 10_000, outputTokens: 5_000 });
  settled({ ok: false, usageStatus: 'unknown' });
  const interrupted = platform.begin('assistant', pricing, 0.9);
  interrupted({ ok: false, usageStatus: 'unknown', inputTokens: 100, outputTokens: 10 });
  const report = platform.adminConfig();
  assert.equal(report.pendingUsd, 0);
  assert.equal(report.calls.length, 5);
  assert.equal(report.calls[0]!.reservedUsd, 0.9);
  assert.equal(report.calls[0]!.inputTokens, 100);
  assert.equal(report.calls[0]!.outputTokens, 10);
  assert.equal(report.calls[1]!.costUsd, 0.1);
  assert.equal(report.calls[1]!.reservedUsd, 0);
  assert.ok(report.calls.slice(2).every(c => c.costUsd === 0 && c.reservedUsd === 0));
  assert.equal(report.usage.find(row => row.feature === 'assistant')?.reservedUsd, 0.9);
  assert.throws(() => platform.begin('test', pricing, 0.001), code('budget_exhausted'));
  platform.close();
  const reopened = new Platform(options);
  assert.deepEqual(reopened.adminConfig(), report);
  assert.throws(() => reopened.begin('test', pricing, 0.001), code('budget_exhausted'));
  reopened.begin('test', { ...pricing, personal: true }, 1)({
    ok: true, usageStatus: 'reported', inputTokens: 100, outputTokens: 10,
  });
  const personal = reopened.adminConfig().calls[0]!;
  assert.equal(personal.costUsd, 0);
  assert.equal(personal.model, '个人模型');
  reopened.close();
});

test('站点连接测试校验模型价格和管理员权限', async () => {
  const platform = new Platform({ dataDir: dataFolder(), seed: emptyConfig() });
  const draft = { billing: 'site', providerId: 'default', model: 'deepseek-flash',
    inputCostPerMtok: 1, outputCostPerMtok: 5, timeoutMs: 15000 };
  await assert.rejects(platform.testModel(draft, false), code('forbidden'));
  await assert.rejects(platform.testModel({ ...draft, inputCostPerMtok: -1 }, true), code('invalid_config'));
  await assert.rejects(platform.testModel({ ...draft, outputCostPerMtok: undefined }, true), code('invalid_config'));
  assert.equal(platform.adminConfig().calls.length, 0);
  platform.close();
});

test('进行中的预留金额在重启后计为待核对，已经完成的请求保持原样', async () => {
  const options = { dataDir: dataFolder(), seed: emptyConfig() };
  const platform = new Platform(options);
  const config = platform.adminConfig();
  config.limits.dailyBudgetUsd = 1;
  await platform.update(config, 'system');
  const rates = { providerId: 'default', model: 'deepseek-flash', personal: false,
    inputCostPerMtok: 1, outputCostPerMtok: 2 };
  platform.begin('highlight', rates, 0.25)({
    ok: true, usageStatus: 'reported', inputTokens: 100_000, outputTokens: 12_500,
  });
  platform.begin('summary', rates, 0.875);
  const pending = platform.adminConfig();
  assert.equal(pending.pendingUsd, 0.875);
  assert.equal(pending.calls.length, 1);
  assert.equal(pending.calls[0]!.costUsd, 0.125);
  assert.throws(() => platform.begin('assistant', rates, 0.001), code('budget_exhausted'));
  platform.close();
  const reopened = new Platform(options);
  const resumed = reopened.adminConfig();
  assert.equal(resumed.pendingUsd, 0);
  assert.equal(resumed.calls.length, 2);
  assert.equal(resumed.calls[0]!.usageStatus, 'unknown');
  assert.equal(resumed.calls[0]!.reservedUsd, 0.875);
  assert.deepEqual(resumed.calls[1], pending.calls[0]);
  assert.throws(() => reopened.begin('assistant', rates, 0.001), code('budget_exhausted'));
  reopened.close();
});
