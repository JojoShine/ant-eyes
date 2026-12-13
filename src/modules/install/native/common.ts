import fs from 'node:fs/promises';
import path from 'node:path';
import { backupFile, validateSafePath } from '../../../core/guard.js';
import type { PlatformInfo } from '../../../core/platform.js';
import type { CommandRunner, ExecResult, ModuleResult, NextStep } from '../../../core/types.js';
import { C_ENV } from '../common.js';

export interface NativeCommandSpec {
  bin: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface NativeFsDeps {
  readFileFn?: (filePath: string) => Promise<string>;
  writeFileFn?: (filePath: string, content: string) => Promise<void>;
  mkdirFn?: (dirPath: string) => Promise<void>;
  fileExistsFn?: (filePath: string) => Promise<boolean>;
  backupFn?: (filePath: string, dryRun?: boolean) => Promise<string>;
}

const CONTROL_OR_WS_RE = /[\x00-\x1f\x7f\s]/;
const URL_SHELL_METACHAR_RE = /[;|&$`<>\\'"(){}\[\]!*?]/;

const UBUNTU_CODENAMES: Record<string, string> = {
  '24': 'noble',
  '22': 'jammy',
  '20': 'focal',
  '18': 'bionic',
};

const DEBIAN_CODENAMES: Record<string, string> = {
  '13': 'trixie',
  '12': 'bookworm',
  '11': 'bullseye',
  '10': 'buster',
};

/**
 * Strictly validate an `http(s)://` URL rejecting control chars, whitespace, credentials, and shell metacharacters.
 */
export function validateHttpUrl(raw: string, label = 'URL'): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty http(s) URL`);
  }
  if (CONTROL_OR_WS_RE.test(raw) || URL_SHELL_METACHAR_RE.test(raw)) {
    throw new Error(`Invalid ${label}: contains whitespace, control chars, or unsafe characters`);
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ${label}: "${raw}" is not a valid URL`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label}: only http:// and https:// URLs are allowed (got "${parsed.protocol}")`);
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid ${label}: missing hostname in "${raw}"`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${label}: embedded credentials are not allowed`);
  }

  return raw;
}

export function formatNativeCommands(cmds: NativeCommandSpec[]): string[] {
  return cmds.map((c) => `${c.bin} ${c.args.join(' ')}`);
}

export async function defaultFileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readOptionalFile(
  filePath: string,
  readFileFn: (p: string) => Promise<string> = (p) => fs.readFile(p, 'utf8'),
): Promise<string | null> {
  try {
    return await readFileFn(filePath);
  } catch {
    return null;
  }
}

export async function backupAndWriteFile(
  filePath: string,
  content: string,
  opts: {
    dryRun: boolean;
    fileExistsFn?: (filePath: string) => Promise<boolean>;
    backupFn?: (filePath: string, dryRun?: boolean) => Promise<string>;
    mkdirFn?: (dirPath: string) => Promise<void>;
    writeFileFn?: (filePath: string, content: string) => Promise<void>;
  },
): Promise<{ backupPath: string | null }> {
  if (!validateSafePath(filePath)) {
    throw new Error(`Unsafe target file path: ${filePath}`);
  }

  const fileExistsFn = opts.fileExistsFn ?? defaultFileExists;
  const backupFn = opts.backupFn ?? backupFile;
  const mkdirFn = opts.mkdirFn ?? (async (dir: string) => {
    await fs.mkdir(dir, { recursive: true });
  });
  const writeFileFn = opts.writeFileFn ?? ((p: string, c: string) => fs.writeFile(p, c, 'utf8'));

  let backupPath: string | null = null;
  if (await fileExistsFn(filePath)) {
    backupPath = await backupFn(filePath, opts.dryRun);
  }

  if (!opts.dryRun) {
    await mkdirFn(path.posix.dirname(filePath));
    await writeFileFn(filePath, content);
  }

  return { backupPath };
}

