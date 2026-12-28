/**
 * Safe path normalization for Windows, Git Bash, WSL, and UNC paths (T11, T15).
 * Only converts paths when their origin is explicitly identified — never merges
 * unrelated hosts (WSL distros, UNC shares, remote SSH) by string similarity.
 */

export type PathOrigin = 'windows' | 'git_bash' | 'wsl' | 'unc' | 'posix';

export interface NormalizedPath {
  origin: PathOrigin;
  canonical: string;
  hostScope: string;
  raw: string;
}

// Use the chosen folder's display name even when it is a link to another directory.
export function projectFolderName(folder: unknown): string {
  if (typeof folder !== 'string') return '';
  const path = folder.trim();
  const leaf = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  return leaf?.trim() || (path === '/' ? '/' : '');
}

export function normalizeWorkspacePath(
  input: string,
  hintOrigin?: PathOrigin,
): NormalizedPath {
  const raw = input.trim();

  // UNC path: \\server\share\dir
  if (/^\\\\[^\\]+\\[^\\]+/.test(raw)) {
    const trimmed = raw.replace(/[\\/]+$/, '');
    const parts = trimmed.slice(2).split('\\');
    const host = parts[0].toLowerCase();
    const share = parts[1].toLowerCase();
    const rest = parts.slice(2).join('\\');
    return {
      origin: 'unc',
      canonical: `\\\\${host}\\${share}${rest ? '\\' + rest : ''}`,
      hostScope: `unc:${host}/${share}`,
      raw,
    };
  }

  // WSL UNC path: \\wsl$\Ubuntu\home\... or \\wsl.localhost\Ubuntu\...
  const wslUnc = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(?:\\(.*))?$/i.exec(raw);
  if (wslUnc) {
    const distro = wslUnc[1].toLowerCase();
    const rest = (wslUnc[2] ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    return {
      origin: 'wsl',
      canonical: `wsl://${distro}/${rest}`,
      hostScope: `wsl:${distro}`,
      raw,
    };
  }

  // Standard Windows drive path: E:\Github\agent-chat or E:/Github/agent-chat
  const winDrive = /^([a-zA-Z]):[\\/](.*)$/.exec(raw);
  if (winDrive) {
    const drive = winDrive[1].toUpperCase();
    const rest = winDrive[2].replace(/\//g, '\\').replace(/\\+$/, '');
    return {
      origin: 'windows',
      canonical: `${drive}:\\${rest}`,
      hostScope: 'win-local',
      raw,
    };
  }

  // Git Bash path: /e/Github/agent-chat (ONLY convert when explicitly known to be Git Bash)
  const gitBash = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(raw);
  if (gitBash && hintOrigin === 'git_bash') {
    const drive = gitBash[1].toUpperCase();
    const rest = (gitBash[2] ?? '').replace(/\//g, '\\').replace(/\\+$/, '');
    return {
      origin: 'windows',
      canonical: `${drive}:\\${rest}`,
      hostScope: 'win-local',
      raw,
    };
  }

  // WSL /mnt/<drive>/... when hintOrigin === 'wsl'
  const wslMnt = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(raw);
  if (wslMnt && hintOrigin === 'wsl') {
    return {
      origin: 'wsl',
      canonical: raw.replace(/\/+$/, ''),
      hostScope: 'wsl:default',
      raw,
    };
  }

  // Generic POSIX path
  return {
    origin: hintOrigin ?? 'posix',
    canonical: raw.replace(/\/+$/, '') || '/',
    hostScope: hintOrigin === 'wsl' ? 'wsl:default' : 'posix',
    raw,
  };
}

export function isSameWorkspacePath(a: NormalizedPath, b: NormalizedPath): boolean {
  if (a.hostScope !== b.hostScope) return false;
  if (a.origin === 'windows' && b.origin === 'windows') {
    return a.canonical.toLowerCase() === b.canonical.toLowerCase();
  }
  return a.canonical === b.canonical;
}
