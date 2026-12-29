import { createHash } from 'node:crypto';
import type { InteractionAnswer, InteractionQuestion, InteractionRequest } from '@agent-chat/shared';
import type { ToolPart } from '../outputs.ts';
import { closeInteraction, ensureInteraction, expireMissing } from '../interactions.ts';
import type { RoomStore } from '../store.ts';
import { approvalRequest, approved } from './native-approval.ts';

type Tool = { messageID: string; id: string };
type RequestBase = { sessionID: string; id: string };
type Field = {
  key: string;
  title?: string;
  description?: string;
  type: string;
  required?: boolean;
  format?: 'email' | 'uri' | 'date' | 'date-time';
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  custom?: boolean;
  hidden?: boolean;
  when?: { key: string; op: 'eq' | 'neq'; value: string | number | boolean }[];
  options?: { label: string; value: string; description?: string }[];
};
type Form = RequestBase & {
  title: string;
  fields: Field[];
  metadata?: { kind?: string; tool?: Tool };
};
type Permission = RequestBase & {
  source?: Tool & { type: string };
  action: string;
  message?: string;
  resources: string[];
};
type Native = Form | Permission;
type ResponseData = { method: 'POST' | 'DELETE'; body?: unknown };
type Entry = { type: string; id?: string; content?: (ToolPart & { id?: string })[] };

function externalForm(form: Form): InteractionRequest {
  return {
    kind: 'external',
    canSkip: false,
    questions: [{ id: 'form', question: form.title?.trim() || 'OpenCode 表单' }],
  };
}

// The room displays labels. OpenCode uses typed values for both predicates
// and replies. Translate in both directions, never send a default on behalf
// of the user, and omit unanswered optional fields entirely.
function conditionValue(field: Field, value: string | number | boolean) {
  if (field.type === 'boolean') return typeof value === 'boolean' ? (value ? '是' : '否') : undefined;
  if (field.type === 'number' || field.type === 'integer')
    return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
  if (typeof value !== 'string') return;
  if (!field.options) return value;
  // A custom string could stand for either a displayed label or a raw value.
  if (field.custom && field.options.some((o) => o.label !== o.value)) return;
  return field.options.find((o) => o.value === value)?.label ?? (field.custom ? value : undefined);
}

function formRequest(form: Form): InteractionRequest {
  if (!Array.isArray(form.fields) || !form.fields.length) return externalForm(form);
  const previous = new Map<string, Field>();
  const questions: InteractionQuestion[] = [];
  for (const f of form.fields) {
    if (
      typeof f?.key !== 'string' ||
      !f.key.trim() ||
      previous.has(f.key) ||
      f.hidden ||
      f.pattern ||
      !['string', 'multiselect', 'boolean', 'integer', 'number'].includes(f.type) ||
      (f.options &&
        (!Array.isArray(f.options) ||
          (!f.options.length && !f.custom) ||
          f.options.some(
            (o) => typeof o?.label !== 'string' || !o.label.trim() || typeof o.value !== 'string',
          ) ||
          new Set(f.options.map((o) => o.label)).size !== f.options.length ||
          new Set(f.options.map((o) => o.value)).size !== f.options.length)) ||
      (f.when && !Array.isArray(f.when))
    )
      return externalForm(form);
    const when: NonNullable<InteractionQuestion['when']> = [];
    for (const condition of f.when ?? []) {
      const parent = previous.get(condition?.key);
      const value = parent && conditionValue(parent, condition.value);
      if (value === undefined || !['eq', 'neq'].includes(condition.op)) return externalForm(form);
      when.push({ ...condition, value });
    }
    const numeric = f.type === 'integer' || f.type === 'number' ? f.type : undefined;
    // Native constraints apply to the wire value, never the display label.
    // Fixed choices were authored by the host. Only validate free text.
    const freeText = f.type === 'string' && (!f.options || !!f.custom);
    if (
      freeText &&
      (f.format || f.minLength !== undefined || f.maxLength !== undefined) &&
      f.options?.some((o) => o.label !== o.value)
    )
      return externalForm(form);
    const options =
      f.type === 'boolean'
        ? [{ label: '是' }, { label: '否' }]
        : f.options?.map(({ label, description }) => ({ label, description }));
    const header =
      form.metadata?.kind === 'websearch.provider'
        ? 'OpenCode 网页搜索 · 选择会更改原应用的搜索设置'
        : (f.title ?? form.title);
    const question = f.description?.trim() || f.title?.trim() || form.title?.trim() || f.key;
    questions.push({
      id: f.key,
      header: header === question ? undefined : header,
      question,
      optional: !f.required,
      multiple: f.type === 'multiselect',
      allowText: !!f.custom || !options?.length,
      options,
      inputType: numeric ?? (freeText ? (f.format === 'uri' ? 'url' : f.format) : undefined),
      min: numeric ? f.minimum : undefined,
      max: numeric ? f.maximum : undefined,
      minLength: freeText ? f.minLength : undefined,
      maxLength: freeText ? f.maxLength : undefined,
      minItems: f.minItems,
      maxItems: f.maxItems,
      when: when.length ? when : undefined,
    });
    previous.set(f.key, f);
  }
  return { kind: 'question', canSkip: true, questions };
}

