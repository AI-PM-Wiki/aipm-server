import { z } from 'zod';

const text = z.object({ type: z.literal('text'), text: z.string() });
const image = z.object({
  type: z.literal('image'),
  source: z.object({
    type: z.literal('base64'),
    media_type: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    data: z.string().min(1),
  }),
});
const toolCall = z.object({
  type: z.literal('tool_use'), id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()),
});
const toolResult = z.object({
  type: z.literal('tool_result'),
  tool_use_id: z.string(),
  content: z.union([z.string(), z.array(text)]).default(''),
  is_error: z.boolean().optional(),
});
const block = z.union([
  text, image, toolCall, toolResult,
  z.object({ type: z.enum(['thinking', 'redacted_thinking']) }),
]);
const request = z.object({
  system: z.union([z.string(), z.array(text)]).optional(),
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant', 'system']),
    content: z.union([z.string(), z.array(block)]),
  })).min(1),
  max_tokens: z.number().int().positive(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  stop_sequences: z.array(z.string()).optional(),
  tools: z.array(z.object({
    name: z.string(), description: z.string().optional(), input_schema: z.record(z.string(), z.unknown()),
  })).optional(),
  tool_choice: z.object({
    type: z.enum(['any', 'tool', 'auto', 'none']),
    name: z.string().optional(),
    disable_parallel_tool_use: z.boolean().optional(),
  }).optional(),
  output_config: z.object({
    format: z.object({ type: z.literal('json_schema'), schema: z.record(z.string(), z.unknown()) }).optional(),
  }).optional(),
  stream: z.boolean().default(false),
});

function asText(content: string | Array<{ text: string }>) {
  return typeof content === 'string' ? content : content.map(item => item.text).join('\n\n');
}

type ChatPart = z.infer<typeof text> | { type: 'image_url'; image_url: { url: string } };
type ChatMessage = {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string | ChatPart[] | null;
  tool_call_id?: string;
  tool_calls?: { type: 'function'; id: string; function: { name: string; arguments: string } }[];
};

function history(input: z.infer<typeof request>) {
  const output: ChatMessage[] = [];
  if (input.system) output.push({ role: 'system', content: asText(input.system) });
  for (const { role, content } of input.messages) {
    if (typeof content === 'string') {
      output.push({ role, content });
      continue;
    }
    const parts: ChatPart[] = [];
    const calls: NonNullable<ChatMessage['tool_calls']> = [];
    for (const item of content) {
      if (item.type === 'text') parts.push(item);
      if (item.type === 'image') {
        if (role !== 'user') throw new Error('invalid_image_role');
        const url = 'data:' + item.source.media_type + ';base64,' + item.source.data;
        parts.push({ type: 'image_url', image_url: { url } });
      }
      if (item.type === 'tool_use') {
        if (role !== 'assistant') throw new Error('invalid_tool_role');
        calls.push({
          id: item.id, type: 'function',
          function: { name: item.name, arguments: JSON.stringify(item.input) },
        });
      }
      if (item.type === 'tool_result') {
        if (role !== 'user') throw new Error('invalid_tool_result_role');
        output.push({
          role: 'tool', tool_call_id: item.tool_use_id,
          content: (item.is_error ? 'Tool error: ' : '') + asText(item.content),
        });
      }
    }
    if (!parts.length && !calls.length) continue;
    output.push({
      role,
      content: !parts.length ? null : parts.every(item => item.type === 'text') ? asText(parts) : parts,
      ...(calls.length ? { tool_calls: calls } : {}),
    });
  }
  return output;
}

export function toChat(raw: unknown, model: string) {
  const input = request.parse(raw);
  const choice = input.tool_choice;
  const format = input.output_config?.format;
  const reasoning = /^(?:o[1-9]|gpt-[5-9])(?:[.-]|$)/.test(model);
  const limit = reasoning ? { max_completion_tokens: input.max_tokens } : { max_tokens: input.max_tokens };
  return {
    model, messages: history(input), ...limit,
    ...(!reasoning ? { temperature: input.temperature, top_p: input.top_p, stop: input.stop_sequences } : {}),
    tools: input.tools?.length ? input.tools.map(tool => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
    })) : undefined,
    tool_choice: choice?.type === 'tool' ? { type: 'function', function: { name: choice.name } }
      : choice?.type === 'any' ? 'required' : choice?.type,
    parallel_tool_calls: choice?.disable_parallel_tool_use ? false : undefined,
    response_format: format ? { type: 'json_schema', json_schema: {
      name: 'response', schema: format.schema, strict: true,
    } } : undefined,
    stream: input.stream,
    stream_options: input.stream ? { include_usage: true } : undefined,
  };
}

