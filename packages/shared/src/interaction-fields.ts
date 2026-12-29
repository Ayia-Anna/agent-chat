import type { InteractionQuestion } from './types.ts';

// Only earlier, visible answers can enable a conditional field. Use one rule
// in the editor and in the server so hidden draft values never reach the agent.
export function visibleQuestions(questions: InteractionQuestion[], values: string[][]) {
  const previous = new Map<string, { q: InteractionQuestion; answers: string[] }>();
  return questions.map((q, i) => {
    const visible =
      !q.when ||
      q.when.every((condition) => {
        const source = previous.get(condition.key);
        if (!source?.answers.length) return false;
        const numeric = source.q.inputType === 'integer' || source.q.inputType === 'number';
        const matched = source.answers.some((v) =>
          numeric ? Number(v) === Number(condition.value) : v === condition.value,
        );
        return condition.op === 'eq' ? matched : !matched;
      });
    if (visible) previous.set(q.id, { q, answers: values[i] });
    return visible;
  });
}

function validDate(text: string) {
  const d = new Date(text + 'T00:00:00Z');
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(d.getTime()) && d.toISOString().startsWith(text);
}

export function fieldError(q: InteractionQuestion, values: string[]): string | undefined {
  if (!values.length) return q.optional ? undefined : '请回答此问题';
  if (q.minItems !== undefined && values.length < q.minItems) return '至少选择 ' + q.minItems + ' 项';
  if (q.maxItems !== undefined && values.length > q.maxItems) return '最多选择 ' + q.maxItems + ' 项';
  for (const value of values) {
    if (q.minLength !== undefined && Array.from(value).length < q.minLength)
      return '至少输入 ' + q.minLength + ' 个字符';
    if (q.maxLength !== undefined && Array.from(value).length > q.maxLength)
      return '最多输入 ' + q.maxLength + ' 个字符';
    if (q.inputType === 'number' || q.inputType === 'integer') {
      const n = Number(value);
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(n))
        return '请输入数字';
      if (q.inputType === 'integer' && !Number.isSafeInteger(n)) return '请输入有效整数';
      if (q.min !== undefined && n < q.min) return '不能小于 ' + q.min;
      if (q.max !== undefined && n > q.max) return '不能大于 ' + q.max;
    } else if (q.inputType === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return '请输入有效邮箱';
    else if (q.inputType === 'url' && !URL.canParse(value)) return '请输入完整的地址';
    else if (q.inputType === 'date' && !validDate(value)) return '请按 YYYY-MM-DD 输入有效日期';
    else if (
      q.inputType === 'date-time' &&
      (!validDate(value.slice(0, 10)) ||
        !/^.{10}T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(value) ||
        !Number.isFinite(Date.parse(value)))
    )
      return '请输入含时区的日期时间，如 2026-01-01T10:00:00+08:00';
  }
}
