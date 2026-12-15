import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Platform, PlatformError, type PlatformSeed } from '../annotation-server/src/platform.ts';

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
