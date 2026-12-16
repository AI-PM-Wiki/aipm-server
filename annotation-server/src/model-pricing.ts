import { load } from 'cheerio';
import calendar from 'chinese-days';
import { z } from 'zod';
import { isJev, providerJson, readLimited } from './model-catalog.ts';
import { tieredPrice } from './new-api-tiers.ts';
import { PlatformError } from './platform-error.ts';
import { validateProviderUrl } from './provider-url.ts';

const amount = z.number().min(0).max(1_000_000);
const unitSchema = z.object({
  inputCostPerMtok: amount, outputCostPerMtok: amount,
  cacheReadCostPerMtok: amount.optional(), cacheWriteCostPerMtok: amount.optional(),
});
const model = z.string().trim().min(1).max(160).regex(/^[^\p{C}]+$/u);
export const manualRate = unitSchema.extend({ model });
const vendorId = z.string().regex(/^[\w.-]{1,96}$/);
export const priceSettings = z.discriminatedUnion('source', [
  z.object({ source: z.literal('deepseek') }).strict(),
  z.object({ source: z.literal('openrouter') }).strict(),
  z.object({ source: z.literal('newapi') }).strict(),
  z.object({ source: z.literal('modelsdev'), vendor: vendorId.optional() }).strict(),
  z.object({ source: z.literal('basellm'), vendor: vendorId.optional() }).strict(),
]);
const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
const windowSchema = unitSchema.extend({
  days: z.array(z.enum(weekdays)).optional(),
  start: z.number().int().min(0).max(2359).optional(),
  end: z.number().int().min(0).max(2400).optional(),
  excludeChineseHolidays: z.boolean().optional(),
  minTokens: z.number().int().nonnegative().optional(),
});
const modelRate = manualRate.extend({ tiers: z.array(windowSchema).max(64).optional(),
  vendor: vendorId.optional(), sourceModel: model.optional() });
export const bookSchema = z.object({
  updatedAt: z.iso.datetime(), rates: z.array(modelRate), missing: z.array(model),
});
const lookupSchema = z.object({
  protocol: z.enum(['jev', 'openai', 'anthropic']).optional(),
  baseUrl: z.string().max(512), priceSync: priceSettings, models: z.array(model).min(1).max(100),
});
export type UnitPrice = z.infer<typeof unitSchema>;
export type ModelRate = z.infer<typeof modelRate>;
export type PriceBook = z.infer<typeof bookSchema>;
type Request = z.infer<typeof lookupSchema>;
type Rates = Map<string, ModelRate>;

export function hasQuote(rate: ModelRate, source: Request['priceSync']['source']) {
  return rate.inputCostPerMtok > 0 || rate.outputCostPerMtok > 0 ||
    (source === 'openrouter' && (rate.sourceModel ?? rate.model).endsWith(':free'));
}

export function unitPrice(rate: ModelRate, date: Date, tokens: number) {
  const day = weekdays[date.getUTCDay()]!;
  const time = date.getUTCHours() * 100 + date.getUTCMinutes();
  let best: z.infer<typeof windowSchema> | undefined;
  for (const tier of rate.tiers ?? []) {
    if (tier.days && !tier.days.includes(day)) continue;
    if (tier.excludeChineseHolidays && calendar.isHoliday(date.toISOString().slice(0, 10))) continue;
    if (tier.minTokens !== undefined && tokens < tier.minTokens) continue;
    const start = tier.start ?? 0;
    const end = tier.end ?? 2400;
    if (start < end ? time < start || time >= end : time < start && time >= end) continue;
    if (!best || (tier.minTokens ?? 0) > (best.minTokens ?? 0)) best = tier;
  }
  return unitSchema.parse(best ?? rate);
}

