import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { resolveProviderAddress, validateProviderUrl, providerEndpoint } from './provider-url.ts';
import { PlatformError } from './platform-error.ts';
import { discoverModels, publicCatalog } from './model-catalog.ts';
import { bookSchema, hasQuote, manualRate, priceSettings, quotePrices, unitPrice, usageCharge,
  type ModelRate, type PriceBook, type UnitPrice } from './model-pricing.ts';
export { PlatformError };

export const features = ['highlight', 'assistant', 'summary'] as const;
export type Feature = typeof features[number];
export type CallType = Feature | 'test';
export type Protocol = 'anthropic' | 'openai' | 'jev';
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const text = z.string().trim().min(1).regex(/^[^\p{C}]+$/u);
const model = text.max(160);
const apiKey = z.string().max(2048).regex(/^[!-~]+$/);
const baseUrl = z.string().trim().min(1).max(512);
const amount = z.number().min(0).max(1_000_000);
const providerSchema = z.object({
  id, name: text.max(80), protocol: z.enum(['anthropic', 'openai', 'jev']), baseUrl, apiKey,
  enabled: z.boolean(), models: z.array(model).min(1).max(100).refine(m => new Set(m).size === m.length),
  priceSync: priceSettings.optional(), manualPrices: z.array(manualRate).max(100).optional(),
  autoDiscover: z.boolean().optional(),
  inputCostPerMtok: amount, outputCostPerMtok: amount, timeoutMs: z.number().int().min(1000).max(180000),
});
export const summaryViews = ['brief', 'reading', 'mindmap'] as const;
export type SummaryView = typeof summaryViews[number];
const reference = z.object({ providerId: id, model }).strict();
const featureSchema = z.object({
  providerId: id.or(z.literal('')), model: model.or(z.literal('')),
  allowSelection: z.boolean(), allowPersonal: z.boolean(),
  views: z.partialRecord(z.enum(summaryViews), reference).optional(),
});
const configSchema = z.object({
  version: z.number().int().positive(),
  providers: z.array(providerSchema).max(100),
  features: z.record(z.enum(features), featureSchema),
  scorer: reference.nullable().optional(),
  limits: z.object({
    dailyBudgetUsd: amount, requestsPerMinute: z.number().int().min(1).max(10000),
    concurrency: z.number().int().min(1).max(256),
  }),
});
const editSchema = configSchema.extend({
  providers: z.array(providerSchema.extend({ apiKey: apiKey.or(z.literal('')).optional() })).max(100),
});
const personalSchema = z.object({ protocol: z.enum(['openai', 'anthropic']), baseUrl, apiKey, model }).strict();
const catalogSchema = z.union([z.object({ providerId: id, cached: z.boolean().optional() }).strict(),
  z.object({ publicPricing: z.literal(true), protocol: providerSchema.shape.protocol, baseUrl }).strict(),
  personalSchema.omit({ model: true }).extend({ protocol: providerSchema.shape.protocol })]);
