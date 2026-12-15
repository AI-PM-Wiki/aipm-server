import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { resolveProviderAddress, validateProviderUrl } from '../../annotation-server/src/provider-url.ts';
import { endpoint } from '../index.ts';

test('模型地址只允许没有凭据和查询参数的公网 HTTPS 服务', async () => {
  for (const host of ['localhost', 'localhost.', '127.0.0.1', '0x7f000001', '169.254.169.254',
    '192.168.0.1', '10.0.0.1', '172.30.0.1', '[::1]', '[::ffff:7f00:1]', '[fc00::1]', '[fe80::1]',
    '198.18.0.228', '[2001:2::df]']) {
    assert.throws(() => validateProviderUrl('https://' + host));
  }
  assert.throws(() => validateProviderUrl('http://api.deepseek.com'));
  assert.throws(() => validateProviderUrl('https://account@api.deepseek.com'));
  assert.throws(() => validateProviderUrl('https://api.deepseek.com/?key'));
  await assert.rejects(resolveProviderAddress('127.0.0.1'));
  await assert.rejects(resolveProviderAddress('[::ffff:169.254.169.254]'));
  assert.deepEqual(await resolveProviderAddress('1.1.1.1'), { address: '1.1.1.1', family: 4 });
});

test('兼容两种协议的服务根地址与版本路径', () => {
  assert.equal(endpoint({ protocol: 'anthropic', baseUrl: 'https://api.deepseek.com/anthropic' }).pathname,
    '/anthropic/v1/messages');
  assert.equal(endpoint({ protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1/' }).pathname,
    '/v1/chat/completions');
  assert.equal(endpoint({ protocol: 'openai', baseUrl: 'https://api.deepseek.com/chat/completions' }).pathname,
    '/chat/completions');
});