export function usageCharge(price: UnitPrice, input: number, output: number, read = 0, write = 0) {
  const cached = Math.min(read, input);
  const created = Math.min(write, input - cached);
  return ((input - cached - created) * price.inputCostPerMtok + output * price.outputCostPerMtok +
    cached * (price.cacheReadCostPerMtok ?? price.inputCostPerMtok) +
    created * (price.cacheWriteCostPerMtok ?? price.inputCostPerMtok)) / 1_000_000;
}

function invalid(): never {
  throw new PlatformError(502, 'invalid_prices', '价格来源的数据格式或计费规则已变更，请核对后再同步。');
}

export function deepSeekPrices(html: string): Rates {
  const $ = load(html);
  const article = $('article');
  const rule = article.text().replace(/\s+/g, ' ');
  if (!rule.includes('01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday, excluding Chinese public holidays')) invalid();
  const table = article.find('table').first();
  table.find('sup').remove();
  const rows = table.find('tr').toArray().map(row =>
    $(row).children('td,th').toArray().map(cell => $(cell).text().trim()));
  const ids = rows.find(row => row[0] === 'MODEL')?.slice(1);
  if (!ids?.length || new Set(ids).size !== ids.length) invalid();
  function prices(label: string) {
    const index = rows.findIndex(row => row.includes(label));
    const read = (row: string[] | undefined, period: string) => {
      if (!row?.includes(period)) invalid();
      const values = row.slice(row.indexOf(period) + 1);
      if (values.length !== ids!.length) invalid();
      return values.map(value => {
        if (!/^\$\d+(?:\.\d+)?$/.test(value)) invalid();
        return amount.parse(Number(value.slice(1)));
      });
    };
    return [read(rows[index], 'OFF-PEAK'), read(rows[index + 1], 'PEAK')] as const;
  }
  const hits = prices('1M INPUT TOKENS(CACHE HIT)');
  const misses = prices('1M INPUT TOKENS(CACHE MISS)');
  const outputs = prices('1M OUTPUT TOKENS');
  const result: Rates = new Map();
  ids.forEach((id, index) => {
    const peak = {
      inputCostPerMtok: misses[1][index], outputCostPerMtok: outputs[1][index], cacheReadCostPerMtok: hits[1][index],
      excludeChineseHolidays: true, days: weekdays.slice(1, 6),
    };
    result.set(id, modelRate.parse({
      model: id, inputCostPerMtok: misses[0][index], outputCostPerMtok: outputs[0][index],
      cacheReadCostPerMtok: hits[0][index], tiers: [
        { ...peak, start: 100, end: 400 }, { ...peak, start: 600, end: 1000 },
      ],
    }));
  });
  return result;
}

const tokenAmount = z.string().regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/)
  .transform(value => Number((Number(value) * 1_000_000).toPrecision(12))).pipe(amount);
const routerCost = z.object({
  prompt: tokenAmount, completion: tokenAmount, input_cache_read: tokenAmount.optional(),
  input_cache_write: tokenAmount.optional(),
});
const routerEntry = z.object({
  id: model, pricing: routerCost.extend({
    overrides: z.array(routerCost.extend({
      min_prompt_tokens: z.number().int().nonnegative().optional(), utc_days: z.array(z.enum(weekdays)).optional(),
      utc_start: windowSchema.shape.start, utc_end: windowSchema.shape.end,
    })).max(64).optional(),
  }),
});
const routerUnits = (cost: z.infer<typeof routerCost>) => ({
  inputCostPerMtok: cost.prompt, outputCostPerMtok: cost.completion,
  cacheReadCostPerMtok: cost.input_cache_read, cacheWriteCostPerMtok: cost.input_cache_write,
});
const dataList = z.object({ data: z.array(z.unknown()).max(30000) });

