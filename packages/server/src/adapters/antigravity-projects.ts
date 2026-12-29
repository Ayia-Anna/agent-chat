import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { folderSetKey } from '../project-folders.ts';
import type { ConversationService } from './antigravity-host.ts';

export type AntigravityProject = { projectId: string | null; roots: string[] };
type Resource = { folderUri?: string; gitFolder?: { folderUri?: string } };
type Project = {
  id: string;
  archived?: boolean;
  isWorkspaceOnly?: boolean;
  backendType?: string;
  projectResources?: { resources?: Resource[] };
};
type Method =
  | 'ListProjects'
  | 'ReadProjects'
  | 'ReadProject'
  | 'CreateProject'
  | 'CreateConversation'
  | 'GetConversation'
  | 'GetConversationMetadata'
  | 'GetTrajectoryTurns'
  | 'GetCascadeTrajectorySteps'
  | 'HandleCascadeUserInteraction';
const local = 'BACKEND_TYPE_LOCAL';
const outside = 'outside-of-project';

export async function antigravityCall<T>(
  host: ConversationService,
  method: Method,
  body: object,
  signal?: AbortSignal,
): Promise<T> {
  const api = method.endsWith('Conversation')
    ? 'product.v1.ConversationService'
    : 'exa.language_server_pb.LanguageServerService';
  const response = await fetch(`http://${host.address}/${api}/${method}`, {
    method: 'POST',
    redirect: 'error',
    signal: signal ?? AbortSignal.timeout(method.startsWith('Create') ? 12000 : 5000),
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': host.csrf,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok)
    throw new RangeError(`Antigravity ${method} 失败（HTTP ${response.status}），请核对宿主状态和版本`);
  return (await response.json()) as T;
}

// Local Antigravity encodes the drive colon in file:///e%3A/... URIs.
// Decode the URI exactly once and never treat remote resources as local paths.
function exact(project: Project, roots: string[]) {
  const items = project?.projectResources?.resources;
  if (
    !project?.id ||
    project.id === outside ||
    project.archived ||
    project.isWorkspaceOnly ||
    (project.backendType &&
      project.backendType !== local &&
      project.backendType !== 'BACKEND_TYPE_UNSPECIFIED') ||
    !Array.isArray(items) ||
    !items.length
  )
    return false;
  const paths: string[] = [];
  for (const resource of items) {
    const uri = resource?.folderUri ?? resource?.gitFolder?.folderUri;
    if (typeof uri !== 'string' || !uri.startsWith('file://')) return false;
    try {
      const url = new URL(uri);
      if (url.search || url.hash) return false;
      paths.push(fileURLToPath(url));
    } catch {
      return false;
    }
  }
  return folderSetKey(paths) === folderSetKey(roots);
}

export async function checkAntigravityProject(host: ConversationService, receipt: AntigravityProject) {
  if (!receipt.projectId) return receipt.projectId === null && !receipt.roots.length;
  const { project, notFoundOnDisk, errorMessage } = await antigravityCall<{
    project?: Project;
    notFoundOnDisk?: boolean;
    errorMessage?: string;
  }>(host, 'ReadProject', { id: receipt.projectId });
  return (
    !notFoundOnDisk && !errorMessage && project?.id === receipt.projectId && exact(project, receipt.roots)
  );
}

async function localResource(folder: string): Promise<Resource> {
  const folderUri = pathToFileURL(folder).href.replace(
    /^file:\/\/\/([A-Za-z]):/,
    (_, drive: string) => 'file:///' + drive.toLowerCase() + '%3A',
  );
  try {
    const git = await stat(path.join(folder, '.git'));
    if (git.isDirectory() || git.isFile()) return { gitFolder: { folderUri } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new RangeError('无法检查源文件夹的 Git 类型');
  }
  return { folderUri };
}

async function findOrCreate(host: ConversationService, name: string, roots: string[]) {
  const { projectIds = [] } = await antigravityCall<{ projectIds?: string[] }>(host, 'ListProjects', {
    backend: local,
  });
  if (!Array.isArray(projectIds) || projectIds.some((x) => typeof x !== 'string' || !x))
    throw new RangeError('Antigravity 项目列表格式异常，未创建项目');
  const ids = projectIds.filter((id) => id !== outside);
  for (let start = 0; start < ids.length; start += 50) {
    const batch = ids.slice(start, start + 50);
    const page = await antigravityCall<{ projects: Project[]; failedIds?: string[]; notFoundIds?: string[] }>(
      host,
      'ReadProjects',
      { ids: batch },
    );
    if (!Array.isArray(page.projects) || page.failedIds?.length || page.notFoundIds?.length)
      throw new RangeError('无法完整读取 Antigravity 项目，请刷新后重试');
    const projects = new Map(page.projects.map((p) => [p.id, p]));
    for (const id of batch) {
      const project = projects.get(id);
      if (!project) throw new RangeError('Antigravity 项目列表已变化，未创建项目');
      if (exact(project, roots)) return id;
    }
  }
  // The local service expects the client to assign an ID and returns an empty acknowledgement.
  const id = randomUUID();
  const resources = await Promise.all(roots.map(localResource));
  await antigravityCall(host, 'CreateProject', {
    backend: local,
    project: { id, name, projectResources: { resources }, isWorkspaceOnly: false },
  });
  return id;
}

// Concurrent invites share only the project lookup, never the conversation.
const resolving = new Map<string, Promise<string>>();
export async function antigravityProject(
  host: ConversationService,
  name: string,
  roots: string[],
): Promise<AntigravityProject> {
  if (!roots.length) return { projectId: null, roots: [] };
  const key = host.address + folderSetKey(roots);
  let job = resolving.get(key);
  if (!job) {
    job = findOrCreate(host, name, roots).finally(() => resolving.delete(key));
    resolving.set(key, job);
  }
  const receipt = { projectId: await job, roots };
  if (!(await checkAntigravityProject(host, receipt)))
    throw new RangeError('Antigravity 项目目录与选择不符，未创建对话');
  return receipt;
}
