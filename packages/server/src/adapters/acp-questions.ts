import { access, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { InteractionQuestion, InteractionRequest } from '@agent-chat/shared';
import type { SubmitDeliveryInput } from './types.ts';

// Only the published Node CLI and its matching tool are known to support this
// ACP overlay. Never patch a profile on disk or pass the flag to other binaries.
export const dshQuestionVersions = ['0.4.0-rc.1'];
export async function dshQuestionSupport(binary: string) {
  if (!path.isAbsolute(binary) || !/[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/i.test(binary))
    return { reason: '需要官方 Node CLI' } as const;
  const plugin = new URL('./acp-dsh-questions.mjs', import.meta.url);
  const tool = '@deepseek-ai/dsh-tool-ask-user';
  try {
    const pkg = JSON.parse(await readFile(path.resolve(path.dirname(binary), '../package.json'), 'utf8'));
    if (pkg.name !== '@deepseek-ai/dsh' || !dshQuestionVersions.includes(pkg.version))
      return { reason: '当前版本未验证' } as const;
    createRequire(binary).resolve(tool);
    await access(plugin);
    return { plugin, tool } as const;
  } catch {
    return { reason: '无法加载提问插件或依赖' } as const;
  }
}
export async function prepareDshQuestions(binary: string) {
  const info = await dshQuestionSupport(binary);
  if (!info.plugin) return;
  const { plugin, tool } = info;
  try {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-chat-dsh-'));
    const file = path.join(dir, 'questions.yml');
    const cleanup = async () => {
      await unlink(file).catch(() => {});
      await rmdir(dir).catch(() => {});
    };
    try {
      await writeFile(
        file,
        JSON.stringify([
          {
            insert: [
              { id: 'agent-chat-questions', name: plugin.href },
              { id: 'tool-ask-user', name: tool },
            ],
          },
        ]),
        { flag: 'wx' },
      );
      return { file, cleanup };
    } catch {
      await cleanup();
    }
  } catch {
    // Unsupported installs still use standard ACP.
  }
}

type AcpChoice = { kind: string; optionId: string; name?: string };
type DshQuestion = Pick<InteractionQuestion, 'id' | 'question' | 'options' | 'header'> & {
  detail?: string;
  multiSelect?: boolean;
  intent?: { kind: string; approve: string; reject?: string };
};
function dshQuestion(q: DshQuestion): InteractionQuestion {
  const approval = q.intent?.kind === 'approval';
  const options = q.options?.filter(
    (o) => !approval || o.label === q.intent?.approve || o.label === q.intent?.reject,
  );
  return {
    id: q.id,
    header: q.header,
    question: [q.question, q.detail].filter(Boolean).join('\n\n'),
    options: options?.map(({ label, description }) => ({ label, description })),
    multiple: q.multiSelect === true && !approval,
    allowText: !approval,
  };
}

export class AcpQuestions {
  private readonly pending = new Map<string, AbortController>();
  private readonly details = new Map<string, InteractionQuestion[]>();
  private readonly input: SubmitDeliveryInput;
  private readonly active: () => boolean;

  constructor(input: SubmitDeliveryInput, active: () => boolean) {
    this.input = input;
    this.active = active;
  }

  cancel(id?: string) {
    if (id !== undefined) {
      this.details.delete(id);
      this.pending.get(id)?.abort();
    } else {
      this.details.clear();
      for (const controller of this.pending.values()) controller.abort();
    }
  }

  // Kimi supplies the heading and option descriptions on the preceding
  // update. Only the later permission request defines selectable IDs.
  update(id: string, status?: string, rawInput?: unknown) {
    if (status === 'completed' || status === 'failed') return this.cancel(id);
    const questions = (rawInput as { questions?: InteractionQuestion[] })?.questions;
    if (Array.isArray(questions)) this.details.set(id, questions);
  }

  private async ask(id: string, request: InteractionRequest) {
    const { interaction, canAskOwner, canAskOwnerNow } = this.input;
    const allowed = () => this.active() && canAskOwnerNow?.() === true;
    if (!interaction || !canAskOwner || !allowed() || this.pending.has(id)) return;
    const controller = new AbortController();
    this.pending.set(id, controller);
    const timer = setInterval(() => {
      if (!allowed()) controller.abort();
    }, 500);
    try {
      const answer = await interaction(request, controller.signal);
      if (!controller.signal.aborted && allowed()) return answer;
    } finally {
      clearInterval(timer);
      this.pending.delete(id);
    }
  }

  async permission(params: Record<string, unknown>) {
    const call = params?.toolCall as {
      toolCallId?: string;
      title?: string;
      _meta?: { background?: boolean };
      content?: { content?: { type?: string; text?: string } }[];
    };
    if (
      !this.active() ||
      params?.sessionId !== this.input.binding.nativeSessionId ||
      !call?.toolCallId ||
      call._meta?.background ||
      (params._meta as { background?: boolean })?.background
    )
      return;
    const options = params.options as AcpChoice[];
    if (
      !Array.isArray(options) ||
      options.some((o) => typeof o?.optionId !== 'string' || !o.optionId) ||
      new Set(options.map((o) => o.optionId)).size !== options.length
    )
      return;
    const once = options.filter((o) => o.kind === 'allow_once');
    // Kimi encodes human answers as allow_once as well. Choosing the first
    // such answer automatically would silently decide a question or a plan.
    const question =
      call.title === 'AskUserQuestion' ||
      call.title === 'ExitPlanMode' ||
      options.some((o) => /^(q\d+_(opt_|skip)|plan_)/.test(o.optionId)) ||
      once.length > 1;
    if (!question) return this.input.isRunning?.() === false ? undefined : once[0]?.optionId;
    const skip = options.find((o) => o.kind === 'reject_once' && /^q\d+_skip$/.test(o.optionId));
    const choices = options.filter(
      (o) => o !== skip && (o.kind === 'allow_once' || o.kind === 'reject_once'),
    );
    if (
      !choices.length ||
      choices.some((o) => !o.name?.trim()) ||
      new Set(choices.map((o) => o.name)).size !== choices.length
    )
      return;
    const text = call.content
      ?.map((c) => (c.content?.type === 'text' ? c.content.text : ''))
      .filter(Boolean)
      .join('\n\n');
    const detail = this.details.get(call.toolCallId)?.find((q) => q?.question === text);
    const answer = await this.ask(call.toolCallId, {
      kind: 'question',
      canSkip: true,
      questions: [
        {
          id: 'choice',
          header: typeof detail?.header === 'string' ? detail.header : undefined,
          question: text || call.title || '请选择',
          options: choices.map((o) => {
            const description = Array.isArray(detail?.options)
              ? detail.options.find((option) => option?.label === o.name)?.description
              : undefined;
            return { label: o.name!, description: typeof description === 'string' ? description : undefined };
          }),
        },
      ],
    });
    if (answer?.skip) return skip?.optionId;
    const values = answer?.answers.choice;
    if (values?.length === 1) return choices.find((o) => o.name === values[0])?.optionId;
  }

  async ipc(message: unknown, reply: (message: Record<string, unknown>) => void) {
    const m = message as { kind: string; id: string; sessionId: string; questions: DshQuestion[] };
    if (!m || typeof m.id !== 'string' || !m.id) return;
    const own = m.sessionId === this.input.binding.nativeSessionId;
    if (own && m.kind === 'agent-chat-cancel') return this.cancel(m.id);
    if (m.kind !== 'agent-chat-question') return;
    const result: Record<string, unknown> = { kind: 'agent-chat-answer', id: m.id };
    try {
      if (!own || !Array.isArray(m.questions) || !m.questions.length) return;
      const questions = m.questions.map(dshQuestion);
      const answer = await this.ask(m.id, {
        kind: questions[0].allowText ? 'question' : 'approval',
        canSkip: true,
        questions,
      });
      if (!answer || (answer.skip && !questions[0].allowText)) return;
      result.answers = questions.map((q) => {
        const values = answer.skip ? [] : answer.answers[q.id];
        const offered = new Set(q.options?.map((o) => o.label));
        const selected = values.filter((v) => offered.has(v));
        const custom = q.allowText ? values.find((v) => !offered.has(v)) : undefined;
        return { id: q.id, selected, custom };
      });
    } catch {
      // A missing or invalid answer cancels only this native question.
    } finally {
      reply(result);
    }
  }
}