export function openRouterPrices(body: unknown): Rates {
  const result: Rates = new Map();
  for (const value of dataList.parse(body).data) {
    const entry = routerEntry.safeParse(value);
    if (!entry.success) continue;
    const { id, pricing } = entry.data;
    const tiers = pricing.overrides?.map(item => ({
      ...routerUnits(item), days: item.utc_days, start: item.utc_start, end: item.utc_end,
      minTokens: item.min_prompt_tokens,
    }));
    result.set(id, { model: id, ...routerUnits(pricing), tiers });
  }
  return result;
}

const newApiEntry = z.object({
  model_name: model, quota_type: z.literal(0), model_ratio: amount, completion_ratio: amount,
  cache_ratio: amount.nullish(), create_cache_ratio: amount.nullish(),
  billing_mode: z.string().nullish(), billing_expr: z.string().max(2048).nullish(),
  billing_plugin_variants: z.array(z.object({
    plugin_key: z.string(), billing_mode: z.string(), billing_expr: z.string().max(2048),
  })).nullish(),
});

export function newApiPrices(body: unknown, protocol?: Request['protocol']): Rates {
  const result: Rates = new Map();
  for (const value of dataList.parse(body).data) {
    const entry = newApiEntry.safeParse(value);
    if (!entry.success) continue;
    const item = entry.data;
    const jev = protocol === 'jev';
    if (isJev(item.model_name) !== jev) continue;
    const rule = jev ? item.billing_plugin_variants?.find(v => v.plugin_key === 'typesafe') : item;
    if (rule?.billing_mode === 'tiered_expr' && rule.billing_expr) {
      const rate = modelRate.safeParse(tieredPrice(item.model_name, rule.billing_expr, jev));
      if (rate.success) result.set(item.model_name, rate.data);
      continue;
    }
    if (item.billing_expr || item.billing_mode === 'tiered_expr' || jev && item.billing_plugin_variants?.length) continue;
    const input = item.model_ratio * 2;
    const price = modelRate.safeParse({
      model: item.model_name, inputCostPerMtok: input, outputCostPerMtok: input * item.completion_ratio,
      cacheReadCostPerMtok: item.cache_ratio == null ? undefined : input * item.cache_ratio,
      cacheWriteCostPerMtok: item.create_cache_ratio == null ? undefined : input * item.create_cache_ratio,
    });
    if (price.success) result.set(price.data.model, price.data);
  }
  return result;
}

const vendor = z.object({ name: z.string().max(180), models: z.record(z.string(), z.unknown()),
  subscription: z.literal(false).optional() });
const tokenCost = z.object({
  input: amount, output: amount, cache_read: amount.optional(), cache_write: amount.optional(),
});
const hours = z.string().transform(range => range.split('-'))
  .pipe(z.tuple([z.iso.time({ precision: -1 }), z.iso.time({ precision: -1 })]))
  .transform(pair => pair.map(value => Number(value.replace(':', ''))));
const vendorModel = z.object({ cost: tokenCost.extend({
  currency: z.string().optional(),
  context_over_200k: tokenCost.optional(),
  tiers: z.array(tokenCost.extend({ tier: z.object({ size: z.number().int().positive(), type: z.literal('context') }) })).optional(),
  schedule: z.object({ timezone: z.literal('UTC'), windows: z.array(tokenCost.extend({
    hours: z.array(hours), weekdays: z.array(z.number().int().min(0).max(6)).optional(),
  })) }).optional(),
}) });
export function vendorPrices(data: unknown, id: string, exchange: Record<string, number> = {}): Rates {
  if (!data || typeof data !== 'object' || !Object.hasOwn(data, id)) invalid();
  const provider = vendor.parse(Reflect.get(data, id));
  const result: Rates = new Map();
  for (const [name, item] of Object.entries(provider.models)) {
    const entry = vendorModel.safeParse(item);
    if (!entry.success) continue;
    const cost = entry.data.cost;
    const divisor = !cost.currency || cost.currency === 'USD' ? 1 : exchange[cost.currency];
    if (!divisor || !Number.isFinite(divisor) || divisor <= 0) continue;
    const usd = (value: z.infer<typeof tokenCost>) => ({
      inputCostPerMtok: value.input / divisor, outputCostPerMtok: value.output / divisor,
      cacheReadCostPerMtok: value.cache_read === undefined ? undefined : value.cache_read / divisor,
      cacheWriteCostPerMtok: value.cache_write === undefined ? undefined : value.cache_write / divisor,
    });
    const tiers: z.infer<typeof windowSchema>[] = [];
    if (cost.tiers?.length) {
      for (const part of cost.tiers) tiers.push({ ...usd(part), minTokens: part.tier.size + 1 });
    } else if (cost.context_over_200k) {
      tiers.push({ ...usd(cost.context_over_200k), minTokens: 200001 });
    }
    for (const period of cost.schedule?.windows ?? []) {
      for (const [start, end] of period.hours) {
        tiers.push({ ...usd(period), start, end, days: period.weekdays?.map(n => weekdays[n]!),
          excludeChineseHolidays: id === 'deepseek' });
      }
    }
    result.set(name, { model: name, ...usd(cost), tiers: tiers.length ? tiers : undefined });
  }
  return result;
}

