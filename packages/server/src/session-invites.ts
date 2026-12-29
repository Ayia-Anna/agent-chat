import { antigravityEffort } from './adapters/antigravity-models.ts';
import { createHash } from 'node:crypto';
import type { ModelOption, ProductId } from '@agent-chat/shared';
import { projectFolders } from './project-folders.ts';
import { sessionCreator } from './adapters/creation.ts';
import { projectVersion } from './store/rooms.ts';
import { measure, timer } from './diagnostics.ts';
import { cacheProfile } from './profiles.ts';
import type { RoomStore } from './store.ts';
import type { AdapterRegistry } from './adapters/registry.ts';
import type { DiscoveredSession } from './adapters/types.ts';

function target(store: RoomStore, adapters: AdapterRegistry, roomId: string, product: ProductId) {
  const room = store.getRoom(roomId);
  if (!room) throw new RangeError('群聊不存在');
  if (!adapters.supports(product)) throw new RangeError('请选择有效的 Agent');
  if (store.db.prepare('SELECT 1 FROM private_sessions WHERE room_id=?').get(roomId))
    throw new RangeError('专用私聊不能追加成员');
  const demo = room.mode === 'demo';
  const config = store.getConnectorConfig(product, demo);
  if (config?.enabled === false) throw new RangeError('连接已禁用，请先在设置中启用');
  const projectName = room.projectName;
  const folders = store.getProjectFolders(room.mode, projectName);
  if (projectName !== '默认项目') {
    if (!folders.length) throw new RangeError('请先在项目菜单中编辑文件夹');
    if (JSON.stringify(projectFolders(folders, demo)) !== JSON.stringify(folders))
      throw new RangeError('目录指向已变化，请重新确认项目文件夹');
  }
  const version = projectVersion(store, room.mode, projectName);
  const creator = sessionCreator(store, adapters, product, demo, {
    folders,
    projectName,
    binary: config?.customBinaryPath,
  });
  const name = adapters.get(product, false).displayName;
  const { maxRoots } = creator.capabilities;
  if (maxRoots !== null && folders.length > maxRoots)
    throw new RangeError(
      name +
        (maxRoots === 0
          ? ' 仅支持默认项目'
          : ' 只支持一个工作目录，请选择单文件夹项目或改用 Codex、Antigravity'),
    );
  const snapshot = JSON.stringify([
    roomId,
    demo,
    projectName,
    folders,
    product,
    config,
    creator.endpoint,
    version,
  ]);
  return { name, product, demo, creator, projectName, folders, version, snapshot };
}
type Target = ReturnType<typeof target>;

async function catalog(store: RoomStore, scope: Target) {
  const { creator, product } = scope;
  const options = await measure(store, 'models', product, creator.models);
  return {
    options,
    prepare: !!creator.configure,
    detail: creator.detail,
    capabilities: creator.capabilities,
  };
}

export function newSessionOptions(
  store: RoomStore,
  adapters: AdapterRegistry,
  roomId: string,
  product: ProductId,
) {
  return catalog(store, target(store, adapters, roomId, product));
}

function option(value: unknown, limit: number) {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.length > limit || /[\x00-\x1f]/.test(value))
    throw new RangeError('对话名称或模型参数无效');
  return value;
}

function validateSelection(options: ModelOption[], model?: string, effort?: string) {
  const choice = options.find((m) => m.id === model);
  if ((model && !choice) || (effort && !choice?.efforts.includes(effort)))
    throw new RangeError('所选模型或推理强度不可用，请重新选择');
}

function checkNew(store: RoomStore, product: ProductId, nativeId: string) {
  if (
    !nativeId ||
    store.db.prepare('SELECT 1 FROM bindings WHERE product=? AND native_session_id=?').get(product, nativeId)
  )
    throw new RangeError('此对话已有绑定，请核对成员库，未重复邀请');
}

