import type { ModelOption } from '../../shared/src/types.ts';
import type { RoomStore } from './store.ts';
import type { AdapterRegistry } from './adapters/registry.ts';
import { locateCodexBinary } from './adapters/codex.ts';
import { codexClient, type CodexThread } from './adapters/codex-rpc.ts';

export function cacheProfile(store: RoomStore, id: string, model?: string | null, effort?: string | null) {
  store.db
    .prepare('INSERT OR REPLACE INTO session_models(binding_id,model,effort) VALUES (?,?,?)')
    .run(id, model ?? null, effort ?? null);
}

export async function memberProfile(
  store: RoomStore,
  adapters: AdapterRegistry,
  room: string,
  id: string,
  body?: Record<string, unknown>,
) {
  const current = () => {
    const seat = store.getMember(id);
    const binding = seat?.bindingId && store.getBinding(seat.bindingId);
    if (!seat || seat.leftAt || seat.roomId !== room || !binding || binding.status !== 'active')
      throw new RangeError('会话已失效');
    if (store.getConnectorConfig(binding.product, binding.isDemo)?.enabled === false)
      throw new RangeError('连接已禁用');
    return binding;
  };
  const b = current();
  const kind = b.isDemo
    ? 'demo'
    : b.product === 'codex' || b.product === 'opencode' || b.product === 'antigravity'
      ? b.product
      : 'readonly';
  let options: ModelOption[] = [];
  const endpoint = adapters.opencode.access.endpoint;
  if (kind === 'demo') {
    options = ['模拟 · 标准', '模拟 · 快速'].map((id) => ({ id, efforts: ['low', 'medium', 'high'] }));
  } else if (kind === 'antigravity') {
    options = ['flash_lite', 'flash', 'pro'].map((id) => ({ id, efforts: [] }));
    const presets = [
      'gemini-4-neon',
      'gemini-4-hydrogen-tiered',
      'gemini-helium',
      'gemini-3.6-flash',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ];
    const observed = store.db
      .prepare(
        `SELECT DISTINCT s.model FROM session_models s JOIN bindings b
      ON s.binding_id=b.id WHERE b.product='antigravity' AND b.is_demo=0 AND b.status='active'`,
      )
      .all();
    const custom = (process.env.AGENT_CHAT_ANTIGRAVITY_MODELS ?? '').split(',').map((id) => id.trim());
    for (const id of new Set([...presets, ...custom, ...observed.map((row) => String(row.model ?? ''))])) {
      if (!/^[a-z0-9_.-]{2,80}$/i.test(id) || options.some((option) => option.id === id)) continue;
      const efforts = ['low', 'medium', 'high'];
      if (id.startsWith('claude')) efforts.push('max');
      if (id === 'gemini-4-neon' || id === 'gemini-helium' || id === 'gemini-4-hydrogen-tiered')
        efforts.push('xhigh');
      options.push({ id, efforts });
    }
  } else if (kind === 'codex' && !(body && body.model === '')) {
    const bin = await locateCodexBinary(store.getConnectorConfig('codex')?.customBinaryPath);
    if (!bin) throw new RangeError('未找到 Codex');
    const client = codexClient(bin);
    try {
      await client.initialize();
      const { thread } = await client.call<{ thread: CodexThread }>('thread/read', {
        threadId: b.nativeSessionId,
      });
      cacheProfile(store, b.id, thread.model, thread.reasoningEffort);
      type Entry = {
        model: string;
        contextWindow?: number;
        context_window?: number;
        hidden: boolean;
        supportedReasoningEfforts: { reasoningEffort: string }[];
      };
      const list = await client.call<{ data: Entry[] }>('model/list', { limit: 100 });
      cacheWindows(
        store,
        'codex',
        list.data.map((m) => ({ id: m.model, contextWindow: m.contextWindow ?? m.context_window })),
      );
      options = list.data
        .filter((m) => !m.hidden)
        .map((m) => ({ id: m.model, efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort) }));
    } finally {
      await client.close();
    }
  } else if (kind === 'opencode') {
    const profile = await adapters.opencode.modelSettings(b.nativeSessionId);
    options = profile.options;
    cacheWindows(store, 'opencode', profile.options);
    cacheProfile(store, b.id, profile.model, profile.effort);
  }
  if (body) {
    const latest = current();
    if (
      latest.id !== b.id ||
      latest.bindingEpoch !== b.bindingEpoch ||
      (kind === 'opencode' && endpoint !== adapters.opencode.access.endpoint)
    )
      throw new RangeError('会话连接已变化，请重新读取');
    const model = String(body.model ?? ''),
      effort = String(body.effort ?? '');
    const choice = options.find((m) => m.id === model);
    if (
      kind === 'readonly' ||
      typeof body.model !== 'string' ||
      (model && !choice) ||
      (effort && !choice?.efforts.includes(effort))
    )
      throw new RangeError('该会话不支持所选模型或思考深度');
    if (kind === 'antigravity' && model && body.confirmed !== true)
      throw new RangeError('指定模型时必须确认以用户身份发送通知');
    if (kind === 'opencode') {
      if (!choice || body.confirmed !== true) throw new RangeError('请确认变更原会话');
      const split = model.indexOf('/');
      const saved = await adapters.opencode.modelSettings(b.nativeSessionId, {
        providerID: model.slice(0, split),
        id: model.slice(split + 1),
        variant: effort || undefined,
      });
      cacheProfile(store, b.id, saved.model, saved.effort);
      if (saved.model !== model || (effort && saved.effort !== effort))
        throw new RangeError('原会话回读与请求不一致，请重新打开核对');
    } else {
      const previous = store.getMember(id)!;
      if (
        previous.modelOverride !== (model || undefined) ||
        previous.effortOverride !== (effort || undefined)
      )
        store.revokeHosting(id);
      store.db
        .prepare('INSERT OR REPLACE INTO member_models(member_id,model,effort) VALUES (?,?,?)')
        .run(id, model || null, effort || null);
    }
    store.emitEvent(room, 'member.updated', { memberId: id });
  }
  return { options, kind, member: store.getMember(id) };
}