const families: [RegExp, string][] = [
  [/^(?:gpt-|chatgpt-|o[134](?:-|$)|codex-)/, 'openai'], [/^claude-/, 'anthropic'],
  [/^deepseek-/, 'deepseek'], [/^gemini-/, 'google'], [/^grok-/, 'xai'], [/^kimi-/, 'moonshotai'],
  [/^qwen/, 'alibaba'], [/^mistral-/, 'mistral'], [/^glm-/, 'zai'], [/^minimax-/, 'minimax'],
];

function referencePrices(data: unknown, models: string[], selected?: string, exchange?: Record<string, number>): Rates {
  if (!data || typeof data !== 'object') invalid();
  const result: Rates = new Map();
  const catalogs = new Map<string, Rates>();
  if (selected) catalogs.set(selected, vendorPrices(data, selected, exchange));
  for (const id of models) {
    const slash = id.indexOf('/');
    const prefix = slash > 0 ? id.slice(0, slash) : undefined;
    const name = id.slice(slash + 1);
    const owner = selected ?? prefix ?? families.find(([pattern]) => pattern.test(name.toLowerCase()))?.[1];
    if (owner && (!vendorId.safeParse(owner).success || !Object.hasOwn(data, owner))) continue;
    const candidates: ModelRate[] = [];
    for (const key of owner ? [owner] : Object.keys(data)) {
      if (!catalogs.has(key)) {
        const entry = Reflect.get(data, key);
        if (!vendorId.safeParse(key).success || !entry?.models || entry.subscription ||
            !(Object.hasOwn(entry.models, id) || Object.hasOwn(entry.models, name))) continue;
        catalogs.set(key, vendorPrices(data, key, exchange));
      }
      const rates = catalogs.get(key)!;
      const price = rates.get(id) ?? (prefix === key ? rates.get(name) : undefined);
      if (price && (price.inputCostPerMtok || price.outputCostPerMtok)) {
        candidates.push({ ...price, vendor: key, sourceModel: price.model, model: id });
      }
      if (candidates.length > 1) break;
    }
    if (candidates.length === 1) result.set(id, candidates[0]!);
  }
  return result;
}

const urls = {
  deepseek: 'https://api-docs.deepseek.com/quick_start/pricing/',
  openrouter: 'https://openrouter.ai/api/v1/models',
  modelsdev: 'https://models.dev/api.json',
  basellm: 'https://basellm.github.io/llm-metadata/api/all.json',
  manifest: 'https://basellm.github.io/llm-metadata/api/manifest.json',
};
const cache = new Map<string, { expires: number; task: Promise<{ data: unknown; updatedAt: string }> }>();

