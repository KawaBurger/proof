import { containsProviderKey } from '../credentials.js';
import { z } from 'zod';
import type { Check, Verdict } from './types.js';

// Freeze the contract before generation. The functional judge can assess
// observed evidence, but cannot rewrite the expected number or run formulas.
const visible = (n: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(n)
    .refine((s) => !/[\0-\x1f<>\x60]/i.test(s) && !containsProviderKey(s));
const proposal = z
  .object({
    action: visible(120),
    target: visible(45),
    expected: visible(100),
    comparison: z.enum(['amount', 'text', 'absent']),
    calculation: z.string().max(100).optional(),
  })
  .strict();

export function calculate(expression: string) {
  const s = expression.replaceAll(' ', '');
  if (s.length > 100 || !/^-?\d+(?:\.\d+)?(?:[-+*/]\d+(?:\.\d+)?)*$/.test(s))
    throw new Error('Invalid arithmetic');
  const terms = s.match(/[+-]?\d+(?:\.\d+)?(?:[*/]\d+(?:\.\d+)?)*/g)!;
  const value = terms.reduce((sum, term) => {
    const parts = term.split(/([*/])/);
    let n = Number(parts[0]);
    for (let i = 1; i < parts.length; i += 2)
      n = parts[i] === '*' ? n * Number(parts[i + 1]) : n / Number(parts[i + 1]);
    return sum + n;
  }, 0);
  if (!Number.isFinite(value) || Math.abs(value) > 1e9) throw new Error('Invalid result');
  return String(Number(value.toFixed(6)));
}

// Apply an explicit counter bound after doing the arithmetic. A subtraction
// such as 1 - 3 is not itself the expected display of a zero-floor counter.
function applyBounds(number: string, target: string, requirement: string) {
  if (!/计数器|计数工具|计分器/.test(requirement) || !/数量|计数|个数|当前值|分数|得分|数值/.test(target))
    return number;
  const min = requirement.match(
    /(?:最低|最小值?|下限|不得低于|不能低于|不小于|不能小于)\s*(?:为|是|设为|到|[:：])?\s*(-?\d+(?:\.\d+)?)/,
  );
  const max = requirement.match(
    /(?:最高|最大值?|上限|不得超过|不能超过|不大于)\s*(?:为|是|设为|到|[:：])?\s*(-?\d+(?:\.\d+)?)/,
  );
  const low = min ? Number(min[1]) : -Infinity,
    high = max ? Number(max[1]) : Infinity;
  if (low > high) throw new Error('Invalid range');
  return String(Math.max(low, Math.min(high, Number(number))));
}

export function freeze(proposals: unknown, requirement = ''): Check[] {
  const clean = z.array(proposal).min(1).max(6).parse(proposals);
  const checks = clean.map(({ calculation, ...item }, index) => {
    const expected =
      item.comparison === 'amount'
        ? applyBounds(calculate(calculation?.trim() || item.expected), item.target, requirement)
        : item.expected;
    return Object.freeze({ ...item, id: 'c' + (index + 1), expected });
  });
  Object.freeze(checks);
  return checks;
}

export function shopChecks(oat = 26, iced = 24, threshold = 50, discount = 5) {
  // Keep prices in cents. Exercise the exact discount boundary, including
  // falling below it after removal. A single click per intermediate state is
  // represented by the agent's restricted action list.
  const price = (a: number, b: number) => {
    const cents = Math.round(oat * 100) * a + Math.round(iced * 100) * b;
    return String(
      Math.max(0, cents - (cents >= Math.round(threshold * 100) ? Math.round(discount * 100) : 0)) / 100,
    );
  };
  const steps =
    Math.round(oat * 100) + Math.round(iced * 100) < Math.round(threshold * 100) &&
    2 * Math.round(oat * 100) >= Math.round(threshold * 100)
      ? [
          ['各添加一杯燕麦拿铁和冰美式', price(1, 1)],
          ['减掉冰美式，再加一杯燕麦拿铁', price(2, 0)],
          ['减掉一杯燕麦拿铁', price(1, 0)],
        ]
      : [
          ['添加一杯燕麦拿铁', price(1, 0)],
          ['再添加一杯冰美式', price(1, 1)],
          ['移除一杯冰美式', price(1, 0)],
        ];
  return freeze(
    steps.map(([action, expected]) => ({ action, expected, comparison: 'amount', target: '应付' })),
  );
}

export function examplePlan(
  history: string[],
  prompt: string,
  initial: Record<string, string>,
  answer?: string,
) {
  if (/^\s*(?:为什么|为何|请问|如何|怎么|能否解释|如果|假设|解释|介绍)/.test(prompt)) return;
  const source = Object.values(initial).join('\n');
  const ledger = [...history, prompt, answer || ''].join('\n');
  if (!['燕麦拿铁', '抹茶拿铁'].every((n) => (source || ledger).includes(n))) return;
  if (
    !answer &&
    source &&
    /拿铁/.test(prompt) &&
    !/燕麦拿铁|抹茶拿铁/.test(prompt) &&
    /改|调|换|降|涨|设为|便宜|贵/.test(prompt) &&
    !/全部|所有|两种|两个|两款/.test(prompt)
  ) {
    // Do not turn the first number in a discount, a font size, or a relative
    // price change into an absolute unit price in a one-click answer.
    const amount = prompt.match(
      /拿铁(?:的)?(?:单价|价格)?\s*(?:改价?|调(?:整)?|降|涨|设|换)(?:到|成|为|至)\s*[¥￥]?\s*(\d+(?:\.\d+)?)(?=\s*(?:元|块|[，。！,;；!]|$))/,
    );
    if (!amount && !/单价|价格|改价|调价|涨价|降价|便宜|贵/.test(prompt)) return;
    const choices = amount ? ['燕麦拿铁', '抹茶拿铁'].map((n) => n + '改到 ' + amount[1] + ' 元') : [];
    return {
      kind: 'question' as const,
      text: amount
        ? '这里有两款拿铁，你想调整哪一款？'
        : '这里有燕麦拿铁和抹茶拿铁。请告诉我具体品名和新的单价。',
      choices,
    };
  }
  // For standard pricing requests derive the expected totals from the
  // requirement, never from the code under test or a browser observation.
  if (source && !/燕麦拿铁|冰美式/.test(prompt + ' ' + answer)) return;
  if (source && !/改|调|换|降|涨|设为/.test(prompt)) return;
  if (
    source &&
    /抹茶|主题|布局|配色|颜色|样式|名称|插画|字体|标题|背景/.test((prompt + ' ' + answer).split(/[。；]/)[0])
  )
    return;
  const entry = ledger.replace(
    /构建「周末咖啡摊」固定示例|修复演练：移除冰美式后，优惠应随之取消/,
    '燕麦拿铁 26 元，冰美式 24 元，应付满 50 减 5',
  );
  const lastPrice = (name: string) =>
    Number(
      [
        ...entry.matchAll(
          new RegExp(
            name +
              '(?:的)?(?:单价|价格)?(?:调整为|改到|改成|改为|调到|调为|设为|降到|涨到|改价为|售价|为|每杯|[:：])?\\s*[¥￥]?(\\d+(?:\\.\\d+)?)\\s*元',
            'g',
          ),
        ),
      ].at(-1)?.[1],
    );
  const deal = [...entry.matchAll(/满\s*(\d+(?:\.\d+)?)\s*元?\s*减\s*(\d+(?:\.\d+)?)/g)].at(-1);
  const oat = lastPrice('燕麦拿铁'),
    iced = lastPrice('冰美式');
  if (!deal || !oat || !iced || !/应付/.test(entry)) return;
  if (
    source &&
    !/(燕麦拿铁|冰美式)(的)?(单价|价格)?(调整为|改到|改成|改为|调到|调为|设为|降到|涨到|改价为)\s*[¥￥]?\d+(\.\d+)?\s*元/.test(
      prompt + ' ' + answer,
    )
  )
    return;
  return { kind: 'checks' as const, checks: shopChecks(oat, iced, Number(deal[1]), Number(deal[2])) };
}

const norm = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const subjectOf = (key: string) =>
  key.match(/^([\p{Script=Han}]{1,18}?)(?:的)?(?:数量|个数|总数|计数)$/u)?.[1];
const countPattern = (subject: string) =>
  new RegExp('^[ \\t]*(-?\\d{1,10})\\s*(?:个|只|枚|颗|件|杯|张|本|朵|次)\\s*' + subject + '[ \\t]*$', 'gmu');

// Existing plans may encode a counter as a numeric text check. Treat only
// complete numeric literals or complete quantities for that same subject as
// numbers. A text such as “1 个苹果派” is not an apple count.
export function numericExpected(check: Check) {
  if (check.comparison === 'absent') return;
  const expected = norm(check.expected);
  if (check.comparison === 'amount') return expected;
  if (check.target === '页面') return;
  if (/^-?(?:0|[1-9]\d{0,9})(?:\.\d+)?$/.test(expected)) return String(Number(expected));
  const subject = subjectOf(norm(check.target));
  if (subject) return countPattern(subject).exec(expected)?.[1];
}

export function compareReadout(check: Check, actual: string) {
  return { actual, status: actual === numericExpected(check) ? ('passed' as const) : ('failed' as const) };
}

export function compare(check: Check, before: string, after: string): { actual: string; status: Verdict } {
  const page = norm(after);
  const unknown = { actual: '未定位到可核对的结果', status: 'unverified' as const };
  if (!page) return unknown;
  const key = norm(check.target),
    expected = norm(check.expected);
  if (numericExpected(check) !== undefined) {
    const subject = subjectOf(key);
    if (subject && !page.includes(key)) {
      // innerText may split the large numeral from its unit across lines.
      // Match only standalone readings, never instructions or product names.
      const values = [...after.normalize('NFKC').matchAll(countPattern(subject))];
      return values.length === 1 ? compareReadout(check, String(Number(values[0][1]))) : unknown;
    }
    if (subject && (page.split(key).length !== 2 || /[\p{L}\d]$/u.test(page.split(key)[0]))) return unknown;
    const values = page
      .split(key)
      .slice(1)
      .flatMap((s) => {
        const match = s.match(
          /^\s*(?:金额|总额|合计|价格|[（(]元[）)])?\s*[:：]?\s*(?:[¥￥$]|人民币|RMB|CNY)?\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(?![\d.,%/])/i,
        );
        return match ? [Number(match[1].replaceAll(',', ''))] : [];
      });
    if (values.length !== 1 || !Number.isFinite(values[0])) return unknown;
    return compareReadout(check, String(values[0]));
  }
  const has = page.includes(expected);
  if (check.comparison === 'absent') {
    if (!norm(before).includes(expected)) return unknown;
    return {
      actual: has ? '仍显示「' + expected + '」' : '已移除「' + expected + '」',
      status: has ? 'failed' : 'passed',
    };
  }
  // Require a visible exact text fragment, never a match in CSS/source/metadata.
  if (key !== '页面') {
    const parts = page.split(key);
    if (parts.length !== 2) return unknown;
    const value = parts[1].replace(/^[\s:：]+/, '');
    if (!value && expected !== key) return unknown;
    if (value.startsWith(expected) || (expected.startsWith(key) && page.includes(expected)))
      return { actual: expected, status: 'passed' };
    return { actual: value.slice(0, 60), status: 'failed' };
  }
  if (has) return { actual: expected, status: 'passed' };
  return { actual: '没有显示「' + expected + '」', status: 'failed' };
}
