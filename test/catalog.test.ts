import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelEndpoint } from '../annotation-server/src/model-catalog.ts';
import { usageCharge } from '../annotation-server/src/model-pricing.ts';
import { RequestMeter } from '../bridge/index.ts';

test('目录地址保留供应商前缀和版本，并与推理地址同源', () => {
  for (const [baseUrl, path] of [
    ['https://api.deepseek.com', '/v1/models'],
    ['https://openrouter.ai/api/v1/', '/api/v1/models'],
    ['https://openrouter.ai/api/v1/chat/completions', '/api/v1/models'],
    ['https://open.bigmodel.cn/api/paas/v4', '/api/paas/v4/models'],
  ] as const) {
    const url = modelEndpoint({ protocol: 'openai', baseUrl });
    assert.equal(url.origin, new URL(baseUrl).origin);
    assert.equal(url.pathname, path);
  }
  assert.equal(modelEndpoint({ protocol: 'anthropic', baseUrl: 'https://api.deepseek.com/anthropic' }).href,
    'https://api.deepseek.com/v1/models');
  assert.equal(modelEndpoint({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1/messages' }).pathname,
    '/v1/models');
  assert.equal(modelEndpoint({ protocol: 'jev', baseUrl: 'https://api.nvc.ac/v1/systemone' }).href,
    'https://api.nvc.ac/v1/models');
  assert.throws(() => modelEndpoint({ protocol: 'openai', baseUrl: 'https://127.0.0.1' }));
});

test('缓存读取和写入分别计费，输入总数只统计一次', () => {
  const price = { inputCostPerMtok: 3, outputCostPerMtok: 15, cacheReadCostPerMtok: 0.3, cacheWriteCostPerMtok: 3.75 };
  const meter = new RequestMeter();
  meter.track({ input_tokens: 100, cache_read_input_tokens: 200, cache_creation_input_tokens: 80 }, false);
  meter.track({ output_tokens: 40 }, true);
  assert.equal(meter.inputTokens, 380);
  assert.equal(usageCharge(price, meter.inputTokens, meter.outputTokens, meter.cacheReadTokens, meter.cacheWriteTokens), 0.00126);
  const chat = new RequestMeter();
  chat.trackChat({ usage: { prompt_tokens: 300, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 200 } } });
  assert.equal(chat.inputTokens, 300);
  assert.equal(usageCharge(price, chat.inputTokens, chat.outputTokens, chat.cacheReadTokens), 0.00096);
  assert.equal(usageCharge({ inputCostPerMtok: 3, outputCostPerMtok: 15 }, 300, 40, 200), 0.0015);
});
