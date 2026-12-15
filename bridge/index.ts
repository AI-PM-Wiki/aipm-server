import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { request } from 'node:https';
import { createParser } from 'eventsource-parser';
import { z } from 'zod';
import { providerConnection, providerEndpoint } from '../annotation-server/src/provider-url.ts';
import type { UsageStatus } from '../annotation-server/src/platform.ts';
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
const messageUsage = z.object({ usage });
const chatUsage = z.object({ usage: z.object({
  prompt_tokens: z.number().int().nonnegative(), completion_tokens: z.number().int().nonnegative(),
  prompt_cache_hit_tokens: z.number().int().nonnegative().nullish(),
  prompt_tokens_details: z.object({ cached_tokens: z.number().int().nonnegative().nullish() }).nullish(),
}).nullish() });

export class RequestMeter implements Counts {
  usageStatus: UsageStatus = 'unsent';
  inputTokens = 0;
  outputTokens = 0;
  cacheReadTokens = 0;
  cacheWriteTokens = 0;
  firstTokenMs?: number;
  #prior: z.infer<typeof usage> = {};

  sent() {
    if (this.usageStatus === 'unsent') this.usageStatus = 'unknown';
  }

  responded(status: number) {
    this.usageStatus = (status >= 300 && status < 500 && status !== 408) || status === 529 ? 'rejected' : 'unknown';
  }

  track(raw: unknown, final: boolean) {
    if (raw == null) return;
    const counters = usage.parse(raw);
    this.#prior = { ...this.#prior, ...counters };
    this.cacheReadTokens = this.#prior.cache_read_input_tokens ?? 0;
    this.cacheWriteTokens = this.#prior.cache_creation_input_tokens ?? 0;
    this.inputTokens = (this.#prior.input_tokens ?? 0) + this.cacheReadTokens + this.cacheWriteTokens;
    this.outputTokens = this.#prior.output_tokens ?? 0;
    if (final && this.#prior.input_tokens !== undefined && counters.output_tokens !== undefined) {
      this.usageStatus = 'reported';
    }
  }

  trackChat(raw: unknown) {
    const { usage } = chatUsage.parse(raw);
    if (usage) {
      const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0;
      this.track({ input_tokens: usage.prompt_tokens - cached, cache_read_input_tokens: cached,
        output_tokens: usage.completion_tokens }, true);
    }
  }
}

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

async function* packets(stream: IncomingMessage, chat: boolean, meter: RequestMeter): AsyncGenerator<MessageEvent> {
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
      if (chat) meter.trackChat(packet);
      yield chat ? packet : event.parse(packet);
    }
    values.length = 0;
  }
  parser.feed(decoder.decode());
}

async function sendStream(incoming: IncomingMessage, res: ServerResponse, chat: boolean,
  signal: AbortSignal, start: number, meter: RequestMeter) {
  const source = packets(incoming, chat, meter);
  const events = chat ? fromChatStream(source) : source;
  for await (const item of events) {
    if (item.type === 'error') throw new Error('model_stream_error');
    if (!chat && item.type === 'message_start') meter.track(messageUsage.parse(item.message).usage, false);
    if (!chat && item.type === 'message_delta') meter.track(item.usage, true);
    if (item.type === 'content_block_delta') meter.firstTokenMs ??= Date.now() - start;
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
  stream: boolean | undefined, payload: Buffer, meter: RequestMeter) {
  const url = endpoint(config);
  const chat = config.protocol === 'openai';
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': String(payload.length),
    accept: stream ? 'text/event-stream' : 'application/json',
  };
  if (chat) {
    headers.authorization = 'Bearer ' + config.apiKey;
  } else {
    headers['x-api-key'] = config.apiKey;
    headers['anthropic-version'] = '2023-06-01';
    const beta = req.headers['anthropic-beta'];
    if (typeof beta === 'string') headers['anthropic-beta'] = beta;
  }
  const outgoing = request(url, {
    method: 'POST', headers, ...await providerConnection(url, signal),
  });
  let incoming: IncomingMessage | undefined;
  outgoing.on('error', error => incoming?.destroy(error));
  outgoing.once('finish', () => meter.sent());
  const ready = once(outgoing, 'response', { signal });
  outgoing.end(payload);
  [incoming] = await ready as [IncomingMessage];
  meter.responded(incoming.statusCode!);
  return { incoming, stream, chat };
}

export async function forward(req: IncomingMessage, res: ServerResponse, config: ModelConfig,
  reserve?: (bytes: number, maxTokens: number) => void, meter = new RequestMeter()): Promise<Counts> {
  const start = Date.now();
  const input = requestBody.parse(await readJson(req));
  const payload = Buffer.from(JSON.stringify(config.protocol === 'openai'
    ? toChat(input, config.model) : { ...input, model: config.model }));
  reserve?.(payload.length, input.max_tokens);
  const disconnect = new AbortController();
  const timeout = AbortSignal.timeout(config.timeoutMs);
  const signal = AbortSignal.any([disconnect.signal, timeout]);
  const cancel = () => disconnect.abort();
  req.once('aborted', cancel);
  res.once('close', cancel);
  let status = 502;
  let incoming: IncomingMessage | undefined;
  try {
    const result = await upstream(req, config, signal, input.stream, payload, meter);
    incoming = result.incoming;
    if (incoming.statusCode !== 200) {
      if (incoming.statusCode && incoming.statusCode >= 400) status = incoming.statusCode;
      throw new Error('upstream_status');
    }
    if (result.stream) {
      await sendStream(incoming, res, result.chat, signal, start, meter);
    } else {
      const body = await readJson(incoming);
      if (result.chat) meter.trackChat(body);
      else meter.track(messageUsage.parse(body).usage, true);
      const message = result.chat ? fromChat(body) : z.looseObject({
        type: z.literal('message'), content: z.array(z.unknown()), usage,
      }).parse(body);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(message));
    }
    return meter;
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