type Catalog = Awaited<ReturnType<typeof discoverModels>>;
const choiceSchema = z.union([z.object({ providerId: id, model }).strict(), personalSchema]);
const siteTest = reference.extend({
  billing: z.literal('site'), inputCostPerMtok: amount, outputCostPerMtok: amount,
  cacheReadCostPerMtok: amount.optional(), cacheWriteCostPerMtok: amount.optional(),
  timeoutMs: providerSchema.shape.timeoutMs,
});
const testSchema = z.union([
  personalSchema,
  reference.extend({ timeoutMs: providerSchema.shape.timeoutMs.optional() }),
  siteTest,
  siteTest.extend({ ...personalSchema.shape, protocol: providerSchema.shape.protocol }),
]);
export type ProviderInput = z.infer<typeof providerSchema>;
export type ScorerInput = ProviderInput & { protocol: 'jev'; model: string };
export type FeatureConfig = z.infer<typeof featureSchema>;
type Config = z.infer<typeof configSchema>;
export type Limits = Config['limits'];
export type PlatformSeed = Pick<Config, 'providers' | 'features' | 'scorer'> & { limits?: Limits };
export type PlatformOptions = { dataDir: string; seed: PlatformSeed; encryptionKey?: string };
export type ResolvedModel = {
  providerId: string; baseUrl: string; model: string; protocol: 'anthropic' | 'openai'; apiKey: string;
  inputCostPerMtok: number; outputCostPerMtok: number; timeoutMs: number;
  personal: boolean; cacheNamespace: string;
  rate?: ModelRate;
} & UnitPrice;
type Pricing = Pick<ResolvedModel, 'providerId' | 'model' | 'personal' | 'rate'> & UnitPrice;
export type UsageStatus = 'unsent' | 'rejected' | 'unknown' | 'reported';
export type ModelUsage = {
  ok: boolean; usageStatus: UsageStatus; inputTokens?: number; outputTokens?: number; firstTokenMs?: number;
  cacheReadTokens?: number; cacheWriteTokens?: number;
  costUsd?: number; errorCode?: string;
};
const saveCall = `INSERT INTO calls (at, feature, providerId, model, personal, durationMs, firstTokenMs,
  ok, cached, inputTokens, outputTokens, costUsd, errorCode, usageStatus, reservedUsd)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

function invalid(message: string): never {
  throw new PlatformError(400, 'invalid_config', message);
}

function checkConfig(config: Config) {
  const providers = new Map(config.providers.map(p => [p.id, p]));
  if (providers.size !== config.providers.length) invalid('服务 ID 重复。');
  if (config.scorer === undefined) {
    const legacy = config.providers.find(p => p.protocol === 'jev' && p.enabled);
    config.scorer = legacy ? { providerId: legacy.id, model: legacy.models[0]! } : null;
  }
  if (config.scorer) {
    const selected = providers.get(config.scorer.providerId);
    if (!selected?.enabled || selected.protocol !== 'jev' || !selected.models.includes(config.scorer.model)) {
      invalid('请在智能高亮中选择已启用的 Jev 评分模型或关闭辅助评分。');
    }
  }
  for (const provider of providers.values()) {
    try { validateProviderUrl(provider.baseUrl); }
    catch { invalid('模型服务需要使用公网 HTTPS 地址。'); }
    const overrides = provider.manualPrices?.map(rate => rate.model) ?? [];
    if (new Set(overrides).size !== overrides.length || overrides.some(name => !provider.models.includes(name))) {
      invalid('独立单价需要与当前服务的模型一一对应。');
    }
  }
  if (config.features.assistant.views || config.features.highlight.views) invalid('只有 AI 总结支持指定视图模型。');
  const overrides = Object.values(config.features.summary.views ?? {});
  if (overrides.length && !config.features.summary.providerId) invalid('请先设置 AI 总结的默认模型。');
  for (const item of [...Object.values(config.features), ...overrides]) {
    if (!item.providerId && !item.model) continue;
    const provider = providers.get(item.providerId);
    if (!provider?.enabled || provider.protocol === 'jev' || !provider.models.includes(item.model)) {
      invalid('默认模型需要属于已启用的生成服务。');
    }
  }
  return config;
}

async function checkUrl(raw: string) {
  try {
    const url = validateProviderUrl(raw);
    await resolveProviderAddress(url.hostname);
  } catch {
    invalid('需要可解析到公网地址的 HTTPS 模型服务。');
  }
}

function selection(value: unknown) {
  const result = choiceSchema.safeParse(value);
  if (!result.success) invalid('模型选择无效，请检查模型名称、协议和凭据。');
  return result.data;
}

function headerChoice(value: string | string[]) {
  if (typeof value !== 'string' || value.length > 6000 || !/^[a-zA-Z0-9_-]+$/.test(value)) {
    invalid('模型选择格式无效。');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(value, 'base64url')));
  } catch {
    invalid('模型选择格式无效。');
  }
  return selection(decoded);
}

function mask({ apiKey: key, ...provider }: ProviderInput) {
  return { ...provider, endpoint: providerEndpoint(provider).href, keyHint: '••••' + (key.length > 8 ? key.slice(-4) : '') };
}

function priceKey(provider: ProviderInput) {
  return createHash('sha256').update(JSON.stringify([
    provider.id, provider.baseUrl, provider.priceSync, provider.models, ...(provider.protocol === 'jev' ? ['jev'] : []),
  ])).digest('hex');
}

function changeLog(previous: Config, next: Config) {
  const changes: string[] = [];
  if (JSON.stringify(previous.scorer) !== JSON.stringify(next.scorer)) changes.push('更新智能高亮辅助评分');
  for (const provider of next.providers) {
    const old = previous.providers.find(p => p.id === provider.id);
    if (!old) changes.push('新增服务 ' + provider.name);
    else {
      if (old.apiKey !== provider.apiKey) changes.push('更新密钥 ' + provider.name);
      if (JSON.stringify(mask(old)) !== JSON.stringify(mask(provider))) changes.push('编辑服务 ' + provider.name);
    }
  }
  for (const old of previous.providers) {
    if (!next.providers.some(p => p.id === old.id)) changes.push('删除服务 ' + old.name);
  }
  for (const feature of features) {
    if (JSON.stringify(previous.features[feature]) === JSON.stringify(next.features[feature])) continue;
    const label = { assistant: 'AI 助手', summary: 'AI 总结', highlight: '智能高亮' }[feature];
    changes.push('更新' + label + '配置');
  }
  if (JSON.stringify(previous.limits) !== JSON.stringify(next.limits)) changes.push('调整用量限制');
  return changes.join('，') || '保存配置';
}

function readEncryptionKey(dir: string, external: string | undefined, existing: boolean) {
  if (external) {
    if (Buffer.byteLength(external) < 32) throw new Error('平台加密密钥至少需要 32 字节。');
    return createHash('sha256').update(external).digest();
  }
  const path = join(dir, 'platform.key');
  if (!existing && !existsSync(path)) writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 });
  const key = readFileSync(path);
  if (key.length !== 32) throw new Error('平台加密密钥长度无效。');
  return key;
}

export class Platform {
  readonly #db: DatabaseSync;
  readonly #key: Buffer;
  #config: Config;
  #active = 0;
  readonly #requests: number[] = [];
  readonly #books = new Map<string, PriceBook>();
  readonly #priceErrors = new Map<string, string>();
  readonly #priceRequests = new Map<string, Promise<PriceBook>>();
  readonly #catalogs = new Map<string, { data?: Catalog; at: number; error?: string }>();
  readonly #discovering = new Map<string, Promise<Catalog>>();
  #timer?: NodeJS.Timeout;
  #closed = false;

  constructor({ dataDir, seed, encryptionKey }: PlatformOptions) {
    const dir = join(dataDir, 'platform');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, 'platform.sqlite');
    this.#key = readEncryptionKey(dir, encryptionKey, existsSync(file));
    this.#db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.#db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, payload TEXT NOT NULL,
        actor TEXT NOT NULL, action TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        version INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS log_settings AFTER UPDATE ON settings
      BEGIN INSERT INTO audit VALUES (new.version,new.actor,new.action,new.at); END;
      CREATE TABLE IF NOT EXISTS calls (
        at TEXT NOT NULL, feature TEXT NOT NULL, providerId TEXT NOT NULL, model TEXT NOT NULL,
        personal INTEGER NOT NULL, durationMs INTEGER NOT NULL, firstTokenMs INTEGER,
        ok INTEGER NOT NULL, cached INTEGER NOT NULL, inputTokens INTEGER NOT NULL,
        outputTokens INTEGER NOT NULL, costUsd REAL NOT NULL, errorCode TEXT,
        usageStatus TEXT NOT NULL DEFAULT 'legacy', reservedUsd REAL NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS call_time ON calls(at);
      CREATE TABLE IF NOT EXISTS price_books (
        provider TEXT PRIMARY KEY, revision TEXT NOT NULL, data TEXT NOT NULL
      );
    `);
    const columns = new Set(this.#db.prepare('PRAGMA table_info(calls)').all().map(column => column.name));
    if (!columns.has('usageStatus')) this.#db.exec("ALTER TABLE calls ADD COLUMN usageStatus TEXT NOT NULL DEFAULT 'legacy'");
    if (!columns.has('reservedUsd')) this.#db.exec('ALTER TABLE calls ADD COLUMN reservedUsd REAL NOT NULL DEFAULT 0');
    const stored = this.#db.prepare('SELECT version,payload FROM settings WHERE id=1').get();
    if (stored) {
      const data = z.object({ iv: z.string(), tag: z.string(), body: z.string() }).parse(JSON.parse(String(stored.payload)));
      const decipher = createDecipheriv('aes-256-gcm', this.#key, Buffer.from(data.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(data.tag, 'base64'));
      const json = Buffer.concat([decipher.update(Buffer.from(data.body, 'base64')), decipher.final()]);
      this.#config = checkConfig(configSchema.parse(JSON.parse(json.toString('utf8'))));
      if (stored.version !== this.#config.version) throw new Error('模型配置版本不一致。');
      if (stored.version === 1) {
        for (const provider of this.#config.providers) {
          const initial = seed.providers.find(item => item.id === provider.id && item.baseUrl === provider.baseUrl);
          if (initial?.priceSync) provider.priceSync ??= initial.priceSync;
          if (initial?.autoDiscover) provider.autoDiscover ??= true;
        }
      }
    } else {
      const config = configSchema.safeParse({
        version: 1, limits: { dailyBudgetUsd: 0, requestsPerMinute: 60, concurrency: 8 }, ...seed,
      });
      if (!config.success) invalid('初始模型配置无效。');
      this.#config = checkConfig(config.data);
      this.#db.prepare("INSERT INTO settings VALUES(1,1,?,'system','初始化模型配置',?)")
        .run(this.#seal(this.#config), new Date().toISOString());
    }
    this.#db.exec("UPDATE calls SET usageStatus='unknown', errorCode='service_interrupted' WHERE usageStatus='pending'");
    for (const provider of this.#config.providers) {
      if (!provider.priceSync) continue;
      const key = priceKey(provider);
      const stored = this.#db.prepare('SELECT data FROM price_books WHERE provider=? AND revision=?')
        .get(provider.id, key);
      if (stored) {
        const book = bookSchema.parse(JSON.parse(String(stored.data)));
        const source = provider.priceSync.source;
        const unpriced = book.rates.filter(rate => !hasQuote(rate, source));
        if (unpriced.length) {
          book.rates = book.rates.filter(rate => hasQuote(rate, source));
          book.missing.push(...unpriced.map(rate => rate.model));
          this.#priceErrors.set(key, '目录中有未确认的零价，请同步价格或单独定价。');
        }
        this.#books.set(key, book);
      }
    }
  }

  #seal(config: Config) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(config)), cipher.final()]);
    return JSON.stringify({
      iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), body: body.toString('base64'),
    });
  }

  close() {
    this.#closed = true;
    clearInterval(this.#timer);
    this.#db.close();
  }

  startModelSync() {
    if (this.#timer) return;
    const refresh = async () => {
      for (const provider of this.#config.providers) {
        if (this.#closed) return;
        if (!provider.enabled) continue;
        if (provider.autoDiscover) {
          const previous = this.#catalogs.get(this.providerRevision(provider));
          if (!previous || previous.error || Date.now() - previous.at >= 86_400_000) {
            try { await this.#fetchCatalog(provider); }
            catch (error) {
              if (!(error instanceof PlatformError)) throw error;
              console.warn('catalog_sync_failed', provider.id, error.code);
            }
          }
        }
        if (this.#closed || !provider.priceSync) continue;
        const book = this.#books.get(priceKey(provider));
        if (book && !this.#priceErrors.has(priceKey(provider)) && Date.now() - Date.parse(book.updatedAt) < 86_400_000) continue;
        try { await this.refreshPrices(provider.id, false); }
        catch (error) {
          if (!(error instanceof PlatformError)) throw error;
          console.warn('price_sync_failed', provider.id, error.code);
        }
      }
    };
    this.#timer = setInterval(refresh, 3_600_000);
    this.#timer.unref();
    void refresh();
  }

  #fetchCatalog(provider: ProviderInput): Promise<Catalog> {
    const key = this.providerRevision(provider);
    const pending = this.#discovering.get(key);
    if (pending) return pending;
    const applicable = () => !this.#closed && this.#config.providers.some(p =>
      p.autoDiscover && p.enabled && this.providerRevision(p) === key);
    const task = discoverModels({ ...provider, protocol: provider.protocol }).then(data => {
      if (applicable()) this.#catalogs.set(key, { at: Date.now(), data });
      return data;
    }).catch(error => {
      if (applicable() && error instanceof PlatformError) {
        this.#catalogs.set(key, { at: Date.now(), error: error.message });
      }
      throw error;
    }).finally(() => this.#discovering.delete(key));
    this.#discovering.set(key, task);
    return task;
  }

  #catalogStatus(provider: ProviderInput) {
    if (!provider.autoDiscover || !provider.enabled) return undefined;
    const entry = this.#catalogs.get(this.providerRevision(provider));
    if (!entry) return undefined;
    const checkedAt = new Date(entry.at).toISOString();
    if (!entry.data) return { checkedAt, error: entry.error };
    const available = new Set(entry.data.models.map(m => m.id));
    const missing = provider.models.filter(id => !available.has(id));
    return { checkedAt, count: available.size, missing, additional: available.size - provider.models.length + missing.length };
  }

  #writeBook(provider: ProviderInput, book: PriceBook) {
    this.#db.prepare('INSERT OR REPLACE INTO price_books VALUES(?,?,?)')
      .run(provider.id, priceKey(provider), JSON.stringify(book));
  }

  #useBook(provider: ProviderInput, book: PriceBook) {
    const key = priceKey(provider);
    this.#books.set(key, book);
    this.#priceErrors.delete(key);
  }

  async refreshPrices(id: string, force = true) {
    const provider = this.#config.providers.find(p => p.id === id);
    if (!provider?.priceSync) invalid('此服务尚未启用自动同步。');
    const key = priceKey(provider);
    const pending = this.#priceRequests.get(key);
    if (pending) return pending;
    const task = quotePrices(provider, force).then(book => {
      if (this.#closed || !this.#config.providers.some(p => priceKey(p) === key)) {
        throw new PlatformError(409, 'config_changed', '服务配置已变更，请刷新页面。');
      }
      if (book.missing.some(name => this.#books.get(key)?.rates.some(r => r.model === name))) {
        throw new PlatformError(502, 'price_removed', '来源缺少已同步的模型价格，已保留上次的单价。');
      }
      if (!book.rates.length) throw new PlatformError(422, 'price_missing', '没有可同步的同名模型，请核对价格来源。');
      this.#writeBook(provider, book);
      this.#useBook(provider, book);
      return book;
    }).catch(error => {
      if (error instanceof PlatformError && error.status !== 409) this.#priceErrors.set(key, error.message);
      throw error;
    }).finally(() => this.#priceRequests.delete(key));
    this.#priceRequests.set(key, task);
    return task;
  }

  #rate(provider: ProviderInput, model: string) {
    return provider.manualPrices?.find(rate => rate.model === model) ??
      (provider.priceSync ? this.#books.get(priceKey(provider))?.rates.find(rate => rate.model === model) : undefined);
  }

  get concurrency() {
    return this.#config.limits.concurrency;
  }

  providerRevision(p: ProviderInput & { model?: string }) {
    return createHmac('sha256', this.#key).update(JSON.stringify([
      'provider', p.id, p.protocol, providerEndpoint(p).href, p.apiKey, p.protocol === 'jev' ? p.model : null,
    ])).digest('hex');
  }

  publicConfig() {
    const { version, providers, features } = this.#config;
    const scorer = this.scorer();
    return {
      version, features: structuredClone(features),
      ...(scorer && { scorerRevision: this.providerRevision(scorer) }),
      providers: providers.filter(p => p.enabled && p.protocol !== 'jev')
        .map(p => ({ id: p.id, name: p.name, protocol: p.protocol, models: [...p.models],
          revision: this.providerRevision(p) })),
    };
  }

  adminConfig() {
    const { version, providers, features, limits } = this.#config;
    const day = new Date().toISOString().slice(0, 10);
    const stats = `COUNT(*) requests, SUM(ok) successes, SUM(cached) cached, SUM(inputTokens) inputTokens,
      SUM(outputTokens) outputTokens, SUM(costUsd) costUsd, SUM(reservedUsd) reservedUsd,
      SUM(usageStatus='unknown' AND personal=0) unconfirmed, ROUND(AVG(durationMs)) avgDurationMs,
      ROUND(AVG(firstTokenMs)) avgFirstTokenMs`;
    const settled = " FROM calls WHERE at>=? AND usageStatus!='pending'";
    const pending = this.#db.prepare("SELECT SUM(reservedUsd) amount FROM calls WHERE at>=? AND usageStatus='pending'").get(day);
    const usage = this.#db.prepare('SELECT feature,' + stats + settled + ' GROUP BY feature').all(day);
    const modelUsage = this.#db.prepare('SELECT providerId,model,' + stats + settled +
      ' AND personal=0 GROUP BY providerId,model').all(day);
    const logs = this.#db.prepare('SELECT * FROM audit ORDER BY version DESC LIMIT 100').all();
    const calls = this.#db.prepare("SELECT * FROM calls WHERE usageStatus!='pending' ORDER BY rowid DESC LIMIT 100").all()
      .map(r => ({ ...r, feature: String(r.feature), costUsd: Number(r.costUsd),
        reservedUsd: Number(r.reservedUsd), usageStatus: String(r.usageStatus),
        inputTokens: Number(r.inputTokens), outputTokens: Number(r.outputTokens), model: String(r.model),
        ok: !!r.ok, personal: !!r.personal, cached: !!r.cached }));
    return {
      version, scorer: structuredClone(this.#config.scorer), providers: providers.map(p => ({
        ...mask(structuredClone(p)),
        catalogStatus: this.#catalogStatus(p),
        ...(p.priceSync && { priceBook: structuredClone(this.#books.get(priceKey(p))),
          priceError: this.#priceErrors.get(priceKey(p)) }),
        effectivePrices: p.models.map(model => {
          const rate = this.#rate(p, model);
          return { model, ...(rate ? unitPrice(rate, new Date(), 0) :
            { inputCostPerMtok: p.inputCostPerMtok, outputCostPerMtok: p.outputCostPerMtok }) };
        }),
      })),
      features: structuredClone(features), limits: { ...limits }, usage, modelUsage, calls, logs,
      pendingUsd: Number(pending?.amount),
    };
  }

  async update(body: unknown, actor: string) {
    const parsed = editSchema.safeParse(body);
    if (!parsed.success) invalid('模型服务、功能配置或用量限制无效。');
    const current = this.#config;
    const conflict = () => new PlatformError(409, 'config_changed', '站点配置已经更新，请刷新页面。');
    if (parsed.data.version !== current.version) throw conflict();
    const providers = parsed.data.providers.map(provider => {
      const old = current.providers.find(p => p.id === provider.id);
      const sameTarget = old?.protocol === provider.protocol && old.baseUrl === provider.baseUrl;
      const key = provider.apiKey || (sameTarget ? old.apiKey : undefined);
      if (!key) invalid('新增服务、修改地址或协议时需要提供密钥。');
      return { ...provider, apiKey: key };
    });
    const scorer = parsed.data.scorer === undefined ? current.scorer : parsed.data.scorer;
    const config = checkConfig({ ...parsed.data, scorer, providers, version: current.version + 1 });
    const books = new Map<ProviderInput, PriceBook>();
    const previousKeys = new Set(current.providers.map(priceKey));
    const nextKeys = new Set(providers.map(priceKey));
    for (const provider of providers) {
      if (provider.priceSync && !previousKeys.has(priceKey(provider))) {
        const book = await quotePrices(provider);
        if (!book.rates.length) invalid('没有匹配的模型价格，请检查价格来源或选择手动定价。');
        books.set(provider, book);
      }
      if (current.providers.some(p => p.id === provider.id && p.baseUrl === provider.baseUrl &&
          p.protocol === provider.protocol && (p.enabled || !provider.enabled))) continue;
      await checkUrl(provider.baseUrl);
    }
    const removed = current.providers.filter(p => p.priceSync && !nextKeys.has(priceKey(p)));
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const saved = this.#db.prepare('UPDATE settings SET version=?, payload=?, actor=?, action=?, at=? ' +
        'WHERE id=1 AND version=?').run(
        config.version, this.#seal(config), actor, changeLog(current, config), new Date().toISOString(), current.version,
      );
      if (!saved.changes) throw conflict();
      for (const old of removed) this.#db.prepare('DELETE FROM price_books WHERE provider=?').run(old.id);
      for (const [provider, book] of books) this.#writeBook(provider, book);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    this.#config = config;
    const active = new Set(providers.filter(p => p.autoDiscover && p.enabled).map(p => this.providerRevision(p)));
    for (const key of this.#catalogs.keys()) if (!active.has(key)) this.#catalogs.delete(key);
    if (this.#timer) {
      for (const provider of providers) {
        if (!provider.enabled || !provider.autoDiscover || this.#catalogs.has(this.providerRevision(provider))) continue;
        void this.#fetchCatalog(provider).catch(error => {
          if (!(error instanceof PlatformError)) throw error;
          console.warn('catalog_sync_failed', provider.id, error.code);
        });
      }
    }
    for (const old of removed) {
      this.#books.delete(priceKey(old));
      this.#priceErrors.delete(priceKey(old));
    }
    for (const [provider, book] of books) this.#useBook(provider, book);
    return this.adminConfig();
  }

  async #site(providerId: string, model: string, test = false): Promise<ResolvedModel> {
    if (!providerId) throw new PlatformError(503, 'model_unavailable', '本站尚未配置此功能的模型。');
    const config = this.#config;
    const p = config.providers.find(item => item.id === providerId);
    if (!p || (!test && !p.enabled) || p.protocol === 'jev' || !p.models.includes(model)) {
      invalid('该模型不可用，请重新选择模型。');
    }
    const revision = createHash('sha256').update(JSON.stringify([this.providerRevision(p), model])).digest('hex');
    const rate = this.#rate(p, model);
    return {
      providerId, model, protocol: p.protocol, baseUrl: p.baseUrl, apiKey: p.apiKey, timeoutMs: p.timeoutMs,
      ...(rate ? { rate, ...unitPrice(rate, new Date(), 0) }
        : { inputCostPerMtok: p.inputCostPerMtok, outputCostPerMtok: p.outputCostPerMtok }),
      personal: false, cacheNamespace: revision,
    };
  }

  async #personal(input: z.infer<typeof personalSchema>): Promise<ResolvedModel> {
    await checkUrl(input.baseUrl);
    return {
      ...input, providerId: 'personal', personal: true, timeoutMs: 60000,
      inputCostPerMtok: 0, outputCostPerMtok: 0,
      cacheNamespace: createHmac('sha256', this.#key).update(JSON.stringify(input)).digest('hex'),
    };
  }

  #scoringModel(provider: ProviderInput, model: string): ScorerInput {
    const rate = this.#rate(provider, model);
    return { ...provider, protocol: 'jev', model, ...(rate && unitPrice(rate, new Date(), 0)) };
  }

  scorer() {
    const choice = this.#config.scorer;
    if (!choice) return;
    const provider = this.#config.providers.find(p => p.id === choice.providerId)!;
    return this.#scoringModel(provider, choice.model);
  }

  async discover(body: unknown, admin: boolean, signal?: AbortSignal) {
    const parsed = catalogSchema.safeParse(body);
    if (!parsed.success) invalid('请检查协议、API 地址和密钥。');
    const input = parsed.data;
    if ('publicPricing' in input) {
      if (!admin) throw new PlatformError(403, 'forbidden', '仅管理员可以读取渠道公开目录。');
      return publicCatalog(input, signal);
    }
    if (!('providerId' in input)) {
      if (!admin && input.protocol === 'jev') throw new PlatformError(403, 'forbidden', '仅管理员可以获取 Jev 模型。');
      if (!admin && !features.some(key => this.#config.features[key].allowPersonal)) {
        throw new PlatformError(403, 'personal_disabled', '本站已关闭个人模型服务。');
      }
      return discoverModels(input, signal);
    }
    if (!admin) throw new PlatformError(403, 'forbidden', '仅管理员可以使用站点凭据获取模型。');
    const provider = this.#config.providers.find(p => p.id === input.providerId);
    if (!provider) invalid('未找到模型服务。');
    if (provider.enabled && provider.autoDiscover) {
      const key = this.providerRevision(provider);
      const existing = this.#catalogs.get(key);
      if (input.cached && existing?.data && Date.now() - existing.at < 86_400_000) return existing.data;
      const result = await this.#fetchCatalog(provider);
      if (!this.#config.providers.some(p => this.providerRevision(p) === key)) {
        throw new PlatformError(409, 'config_changed', '服务配置已变更，请刷新页面。');
      }
      return result;
    }
    return discoverModels({ ...provider, protocol: provider.protocol }, signal);
  }

  async testModel(body: unknown, admin: boolean): Promise<ResolvedModel | ScorerInput> {
    const test = testSchema.safeParse(body);
    if (!test.success) invalid('连接测试的模型设置、单价或超时时间无效。');
    const input = test.data;
    if (!('providerId' in input)) return this.#personal(input);
    if (!admin) throw new PlatformError(403, 'forbidden', '仅管理员可以测试站点凭据。');
    if ('billing' in input) {
      const { billing, ...draft } = input;
      if ('apiKey' in draft) {
        await checkUrl(draft.baseUrl);
        if (draft.protocol === 'jev') {
          return { ...draft, id: draft.providerId, name: draft.model, protocol: 'jev', enabled: true, models: [draft.model] };
        }
        const cacheNamespace = createHmac('sha256', this.#key).update(JSON.stringify(draft)).digest('hex');
        return { ...draft, protocol: draft.protocol, personal: false, cacheNamespace };
      }
      const scorer = this.#config.providers.find(p => p.id === draft.providerId && p.protocol === 'jev');
      if (scorer?.models.includes(draft.model)) return { ...this.#scoringModel(scorer, draft.model), ...draft };
      const saved = await this.#site(input.providerId, input.model, true);
      return { ...saved, rate: undefined, cacheReadCostPerMtok: undefined, cacheWriteCostPerMtok: undefined, ...draft };
    }
    const provider = this.#config.providers.find(p => p.id === input.providerId);
    if (provider?.protocol === 'jev' && provider.models.includes(input.model)) {
      return { ...this.#scoringModel(provider, input.model),
        timeoutMs: input.timeoutMs ?? provider.timeoutMs };
    }
    const saved = await this.#site(input.providerId, input.model, true);
    return { ...saved, timeoutMs: input.timeoutMs ?? saved.timeoutMs };
  }

  async summaryModels(headers: IncomingHttpHeaders) {
    const views = this.#config.features.summary.views;
    const choices: Partial<Record<SummaryView, ResolvedModel>> = {};
    const base = await this.resolve('summary', headers);
    if (headers['x-aipm-summary'] === undefined && views) {
      for (const view of summaryViews) {
        const entry = views[view];
        if (entry) choices[view] = await this.#site(entry.providerId, entry.model);
      }
    }
    return { base, choices };
  }

  async resolve(feature: Feature, headers: IncomingHttpHeaders): Promise<ResolvedModel> {
    const policy = this.#config.features[feature];
    const value = headers['x-aipm-' + feature];
    if (value === undefined && feature === 'highlight' && !policy.providerId) {
      throw new PlatformError(503, 'highlight_not_configured', '站点尚未配置智能高亮模型。');
    }
    if (value === undefined) return this.#site(policy.providerId, policy.model);
    const input = headerChoice(value);
    if ('providerId' in input) {
      if (!policy.allowSelection) throw new PlatformError(403, 'selection_disabled', '此功能已关闭模型选择。');
      return this.#site(input.providerId, input.model);
    }
    if (!policy.allowPersonal) throw new PlatformError(403, 'personal_disabled', '此功能已关闭个人模型服务。');
    return this.#personal(input);
  }

  recordCache(feature: Feature, selected: ResolvedModel) {
    this.#db.prepare(saveCall).run(
      new Date().toISOString(), feature, selected.providerId, selected.personal ? '个人模型' : selected.model,
      Number(selected.personal), 0, null, 1, 1, 0, 0, 0, null, 'cached', 0);
  }

  checkRequestCapacity(count: number) {
    const limit = this.#config.limits.requestsPerMinute;
    const cutoff = Date.now() - 60_000;
    while (this.#requests.length && this.#requests[0]! <= cutoff) this.#requests.shift();
    if (count > limit) {
      throw new PlatformError(429, 'rate_limited', '本次生成需要 ' + count +
        ' 次模型请求，请管理员提高每分钟请求上限。');
    }
    if (this.#requests.length + count > limit) {
      throw new PlatformError(429, 'rate_limited', '本分钟剩余模型请求次数不足，请稍后重试。');
    }
  }

  begin(feature: CallType, selected: Pricing, estimateUsd: number) {
    const limits = this.#config.limits;
    const started = Date.now();
    const day = new Date(started).toISOString().slice(0, 10);
    const reserve = selected.personal ? 0 : amount.parse(estimateUsd);
    this.checkRequestCapacity(1);
    if (this.#active >= limits.concurrency) {
      throw new PlatformError(429, 'rate_limited', '站点模型请求繁忙，请稍后再试。');
    }
    if (!selected.personal && limits.dailyBudgetUsd > 0) {
      const spent = Number(this.#db.prepare('SELECT SUM(costUsd + reservedUsd) cost FROM calls WHERE at>=?').get(day)?.cost);
      if (spent >= limits.dailyBudgetUsd || spent + reserve > limits.dailyBudgetUsd) {
        throw new PlatformError(429, 'budget_exhausted', '今日模型预算不足。');
      }
    }
    const pending = this.#db.prepare(saveCall).run(
      new Date(started).toISOString(), feature, selected.providerId, selected.personal ? '个人模型' : selected.model,
      Number(selected.personal), 0, null, 0, 0, 0, 0, 0, null, 'pending', reserve,
    );
    this.#requests.push(started);
    this.#active++;
    let complete = false;
    return (result: ModelUsage) => {
      if (complete) return;
      complete = true;
      this.#active--;
      const input = result.inputTokens ?? 0;
      const output = result.outputTokens ?? 0;
      const price = selected.rate ? unitPrice(selected.rate, new Date(started), input) : selected;
      const measured = usageCharge(price, input, output, result.cacheReadTokens, result.cacheWriteTokens);
      const cost = !selected.personal && result.usageStatus === 'reported' ? result.costUsd ?? measured : 0;
      const held = !selected.personal && result.usageStatus === 'unknown' ? Math.max(reserve, measured) : 0;
      const error = result.errorCode && /^[a-z_]{1,48}$/.test(result.errorCode) ? result.errorCode : null;
      const saved = this.#db.prepare(`UPDATE calls SET durationMs=?, firstTokenMs=?, ok=?, inputTokens=?,
        outputTokens=?, costUsd=?, errorCode=?, usageStatus=?, reservedUsd=? WHERE rowid=? AND usageStatus='pending'`).run(
        Math.max(0, Date.now() - started), result.firstTokenMs ?? null, Number(result.ok), input, output, cost,
        result.ok ? null : error, result.usageStatus, held, pending.lastInsertRowid,
      );
      if (!saved.changes) throw new Error('未找到待结算的模型请求。');
      this.#db.prepare('DELETE FROM calls WHERE at<?').run(new Date(started - 30 * 86400000).toISOString());
    };
  }
}
