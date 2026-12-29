import type { InteractionAnswer, InteractionRequest } from '@agent-chat/shared';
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
  custom?: boolean;
  hidden?: boolean;
  when?: unknown;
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
type Entry = { type: string; id?: string; content?: { type: string; id?: string }[] };

function formRequest(form: Form): InteractionRequest {
  if (
    form.metadata?.kind !== 'question' ||
    !Array.isArray(form.fields) ||
    !form.fields.length ||
    form.fields.some(
      (f) =>
        f.hidden ||
        f.when ||
        !['string', 'multiselect'].includes(f.type) ||
        (f.options && new Set(f.options.map((o) => o.label)).size !== f.options.length),
    )
  ) {
    return {
      kind: 'external',
      canSkip: false,
      questions: [{ id: 'form', question: '请在 OpenCode 原会话完成表单。' }],
    };
  }
  return {
    kind: 'question',
    canSkip: true,
    questions: form.fields.map((f) => ({
      id: f.key,
      header: f.title,
      question: f.description || f.title || form.title,
      allowText: !!f.custom || !f.options?.length,
      multiple: f.type === 'multiselect',
      options: f.options?.map((o) => ({ label: o.label, description: o.description })),
    })),
  };
}

function nativeReply(item: Native, answer: InteractionAnswer): ResponseData {
  if ('action' in item)
    return {
      method: 'POST',
      body: { decision: approved(answer) ? 'once' : 'reject' },
    };
  if (answer.skip) return { method: 'DELETE' };
  const fields = item.fields.map((f) => {
    const selected = answer.answers[f.key].map(
      (value) => f.options?.find((o) => o.label === value)?.value ?? value,
    );
    return [f.key, f.type === 'multiselect' ? selected : selected[0]];
  });
  return { method: 'POST', body: { answer: Object.fromEntries(fields) } };
}

const active = new WeakMap<RoomStore, Set<string>>();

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
  if (running.has(deliveryId)) return;
  const pos = entries.findIndex((m) => m.type === 'user' && m.id === 'msg_' + deliveryId);
  if (pos < 1) return;
  const own = entries.slice(0, pos);
  if (own.some((m) => m.type !== 'assistant')) return;
  const sources = new Set(own.flatMap((m) => (m.id ? [m.id] : [])));
  if (!sources.size) return;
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
          let request: InteractionRequest;
          if ('action' in item) {
            if (kind !== 'permission' || item.source?.type !== 'tool' || !sources.has(item.source.messageID))
              continue;
            request = approvalRequest(
              'OpenCode 请求授权',
              [item.action, ...item.resources, item.message].filter(Boolean).join('\n'),
            );
          } else {
            if (kind !== 'form' || !item.metadata?.tool || !sources.has(item.metadata.tool.messageID))
              continue;
            request = formRequest(item);
          }
          const key = prefix + item.id;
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