export async function executeNativeCommands(
  cmds: NativeCommandSpec[],
  runner: CommandRunner,
  dryRun: boolean,
): Promise<{
  ok: boolean;
  executedCommands: string[];
  results: ExecResult[];
  failedResult?: ExecResult;
}> {
  const executedCommands: string[] = [];
  const results: ExecResult[] = [];

  for (const cmd of cmds) {
    const res = await runner(cmd.bin, cmd.args, {
      dryRun,
      timeoutMs: cmd.timeoutMs ?? 120_000,
      env: cmd.env ?? C_ENV,
    });
    results.push(res);
    executedCommands.push(res.command || `${cmd.bin} ${cmd.args.join(' ')}`);
    if (!dryRun && res.code !== 0) {
      return {
        ok: false,
        executedCommands,
        results,
        failedResult: res,
      };
    }
  }

  return { ok: true, executedCommands, results };
}

export function mapAptArch(arch: string = process.arch): string {
  switch (arch) {
    case 'x64':
      return 'amd64';
    case 'arm64':
      return 'arm64';
    case 'arm':
      return 'armhf';
    case 'ia32':
      return 'i386';
    default:
      return 'amd64';
  }
}

export function resolveDebSlugAndCodename(platform: PlatformInfo): {
  slug: 'debian' | 'ubuntu';
  codename: string;
} {
  const majorMatch = /^(\d+)/.exec((platform.versionId || '').trim());
  const major = majorMatch ? majorMatch[1] : '';
  if (platform.osId === 'debian') {
    return {
      slug: 'debian',
      codename: DEBIAN_CODENAMES[major] ?? 'bookworm',
    };
  }
  return {
    slug: 'ubuntu',
    codename: UBUNTU_CODENAMES[major] ?? 'jammy',
  };
}

export function resolveRpmReleaseVar(platform: PlatformInfo): string {
  if (platform.distroFamily === 'kylin' || platform.distroFamily === 'uos') {
    return '8';
  }
  return '$releasever';
}

export function buildNativeCancelledResult(
  title: string,
  targetLabel: string,
  plannedCommands: string[],
  retryCommand: string,
  extraData: Record<string, unknown> = {},
): ModuleResult<unknown> {
  return {
    title,
    summary: `未获得执行确认，已取消${targetLabel}`,
    data: {
      cancelled: true,
      plannedCommands,
      ...extraData,
    },
    findings: [
      {
        severity: 'warn',
        title: `已取消${targetLabel}`,
        detail: `需要 --yes 或交互确认；未对系统执行任何变更。拟执行命令: ${plannedCommands.join(' && ')}`,
      },
    ],
    nextSteps: [
      { label: '以演练模式预览变更', command: `${retryCommand} --dry-run` },
      { label: '确认执行', command: `${retryCommand} --yes` },
    ],
  };
}

export function buildNativeFailureResult(
  title: string,
  failed: ExecResult,
  executedCommands: string[],
  extraData: Record<string, unknown> = {},
  nextSteps: NextStep[] = [],
): ModuleResult<unknown> {
  const detail = failed.stderr.trim() || failed.stdout.trim() || `${failed.command} exited with code ${failed.code}`;
  return {
    title,
    summary: `安装/配置执行失败: ${failed.command}`,
    data: {
      failedCommand: failed.command,
      exitCode: failed.code,
      stderr: failed.stderr,
      executedCommands,
      ...extraData,
    },
    findings: [
      {
        severity: 'crit',
        title: '命令执行失败',
        detail,
      },
    ],
    nextSteps,
  };
}

export function buildUnsupportedPkgManagerResult(
  title: string,
  platform: PlatformInfo,
  extraData: Record<string, unknown> = {},
): ModuleResult<unknown> {
  return {
    title,
    summary: '未检测到受支持的系统包管理器 (dnf/yum/apt-get)',
    data: {
      platform,
      unsupported: true,
      ...extraData,
    },
    findings: [
      {
        severity: 'crit',
        title: '缺少受支持的包管理器',
        detail: `当前环境 (${platform.osName || platform.osId || 'unknown'}) pkgManager=${platform.pkgManager}，请在 CentOS/RHEL/Rocky/Ubuntu/Debian/Kylin/UOS 服务器上执行。`,
      },
    ],
    nextSteps: [],
  };
}
