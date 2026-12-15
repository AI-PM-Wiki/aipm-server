import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadServiceConfig } from '../main.ts';

test('统一入口保留两类请求各自的来源、大小、并发和限流设置', () => {
  const { annotation, agent, adminIds } = loadServiceConfig({
    DEV_AUTH_BYPASS: 'true', PORT: '8787', ALLOWED_ORIGINS: 'https://aipm.ac',
    AGENT_ALLOWED_ORIGINS: 'https://aipm.ac,https://hyc.ac',
    RATE_LIMIT_MAX: '120', AGENT_RATE_LIMIT_MAX: '30',
    CONCURRENCY_LIMIT: '8', AGENT_CONCURRENCY_LIMIT: '4',
    BODY_LIMIT_BYTES: '262144', AGENT_BODY_LIMIT_BYTES: '4194304',
    QUEUE_LIMIT: '16', AGENT_QUEUE_LIMIT: '10',
  });
  assert.deepEqual(annotation.allowedOrigins, ['https://aipm.ac']);
  assert.deepEqual(agent.allowedOrigins, ['https://aipm.ac', 'https://hyc.ac']);
  assert.deepEqual([annotation.rateLimitMax, agent.rateLimitMax], [120, 30]);
  assert.deepEqual([annotation.concurrencyLimit, agent.concurrencyLimit], [8, 4]);
  assert.deepEqual([annotation.bodyLimitBytes, agent.bodyLimitBytes], [262144, 4194304]);
  assert.deepEqual([annotation.queueLimit, agent.queueLimit], [16, 10]);
  assert.equal(agent.annotationApiBase, 'http://127.0.0.1:8787');
  assert.equal(agent.annotationApiKey, annotation.apiKey);
  assert.deepEqual([...adminIds], [213062039]);
});

test('未单独设置助手参数时共用基础设置，拒绝无效的单独设置', () => {
  const env = { DEV_AUTH_BYPASS: 'true', QUEUE_WAIT_MS: '20000' };
  const { agent, annotation } = loadServiceConfig(env);
  assert.equal(agent.queueWaitMs, 20000);
  assert.equal(annotation.queueWaitMs, 20000);
  assert.throws(() => loadServiceConfig({ ...env, AGENT_QUEUE_WAIT_MS: '0' }), /QUEUE_WAIT_MS/);
});