// Only append a deny rule. Restore only if the host still has our exact rule set.
export async function nativeRules(
  store: RoomStore,
  adapters: AdapterRegistry,
  room: string,
  id: string,
  body?: Record<string, unknown>,
) {
  const seat = store.getMember(id);
  const b = seat?.bindingId && store.getBinding(seat.bindingId);
  if (
    !b ||
    b.status !== 'active' ||
    seat?.roomId !== room ||
    seat.leftAt ||
    b.product !== 'opencode' ||
    b.isDemo ||
    store.getConnectorConfig('opencode')?.enabled === false
  )
    throw new RangeError('连接不可用');
  const original = await adapters.opencode.sessionRules(b.nativeSessionId);
  const expected = JSON.stringify(original);
  const row = store.db
    .prepare('SELECT original,applied FROM opencode_rule_snapshots WHERE binding_id=?')
    .get(b.id);
  const active = row?.applied === expected;
  const deny = { action: '*', resource: '*', effect: 'deny' };
  const external =
    !active &&
    original.some((r) => {
      const rule = r as typeof deny;
      return rule.action === '*' && rule.resource === '*' && rule.effect === 'deny';
    });
  if (!body) return { blocked: active, external };
  if (
    body.confirmed !== true ||
    typeof body.blocked !== 'boolean' ||
    external ||
    (!body.blocked && !active) ||
    store.getMember(id)?.leftAt !== null ||
    store.getBinding(b.id)?.bindingEpoch !== b.bindingEpoch
  )
    throw new RangeError('权限已变化或缺少确认');
  if (active === body.blocked) return { blocked: active, external };
  const permissions = body.blocked ? [...original, deny] : JSON.parse(String(row!.original));
  await adapters.opencode.sessionRules(b.nativeSessionId, { expected, permissions });
  if (body.blocked)
    store.db
      .prepare('INSERT OR REPLACE INTO opencode_rule_snapshots VALUES (?,?,?)')
      .run(b.id, expected, JSON.stringify(permissions));
  if (!body.blocked) store.db.prepare('DELETE FROM opencode_rule_snapshots WHERE binding_id=?').run(b.id);
  return { blocked: body.blocked, external: false };
}

function cacheWindows(store: RoomStore, product: string, options: { id: string; contextWindow?: number }[]) {
  store.transaction(() => {
    const save = store.db.prepare('INSERT OR REPLACE INTO model_windows VALUES (?,?,?)');
    const remove = store.db.prepare('DELETE FROM model_windows WHERE product=? AND model=?');
    for (const { id, contextWindow: tokens } of options) {
      if (tokens && Number.isSafeInteger(tokens) && tokens > 0) save.run(product, id, tokens);
      else remove.run(product, id);
    }
  });
}
