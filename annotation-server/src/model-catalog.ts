import { once } from 'node:events';
import { get } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { PlatformError } from './platform-error.ts';
import { providerConnection, providerEndpoint, validateProviderUrl } from './provider-url.ts';

type Credentials = { protocol: 'anthropic' | 'openai' | 'jev'; baseUrl: string; apiKey: string };
export const isJev = (id: string) => /^(?:typesafe\/)?jev(?:[-_.]|$)/i.test(id);
const modelId = z.string().trim().min(1).max(160).regex(/^[^\p{C}]+$/u);
const label = z.string().trim().min(1).max(180).regex(/^[^\p{C}]+$/u);
const modelEntry = z.object({
  id: modelId, display_name: z.unknown().optional(), name: z.unknown().optional(), owned_by: z.unknown().optional(),
  supported_endpoint_types: z.unknown().optional(), architecture: z.unknown().optional(),
});
const list = z.object({
  data: z.array(z.unknown()).max(10000),
  has_more: z.boolean().optional(), last_id: modelId.nullish(),
});
const nonChat = new Set(['image-generation', 'openai-video', 'embeddings', 'jina-rerank']);
type CatalogModel = { id: string; name?: string; owner?: string };

export function modelEndpoint(config: Pick<Credentials, 'protocol' | 'baseUrl'>) {
  const url = providerEndpoint(config);
  url.pathname = url.pathname.replace(/\/(?:messages|chat\/completions|systemone)$/, '/models');
  if (url.origin === 'https://api.deepseek.com' && url.pathname === '/anthropic/v1/models') {
    url.pathname = '/v1/models';
  }
  return url;
}

export async function readLimited(stream: AsyncIterable<Uint8Array>, bytes: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > bytes) throw new PlatformError(502, 'catalog_size', '服务返回的数据超过大小限制。');
    chunks.push(chunk);
  }
  return new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks));
}

export async function providerJson(url: URL, headers: Record<string, string>, signal: AbortSignal) {
  const request = get(url, {
    ...await providerConnection(url, signal),
    headers: { accept: 'application/json', ...headers },
  });
  let response: IncomingMessage | undefined;
  request.on('error', error => response?.destroy(error));
  try {
    [response] = await once(request, 'response', { signal }) as [IncomingMessage];
    const status = response.statusCode!;
    if (status !== 200) {
      const detail = status === 401 || status === 403 ? '请检查密钥和访问权限。'
        : status === 404 ? '请检查服务地址和协议。' : '请稍后重试。';
      throw new PlatformError(status === 429 ? 429 : 502, 'catalog_status',
        '服务返回 HTTP ' + status + '，' + detail);
    }
    return JSON.parse(await readLimited(response, 8 * 1024 * 1024)) as unknown;
  } finally {
    response?.destroy();
    request.destroy();
  }
}

const pricingEntry = z.object({
  model_name: modelId, supported_endpoint_types: z.array(z.string()).optional(),
});

export async function publicCatalog(config: Pick<Credentials, 'baseUrl' | 'protocol'>, cancelled?: AbortSignal) {
  let url: URL;
  try { url = new URL('/api/pricing', validateProviderUrl(config.baseUrl)); }
  catch { throw new PlatformError(400, 'invalid_config', '需要公网 HTTPS 模型服务地址。'); }
  const deadline = AbortSignal.timeout(15000);
  const signal = cancelled ? AbortSignal.any([deadline, cancelled]) : deadline;
  const models = new Set<string>();
  try {
    const page = list.parse(await providerJson(url, {}, signal));
    for (const item of page.data) {
      const entry = pricingEntry.safeParse(item);
      if (!entry.success) continue;
      const { model_name: id, supported_endpoint_types: protocols } = entry.data;
      if (isJev(id) !== (config.protocol === 'jev')) continue;
      if (config.protocol !== 'jev' && protocols?.length && !protocols.includes(config.protocol)) continue;
      models.add(id);
    }
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw new PlatformError(502, 'invalid_catalog', '无法读取此服务的 New API 公开目录。');
  }
  if (!models.size) throw new PlatformError(422, 'empty_catalog', '公开目录没有列出符合当前协议的模型。');
  return { endpoint: url.href, models: [...models].sort().map(id => ({ id })) };
}

export function catalogPage(value: unknown, key: string) {
  const page = list.parse(value);
  const models: CatalogModel[] = [];
  for (const item of page.data) {
    const parsed = modelEntry.safeParse(item);
    if (!parsed.success) continue;
    const { id, name, display_name, owned_by, supported_endpoint_types: types, architecture } = parsed.data;
    if (Array.isArray(types) && nonChat.has(types[0])) continue;
    const outputs = z.object({ output_modalities: z.array(z.string()) }).safeParse(architecture);
    if (outputs.success && !outputs.data.output_modalities.includes('text')) continue;
    const display = label.safeParse(display_name ?? name).data;
    const owner = label.safeParse(owned_by).data;
    if (key && [id, display, owner].some(field => field?.includes(key))) {
      throw new PlatformError(502, 'invalid_catalog', '服务返回了无效的模型信息。');
    }
    models.push({ id, name: display, owner });
  }
  return { models, next: page.has_more ? modelId.parse(page.last_id) : null };
}

export async function discoverModels(config: Credentials, cancelled?: AbortSignal) {
  try { validateProviderUrl(config.baseUrl); }
  catch { throw new PlatformError(400, 'invalid_config', '需要公网 HTTPS 模型服务地址。'); }
  const url = modelEndpoint(config);
  const endpoint = url.href;
  const deadline = AbortSignal.timeout(15_000);
  const signal = cancelled ? AbortSignal.any([deadline, cancelled]) : deadline;
  const headers: Record<string, string> = config.protocol !== 'anthropic' || url.origin === 'https://api.deepseek.com'
    ? { authorization: 'Bearer ' + config.apiKey }
    : { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' };
  const models = new Map<string, CatalogModel>();
  const cursors = new Set<string>();
  try {
    while (true) {
      const page = catalogPage(await providerJson(url, headers, signal), config.apiKey);
      for (const entry of page.models) {
        if (isJev(entry.id) === (config.protocol === 'jev')) models.set(entry.id, entry);
      }
      if (!page.next) break;
      if (cursors.size >= 19 || cursors.has(page.next) || models.size >= 10000) {
        throw new PlatformError(502, 'invalid_pagination', '无法完整获取分页模型列表。');
      }
      cursors.add(page.next);
      url.searchParams.set('after_id', page.next);
    }
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    if (deadline.aborted) throw new PlatformError(504, 'catalog_timeout', '获取模型超时，请稍后重试。');
    throw new PlatformError(502, 'invalid_catalog', '无法读取模型列表，请确认服务支持此协议的模型查询。');
  }
  if (!models.size) throw new PlatformError(422, 'empty_catalog', config.protocol === 'jev'
    ? '服务没有列出 Jev 模型，请核对访问权限或手动填写模型 ID。' : '服务没有返回可用的文本模型。');
  return { endpoint, models: [...models.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}
