import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { runSummaryViews, SummaryError } from './article-summary.ts';
import { DailyBudget } from './budget.ts';

const inputs = await Promise.all(['article-summary.ts', 'summary-check.ts', 'summary-real-check.ts'].map(async name => {
  const path = new URL(name, import.meta.url);
  return { path, estimate: (await stat(path)).size };
}));
const sizes = inputs.map(input => input.estimate);
const total = sizes.reduce((sum, size) => sum + size);

for (const limit of [undefined, 1, 2, 3, 8]) {
  const budget = new DailyBudget(total);
  let active = 0;
  let peak = 0;
  const lengths = await runSummaryViews(inputs, budget, async input => {
    peak = Math.max(peak, ++active);
    const data = await readFile(input.path);
    active--;
    budget.settle(input.estimate, data.byteLength);
    return data.byteLength;
  }, limit);
  assert.deepEqual(lengths, sizes);
  assert.equal(peak, Math.min(limit ?? inputs.length, inputs.length));
  assert.equal(active, 0);
  assert.equal(budget.reservedUsd, 0);
  assert.equal(budget.spentUsd, total);
}

const budget = new DailyBudget(total);
const missing = { path: new URL('missing-summary-source', import.meta.url), estimate: 1 };
const read = ({ path }: typeof missing) => readFile(path);
await assert.rejects(runSummaryViews(inputs, budget, read, 0), RangeError);
await assert.rejects(runSummaryViews(inputs, new DailyBudget(total - 1), read, 1),
  (error: unknown) => error instanceof SummaryError && error.code === 'budget_exhausted');
await assert.rejects(runSummaryViews([missing, ...inputs.slice(1)], budget, read, 1), { code: 'ENOENT' });
assert.equal(budget.reservedUsd, missing.estimate);
assert.equal(budget.spentUsd, 0);
console.log('PASS summary concurrency, input order and reservation accounting');
