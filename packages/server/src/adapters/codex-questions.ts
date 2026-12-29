import type { InteractionQuestion } from '@agent-chat/shared';
import { setImmediate } from 'node:timers/promises';
import type { SubmitDeliveryInput } from './types.ts';
import { approvalRequest, approved } from './native-approval.ts';

type Json = Record<string, unknown>;
type Reply = NonNullable<SubmitDeliveryInput['interaction']>;

function question(value: unknown): InteractionQuestion {
  const q = value as Json;
  if (typeof q?.id !== 'string' || !q.id || typeof q.question !== 'string' || !q.question.trim())
    throw new RangeError('无效的 Codex 问题');
  const options = Array.isArray(q.options)
    ? q.options.map((o) => {
        if (typeof o?.label !== 'string' || !o.label) throw new RangeError('无效的 Codex 选项');
        return { label: o.label, description: typeof o.description === 'string' ? o.description : undefined };
      })
    : undefined;
  return {
    id: q.id,
    header: typeof q.header === 'string' ? q.header : undefined,
    question: q.question,
    secret: q.isSecret === true,
    options,
    allowText: !options?.length || q.isOther === true,
  };
}

// Never carry an "always allow" amendment from a room into the user's application.
function approval(method: string, p: Json, paths?: string[]) {
  const lines = [p.reason, p.cwd].filter((s): s is string => typeof s === 'string' && !!s);
  if (method === 'item/commandExecution/requestApproval') {
    if (Array.isArray(p.availableDecisions) && !p.availableDecisions.includes('accept')) return;
    if (typeof p.command === 'string') lines.push(p.command);
    if (p.networkApprovalContext) lines.push(JSON.stringify(p.networkApprovalContext));
    if (p.additionalPermissions) lines.push(JSON.stringify(p.additionalPermissions));
    if (!p.command && !p.networkApprovalContext && !p.additionalPermissions) return;
    return approvalRequest('执行命令', lines.join('\n'));
  }
  if (method === 'item/fileChange/requestApproval') {
    if (paths?.length) lines.push(...paths);
    if (p.grantRoot) lines.push('请求写入目录：' + String(p.grantRoot));
    if (!lines.length) return;
    return approvalRequest('修改文件', lines.join('\n'));
  }
  if (method === 'item/permissions/requestApproval' && p.permissions && typeof p.permissions === 'object') {
    lines.push(JSON.stringify(p.permissions));
    return approvalRequest('授予本轮权限', lines.join('\n'));
  }
}

// Inbound RPC ids belong to one app-server connection. A desktop queue does
// not own the writer, so no request on that path may complete a local form.
export class CodexQuestions {
  private threadId: string;
  private readonly owner: () => string | undefined;
  private readonly reply: Reply;
  private readonly pending = new Map<unknown, AbortController>();
  private readonly asked = new Set<string>();
  private readonly asyncItems = new Map<string, Json>();
  private readonly files = new Map<string, string[]>();

  constructor(threadId: string, owner: () => string | undefined, reply: Reply) {
    this.threadId = threadId;
    this.owner = owner;
    this.reply = reply;
  }
  setThread(threadId: string) {
    this.close();
    this.asyncItems.clear();
    this.asked.clear();
    this.threadId = threadId;
  }

  observe(msg: Json) {
    const params = msg.params as Json;
    if (params?.threadId !== this.threadId) return;
    if (msg.method === 'item/completed' && typeof params.turnId === 'string')
      this.capture(params.turnId, params.item as Json);
    if (msg.method === 'serverRequest/resolved') this.pending.get(params.requestId)?.abort();
    if (msg.method === 'turn/completed' && (params.turn as Json)?.id === this.owner()) this.close();
    if (msg.method === 'item/started' || msg.method === 'item/fileChange/patchUpdated') {
      const item = msg.method === 'item/started' ? (params.item as Json) : params;
      const id = item?.itemId ?? item?.id;
      if (typeof id === 'string' && typeof params.turnId === 'string' && Array.isArray(item?.changes)) {
        this.files.set(
          params.turnId + ':' + id,
          item.changes.flatMap((c) => (typeof c?.path === 'string' ? [c.path] : [])),
        );
      }
    }
  }

