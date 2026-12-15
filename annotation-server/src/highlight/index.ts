import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DailyBudget, DailyCounter } from '../budget.ts';
import type { Config, HighlightConfig } from '../config.ts';
import { SlidingWindowLimiter, Semaphore, SemaphoreError, mapWithConcurrency } from '../rate-limit.ts';
import { canonicalPage, hashPageText, verifyBlocks } from '../index-store.ts';
import { chunkBlocks } from './blocks.ts';
import type {
  Chunk, Density, HighlightJudge, JudgeBlock, JudgeChunkRequest, JudgeUsage,
  PaletteEntry, QuoteSuggestion, Suggestion,
} from './judge.ts';
import { JudgeError } from './judge.ts';
import { rankQuotes } from './llm-provider.ts';
import { applyRules } from './rules.ts';

export const PALETTE_ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;
export const BLOCK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_PALETTE_ENTRIES = 12;

export interface HighlightRequest {
  page: string;
  title: string;
  palette: PaletteEntry[];
  blocks: JudgeBlock[];
  judge: 'auto' | 'jev' | 'llm';
  density?: Density;
  refresh?: boolean;
}

export interface HighlightModel {
  llm: HighlightJudge<QuoteSuggestion>;
  jev?: HighlightJudge | null;
  model: string;
  cacheNamespace: string;
  inputCostPerMtok?: number;
  outputCostPerMtok?: number;
  personal?: boolean;
  concurrency?: number;
}

export interface DegradedBlock {
  id: string;
  reason: string;
}

export interface SuggestBody {
  judge: 'rules' | 'llm';
  fallbackFrom?: 'jev';
  model?: string;
  suggestions: QuoteSuggestion[];
  degraded: DegradedBlock[];
  usage?: JudgeUsage;
  cached?: boolean;
}

export type SuggestResult =
  | { ok: true; body: SuggestBody }
  | { ok: false; status: number; code: string; message: string; retryAfterSec?: number };

export interface PageIndexLike {
  hasPage(page: string): boolean;
  pageText(page: string): string;
}

export interface HighlightServiceDeps {
  config: Config;
  judges: { jev: HighlightJudge; llm: HighlightJudge<QuoteSuggestion> };
  index: PageIndexLike;
  now?: () => number;
  cachePath?: string;
}

interface ChunkOutcome {
  suggestions: QuoteSuggestion[] | null;
  usage: JudgeUsage;
  reason?: string;
  fallbackFrom?: 'jev';
  model?: string;
}

interface CacheEntry {
  coverage: string[] | null;
  body: SuggestBody;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizePalette(raw: unknown): PaletteEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: PaletteEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MAX_PALETTE_ENTRIES)) {
    if (!isRecord(item)) continue;
    const id = item.id;
    if (typeof id !== 'string' || !PALETTE_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item.label === 'string' && item.label.length > 0 ? item.label.slice(0, 40) : id;
    const when = typeof item.when === 'string' && item.when.length > 0 ? item.when.slice(0, 200) : label;
    out.push({ id, label, when });
  }
  return out;
}

export function normalizeJudgeBlocks(raw: unknown): JudgeBlock[] {
  if (!Array.isArray(raw)) return [];
  const out: JudgeBlock[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const { id, text } = item;
    if (typeof id !== 'string' || !BLOCK_ID_RE.test(id) || seen.has(id)) continue;
    if (typeof text !== 'string' || !text.trim()) continue;
    seen.add(id);
    out.push({ id, text });
  }
  return out;
}

