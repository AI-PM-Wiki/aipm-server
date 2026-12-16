import { isDeepStrictEqual } from 'node:util';
import jsep from 'jsep';
import type { ModelRate, UnitPrice } from './model-pricing.ts';

const peakHours = jsep('weekday("UTC") >= 1 && weekday("UTC") <= 5 && ' +
  '((hour("UTC") >= 1 && hour("UTC") < 4) || (hour("UTC") >= 6 && hour("UTC") < 10))');
const inputTokens = jsep('u("input_tokens")');
const fields = new Set(['p', 'c', 'cr', 'cc', 'cc1h', 'cc12h', 'ai']);

// 仅读取已知计价项的系数。渠道返回的表达式始终作为数据处理。
function tier(node: jsep.Expression, jev: boolean): UnitPrice | undefined {
  if (node.type !== 'CallExpression') return;
  const call = node as jsep.CallExpression;
  if (call.callee.type !== 'Identifier' || call.callee.name !== 'tier' || call.arguments.length !== 2 ||
      call.arguments[0]?.type !== 'Literal') return;
  const formula = call.arguments[1] as jsep.BinaryExpression;
  if (jev) {
    if (formula.type !== 'BinaryExpression' || formula.operator !== '/' ||
        formula.right.type !== 'Literal' || formula.right.value !== 1_000_000) return;
    const term = formula.left as jsep.BinaryExpression;
    if (term.type !== 'BinaryExpression' || term.operator !== '*' || !isDeepStrictEqual(term.left, inputTokens) ||
        term.right.type !== 'Literal' || typeof term.right.value !== 'number') return;
    return { inputCostPerMtok: term.right.value, outputCostPerMtok: 0 };
  }
  const amounts = new Map<string, number>();
  const terms = [formula];
  while (terms.length) {
    const term = terms.pop()!;
    if (term.type !== 'BinaryExpression') return;
    const { left, right, operator } = term;
    if (operator === '+') {
      terms.push(left as jsep.BinaryExpression, right as jsep.BinaryExpression);
      continue;
    }
    if (operator !== '*' || left.type !== 'Identifier' || typeof left.name !== 'string' ||
        !fields.has(left.name) || amounts.has(left.name) || right.type !== 'Literal' || typeof right.value !== 'number') return;
    amounts.set(left.name, right.value);
  }
  const input = amounts.get('p');
  const output = amounts.get('c');
  if (input == null || output == null) return;
  return { inputCostPerMtok: input, outputCostPerMtok: output,
    cacheReadCostPerMtok: amounts.get('cr'), cacheWriteCostPerMtok: amounts.get('cc') };
}

export function tieredPrice(model: string, expression: string, jev: boolean): ModelRate | undefined {
  let node: jsep.Expression;
  try { node = jsep(expression); }
  catch { return; }
  if (node.type !== 'ConditionalExpression') {
    const price = tier(node, jev);
    return price && { model, ...price };
  }
  const { test, consequent, alternate } = node as jsep.ConditionalExpression;
  const first = tier(consequent, jev);
  const second = tier(alternate, jev);
  if (!first || !second || test.type !== 'BinaryExpression') return;
  const { operator, left, right } = test as jsep.BinaryExpression;
  if (operator === '<=' && left.type === 'Identifier' && left.name === 'len' &&
      right.type === 'Literal' && typeof right.value === 'number' && Number.isSafeInteger(right.value)) {
    return { model, ...first, tiers: [{ ...second, minTokens: right.value + 1 }] };
  }
  if (isDeepStrictEqual(test, peakHours)) {
    return { model, ...second, tiers: [100, 600].map((start, index) => ({
      ...first, days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], start, end: index ? 1000 : 400,
    })) };
  }
}
