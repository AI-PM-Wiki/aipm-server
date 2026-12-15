import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { ArticleSummaryService, summaryRevision, validateSummary } from './article-summary.ts';
import { DailyBudget } from './budget.ts';
import { loadConfig } from './config.ts';
import { Semaphore } from './rate-limit.ts';
import { parseIndexPayload, WikiIndex } from './search.ts';

const [indexPath, cacheDir, envFile, mode] = process.argv.slice(2);
assert.ok(indexPath && cacheDir && envFile && (mode === 'generate' || mode === 'cached'),
  'provide the built search index, a dedicated cache directory, authorized test environment and generate|cached');
process.loadEnvFile(envFile);
const { AIPM_REAL_MODEL_BASE_URL, AIPM_REAL_MODEL_API_KEY, AIPM_REAL_MODEL_NAME } = process.env;
assert.ok(AIPM_REAL_MODEL_BASE_URL && AIPM_REAL_MODEL_API_KEY && AIPM_REAL_MODEL_NAME);
assert.equal(new URL(AIPM_REAL_MODEL_BASE_URL).protocol, 'https:');
const config = loadConfig({
  ANTHROPIC_API_KEY: AIPM_REAL_MODEL_API_KEY,
  ANTHROPIC_BASE_URL: AIPM_REAL_MODEL_BASE_URL,
  SUMMARY_MODEL: AIPM_REAL_MODEL_NAME,
  SUMMARY_CACHE_DIR: cacheDir,
});
const index = WikiIndex.fromDocs(parseIndexPayload(JSON.parse(await readFile(indexPath, 'utf8'))));
const article = index.readSummaryArticle('/ai/evaluation/');
assert.ok(article && article.text.length && article.sections.length > 1);
const budget = new DailyBudget(mode === 'cached' ? 0.000001 : config.dailyBudgetUsd);
const summaries = new ArticleSummaryService(config, budget, new Semaphore(1));
const revision = summaryRevision(article, config.summary.model);
const cached = await summaries.readCached(article, revision);
assert.equal(!!cached, mode === 'cached');
const results = await Promise.all(Array.from({ length: 6 }, () => summaries.get(article)));
const summary = results[0]!;
for (const result of results) assert.deepEqual(result, summary);
validateSummary(summary, article, revision);
assert.ok(summary.reading.overview.trim().length);
assert.ok(summary.mindmap.branches.some(item => item.anchor));
assert.ok(summary.reading.sections.some(item => item.anchor));
assert.deepEqual(await readdir(cacheDir), [revision + '.json']);
assert.equal(await summaries.readCached({ ...article, text: article.text + '\n' }, revision), null);
assert.equal(await summaries.readCached(article, summaryRevision(article, summary.model + '-other')), null);
if (mode === 'cached') {
  assert.deepEqual(summary, cached);
  assert.equal(budget.spentUsd, 0);
} else assert.ok(budget.spentUsd > 0);
console.log({ mode, revision, overviewLength: summary.reading.overview.length,
  branches: summary.mindmap.branches.length, sections: summary.reading.sections.length });