/** 正文编号、空格和大小写都会影响引文定位，缓存标识保留这些区别。 */
export function highlightCacheKey(
  req: HighlightRequest, contentHash: string, config: HighlightConfig, model?: HighlightModel,
): string {
  return createHash('sha256').update(JSON.stringify([
    'quotes-v5', req.page, req.title, contentHash, req.blocks, req.palette,
    req.judge, config.worthThreshold, config.primary, config.fallback,
    config.chunkBlocks, config.chunkChars, config.jevModel, config.jevBaseUrl,
    model?.jev ? model.jev.cacheNamespace ?? 'jev' : model ? 'no-jev' : 'standalone',
    model?.model ?? config.llmModel, model?.cacheNamespace ?? [config.llmBaseUrl, config.llmMode],
  ])).digest('hex');
}

const minimumImportance: Record<Density, number> = { sparse: 3, balanced: 2, detailed: 1 };

function selectQuotes(body: SuggestBody, density: Density = 'sparse'): SuggestBody {
  const suggestions = body.suggestions.filter(s => s.importance >= minimumImportance[density]);
  const visible = new Set(suggestions.map(s => s.id));
  const omitted = new Set(body.suggestions.map(s => s.id).filter(id => !visible.has(id)));
  const degraded = [...body.degraded, ...Array.from(omitted, id => ({ id, reason: 'not_worth' }))];
  return { ...body, suggestions, degraded };
}

function addUsage(total: JudgeUsage, usage?: JudgeUsage): void {
  if (!usage) return;
  total.inputTokens = (total.inputTokens ?? 0) + (usage.inputTokens ?? 0);
  total.outputTokens = (total.outputTokens ?? 0) + (usage.outputTokens ?? 0);
  total.costUsd = (total.costUsd ?? 0) + (usage.costUsd ?? 0);
}

export class HighlightService {
  private readonly config: Config;
  private readonly judges: HighlightServiceDeps['judges'];
  private readonly index: PageIndexLike;
  readonly limiter: SlidingWindowLimiter;
  readonly semaphore: Semaphore;
  readonly budget: DailyBudget;
  readonly jevCalls: DailyCounter;
  readonly llmCalls: DailyCounter;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, Promise<SuggestResult>>();
  private readonly cachePath?: string;
  private cacheSaveTimer?: ReturnType<typeof setTimeout>;
  private cacheWriteChain: Promise<void> = Promise.resolve();

  constructor(deps: HighlightServiceDeps) {
    this.config = deps.config;
    this.cachePath = deps.cachePath;
    const h = this.config.highlight;
    this.judges = deps.judges;
    this.index = deps.index;
    const now = () => new Date(deps.now?.() ?? Date.now());
    this.limiter = new SlidingWindowLimiter(h.rateLimitMax, h.rateLimitWindowMs);
    this.semaphore = new Semaphore(deps.config.concurrencyLimit, {
      queueLimit: deps.config.queueLimit,
      waitMs: deps.config.queueWaitMs,
    });
    this.budget = new DailyBudget(h.dailyBudgetUsd, now);
    this.jevCalls = new DailyCounter(h.dailyCallsJev, now);
    this.llmCalls = new DailyCounter(h.dailyCallsLlm, now);
  }

  healthSnapshot(): Record<string, unknown> {
    const { primary, fallback, worthThreshold } = this.config.highlight;
    return {
      judges: {
        jev: { available: this.judges.jev.available, callsToday: this.jevCalls.usedCount },
        llm: { available: this.judges.llm.available, callsToday: this.llmCalls.usedCount },
      },
      routing: { primary, fallback, worthThreshold },
      budget: {
        spentUsd: Number(this.budget.spentUsd.toFixed(6)),
        remainingUsd: Number.isFinite(this.budget.remainingUsd)
          ? Number(this.budget.remainingUsd.toFixed(6)) : null,
      },
      cacheEntries: this.cache.size,
      cachePersisted: this.cachePath !== undefined,
    };
  }

  private writeCache(key: string, blocks: JudgeBlock[], body: SuggestBody): void {
    this.cache.set(key, { coverage: blocks.map(b => b.id), body });
    if (!this.cachePath || this.cacheSaveTimer) return;
    this.cacheSaveTimer = setTimeout(() => {
      void this.flushCache();
    }, 2_000);
    this.cacheSaveTimer.unref();
  }

