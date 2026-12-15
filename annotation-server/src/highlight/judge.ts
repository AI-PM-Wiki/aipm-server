export interface PaletteEntry {
  id: string;
  label: string;
  /** 该颜色的使用语义(如「定义/术语」「关键结论」),Jev 的 choice 选项描述取自这里。 */
  when: string;
}

export interface JudgeBlock {
  id: string;
  text: string;
}

export interface Chunk {
  /** 片序号(从 0 起),用于进度显示。 */
  index: number;
  blocks: JudgeBlock[];
}

export type JudgeSource = 'rules' | 'jev' | 'llm';
export type Density = 'sparse' | 'balanced' | 'detailed';

/** 统一的判定结果。业务逻辑只看得懂这个。 */
export interface Suggestion {
  id: string;
  /** 该不该高亮,0..1。 */
  worth: number;
  /** 色板 id;null = 交给前端用默认色。 */
  color: string | null;
  /** 语义类别(短标签,用于图例与排序展示)。 */
  category: string;
  /** 重要性 0..3，用于选择最有代表性的引文。 */
  importance: number;
  confidence: number | null;
  source: JudgeSource;
}

export interface QuoteSuggestion extends Suggestion {
  quote: string;
  prefix: string;
  suffix: string;
}

export interface JudgeUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface JudgeOutcome<T extends Suggestion = Suggestion> {
  suggestions: T[];
  /** provider 报回的模型 id(如 jev-1.13.0 / claude-haiku-4-5)。 */
  model?: string;
  usage?: JudgeUsage;
}

export interface JudgeChunkRequest {
  page: string;
  title: string;
  palette: PaletteEntry[];
  chunk: Chunk;
  totalChunks: number;
  hints?: Suggestion[];
  signal?: AbortSignal;
}

/** provider 调用失败的可解释原因(用于回退判定与日志)。 */
export class JudgeError extends Error {
  /** 'rate_limited' | 'timeout' | 'http' | 'shape' | 'unavailable' */
  readonly code: string;
  readonly retryAfterSec?: number;
  /**
   * 失败前已经真实产生的用量 —— 调用失败不等于没花钱(例如两次输出都解析不了,
   * token 照扣)。编排器据此结算预算,不把失败当成零成本。
   */
  readonly usage?: JudgeUsage;

  constructor(code: string, message: string, retryAfterSec?: number, usage?: JudgeUsage) {
    super(message);
    this.code = code;
    this.name = 'JudgeError';
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
    if (usage !== undefined) this.usage = usage;
  }
}

export interface HighlightJudge<T extends Suggestion = Suggestion> {
  readonly name: 'jev' | 'llm';
  readonly cacheNamespace?: string;
  /** key / 依赖缺失时为 false → 编排器直接跳过并考虑回退。 */
  readonly available: boolean;
  judge(request: JudgeChunkRequest): Promise<JudgeOutcome<T>>;
}

/** 统一收敛:把任何 provider 的抛错都归成 JudgeError,便于回退判定。 */
export function toJudgeError(err: unknown, fallbackCode = 'http'): JudgeError {
  if (err instanceof JudgeError) return err;
  if (err instanceof Error && err.name === 'AbortError') {
    return new JudgeError('timeout', '调用超时或被取消');
  }
  return new JudgeError(fallbackCode, err instanceof Error ? err.message : String(err));
}
