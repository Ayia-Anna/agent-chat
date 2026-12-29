import { ensureCodexTrust } from './codex-trust.ts';
import { createHash, randomUUID } from 'node:crypto';
import { folderSetKey } from '../project-folders.ts';
import type { codexClient, CodexThread } from './codex-rpc.ts';

type Client = Pick<ReturnType<typeof codexClient>, 'call'>;
type Project = { id: string; name?: string; roots: { path: string }[] };
export type CodexProjectReceipt = { projectId: string | null; accountKey: string; roots: string[] };

function exact(project: Project, folders: string[]) {
  return (
    !!project?.id &&
    Array.isArray(project.roots) &&
    project.roots.every((r) => typeof r.path === 'string') &&
    folderSetKey(project.roots.map((r) => r.path)) === folderSetKey(folders)
  );
}

export async function codexAccountKey(client: Client) {
  const { account, userId, workspaceRouting } = await client.call<{
    account: { type: string; email?: string; workspaceName?: string } | null;
    userId?: string;
    workspaceRouting?: { chatgptAccountId?: string };
  }>('account/read', {});
  if (!account) throw new RangeError('请先登录 Codex，再新建对话');
  // Empty threads are omitted from currentAccountOnly listings. Keep only a
  // digest of the account/workspace identity for the very first submission.
  const user = userId || account.email;
  if (!user) throw new RangeError('Codex 未提供可核对的账号标识，请使用 ChatGPT 登录或邀请已有对话');
  return createHash('sha256')
    .update(JSON.stringify([account.type, user, workspaceRouting?.chatgptAccountId ?? account.workspaceName]))
    .digest('hex');
}

async function findOrCreate(client: Client, name: string, folders: string[]) {
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const page = await client.call<{ data: Project[]; nextCursor?: string }>('project/list', {
      cursor,
      limit: 100,
    });
    const match = page.data.find((p) => exact(p, folders));
    if (match) return match.id;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new RangeError('Codex 项目列表分页异常，未创建项目');
    if (cursor) seen.add(cursor);
  } while (cursor);
  const { project } = await client.call<{ project: Project }>('project/create', {
    name,
    roots: folders.map((path) => ({ path })),
    idempotencyKey: randomUUID(),
  });
  if (!exact(project, folders)) throw new RangeError('Codex 项目文件夹与选择不一致，未创建对话');
  return project.id;
}

// Two concurrent invites to a previously unseen set of roots share only the
// project lookup. Each invitation still gets its own distinct thread.
const resolving = new Map<string, Promise<string>>();
function projectFor(client: Client, accountKey: string, name: string, folders: string[]) {
  const key = accountKey + folderSetKey(folders);
  const active = resolving.get(key);
  if (active) return active;
  const work = findOrCreate(client, name, folders).finally(() => resolving.delete(key));
  resolving.set(key, work);
  return work;
}

export async function readCodexProject(client: Client, receipt: CodexProjectReceipt) {
  if (!receipt.projectId) return;
  const { project } = await client.call<{ project: Project }>('project/read', {
    projectId: receipt.projectId,
  });
  return project?.id === receipt.projectId && exact(project, receipt.roots) ? project : undefined;
}

export async function checkCodexProject(client: Client, receipt: CodexProjectReceipt) {
  return !receipt.projectId || !!(await readCodexProject(client, receipt));
}