function nativeReply(item: Native, answer: InteractionAnswer): ResponseData {
  if ('action' in item)
    return {
      method: 'POST',
      body: { decision: approved(answer) ? 'once' : 'reject' },
    };
  if (answer.skip) return { method: 'DELETE' };
  const fields: Record<string, unknown> = Object.create(null);
  for (const f of item.fields) {
    const values = answer.answers[f.key];
    if (!values?.length) continue;
    const selected = values.map((value) => f.options?.find((o) => o.label === value)?.value ?? value);
    if (f.type === 'boolean') fields[f.key] = selected[0] === '是';
    else if (f.type === 'integer' || f.type === 'number') fields[f.key] = Number(selected[0]);
    else fields[f.key] = f.type === 'multiselect' ? selected : selected[0];
  }
  return { method: 'POST', body: { answer: fields } };
}

const active = new WeakMap<RoomStore, Set<string>>();

function pendingTools(own: Entry[]) {
  const tools: Tool[] = [];
  const searches: Tool[] = [];
  for (const message of own) {
    if (!message.id) continue;
    for (const part of message.content ?? []) {
      if (part.type !== 'tool' || !part.id || (part.state && part.state.status !== 'running')) continue;
      const tool = { messageID: message.id, id: part.id };
      tools.push(tool);
      if (part.state?.status !== 'running') continue;
      if (part.name === 'websearch') searches.push(tool);
      else
        for (const nested of part.state.metadata?.toolCalls ?? [])
          if (nested.tool === 'websearch' && nested.status === 'running') searches.push(tool);
    }
  }
  return (item: Native) => {
    const source = 'action' in item ? item.source : item.metadata?.tool;
    if (source) return tools.find((t) => t.id === source.id && t.messageID === source.messageID);
    // OpenCode's built-in websearch.provider prompt has no tool reference.
    // Attribute only the two known selection forms with a unique live search.
    if (
      !('action' in item) &&
      item.metadata?.kind === 'websearch.provider' &&
      searches.length === 1 &&
      item.fields?.length === 1 &&
      ['choice', 'provider'].includes(item.fields[0]?.key) &&
      item.fields[0].type === 'string' &&
      item.fields[0].options?.length &&
      !item.fields[0].custom
    )
      return searches[0];
  };
}

// OpenCode 2.6 owns forms and permissions on the session. Associate them only
// with assistant messages after this exact user input. A later user message
// or idle boundary can never donate a question to an earlier delivery.
export async function syncOpenCodeQuestions(
  store: RoomStore,
  deliveryId: string,
  sessionId: string,
  entries: Entry[],
  endpoint: string,
  headers: Record<string, string>,
  isCurrent: () => boolean,
) {
  const running = active.get(store) ?? new Set<string>();
  if (running.has(deliveryId) || sessionId === 'global' || !isCurrent() || !store.db.isOpen) return;
  const pos = entries.findIndex((m) => m.type === 'user' && m.id === 'msg_' + deliveryId);
  if (pos < 1) return;
  const own = entries.slice(0, pos);
  if (own.some((m) => m.type !== 'assistant')) {
    expireMissing(store, deliveryId, 'opencode:', []);
    return;
  }
  const toolFor = pendingTools(own);
  running.add(deliveryId);
  active.set(store, running);
  const root = endpoint + '/api/session/' + encodeURIComponent(sessionId) + '/';
  try {
    await Promise.allSettled(
      (['form', 'permission'] as const).map(async (kind) => {
        const list = await fetch(root + kind, {
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(2400),
        });
        if (!list.ok) return;
        const page = (await list.json()) as { data: Native[] };
        if (!Array.isArray(page.data) || !store.db.isOpen || !isCurrent()) return;
        const keys: string[] = [];
        const prefix = 'opencode:' + kind + ':';
        for (const item of page.data) {
          if (!store.db.isOpen || !isCurrent()) return;
          if (!item || item.sessionID !== sessionId || !/^[A-Za-z0-9_-]+$/.test(item.id)) continue;
          const tool = toolFor(item);
          if (!tool) continue;
          let request: InteractionRequest;
          if ('action' in item) {
            if (kind !== 'permission' || item.source?.type !== 'tool' || !Array.isArray(item.resources))
              continue;
            request = approvalRequest(
              'OpenCode 请求授权',
              [item.action, ...item.resources, item.message].filter(Boolean).join('\n'),
            );
          } else {
            if (kind !== 'form') continue;
            request = formRequest(item);
          }
          // A reused request id must not turn yesterday's label selection
          // into a different native value, even if the displayed text matches.
          const revision = createHash('sha256')
            .update(JSON.stringify([tool, item]))
            .digest('hex');
          const key = prefix + item.id + ':' + revision;
          keys.push(key);
          const reply = ensureInteraction(store, deliveryId, key, request);
          if (!reply || request.kind === 'external') continue;
          const { method, body } = nativeReply(item, reply);
          const response = await fetch(
            root + kind + '/' + encodeURIComponent(item.id) + (method === 'POST' ? '/reply' : ''),
            {
              method,
              body: JSON.stringify(body),
              headers,
              redirect: 'error',
              signal: AbortSignal.timeout(4000),
            },
          );
          if (response.ok || [404, 409, 400, 422].includes(response.status))
            closeInteraction(store, deliveryId, key);
        }
        if (store.db.isOpen && isCurrent()) expireMissing(store, deliveryId, prefix, keys);
      }),
    );
  } finally {
    running.delete(deliveryId);
  }
}
