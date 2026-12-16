import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { RequestMeter } from './bridge/index.ts';
import { PlatformError, type Platform, type ScorerInput } from './annotation-server/src/platform.ts';
import { providerEndpoint, resolveProviderAddress, validateProviderUrl } from './annotation-server/src/provider-url.ts';
import { JevJudge, buildQuestions, buildState } from './annotation-server/src/highlight/jev-provider.ts';
import { JudgeError, type HighlightJudge } from './annotation-server/src/highlight/judge.ts';

function safeFailure(error: JudgeError): string {
  const status = /^Jev HTTP (\d{3})$/.exec(error.message);
  if (status) return 'HTTP ' + status[1];
  return ['provider_address_not_public', 'provider_dns_empty', 'provider_dns_error',
    'scoring_response_too_large', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND',
    'EAI_AGAIN', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ECONNABORTED',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ENETUNREACH'].find(code => error.message.includes(code)) ?? error.code;
}

/** 将 TLS 连接固定在本次校验的公网地址，并保留域名用于证书验证。 */
async function sendScore(meter: RequestMeter, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  if (typeof input !== 'string' || typeof init?.body !== 'string' || !init.signal) {
    throw new Error('invalid_scoring_request');
  }
  const url = validateProviderUrl(input);
  const signal = init.signal;
  const { address, family } = await resolveProviderAddress(url.hostname, signal);
  const headers = new Headers(init.headers);
  headers.set('content-length', String(Buffer.byteLength(init.body)));
  const outgoing = request(url, {
    method: 'POST', signal, agent: false, family,
    headers: Object.fromEntries(headers),
    lookup: (_host, _options, cb) => cb(null, address, family),
    servername: isIP(url.hostname) || url.hostname.startsWith('[') ? '' : url.hostname,
  });
  let incoming: IncomingMessage | undefined;
  outgoing.on('error', error => incoming?.destroy(error));
  outgoing.once('finish', () => meter.sent());
  const ready = once(outgoing, 'response', { signal });
  outgoing.end(init.body);
  [incoming] = await ready as [IncomingMessage];
  const status = incoming.statusCode!;
  meter.responded(status);
  if (status < 200 || status >= 300 || status === 204 || status === 205) {
    incoming.destroy();
    const after = incoming.headers['retry-after'];
    return new Response(null, { status, headers: after ? { 'retry-after': after } : {} });
  }
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of incoming as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > 4 * 1024 * 1024) throw new Error('scoring_response_too_large');
    parts.push(part);
  }
  return new Response(Buffer.concat(parts), { status });
}

export function createScorer(model: ScorerInput, platform: Platform, feature: 'test' | 'highlight' = 'highlight'): HighlightJudge {
  if (model.protocol !== 'jev' || !model.models.includes(model.model)) {
    throw new PlatformError(400, 'invalid_config', '候选评分需要指定 Jev 服务及模型名称。');
  }
  const baseUrl = providerEndpoint(model).href;
  const name = model.model;
  const cacheNamespace = platform.providerRevision(model);
  const selected = { ...model, providerId: model.id, protocol: 'jev' as const, model: name, personal: false, cacheNamespace };
  return {
    name: 'jev', available: !!model.apiKey, cacheNamespace,
    async judge(input) {
      const meter = new RequestMeter();
      const scorer = new JevJudge({
        baseUrl, apiKey: model.apiKey, model: name, inputCostPerMtok: model.inputCostPerMtok,
        outputCostPerMtok: model.outputCostPerMtok,
        timeoutMs: model.timeoutMs, fetchImpl: (url, init) => sendScore(meter, url, init),
      });
      const { blocks } = input.chunk;
      const estimateTokens = Buffer.byteLength(JSON.stringify({
        state: buildState(input.title, input.palette, blocks),
        questions: buildQuestions(blocks, input.palette).questions,
        model: name,
      }));
      let finish: ReturnType<Platform['begin']> | undefined;
      try {
        finish = platform.begin(feature, selected, estimateTokens * model.inputCostPerMtok / 1_000_000);
        const result = await scorer.judge(input);
        finish({ ok: true, ...result.usage,
          usageStatus: result.usage?.inputTokens === undefined ? meter.usageStatus : 'reported' });
        return result;
      } catch (err) {
        if (err instanceof PlatformError) throw new JudgeError(err.code, err.message);
        const usage = err instanceof JudgeError ? err.usage : undefined;
        finish?.({ ok: false, ...usage, errorCode: err instanceof JudgeError ? err.code : 'scoring_failed',
          usageStatus: usage?.inputTokens === undefined ? meter.usageStatus : 'reported' });
        throw err;
      }
    },
  };
}

export async function testScorer(model: ScorerInput, platform: Platform): Promise<void> {
  const scorer = createScorer(model, platform, 'test');
  try {
    await scorer.judge({
      title: 'AI 产品评估', page: '/ai/evaluation/', totalChunks: 1,
      chunk: { index: 0, blocks: [{ id: 'b1', text: '评测集要与生产链路隔离，定期轮换新增。' }] },
      palette: [{ id: 'yellow', label: '方法', when: '可复用的操作方法' },
        { id: 'green', label: '结论', when: '关键结论' }],
    });
  } catch (err) {
    if (!(err instanceof JudgeError)) throw err;
    if (err.code === 'jev_access_denied') {
      throw new PlatformError(502, err.code,
        'Jev 拒绝了评分请求（' + safeFailure(err) + '）。请检查密钥和账号的模型访问权限。');
    }
    const limited = err.code === 'rate_limited' || err.code === 'budget_exhausted';
    throw new PlatformError(limited ? 429 : 502, err.code,
      limited ? '请求频率或用量已达上限。' : '评分失败（' + safeFailure(err) + '），请检查 Jev 地址、模型和密钥。');
  }
}
