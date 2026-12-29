import type { InteractionAnswer, InteractionQuestion, InteractionRequest } from '@agent-chat/shared';

type Obj = Record<string, unknown>;
type Field = { question: InteractionQuestion; decode: (values: string[]) => unknown };

function object(v: unknown): v is Obj {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function label(v: unknown) {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

// Option captions aren't the values expected by the native server. Keep
// the conversion here so a human's answer can never invent an enum value.
function choices(schema: Obj, multiple: boolean) {
  const titled = schema[multiple ? 'anyOf' : 'oneOf'];
  const titles = schema.enumNames;
  const data = Array.isArray(titled)
    ? titled
    : Array.isArray(schema.enum)
      ? schema.enum.map((value, index) => ({
          const: value,
          title: Array.isArray(titles) ? titles[index] : undefined,
        }))
      : [];
  if (!data.length || !data.every((item) => object(item) && typeof item.const === 'string')) return;
  const captions = data.map((i) => label(i.title) ?? i.const);
  const options = new Map<string, string>();
  for (const [i, item] of data.entries()) {
    const title = captions[i];
    const name =
      title && captions.indexOf(title) === captions.lastIndexOf(title)
        ? title
        : title + ' (' + item.const + ')';
    if (!name.trim() || options.has(name)) return;
    options.set(name, item.const);
  }
  return options;
}

function field(key: string, schema: Obj, optional: boolean): Field | undefined {
  const title = label(schema.title) ?? key;
  const help = label(schema.description);
  const question: InteractionQuestion = {
    id: key,
    header: help ? title : undefined,
    question: help ?? title,
    optional,
  };
  if (schema.type === 'boolean') {
    question.options = [{ label: '是' }, { label: '否' }];
    return { question, decode: (v) => v[0] === '是' };
  }
  const many = schema.type === 'array';
  if (many || (schema.type === 'string' && (schema.enum || schema.oneOf))) {
    const source = many ? schema.items : schema;
    if (!object(source)) return;
    const options = choices(source, many);
    if (!options) return;
    question.options = [...options.keys()].map((label) => ({ label }));
    question.multiple = many;
    if (many) {
      if (typeof schema.minItems === 'number') question.minItems = schema.minItems;
      if (typeof schema.maxItems === 'number') question.maxItems = schema.maxItems;
    }
    return { question, decode: (v) => (many ? v.map((name) => options.get(name)) : options.get(v[0])) };
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    question.inputType = schema.type;
    if (typeof schema.minimum === 'number') question.min = schema.minimum;
    if (typeof schema.maximum === 'number') question.max = schema.maximum;
    return { question, decode: (v) => Number(v[0]) };
  }
  if (schema.type !== 'string' || schema.writeOnly || schema.secret) return;
  if (schema.format === 'uri') question.inputType = 'url';
  else if (schema.format === 'email' || schema.format === 'date' || schema.format === 'date-time')
    question.inputType = schema.format;
  else if (schema.format != null) return;
  if (typeof schema.minLength === 'number') question.minLength = schema.minLength;
  if (typeof schema.maxLength === 'number') question.maxLength = schema.maxLength;
  return { question, decode: (v) => v[0] };
}

export function elicitationForm(
  serverName: string,
  message: string,
  schema: unknown,
):
  | {
      request: InteractionRequest;
      content: (answer: InteractionAnswer) => Record<string, unknown> | null;
    }
  | undefined {
  if (!object(schema) || schema.type !== 'object' || !object(schema.properties)) return;
  const props = schema.properties;
  const required = schema.required ?? [];
  if (
    !Array.isArray(required) ||
    required.some((key) => typeof key !== 'string' || !Object.hasOwn(props, key))
  )
    return;
  const description = serverName + ' · ' + message;
  const fields: Field[] = [];
  for (const [name, property] of Object.entries(props)) {
    if (!name.trim() || !object(property)) return;
    const f = field(name, property, !required.includes(name));
    if (!f) return;
    fields.push(f);
  }
  if (!fields.length) {
    return {
      request: {
        kind: 'approval',
        canSkip: false,
        questions: [
          {
            id: 'confirm',
            header: serverName,
            question: message || '确认继续？',
            options: [{ label: '确认' }, { label: '拒绝' }],
          },
        ],
      },
      content: (answer) => (answer.answers?.confirm?.[0] === '确认' ? {} : null),
    };
  }
  return {
    request: { kind: 'question', description, questions: fields.map((f) => f.question), canSkip: true },
    content: (answer) => {
      if (answer.skip) return null;
      const pairs = [];
      for (const { question, decode } of fields) {
        const v = answer.answers[question.id];
        if (!v?.length) {
          if (!question.optional) return null;
          continue;
        }
        pairs.push([question.id, decode(v)]);
      }
      return Object.fromEntries(pairs);
    },
  };
}
