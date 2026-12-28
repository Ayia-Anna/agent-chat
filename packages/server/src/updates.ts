import type { SoftwareUpdate } from '@agent-chat/shared';
import manifest from '../../../package.json' with { type: 'json' };

export const currentVersion = manifest.version;
const releaseAPI = 'https://api.github.com/repos/Ayia-Anna/agent-chat/releases/latest';
const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const checkInterval = 3 * 60 * 60_000;
const retryInterval = 30 * 60_000;
const installFreshness = 15 * 60_000;
const busyMessage = '请先等待群聊投递完成并处理待审批请求，再更新。';
type Asset = { name?: string; size?: number; state?: string; digest?: string; browser_download_url?: string };
type Release = { tag_name?: string; draft?: boolean; prerelease?: boolean; body?: string; published_at?: string; assets?: Asset[] };

export function parseRelease(data: Release, current: string) {
  const tag = data?.tag_name ?? '';
  const latest = tag.slice(1);
  if (!tag.startsWith('v') || !stable.test(latest) || !stable.test(current) ||
      data.draft !== false || data.prerelease !== false) throw Error('GitHub 未返回有效的正式版本。');
  const local = current.split('.').map(Number);
  const delta = latest.split('.').map((n, i) => Number(n) - local[i]).find(Boolean) ?? 0;
  const asset = data.assets?.find(a => a.name === 'AgentChat.acupdate');
  const size = asset?.size ?? 0;
  const valid = asset?.state === 'uploaded' && Number.isSafeInteger(size) && size > 384 && size <= 128*1024*1024
    && asset.browser_download_url === `https://github.com/Ayia-Anna/agent-chat/releases/download/${tag}/AgentChat.acupdate`
    && /^sha256:[a-f0-9]{64}$/.test(asset.digest ?? '');
  return {
    latest, published: data.published_at?.slice(0,10), notes: data.body?.trim() || '此版本没有填写更新说明。',
    relation: delta > 0 ? 'newer' as const : delta === 0 ? 'same' as const : 'older' as const,
    size: valid ? size : undefined, sha: valid ? asset.digest!.slice(7) : undefined,
  };
}

async function githubRelease(): Promise<Release> {
  let result: Response;
  try {
    result = await fetch(releaseAPI, {
      headers: { Accept:'application/vnd.github+json', 'User-Agent':'Agent-Chat/'+currentVersion },
      redirect:'error', signal:AbortSignal.timeout(15000), cache:'no-store',
    });
  } catch { throw Error('无法连接 GitHub，请检查网络后重试。'); }
  if (result.status === 403 || result.status === 429) throw Error('GitHub 暂时限制了请求，请稍后再试。');
  if (result.status === 404) throw Error('GitHub 暂无可用的正式版本。');
  if (!result.ok || !result.body) throw Error('GitHub 检查失败，HTTP '+result.status);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of result.body) {
    length += chunk.length;
    if (length > 1024*1024) throw Error('GitHub 返回内容过大。');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// The UI can request an upgrade to the release it just saw. Only the desktop
// process constructs the asset URL and chooses the staging path.
export class UpdateManager {
  private state: SoftwareUpdate;
  private sha?: string;
  private deadline = 0;
  private checkedAt = 0;
  private nextCheck = 0;
  private lastPoll = 0;
  private readonly lookup: typeof githubRelease;
  constructor(lookup = githubRelease, current = currentVersion) {
    this.lookup = lookup;
    this.state = { current, phase: 'idle', desktop: false };
  }

  status(): SoftwareUpdate {
    if (this.deadline && Date.now() > this.deadline) this.fail('更新超时，请检查桌面程序和网络后重试。');
    return { ...this.state, desktop: Date.now() - this.lastPoll < 15000 };
  }

  private fail(error: string) {
    this.deadline = 0;
    this.state = {...this.state, phase:'failed', error};
  }

  // All windows and the tray share one schedule. Manual checks bypass the cooldown.
  checkIfDue() {
    if (Date.now() >= this.nextCheck) return this.check();
  }

  async check() {
    const {current, phase} = this.status();
    if (phase !== 'idle' && phase !== 'failed') return this.status();
    this.state = {...this.state, phase:'checking', error:undefined};
    this.sha = undefined;
    try {
      const {sha, ...info} = parseRelease(await this.lookup(), current);
      this.checkedAt = Date.now();
      this.nextCheck = this.checkedAt + checkInterval;
      this.sha = sha;
      this.state = {...this.state, ...info, phase:'idle'};
    } catch(e) {
      this.nextCheck = Date.now() + retryInterval;
      this.state = {current, desktop:false, phase:'failed'};
      this.fail(e instanceof Error && !(e instanceof SyntaxError) ? e.message : '无法读取 GitHub 版本信息。');
    }
    return this.status();
  }

  // A title-bar notice can stay visible for hours. Revalidate the same target
  // before the route checks the current workload and queues an installation.
  async refreshForInstall(version: unknown) {
    const s = this.status();
    if (s.desktop && s.relation === 'newer' && s.latest === version && this.sha &&
        Date.now()-this.checkedAt > installFreshness) {
      const refreshed = await this.check();
      if (refreshed.error) throw new RangeError(refreshed.error);
    }
  }

  install(version: unknown, busy: boolean) {
    const s = this.status();
    if (!s.desktop) throw new RangeError('请从开始菜单启动 Agent Chat 桌面版。');
    if (s.phase !== 'idle' && s.phase !== 'failed') throw new RangeError('更新正在进行。');
    if (s.relation !== 'newer' || !this.sha || s.latest !== version || Date.now()-this.checkedAt > installFreshness)
      throw new RangeError('请重新检查更新并确认版本。');
    if (busy) throw new RangeError(busyMessage);
    this.state = {...this.state, phase:'queued', error:undefined};
    this.deadline = Date.now()+15000;
    return this.status();
  }

  poll(busy: boolean) {
    this.lastPoll = Date.now();
    const s = this.status();
    if (s.phase !== 'queued') return null;
    if (busy) { this.fail(busyMessage); return null; }
    this.state.phase = 'downloading';
    this.deadline = Date.now()+6*60000;
    return {version:s.latest, sha:this.sha};
  }

  report(outcome: unknown, busy: boolean) {
    const phase = this.status().phase;
    if (phase !== 'downloading' && !(phase === 'applying' && outcome === 'failed')) return false;
    if (outcome === 'ready' && !busy) {
      this.state.phase = 'applying';
      this.deadline = Date.now()+30000;
      return true;
    }
    this.fail(busy ? busyMessage : outcome === 'invalid' ? '更新包校验失败，已保留当前版本。' :
      '下载或启动更新失败，请检查网络和本机安装后重试。');
    return false;
  }
}
