import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { createParser } from 'eventsource-parser';
import { z } from 'zod';
import { resolveProviderAddress, providerEndpoint } from '../annotation-server/src/provider-url.ts';
import { fromChat, fromChatStream, toChat, type MessageEvent } from './chat.ts';

export interface ModelConfig {
  protocol: 'anthropic' | 'openai';
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export type Counts = { inputTokens: number; outputTokens: number; firstTokenMs?: number };

const requestBody = z.looseObject({
  messages: z.array(z.unknown()).min(1), stream: z.boolean().optional(), max_tokens: z.number().int().positive(),
});
const event = z.looseObject({ type: z.string() });
const usage = z.object({
  input_tokens: z.number().int().nonnegative().optional(),
  cache_read_input_tokens: z.number().int().nonnegative().optional(),
  cache_creation_input_tokens: z.number().int().nonnegative().optional(),
  output_tokens: z.number().int().nonnegative().optional(),
});

export const endpoint = providerEndpoint;

async function* readBytes(stream: IncomingMessage, maxBytes: number) {
  let size = 0;
  for await (const part of stream as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > maxBytes) throw new Error('model_body_limit');
    yield part;
  }
}

async function readJson(stream: IncomingMessage) {
  const parts: Buffer[] = [];
  for await (const part of readBytes(stream, 16 * 1024 * 1024)) parts.push(part);
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(parts))) as unknown;
}

async function* packets(stream: IncomingMessage, chat: boolean): AsyncGenerator<MessageEvent> {
  const decoder = new TextDecoder('utf8', { fatal: true });
  const values: string[] = [];
  const parser = createParser({
    onEvent: item => values.push(item.data),
    maxBufferSize: 8 * 1024 * 1024,
    onError: error => { throw error; },
  });
  for await (const bytes of readBytes(stream, 32 * 1024 * 1024)) {
    parser.feed(decoder.decode(bytes, { stream: true }));
    for (const data of values) {
      if (chat && data === '[DONE]') return;
      const packet = JSON.parse(data);
      if (packet?.error) throw new Error('upstream_stream_error');
      yield chat ? packet : event.parse(packet);
    }
    values.length = 0;
  }
  parser.feed(decoder.decode());
}

function updateUsage(result: Counts) {
  let prior: z.infer<typeof usage> = {};
  return (raw: unknown) => {
    if (raw === undefined) return;
    prior = { ...prior, ...usage.parse(raw) };
    result.inputTokens = (prior.input_tokens ?? 0) + (prior.cache_read_input_tokens ?? 0)
      + (prior.cache_creation_input_tokens ?? 0);
    result.outputTokens = prior.output_tokens ?? 0;
  };
}

async function sendStream(incoming: IncomingMessage, res: ServerResponse, chat: boolean,
  signal: AbortSignal, start: number, counts: Counts) {
  const track = updateUsage(counts);
  const source = packets(incoming, chat);
  const events = chat ? fromChatStream(source) : source;
  for await (const item of events) {
    if (item.type === 'error') throw new Error('model_stream_error');
    if (item.type === 'message_start') track(z.object({ usage }).parse(item.message).usage);
    if (item.type === 'message_delta') track(item.usage);
    if (item.type === 'content_block_delta') counts.firstTokenMs ??= Date.now() - start;
    if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    if (!/^[a-z_]+$/.test(item.type)) throw new Error('invalid_event');
    if (!res.write('event: ' + item.type + '\ndata: ' + JSON.stringify(item) + '\n\n')) {
      await once(res, 'drain', { signal });
    }
    if (item.type === 'message_stop') {
      res.end();
      return;
    }
  }
  throw new Error('model_stream_interrupted');
}

async function upstream(req: IncomingMessage, config: ModelConfig, signal: AbortSignal,
  body: z.infer<typeof requestBody>) {
  const url = endpoint(config);
  const chat = config.protocol === 'openai';
  const payload = Buffer.from(JSON.stringify(chat ? toChat(body, config.model) : { ...body, model: config.model }));
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': String(payload.length),
    accept: body.stream ? 'text/event-stream' : 'application/json',
  };
  if (chat) {
    headers.authorization = 'Bearer ' + config.apiKey;
  } else {
    headers['x-api-key'] = config.apiKey;
    headers['anthropic-version'] = '2023-06-01';
    const beta = req.headers['anthropic-beta'];
    if (typeof beta === 'string') headers['anthropic-beta'] = beta;
  }
  const { address, family } = await resolveProviderAddress(url.hostname, signal);
  const outgoing = request(url, {
    method: 'POST', agent: false, signal, headers,
    family,
    lookup: (_host, _options, cb) => cb(null, address, family),
    servername: isIP(url.hostname) || url.hostname.startsWith('[') ? '' : url.hostname,
  });
  let incoming: IncomingMessage | undefined;
  outgoing.on('error', error => incoming?.destroy(error));
  const ready = once(outgoing, 'response', { signal });
  outgoing.end(payload);
  [incoming] = await ready as [IncomingMessage];
  return { incoming, stream: body.stream, chat };
}

export async function forward(req: IncomingMessage, res: ServerResponse, config: ModelConfig,
  reserve?: (bytes: number, maxTokens: number) => void): Promise<Counts> {
  const start = Date.now();
  const request = requestBody.parse(await readJson(req));
  reserve?.(Buffer.byteLength(JSON.stringify(request)), request.max_tokens);
  const disconnect = new AbortController();
  const timeout = AbortSignal.timeout(config.timeoutMs);
  const signal = AbortSignal.any([disconnect.signal, timeout]);
  const cancel = () => disconnect.abort();
  req.once('aborted', cancel);
  res.once('close', cancel);
  const counts: Counts = { inputTokens: 0, outputTokens: 0 };
  let status = 502;
  let incoming: IncomingMessage | undefined;
  try {
    const result = await upstream(req, config, signal, request);
    incoming = result.incoming;
    if (incoming.statusCode !== 200) {
      if (incoming.statusCode && incoming.statusCode >= 400) status = incoming.statusCode;
      throw new Error('upstream_status');
    }
    if (result.stream) {
      await sendStream(incoming, res, result.chat, signal, start, counts);
    } else {
      const body = await readJson(incoming);
      const message = result.chat ? fromChat(body) : z.looseObject({
        type: z.literal('message'), content: z.array(z.unknown()), usage,
      }).parse(body);
      updateUsage(counts)(message.usage);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(message));
    }
    return counts;
  } catch {
    if (timeout.aborted) status = 504;
    const code = disconnect.signal.aborted ? 'model_cancelled' : 'model_upstream_' + status;
    if (!res.destroyed && !res.writableEnded) {
      const type = status === 429 ? 'rate_limit_error' : status === 400 ? 'invalid_request_error' : 'api_error';
      const body = JSON.stringify({ type: 'error', error: { type, message: code } });
      if (res.headersSent) {
        res.end('event: error\ndata: ' + body + '\n\n');
      } else {
        const retry = incoming?.headers['retry-after'];
        if (status === 429 && retry && /^\d{1,6}$/.test(retry)) res.setHeader('retry-after', retry);
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(body);
      }
    }
    throw new Error(code);
  } finally {
    req.off('aborted', cancel);
    res.off('close', cancel);
    incoming?.destroy();
    disconnect.abort();
  }
}