  // Newer clients use an agentMessage with structured options and no
  // reverse RPC. An empty final_answer can follow before the owner answers.
  capture(turnId: string, item: Json) {
    if (
      turnId !== this.owner() ||
      item?.type !== 'agentMessage' ||
      item.delivery !== 'async' ||
      typeof item.id !== 'string' ||
      this.asked.has(item.id) ||
      !Array.isArray(item.questions) ||
      !item.questions.length
    )
      return;
    if (
      item.questions.every(
        (q) =>
          typeof q?.title === 'string' &&
          q.title.trim() &&
          (q.options == null ||
            (Array.isArray(q.options) && q.options.every((o: unknown) => typeof o === 'string' && o.trim()))),
      )
    )
      this.asyncItems.set(item.id, item);
  }

  async askAsync(turnId: string) {
    if (turnId !== this.owner() || !this.asyncItems.size) return;
    for (const key of this.asyncItems.keys()) this.asked.add(key);
    const items = [...this.asyncItems.values()];
    this.asyncItems.clear();
    const questions = items.flatMap((item) =>
      (item.questions as { title: string; options?: string[] }[]).map((q, i) => ({
        id: JSON.stringify(['request_user_input_async', item.id, i]),
        question: q.title,
        allowText: true,
        options: q.options?.map((label) => ({ label })),
      })),
    );
    const answer = await this.reply(
      { kind: 'question', questions, canSkip: true },
      new AbortController().signal,
    );
    if (!answer || turnId !== this.owner()) return;
    const values = questions.map((q) => ({
      questionItemId: q.id,
      answer: answer.skip ? '' : answer.answers[q.id][0],
    }));
    return (
      '<send_user_message_question_reply>\n' +
      JSON.stringify(values) +
      '\n</send_user_message_question_reply>'
    );
  }

  async handle(msg: Json): Promise<Json | undefined> {
    const p = msg.params as Json;
    if (
      !p ||
      p.threadId !== this.threadId ||
      typeof p.turnId !== 'string' ||
      !p.turnId ||
      typeof msg.method !== 'string'
    )
      return;
    if (this.pending.has(msg.id)) return;
    const ctl = new AbortController();
    this.pending.set(msg.id, ctl);
    try {
      // turn/start and a reverse request may arrive in the same stdout chunk.
      await setImmediate();
      if (ctl.signal.aborted || this.owner() !== p.turnId) return;
      if (msg.method === 'item/tool/requestUserInput') {
        if (!Array.isArray(p.questions) || !p.questions.length) return;
        const questions = p.questions.map(question);
        const response = await this.reply({ kind: 'question', questions, canSkip: true }, ctl.signal);
        if (ctl.signal.aborted || this.owner() !== p.turnId || !response || response.skip)
          return { answers: {} };
        return {
          answers: Object.fromEntries(questions.map((q) => [q.id, { answers: response.answers[q.id] }])),
        };
      }
      if (
        ![
          'item/commandExecution/requestApproval',
          'item/fileChange/requestApproval',
          'item/permissions/requestApproval',
        ].includes(msg.method)
      )
        return;
      const request = approval(msg.method, p, this.files.get(p.turnId + ':' + p.itemId));
      const response = request && (await this.reply(request, ctl.signal));
      const allow = !ctl.signal.aborted && this.owner() === p.turnId && approved(response);
      if (msg.method === 'item/permissions/requestApproval')
        return { permissions: allow ? p.permissions : {}, scope: 'turn' };
      return {
        decision: allow
          ? 'accept'
          : Array.isArray(p.availableDecisions) && !p.availableDecisions.includes('decline')
            ? 'cancel'
            : 'decline',
      };
    } finally {
      this.pending.delete(msg.id);
    }
  }

  close() {
    for (const ctl of this.pending.values()) ctl.abort();
    this.files.clear();
  }
}
