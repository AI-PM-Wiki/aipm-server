import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Platform } from '../platform.ts';
import { createScorer, testScorer } from '../../../scoring.ts';

const root = fileURLToPath(new URL('../../../../meta/scoring-check/', import.meta.url));
await mkdir(root, { recursive: true });
const dataDir = await mkdtemp(join(root, 'run-'));
const choice = { providerId: '', model: '', allowPersonal: false, allowSelection: false };
const platform = new Platform({
  dataDir,
  seed: { providers: [], features: { assistant: choice, highlight: choice, summary: choice } },
});
try {
  const env = process.env;
  const model = {
    id: 'jev', protocol: 'jev', enabled: true, name: 'Jev', timeoutMs: 20_000,
    models: [env.AIPM_REAL_JEV_MODEL], model: env.AIPM_REAL_JEV_MODEL, baseUrl: env.AIPM_REAL_JEV_BASE_URL,
    apiKey: env.AIPM_REAL_JEV_API_KEY, inputCostPerMtok: 0.042, outputCostPerMtok: 0,
  };
  assert(model.models[0] && model.apiKey && model.baseUrl, '缺少授权 Jev 测试配置');
  const selected = createScorer(model, platform);
  assert(selected.available);
  for (const baseUrl of ['https://localhost', 'https://127.0.0.1', 'http://example.org']) {
    assert.throws(() => createScorer({ ...model, baseUrl }, platform));
  }
  assert.equal(platform.adminConfig().calls.length, 0);
  await testScorer(model, platform);
  const { calls } = platform.adminConfig();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].ok, true);
  assert.equal(calls[0].feature, 'test');
  assert.equal(calls[0].model, model.models[0]);
  assert.equal(calls[0].providerId, model.id);
  assert(calls[0].inputTokens > 0);
  assert.equal(calls[0].costUsd, calls[0].inputTokens * model.inputCostPerMtok / 1_000_000);
  console.log(JSON.stringify({ calls: calls.length, inputTokens: calls[0].inputTokens, costUsd: calls[0].costUsd }));
} finally {
  platform.close();
}