export async function startCodexSession(
  client: Client,
  input: {
    projectName: string;
    folders: string[];
    defaultDirectory?: string;
    title: string;
    model?: string;
    effort?: string;
    onStarted?: (receipt: {
      nativeSessionId: string;
      nativeTitle: string;
      projectPath: string;
      model: string;
      effort?: string;
      codexProject: CodexProjectReceipt;
    }) => void;
  },
) {
  const accountKey = await codexAccountKey(client);
  const { folders, title, model, effort } = input;
  const projectId = folders.length ? await projectFor(client, accountKey, input.projectName, folders) : null;
  const cwd = folders[0] || input.defaultDirectory;
  if (!cwd) throw new RangeError('缺少 Codex 工作目录');
  const roots = folders.length ? folders : [cwd];
  if (projectId && (await ensureCodexTrust(client, cwd)) === 'untrusted')
    throw new RangeError('Codex 已明确将项目主目录设为不信任，未修改权限或新建对话');
  const result = await client.call<{
    thread: CodexThread;
    runtimeWorkspaceRoots: string[];
    model: string;
    reasoningEffort?: string;
  }>('thread/start', {
    projectId,
    cwd,
    runtimeWorkspaceRoots: roots,
    model,
    ephemeral: false,
    ...(projectId ? { sandbox: 'workspace-write' } : {}),
    config: { model_reasoning_effort: effort },
  });
  const { thread } = result;
  if (
    !thread?.id ||
    thread.ephemeral ||
    thread.parentThreadId ||
    thread.projectId !== projectId ||
    !thread.cwd ||
    folderSetKey([thread.cwd]) !== folderSetKey([cwd]) ||
    !Array.isArray(result.runtimeWorkspaceRoots) ||
    folderSetKey(result.runtimeWorkspaceRoots) !== folderSetKey(roots) ||
    (model && result.model !== model) ||
    (effort && result.reasoningEffort !== effort)
  )
    throw new RangeError('Codex 返回的项目、文件夹或模型不匹配，未入群，请核对原生对话');
  const threadId = thread.id;
  input.onStarted?.({
    nativeSessionId: threadId,
    nativeTitle: title,
    projectPath: cwd,
    model: result.model,
    effort: result.reasoningEffort,
    codexProject: { projectId, roots, accountKey },
  });
  await client.call('thread/name/set', { threadId, name: title });
  const saved = await client.call<{ thread: CodexThread }>('thread/read', { threadId });
  if (saved.thread.id !== threadId || saved.thread.projectId !== projectId || saved.thread.name !== title)
    throw new RangeError('Codex 未确认新对话，请在原生端核对');
  return {
    nativeSessionId: threadId,
    nativeTitle: title,
    projectPath: cwd,
    model: result.model,
    effort: result.reasoningEffort ?? undefined,
    codexProject: { projectId, roots, accountKey },
  };
}

export async function codexModels(client: Client) {
  type Entry = {
    model: string;
    contextWindow?: number;
    context_window?: number;
    hidden: boolean;
    defaultReasoningEffort?: string;
    supportedReasoningEfforts: { reasoningEffort: string }[];
  };
  const list = await client.call<{ data: Entry[] }>('model/list', { limit: 100 });
  return list.data
    .filter((m) => !m.hidden)
    .map((m) => ({
      id: m.model,
      contextWindow: m.contextWindow ?? m.context_window,
      defaultEffort: m.defaultReasoningEffort,
      efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
    }));
}

export async function verifyCreatedThread(
  client: Client,
  session: { nativeSessionId: string; codexProject?: CodexProjectReceipt },
) {
  const receipt = session.codexProject;
  if (!receipt) return false;
  if ((await codexAccountKey(client)) !== receipt.accountKey || !(await checkCodexProject(client, receipt)))
    return false;
  const threadId = session.nativeSessionId;
  const { thread } = await client.call<{ thread: CodexThread }>('thread/read', { threadId });
  if (
    thread.id !== threadId ||
    thread.projectId !== receipt.projectId ||
    !thread.cwd ||
    thread.ephemeral ||
    thread.parentThreadId ||
    thread.status?.type === 'active' ||
    folderSetKey([thread.cwd]) !== folderSetKey([receipt.roots[0]])
  )
    return false;
  const queue = await client.call<{ data: unknown[] }>('thread/queue/list', { threadId, limit: 1 });
  const turns = await client.call<{ data: unknown[] }>('thread/turns/list', {
    threadId,
    limit: 1,
    itemsView: 'notLoaded',
    sortDirection: 'desc',
  });
  return !queue.data.length && !turns.data.length;
}
