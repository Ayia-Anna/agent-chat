import type { ConnectorStatusRecord, ProductId } from '@agent-chat/shared';
import type { RoomStore } from '../store.ts';
import type { AgentAdapter } from './types.ts';
import { MockAdapter } from './mock.ts';
import { CodexAdapter } from './codex.ts';
import { AntigravityAdapter } from './antigravity.ts';
import { OpenCodeAdapter } from './opencode.ts';
import { dshQuestionSupport, dshQuestionVersions } from './acp-questions.ts';
import { AcpAdapter } from './acp.ts';

export class AdapterRegistry {
  readonly mock = new MockAdapter();
  readonly codex = new CodexAdapter();
  readonly antigravity: AntigravityAdapter;
  readonly opencode = new OpenCodeAdapter();
  readonly dsh = new AcpAdapter({
    product: 'deepseek-harness',
    displayName: 'DeepSeek Harness',
    command: 'dsh',
    args: ['--profile', 'acp'],
  });
  readonly kimi = new AcpAdapter({
    product: 'kimi-code',
    displayName: 'Kimi Code',
    command: 'kimi',
    args: ['acp'],
    requiresGitBashOnWindows: true,
  });

  private readonly adapters: Map<ProductId, AgentAdapter>;

  constructor(service: { address: string; csrf: string } | null = null, desktop = false) {
    this.antigravity = new AntigravityAdapter(service, desktop);
    this.adapters = new Map<ProductId, AgentAdapter>([
      ['mock', this.mock],
      ['codex', this.codex],
      ['antigravity', this.antigravity],
      ['opencode', this.opencode],
      ['deepseek-harness', this.dsh],
      ['kimi-code', this.kimi],
    ]);
  }

  supports(product: ProductId): boolean {
    return product !== 'mock' && this.adapters.has(product);
  }

  get(product: ProductId, isDemo: boolean): AgentAdapter {
    if (isDemo) return this.mock;
    const adapter = this.adapters.get(product);
    if (!adapter || adapter === this.mock) throw new RangeError('不支持的真实连接器');
    return adapter;
  }

  async probeAll(store: RoomStore, isDemoScope = false): Promise<ConnectorStatusRecord[]> {
    const products: ProductId[] = ['codex', 'antigravity', 'opencode', 'deepseek-harness', 'kimi-code'];
    const bindings = store.listBindings({ isDemo: isDemoScope });

    const results = await Promise.all(
      products.map(async (product) => {
        const adapter = this.adapters.get(product)!;
        const cfg = store.getConnectorConfig(product, isDemoScope);
        const enabled = cfg ? cfg.enabled : true;
        const probed = isDemoScope
          ? { ...(await this.mock.probe()), product, name: adapter.displayName }
          : await adapter.probe(cfg?.customBinaryPath);
        const count = bindings.filter((b) => b.product === product).length;
        const checks = isDemoScope ? undefined : await connectorChecks(product, probed, enabled);
        if (checks && enabled && probed.detectedStatus === 'found' && adapter instanceof AcpAdapter) {
          if (!(await adapter.canCreate(cfg?.customBinaryPath))) checks.projects = 'ACP 程序不可执行';
        }
        return {
          ...probed,
          checks,
          enabled,
          boundSessionCount: count,
        };
      }),
    );
    return results;
  }
}

// Local acceptance versions from docs/project-session-orchestration.md.
// Passive checks do not start sessions or submit model requests.
const verified: Partial<Record<ProductId, string>> = {
  codex: '0.180.0-alpha.5.1',
  antigravity: '2.43.1',
  opencode: '2.5.1',
  'kimi-code': '2.11.1',
  'deepseek-harness': dshQuestionVersions.join('、'),
};
export async function connectorChecks(
  product: ProductId,
  probe: Pick<ConnectorStatusRecord, 'detectedStatus' | 'version' | 'binaryPath' | 'capabilities'>,
  enabled: boolean,
) {
  const reference = verified[product] ?? '未记录';
  const unavailable = !enabled
    ? '已停用'
    : probe.detectedStatus === 'not_installed'
      ? '未安装'
      : probe.detectedStatus !== 'found'
        ? '待连接'
        : '';
  const version = probe.version?.match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0];
  const service = product !== 'antigravity' || probe.capabilities.discover === 'list';
  const directory = ['deepseek-harness', 'kimi-code'].includes(product);
  const messaging =
    unavailable ||
    (product === 'antigravity' ? '需启用桥接' : product === 'opencode' ? '服务已连接' : '已找到 CLI');
  const projects =
    unavailable ||
    (!service
      ? '会话服务未连接'
      : directory
        ? '单目录会话'
        : product === 'opencode'
          ? '单目录项目'
          : '多目录项目');
  let questions =
    unavailable ||
    (!service
      ? '降级 · 会话服务未连接'
      : !version
        ? '版本未知 · 待实测'
        : version !== reference
          ? '版本变化 · 待实测'
          : '已适配 · 待实测');
  if (!unavailable && product === 'deepseek-harness') {
    const info = await dshQuestionSupport(probe.binaryPath ?? '');
    questions = info.plugin ? '插件就绪' : '降级 · ' + info.reason;
  }
  return { messaging, projects, questions, reference };
}
