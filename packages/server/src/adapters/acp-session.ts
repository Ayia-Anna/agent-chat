import path from 'node:path';
import { isSameWorkspacePath, normalizeWorkspacePath, type ModelOption } from '@agent-chat/shared';
import { openDiscovery } from './process.ts';

export interface PrepareAcpInput {
  cwd: string;
  title: string;
  nativeSessionId?: string;
  model?: string;
  effort?: string;
  customBinaryPath?: string | null;
  onCreated: (id: string) => void;
}

type Choice = { value: string; name?: string };
type Group = { name?: string; options: Choice[] };
type Config = {
  type: string;
  category?: string;
  id: string;
  currentValue: string;
  options: (Choice | Group)[];
};
type State = { sessionId?: string; cwd?: string; configOptions?: Config[] };

// Values are opaque ACP identifiers. DSH exposes provider groups and uses an
// empty effort value to represent a provider default.
function selection(state: State, category: 'model' | 'thought_level') {
  const options = state.configOptions ?? [];
  if (!Array.isArray(options)) throw new RangeError('ACP 返回的配置格式不兼容');
  const configs = options.filter(c =>
    c?.type === 'select' && (c.category === category ||
      (!c.category && (c.id === category || (category === 'thought_level' && c.id === 'reasoning_effort')))));
  if (!configs.length) return;
  const [config] = configs;
  if (configs.length !== 1 || typeof config.id !== 'string' || !config.id ||
      typeof config.currentValue !== 'string' || !Array.isArray(config.options))
    throw new RangeError('ACP 返回的模型配置不明确');
  const choices = new Map<string, string>();
  function add(option: Choice, group?: string) {
    if (typeof option?.value !== 'string' || choices.has(option.value))
      throw new RangeError('ACP 返回了无效或重复的配置选项');
    const name = typeof option.name === 'string' && option.name || option.value;
    choices.set(option.value, group ? group + ' / ' + name : name);
  }
  for (const option of config.options) {
    if (!option || typeof option !== 'object') throw new RangeError('ACP 返回了无效的配置选项');
    if ('options' in option) {
      if (!Array.isArray(option.options)) throw new RangeError('ACP 返回了无效的配置分组');
      for (const child of option.options) add(child, option.name);
    } else add(option);
  }
  return { id: config.id, current: config.currentValue, choices };
}

export async function prepareAcpSession(binary: string, args: string[], input: PrepareAcpInput) {
  if (!path.isAbsolute(input.cwd)) throw new RangeError('ACP 需要绝对工作目录');
  const fresh = input.nativeSessionId === undefined;
  if (!fresh && !input.nativeSessionId?.trim()) throw new RangeError('缺少 ACP 会话 ID');
  if (fresh && (input.model || input.effort)) throw new RangeError('请先创建 ACP 空对话并读取可配置选项');
  const client = openDiscovery(binary, args);
  let seq = 0;
  async function request<T>(method: string, params: object): Promise<T> {
    const id = ++seq;
    const response = client.wait(id, method==='initialize'?30000:15000);
    client.send({ jsonrpc: '2.0', id, method, params });
    const msg = await response;
    const failure = msg?.error as { code?: number; message?: string; data?: { details?: string } } | undefined;
    if (failure?.code === -32000)
      throw new RangeError('ACP ' + method + ' 要求授权，请在对应 Agent 中核对登录和订阅权限');
    if (method === 'session/set_config_option' && typeof failure?.data?.details === 'string' &&
        failure.data.details.includes('must declare a wire protocol'))
      throw new RangeError('所选模型缺少协议配置，请在 Agent 中补充模型的 protocol 字段');
    if (!msg || msg.error || !msg.result || typeof msg.result !== 'object')
      throw new RangeError('ACP ' + method + ' 未成功，请核对原生端状态');
    return msg.result as T;
  }
  try {
    const init = await request<{
      protocolVersion: number;
      agentCapabilities?: { loadSession?: boolean; sessionCapabilities?: { resume?: object; close?: object } };
    }>('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const caps = init.agentCapabilities;
    const resume = caps?.sessionCapabilities?.resume ? 'session/resume' : caps?.loadSession === true ? 'session/load' : null;
    if (init.protocolVersion !== 1 || !resume) throw new RangeError('该 ACP 端不支持恢复持久会话');
    let state = await request<State>(fresh ? 'session/new' : resume, {
      cwd: input.cwd, mcpServers: [], sessionId: input.nativeSessionId,
    });
    const sessionId = input.nativeSessionId ?? state.sessionId;
    if (typeof sessionId !== 'string' || !sessionId.trim() ||
        (state.sessionId !== undefined && state.sessionId !== sessionId))
      throw new RangeError('ACP 返回的会话 ID 不符');
    try {
      // Persist the native identity before parsing options or changing settings.
      if (fresh) input.onCreated(sessionId);
      function checkIdentity() {
        if (state.sessionId !== undefined && state.sessionId !== sessionId)
          throw new RangeError('ACP 返回的会话 ID 不符');
        if (state.cwd !== undefined && (typeof state.cwd !== 'string' ||
            !isSameWorkspacePath(normalizeWorkspacePath(state.cwd), normalizeWorkspacePath(input.cwd))))
          throw new RangeError('ACP 返回的工作目录与项目不符');
      }
      checkIdentity();
      async function configure(category: 'model' | 'thought_level', value?: string) {
        if (!value) return;
        const setting = selection(state, category);
        if (!setting?.choices.has(value)) throw new RangeError('ACP 会话不支持所选模型或推理强度');
        if (setting.current === value) return;
        state = await request<State>('session/set_config_option', { sessionId, configId: setting.id, value });
        checkIdentity();
        if (selection(state, category)?.current !== value)
          throw new RangeError('ACP 配置回读不符，请重新读取模型和推理强度');
      }
      await configure('model', input.model);
      // Efforts are advertised only for the currently selected model.
      await configure('thought_level', input.effort);
      const model = selection(state, 'model');
      const reasoning = selection(state, 'thought_level');
      if (input.model && input.model !== model?.current) throw new RangeError('ACP 模型已变化，请重新读取');
      const options: (ModelOption & { label?: string })[] = [];
      for (const [id, label] of model?.choices ?? []) {
        const active = id === model?.current && reasoning;
        options.push({
          id, label, efforts: active ? [...active.choices.keys()].filter(Boolean) : [],
          defaultEffort: active ? active.current || undefined : undefined,
        });
      }
      return {
        model: model?.current,
        options,
        session: {
          nativeSessionId: sessionId,
          nativeTitle: input.title,
          projectPath: input.cwd,
          model: model?.choices.get(model.current),
          effort: reasoning?.current || undefined,
        },
      };
    } finally {
      // DSH flushes the persisted configuration before acknowledging close.
      if (caps?.sessionCapabilities?.close) await request('session/close', { sessionId });
    }
  } finally {
    await client.close();
  }
}
