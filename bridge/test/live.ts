import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { forward, type Counts, type ModelConfig } from '../index.ts';
import { toChat } from '../chat.ts';

const require = createRequire(new URL('../../agent-server/package.json', import.meta.url));
const { Anthropic } = require('@anthropic-ai/sdk') as typeof import('../../agent-server/node_modules/@anthropic-ai/sdk/index.js');
const protocol = process.env.AIPM_REAL_CHAT_BASE_URL ? 'openai' : 'anthropic';
const config: ModelConfig = {
  protocol,
  baseUrl: process.env[protocol === 'anthropic' ? 'AIPM_REAL_MODEL_BASE_URL' : 'AIPM_REAL_CHAT_BASE_URL']!,
  apiKey: process.env[protocol === 'anthropic' ? 'AIPM_REAL_MODEL_API_KEY' : 'AIPM_REAL_CHAT_API_KEY']!,
  model: process.env[protocol === 'anthropic' ? 'AIPM_REAL_MODEL_NAME' : 'AIPM_REAL_CHAT_NAME']!,
  timeoutMs: 60_000,
};
if (!config.baseUrl || !config.apiKey || !config.model) throw new Error('real_model_config_required');

test(protocol + ' 通过 SDK 调用真实模型、读取用量并流式使用工具', async () => {
  const requests: Promise<Counts>[] = [];
  const server = createServer((req, res) => {
    const result = forward(req, res, config);
    requests.push(result);
    result.catch(error => console.error(error.message));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert(address && typeof address !== 'string');
    const client = new Anthropic({
      apiKey: config.apiKey, baseURL: 'http://127.0.0.1:' + address.port, maxRetries: 0,
    });
    const result = await client.messages.create({
      model: config.model, max_tokens: 96, thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: '直接回答 19+23 的结果，只输出数字。' }],
    });
    assert(result.content.some(block => block.type === 'text' && block.text.includes('42')));
    const toolRequest = {
      model: config.model, max_tokens: 256, thinking: { type: 'disabled' },
      tools: [{ name: 'search_wiki', description: '检索站内文章', input_schema: {
        type: 'object', properties: { query: { type: 'string' } }, required: ['query'],
      } }],
      messages: [{ role: 'user', content: '请使用 search_wiki 工具检索「评测集污染」的相关文章。' }],
    } satisfies Parameters<typeof client.messages.stream>[0];
    const stream = client.messages.stream(toolRequest);
    const message = await stream.finalMessage();
    const call = message.content.find(block => block.type === 'tool_use');
    assert(call && call.name === 'search_wiki');
    const chat = toChat({
      ...toolRequest, stream: true,
      messages: [...toolRequest.messages, { role: 'assistant', content: message.content }],
    }, config.model);
    assert.equal(chat.tools?.[0]?.function.name, call.name);
    assert.equal(chat.messages.at(-1)?.tool_calls?.[0]?.id, call.id);
    assert.deepEqual(JSON.parse(chat.messages.at(-1)!.tool_calls![0]!.function.arguments), call.input);
    const results = await Promise.all(requests);
    assert.equal(results.length, 2);
    assert(results.every(item => item.inputTokens > 0 && item.outputTokens > 0));
    assert(results[1]!.firstTokenMs !== undefined);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