function join(
  store: RoomStore,
  roomId: string,
  scope: Target,
  session: DiscoveredSession,
  title: string,
  roleNote?: string,
  model?: string,
  effort?: string,
) {
  checkNew(store, scope.product, session.nativeSessionId);
  const binding = store.upsertBinding({
    ...session,
    product: scope.product,
    origin: 'new_session',
    displayName: title,
    isDemo: scope.demo,
  });
  if (session.antigravityProject) {
    const { projectId, roots } = session.antigravityProject;
    store.db
      .prepare('INSERT INTO antigravity_session_projects(binding_id,project_id,roots) VALUES (?,?,?)')
      .run(binding.id, projectId, JSON.stringify(roots));
  }
  if (session.codexProject) {
    const { projectId, roots, accountKey } = session.codexProject;
    store.db
      .prepare('INSERT INTO codex_session_projects(binding_id,project_id,roots,account_key) VALUES (?,?,?,?)')
      .run(binding.id, projectId, JSON.stringify(roots), accountKey);
  }
  cacheProfile(store, binding.id, session.model, session.effort);
  const [result] = store.addMembersBatch(roomId, [{ bindingId: binding.id, roleNote }]);
  if (result.status !== 'joined' || !result.member)
    throw new RangeError(result.error ?? '未能将对话加入本群');
  const id = result.member.memberId;
  // Empty Codex threads need the requested settings on their first turn as well.
  if (model && scope.creator.overrideFirstTurn) {
    store.db
      .prepare('INSERT INTO member_models(member_id,model,effort) VALUES (?,?,?)')
      .run(id, model, effort ?? null);
  }
  return store.getMember(id)!;
}

const active = new WeakMap<RoomStore, Set<string>>();
function running(store: RoomStore) {
  if (!active.has(store)) active.set(store, new Set());
  return active.get(store)!;
}

function digest(scope: Target, title: string, note: string, selection: string) {
  return createHash('sha256')
    .update(JSON.stringify([scope.snapshot, title, note, scope.creator.configure ? null : selection]))
    .digest('hex');
}

function commit(
  store: RoomStore,
  adapters: AdapterRegistry,
  roomId: string,
  scope: Target,
  requestId: string,
  session: DiscoveredSession,
  title: string,
  note: string,
  selection: string,
) {
  const end = timer(store, 'join', scope.product);
  try {
    const member = store.transaction(() => {
      if (scope.snapshot !== target(store, adapters, roomId, scope.product).snapshot)
        throw new RangeError('项目或连接已变化，未入群，请核对原生对话');
      const [model, effort] = JSON.parse(selection);
      const member = join(
        store,
        roomId,
        scope,
        session,
        title,
        note || undefined,
        model ?? undefined,
        effort ?? undefined,
      );
      const result = store.db
        .prepare(
          `UPDATE session_invites SET state='joined',member_id=?,selection=?,receipt=NULL
        WHERE request_id=? AND native_id=? AND state NOT IN ('abandoned','joined')`,
        )
        .run(member.memberId, selection, requestId, session.nativeSessionId);
      if (!result.changes) throw new RangeError('邀请已处理');
      return member;
    });
    end('confirmed');
    return { member };
  } catch (e) {
    end('rejected', e);
    throw e;
  }
}