async function sourceData(source: keyof typeof urls, force = false) {
  const existing = cache.get(source);
  if (existing && existing.expires > Date.now() && (!force || existing.expires === Infinity)) return existing.task;
  const task = (async () => {
    const response = await fetch(urls[source], { redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (!response.ok || !response.body) throw new PlatformError(502, 'price_source',
      '价格来源返回 HTTP ' + response.status + '。');
    const text = await readLimited(response.body, 24 * 1024 * 1024);
    const data: unknown = source === 'deepseek' ? text : JSON.parse(text);
    return { data, updatedAt: new Date().toISOString() };
  })();
  cache.set(source, { task, expires: Infinity });
  try {
    const result = await task;
    cache.set(source, { task, expires: Date.now() + 3600000 });
    return result;
  } catch (error) {
    cache.delete(source);
    if (error instanceof PlatformError) throw error;
    throw new PlatformError(502, 'price_source', '暂时无法读取价格来源，请检查网络或稍后重试。');
  }
}

export async function priceVendors(source: 'modelsdev' | 'basellm') {
  const { data } = await sourceData(source);
  if (!data || typeof data !== 'object') invalid();
  return Object.entries(data).flatMap(([id, entry]) => {
    const item = vendor.safeParse(entry);
    return item.success && /^[\w.-]{1,96}$/.test(id) ? [{ id, name: item.data.name }] : [];
  }).sort((a, b) => a.name.localeCompare(b.name));
}

async function readPrices({ priceSync, baseUrl, protocol, models }: Request, force: boolean) {
  if (priceSync.source === 'newapi') {
    const url = new URL('/api/pricing', validateProviderUrl(baseUrl));
    const data = await providerJson(url, {}, AbortSignal.timeout(15000));
    return { rates: newApiPrices(data, protocol), updatedAt: new Date().toISOString() };
  }
  if (priceSync.source === 'basellm') {
    const [catalog, manifest] = await Promise.all([sourceData('basellm', force), sourceData('manifest', force)]);
    const { newapi } = z.object({ newapi: z.object({
      exchangeRates: z.record(z.string(), z.number().positive()),
    }) }).parse(manifest.data);
    return { rates: referencePrices(catalog.data, models, priceSync.vendor, newapi.exchangeRates), updatedAt: catalog.updatedAt };
  }
  const { data, updatedAt } = await sourceData(priceSync.source, force);
  const rates = priceSync.source === 'deepseek' ? deepSeekPrices(z.string().parse(data))
    : priceSync.source === 'openrouter' ? openRouterPrices(data)
    : referencePrices(data, models, priceSync.vendor);
  return { rates, updatedAt };
}

export async function quotePrices(input: unknown, force = false): Promise<PriceBook> {
  const result = lookupSchema.safeParse(input);
  if (!result.success) throw new PlatformError(400, 'invalid_prices', '请检查价格来源与模型名称。');
  try { validateProviderUrl(result.data.baseUrl); }
  catch { throw new PlatformError(400, 'invalid_config', '价格同步需要公网 HTTPS 模型服务地址。'); }
  try {
    const { rates, updatedAt } = await readPrices(result.data, force);
    const source = result.data.priceSync.source;
    const ids = [...new Set(result.data.models)];
    const matched: ModelRate[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      let rate = rates.get(id);
      if (!rate && source === 'openrouter' && !id.includes('/')) {
        const candidates = [...rates.values()].filter(r => r.model.endsWith('/' + id));
        if (candidates.length === 1) rate = candidates[0];
      }
      if (!rate && source === 'deepseek' && id.startsWith('deepseek/')) rate = rates.get(id.slice(9));
      if (!rate || !hasQuote(rate, source)) {
        missing.push(id);
      } else {
        matched.push(rate.model === id ? rate : { ...rate, model: id, sourceModel: rate.model });
      }
    }
    return bookSchema.parse({ updatedAt, rates: matched, missing });
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw new PlatformError(502, 'price_source', '价格读取失败，请检查服务地址和返回格式。');
  }
}