const usage = z.object({
  prompt_tokens: z.number().int().nonnegative(), completion_tokens: z.number().int().nonnegative(),
});
const finish = z.enum(['stop', 'tool_calls', 'length', 'content_filter']);
const delta = z.object({
  content: z.string().nullish(), refusal: z.string().nullish(),
  tool_calls: z.array(z.object({
    index: z.number().int().nonnegative().optional(), id: z.string().nullish(),
    function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }),
  })).nullish(),
});
const reply = z.object({
  id: z.string(), model: z.string(), usage,
  choices: z.array(z.object({ message: delta, finish_reason: finish })).length(1),
});
const chunk = reply.extend({
  usage: usage.nullish(),
  choices: z.array(z.object({ delta, finish_reason: finish.nullish() })).max(1),
});

function stopReason(value: z.infer<typeof finish>) {
  return { tool_calls: 'tool_use', stop: 'end_turn', length: 'max_tokens', content_filter: 'refusal' }[value];
}

function tokens(value: z.infer<typeof usage> | null | undefined) {
  return { input_tokens: value?.prompt_tokens ?? 0, output_tokens: value?.completion_tokens ?? 0 };
}

function messageHead(id: string, model: string) {
  return { id, type: 'message', model, role: 'assistant', stop_sequence: null };
}

function callBlock(id?: string | null, name?: string | null, args?: string | null) {
  if (!id || !name) throw new Error('incomplete_tool_call');
  const input = z.record(z.string(), z.unknown()).parse(JSON.parse(args || '{}'));
  return { type: 'tool_use', id, name, input };
}

export function fromChat(raw: unknown) {
  const result = reply.parse(raw);
  const choice = result.choices[0]!;
  const content = [];
  const value = choice.message.content || choice.message.refusal;
  if (value) content.push({ type: 'text', text: value });
  for (const call of choice.message.tool_calls ?? []) {
    content.push(callBlock(call.id, call.function.name, call.function.arguments));
  }
  if (choice.finish_reason === 'tool_calls' && !choice.message.tool_calls?.length) throw new Error('missing_call');
  if (!content.length && choice.finish_reason === 'stop') throw new Error('empty_chat');
  return {
    ...messageHead(result.id, result.model), content, stop_reason: stopReason(choice.finish_reason),
    usage: tokens(result.usage),
  };
}

type PendingCall = { id: string; name: string; args: string };
export type MessageEvent = { type: string; [key: string]: unknown };

/** 多个工具调用可能交错返回。文本即时发送，工具按序完成参数校验再发送。 */
export async function* fromChatStream(packets: AsyncIterable<unknown>): AsyncGenerator<MessageEvent> {
  let started = false;
  let textOpen = false;
  let reason: z.infer<typeof finish> | undefined;
  let counts: ReturnType<typeof tokens> | undefined;
  const calls = new Map<number, PendingCall>();
  for await (const packet of packets) {
    const part = chunk.parse(packet);
    if (part.usage) counts = tokens(part.usage);
    if (!started) {
      started = true;
      yield { type: 'message_start', message: {
        ...messageHead(part.id, part.model), stop_reason: null, content: [], usage: counts ?? tokens(null),
      } };
    }
    const choice = part.choices[0];
    if (!choice) continue;
    if (reason) throw new Error('data_after_finish');
    if (choice.finish_reason) reason = choice.finish_reason;
    const value = choice.delta.content || choice.delta.refusal;
    if (value) {
      if (!textOpen) {
        textOpen = true;
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
      }
      yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } };
    }
    for (const call of choice.delta.tool_calls ?? []) {
      const index = call.index ?? 0;
      const pending = calls.get(index) ?? { id: '', name: '', args: '' };
      if (call.id) pending.id = call.id;
      if (call.function.name) pending.name += call.function.name;
      pending.args += call.function.arguments ?? '';
      calls.set(index, pending);
    }
  }
  if (!started || !reason || !counts || (reason === 'tool_calls' && !calls.size) ||
      (reason === 'stop' && !textOpen && !calls.size)) throw new Error('incomplete_chat');
  let index = 0;
  if (textOpen) yield { type: 'content_block_stop', index: index++ };
  if (reason !== 'length' && reason !== 'content_filter') {
    for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
      const block = callBlock(call.id, call.name, call.args);
      yield { type: 'content_block_start', index, content_block: { ...block, input: {} } };
      yield { type: 'content_block_delta', index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } };
      yield { type: 'content_block_stop', index: index++ };
    }
  }
  yield { type: 'message_delta', delta: { stop_reason: stopReason(reason), stop_sequence: null }, usage: counts };
  yield { type: 'message_stop' };
}