export async function inviteNewSession(
  store: RoomStore,
  adapters: AdapterRegistry,
  roomId: string,
  body: Record<string, unknown>,
): Promise<{
  member?: import('@agent-chat/shared').RoomMemberRecord;
  prepare?: boolean;
  options?: ModelOption[];
  model?: string;
  detail?: string;
}> {
  const product = body.product as ProductId;
  const scope = target(store, adapters, roomId, product);
  const { folders, projectName, creator, version } = scope;
  if (
    body.projectName !== projectName ||
    JSON.stringify(body.folders) !== JSON.stringify(folders) ||
    body.projectId !== version.projectId ||
    body.revision !== version.revision
  )
    throw new RangeError('项目或文件夹已变化，请刷新后重新邀请');
  const title = option(body.title, 48)?.trim() || scope.name + ' 新对话';
  const note = option(body.roleNote, 500)?.trim() ?? '';
  if (creator.capabilities.userNotification && body.confirmUserNotification !== true)
    throw new RangeError('请确认允许以用户身份发送 Antigravity 桥接通知');
  const model = option(body.model, 1024) ?? (creator.capabilities.userNotification ? 'flash' : undefined);
  const effort =
    product === 'antigravity' && model
      ? antigravityEffort(model, option(body.effort, 128))
      : option(body.effort, 128);
  const requestId = body.requestId;
  if (typeof requestId !== 'string' || !/^[a-z0-9_-]{8,100}$/i.test(requestId))
    throw new RangeError('缺少有效的创建请求编号');
  const prepare = body.prepare === true;
  if (prepare && (!creator.configure || effort)) throw new RangeError('无效的准备请求');
  const selection = JSON.stringify([model, effort]);
  const fingerprint = digest(scope, title, note, selection);
  const db = store.db;
  const saved = db.prepare('SELECT * FROM session_invites WHERE request_id=?').get(requestId);
  if (saved) {
    if (saved.fingerprint !== fingerprint) throw new RangeError('请求编号已用于其他邀请');
    if (saved.state === 'joined') {
      const member = store.getMember(String(saved.member_id));
      if (!prepare && saved.selection === selection && member && !member.leftAt) return { member };
      throw new RangeError('此邀请已处理，请在群聊成员中核对');
    }
    if (saved.state !== 'prepared' || !creator.configure || !saved.native_id || running(store).has(requestId))
      throw new RangeError('此请求已提交，尚未确认结果，请先核对原生对话，避免重复创建');
  }
  if (creator.configure && !saved && (!prepare || model)) throw new RangeError('请先创建空对话并读取模型');
  const { options } = await catalog(store, scope);
  if (!creator.configure) validateSelection(options, model, effort);
  if (scope.snapshot !== target(store, adapters, roomId, product).snapshot)
    throw new RangeError('项目或连接已变化，请刷新后重试');
  if (running(store).has(requestId)) throw new RangeError('此邀请正在处理');
  const reserved = saved
    ? db
        .prepare("UPDATE session_invites SET state='creating' WHERE request_id=? AND state='prepared'")
        .run(requestId)
    : db
        .prepare(
          `INSERT OR IGNORE INTO session_invites(request_id,room_id,fingerprint,state,created_at,product,
       title,role_note,selection,project_id,revision) VALUES (?,?,?,'creating',?,?,?,?,?,?,?)`,
        )
        .run(
          requestId,
          roomId,
          fingerprint,
          new Date().toISOString(),
          product,
          title,
          note,
          selection,
          version.projectId,
          version.revision,
        );
  if (!reserved.changes) throw new RangeError('此邀请正在处理，请稍后核对');
  running(store).add(requestId);
  let nativeId = saved?.native_id as string | undefined;
  const input = {
    title,
    model,
    effort,
    nativeSessionId: nativeId,
    onCreated(id: string, receipt?: DiscoveredSession) {
      checkNew(store, product, id);
      db.prepare('UPDATE session_invites SET native_id=?,receipt=? WHERE request_id=?').run(
        id,
        receipt ? JSON.stringify(receipt) : null,
        requestId,
      );
      nativeId = id;
    },
  };
  try {
    if (nativeId) checkNew(store, product, nativeId);
    const result = creator.configure
      ? await measure(store, nativeId ? 'configure' : 'create', product, () => creator.configure!(input))
      : undefined;
    if (!prepare && result?.model === '' && !result.options.some((o) => o.id === ''))
      throw new RangeError('Agent 尚未设置模型，请先选择模型或在宿主中配置默认模型');
    const session =
      result?.session ?? (await measure(store, 'create', product, () => creator.create!(input)));
    if (nativeId && nativeId !== session.nativeSessionId) throw new RangeError('会话已变化，请核对原生端');
    db.prepare(`UPDATE session_invites SET state=?,native_id=?,receipt=?,selection=? WHERE request_id=?`).run(
      prepare ? 'prepared' : 'created',
      session.nativeSessionId,
      JSON.stringify(session),
      prepare ? JSON.stringify([result?.model, session.effort]) : selection,
      requestId,
    );
    if (prepare && result) {
      if (scope.snapshot !== target(store, adapters, roomId, product).snapshot)
        throw new RangeError('项目或连接已变化');
      return {
        prepare: true,
        options: result.options,
        model: result.model,
        detail: '已创建空对话，切换模型后会重新读取支持的推理强度。',
      };
    }
    return commit(store, adapters, roomId, scope, requestId, session, title, note, selection);
  } catch (e) {
    db.prepare("UPDATE session_invites SET state=? WHERE request_id=? AND state='creating'").run(
      creator.configure && nativeId ? 'prepared' : 'unconfirmed',
      requestId,
    );
    if (e instanceof RangeError) throw e;
    throw new RangeError('创建结果未确认，请到未完成邀请核对邀请，未自动重试');
  } finally {
    running(store).delete(requestId);
  }
}

