import type { ConnectorStatusRecord, ProductId } from '@agent-chat/shared';
import type { RoomStore } from '../store.ts';
import type { AgentAdapter } from './types.ts';
import { MockAdapter } from './mock.ts';
import { CodexAdapter } from './codex.ts';
import { AntigravityAdapter } from './antigravity.ts';
import { OpenCodeAdapter } from './opencode.ts';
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

  constructor(service: {address:string;csrf:string}|null=null, desktop=false) {
    this.antigravity = new AntigravityAdapter(service,desktop);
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
          ? { ...await this.mock.probe(), product, name: adapter.displayName }
          : await adapter.probe(cfg?.customBinaryPath);
        const count = bindings.filter((b) => b.product === product).length;
        return {
          ...probed,
          enabled,
          boundSessionCount: count,
        };
      }),
    );
    return results;
  }
}