  async loadCache(): Promise<{ loaded: number; dropped: number }> {
    const report = { loaded: 0, dropped: 0 };
    if (!this.cachePath) return report;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(this.cachePath, 'utf8'));
    } catch (err) {
      if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === 'ENOENT') return report;
      throw err;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) return report;
    for (const item of parsed.entries) {
      if (!isRecord(item) || typeof item.key !== 'string' || !isRecord(item.body) ||
          !Array.isArray(item.body.degraded) || !Array.isArray(item.body.suggestions) ||
          !item.body.suggestions.every((s: unknown) => isRecord(s) && typeof s.id === 'string' &&
            typeof s.quote === 'string' && s.quote && typeof s.prefix === 'string' && typeof s.suffix === 'string')) {
        report.dropped++;
        continue;
      }
      const coverage = Array.isArray(item.coverage) && item.coverage.every(id => typeof id === 'string')
        ? item.coverage : null;
      this.cache.set(item.key, { coverage, body: item.body as unknown as SuggestBody });
      report.loaded++;
    }
    return report;
  }

  async flushCache(): Promise<void> {
    const path = this.cachePath;
    if (!path) return;
    clearTimeout(this.cacheSaveTimer);
    this.cacheSaveTimer = undefined;
    const entries = [...this.cache.entries()].map(([key, entry]) => ({ key, ...entry }));
    const payload = JSON.stringify({ version: 1, entries });
    this.cacheWriteChain = this.cacheWriteChain.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path + '.tmp', payload, 'utf8');
      await rename(path + '.tmp', path);
    });
    await this.cacheWriteChain;
  }

  private async runJudge<T extends Suggestion>(
    judge: HighlightJudge<T>, request: JudgeChunkRequest, usage: JudgeUsage, model?: HighlightModel,
  ) {
    request.signal?.throwIfAborted();
    const h = this.config.highlight;
    const jev = judge.name === 'jev';
    const counter = jev ? this.jevCalls : this.llmCalls;
    const inputTokens = Buffer.byteLength(JSON.stringify(request), 'utf8') + 1_500;
    const estimate = jev ? inputTokens * h.jevInputCostPerMtok / 1_000_000 :
      (inputTokens * (model?.inputCostPerMtok ?? h.llmInputCostPerMtok) +
       h.llmMaxTokens * (model?.outputCostPerMtok ?? h.llmOutputCostPerMtok)) / 1_000_000;
    if (!model?.personal) {
      if (!this.budget.tryReserve(estimate)) throw new JudgeError('budget_exhausted', '今日预算已用完');
      if (!counter.tryAcquire()) {
        this.budget.release(estimate);
        throw new JudgeError('budget_exhausted', '今日调用次数已用完');
      }
    }
    let billed: JudgeUsage | undefined;
    let status = 'ok';
    try {
      const result = await judge.judge(request);
      billed = result.usage;
      return result;
    } catch (err) {
      status = err instanceof JudgeError ? err.code : 'error';
      if (err instanceof JudgeError) billed = err.usage;
      throw err;
    } finally {
      addUsage(usage, billed);
      if (!model?.personal) this.budget.settle(estimate, billed?.costUsd ?? 0);
      console.log(JSON.stringify({
        ts: new Date().toISOString(), event: 'highlight_judge', judge: judge.name, status,
        page: request.page, chunk: request.chunk.index, blocks: request.chunk.blocks.length,
        personal: !!model?.personal, ...billed, dailySpentUsd: this.budget.spentUsd,
      }));
    }
  }

  /** Jev 可为提取模型提供参考评分。最终展示的引文全部来自正文。 */
  private async judgeChunk(
    request: HighlightRequest, chunk: Chunk, totalChunks: number, signal?: AbortSignal, model?: HighlightModel,
  ): Promise<ChunkOutcome> {
    const h = this.config.highlight;
    const input: JudgeChunkRequest = {
      page: request.page, title: request.title, palette: request.palette,
      chunk, totalChunks, signal,
    };
    const result: ChunkOutcome = { suggestions: null, usage: {} };
    const scorer = model ? (model.personal ? null : model.jev) :
      (request.judge === 'jev' || (request.judge === 'auto' && h.primary === 'jev')) ? this.judges.jev : null;
    try {
      if (scorer) {
        try {
          if (!scorer.available) throw new JudgeError('unavailable', '未配置 Jev');
          const parts = chunkBlocks(chunk.blocks, { chunkBlocks: 40, chunkChars: 8_000 });
          const stop = new AbortController();
          const batchSignal = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
          const parallel = Math.max(1, Math.floor((model?.concurrency ?? h.chunkConcurrency) / totalChunks));
          const scores = await mapWithConcurrency(parts, Math.min(h.chunkConcurrency, parallel), async part => {
            if (batchSignal.aborted) return [];
            try {
              const batch = { ...input, chunk: part, totalChunks: parts.length, signal: batchSignal };
              return (await this.runJudge(scorer, batch, result.usage)).suggestions;
            } catch (err) {
              stop.abort(err);
              return [];
            }
          });
          batchSignal.throwIfAborted();
          input.hints = scores.flat();
        } catch (err) {
          if (model || !(err instanceof JudgeError) || h.fallback !== 'llm' || signal?.aborted) throw err;
          result.fallbackFrom = 'jev';
        }
      }
      const outcome = await this.runJudge(model?.llm ?? this.judges.llm, input, result.usage, model);
      result.suggestions = outcome.suggestions.filter(s => s.importance >= 1 && s.worth >= h.worthThreshold);
      result.model = outcome.model ?? model?.model ?? h.llmModel;
    } catch (err) {
      if (signal?.aborted) result.reason = 'client_closed';
      else if (err instanceof JudgeError) result.reason = err.code;
      else throw err;
    }
    return result;
  }

  async suggest(
    raw: HighlightRequest, ipKey: string, signal?: AbortSignal, model?: HighlightModel,
  ): Promise<SuggestResult> {
    const h = this.config.highlight;
    const invalid = (code: string, message: string): SuggestResult => ({ ok: false, status: 400, code, message });
    const page = canonicalPage(raw.page);
    if (!page) return invalid('invalid_page', 'page 必须是本站路径');
    if (!this.index.hasPage(page)) return invalid('page_not_indexed', '该页面未被站内索引收录');
    if (!raw.palette.length) return invalid('invalid_palette', 'palette 不能为空');
    if (!raw.blocks.length) return invalid('invalid_blocks', 'blocks 不能为空');
    if (raw.blocks.length > h.maxBlocksPerRequest) return invalid('too_many_blocks', '正文块数量超出请求限制');
    if (raw.blocks.reduce((n, b) => n + b.text.length, 0) > h.maxCharsPerRequest) {
      return invalid('too_many_chars', '正文长度超出请求限制');
    }
    const pageText = this.index.pageText(page);
    const { accepted, rejected } = verifyBlocks(pageText, raw.blocks, this.config.indexSampleChars);
    if (!accepted.length) return invalid('blocks_not_in_page', '提交的文本不属于当前页面');
    const request = { ...raw, page, title: raw.title.slice(0, 300) };
    const key = highlightCacheKey(request, hashPageText(pageText), h, model);
    if (!model?.personal) {
      const task = this.pending.get(key);
      if (task) {
        const completed = await task;
        if (completed.ok) {
          return { ok: true, body: { ...selectQuotes(completed.body, raw.density), cached: true, usage: {} } };
        }
        if (completed.status !== 499 || signal?.aborted) return completed;
        return this.suggest(raw, ipKey, signal, model);
      }
      const cached = this.cache.get(key);
      if (!raw.refresh && cached?.coverage && accepted.every((b, i) => cached.coverage![i] === b.id)) {
        return { ok: true, body: { ...selectQuotes(cached.body, raw.density), cached: true, usage: {} } };
      }
    }
    const { kept, skipped } = applyRules(accepted, request.title);
    const degraded = [...rejected, ...skipped];
    if (!kept.length) return { ok: true, body: { judge: 'rules', suggestions: [], degraded } };
    if (!(model?.llm ?? this.judges.llm).available) {
      return { ok: false, status: 503, code: 'highlight_not_configured', message: '未配置引文提取模型' };
    }
    if (!this.limiter.tryAcquire(ipKey)) {
      return { ok: false, status: 429, code: 'rate_limited', message: '智能高亮请求过于频繁',
        retryAfterSec: this.limiter.retryAfterSec() };
    }
    const task = this.generate(key, request, accepted, kept, degraded, signal, model);
    if (!model?.personal) this.pending.set(key, task);
    try {
      const result = await task;
      if (!result.ok) return result;
      return { ok: true, body: selectQuotes(result.body, raw.density) };
    } finally {
      if (!model?.personal) this.pending.delete(key);
    }
  }

  private async generate(
    key: string, request: HighlightRequest, accepted: JudgeBlock[], kept: JudgeBlock[],
    degraded: DegradedBlock[], signal?: AbortSignal, model?: HighlightModel,
  ): Promise<SuggestResult> {
    const h = this.config.highlight;
    let release: () => void;
    try {
      release = await this.semaphore.acquire({ signal });
    } catch (err) {
      if (!(err instanceof SemaphoreError)) throw err;
      if (err.code === 'aborted') return { ok: false, status: 499, code: 'client_closed', message: '客户端已断开' };
      return { ok: false, status: 503, code: 'concurrency_limit', message: '服务繁忙，请稍后重试',
        retryAfterSec: err.code === 'queue_full' ? 15 : 5 };
    }
    try {
      const chunks = chunkBlocks(kept, h);
      const concurrency = Math.min(h.chunkConcurrency, model?.concurrency ?? h.chunkConcurrency);
      const outcomes = await mapWithConcurrency(chunks, concurrency, chunk =>
        this.judgeChunk(request, chunk, chunks.length, signal, model));
      if (signal?.aborted) return { ok: false, status: 499, code: 'client_closed', message: '客户端已断开' };
      if (outcomes.every(o => o.suggestions === null)) {
        if (outcomes.some(o => o.reason === 'jev_access_denied')) {
          return { ok: false, status: 502, code: 'jev_access_denied',
            message: 'Jev 拒绝了评分请求，请站点管理员检查评分服务的访问权限。' };
        }
        if (outcomes.some(o => o.reason === 'budget_exhausted')) {
          return { ok: false, status: 429, code: 'budget_exhausted', message: '今日智能高亮预算已用完' };
        }
        return { ok: false, status: 503, code: 'highlight_unavailable', message: '智能高亮暂时不可用，请稍后再试', retryAfterSec: 30 };
      }
      const suggestions = rankQuotes(outcomes.flatMap(o => o.suggestions ?? []), kept);
      const selected = new Set(suggestions.map(s => s.id));
      const usage: JudgeUsage = {};
      const body: SuggestBody = { judge: 'llm', suggestions, degraded, usage };
      outcomes.forEach((outcome, i) => {
        if (outcome.fallbackFrom) body.fallbackFrom = outcome.fallbackFrom;
        if (outcome.model) body.model = outcome.model;
        addUsage(usage, outcome.usage);
        for (const { id } of chunks[i]!.blocks) {
          if (!selected.has(id)) degraded.push({ id, reason: outcome.reason ?? 'not_worth' });
        }
      });
      if (!model?.personal && outcomes.every(o => o.suggestions !== null)) {
        this.writeCache(key, accepted, body);
      }
      return { ok: true, body };
    } finally {
      release();
    }
  }
}