export function pendingInvites(store: RoomStore, roomId: string) {
  return store.db
    .prepare(
      `SELECT request_id,product,state,native_id,created_at,revision FROM session_invites
    WHERE room_id=? AND state NOT IN ('joined','abandoned') ORDER BY created_at DESC`,
    )
    .all(roomId)
    .map((r) => ({
      id: r.request_id,
      product: r.product,
      stage: running(store).has(String(r.request_id))
        ? 'busy'
        : r.state === 'creating'
          ? 'unconfirmed'
          : r.state,
      time: r.created_at,
      revision: r.revision,
      tail: r.native_id
        ? '…' +
          String(r.native_id)
            .slice(-Math.min(6, Math.floor(String(r.native_id).length / 2) || 1))
            .replace(/[^a-zA-Z0-9_-]/g, '•')
        : null,
    }));
}

export async function resolveInvite(
  store: RoomStore,
  adapters: AdapterRegistry,
  roomId: string,
  id: string,
  action: unknown,
) {
  const db = store.db;
  const row = db
    .prepare(
      `SELECT * FROM session_invites WHERE request_id=? AND room_id=?
    AND state NOT IN ('joined','abandoned')`,
    )
    .get(id, roomId);
  if (!row || running(store).has(id)) throw new RangeError('邀请正在处理或已结束');
  if (action === 'abandon') {
    db.prepare("UPDATE session_invites SET state='abandoned',receipt=NULL WHERE request_id=?").run(id);
    return { abandoned: true };
  }
  if (action !== 'resume' || !row.native_id)
    throw new RangeError('无法确认原生编号，请在宿主核对，未重新创建');
  const product = row.product as ProductId,
    scope = target(store, adapters, roomId, product);
  const title = String(row.title),
    note = String(row.role_note),
    selection = String(row.selection);
  if (row.fingerprint !== digest(scope, title, note, selection))
    throw new RangeError('项目版本或连接已变化，请核对原生对话');
  const nativeId = String(row.native_id);
  checkNew(store, product, nativeId);
  running(store).add(id);
  try {
    const receipt = row.receipt ? JSON.parse(String(row.receipt)) : undefined;
    const [model, effort] = JSON.parse(selection);
    const { creator } = scope;
    const { options } = await catalog(store, scope);
    if (!creator.configure) validateSelection(options, model, effort);
    const session = await measure(store, 'verify', product, async () => {
      const verified = await creator.verify(nativeId, receipt);
      if (verified?.nativeSessionId !== nativeId)
        throw new RangeError('无法核对原生会话和项目，请在宿主确认账号、目录与会话状态');
      if (!creator.configure) return verified;
      const current = await creator.configure({
        title,
        nativeSessionId: nativeId,
        onCreated() {
          throw new RangeError('只允许恢复已有会话');
        },
      });
      if (current.model === '' && !current.options.some((o) => o.id === ''))
        throw new RangeError('Agent 尚未设置模型，请先在宿主中配置默认模型');
      if (
        current.session.nativeSessionId !== nativeId ||
        (model && current.model !== model) ||
        (effort && current.session.effort !== effort)
      )
        throw new RangeError('原生会话配置已变化，请先在宿主核对');
      return current.session;
    });
    return commit(store, adapters, roomId, scope, id, session, title, note, selection);
  } catch (e) {
    if (e instanceof RangeError) throw e;
    throw new RangeError('原生会话核对失败，请检查登录与连接');
  } finally {
    running(store).delete(id);
  }
}
