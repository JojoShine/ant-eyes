import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { commandExists, runCommand } from './exec.js';
import type { PlatformInfo } from './platform.js';
import type { CommandRunner, GlobalOptions } from './types.js';
import type { GeneratedRepoFile, MirrorProvider, RepoPaths } from '../modules/sys/repo.js';

export type Runner = CommandRunner;

export type DependencyStatus =
  | 'present'
  | 'installed'
  | 'mirror-switched-and-installed'
  | 'offline-needed'
  | 'declined';

/** Result returned by `ensureCommand` after walking the 4-level dependency engine. */
export interface DependencyResolution {
  status: DependencyStatus;
  packageName: string;
  actions: string[];
  hint?: string;
}

export interface RepoHealthOptions {
  paths?: RepoPaths;
  fileExists?: (filePath: string) => Promise<boolean>;
}

export interface EnsureCommandOptions {
  platform: PlatformInfo;
  global: GlobalOptions;
  confirm?: (msg: string) => Promise<boolean>;
  runner?: Runner;
  mirror?: MirrorProvider;
  paths?: RepoPaths;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  probeNetworkFn?: (runner: Runner) => Promise<boolean>;
  writeConfigsFn?: (files: GeneratedRepoFile[], dryRun: boolean) => Promise<void>;
  backupRepoFn?: (platform: PlatformInfo, dryRun: boolean) => Promise<string[]>;
  fileExistsFn?: (filePath: string) => Promise<boolean>;
}

const REPO_PROBE_TIMEOUT_MS = 8000;
const NETWORK_PROBE_TIMEOUT_MS = 4000;
const OFFLINE_LOAD_HINT =
  '未检测到可用软件源或外网连接，请导入离线包并运行: ant-eyes sys repo --load-offline <dir>';

const BINARY_PACKAGE_MAP: Record<string, { rpm: string; deb: string }> = {
  iostat: { rpm: 'sysstat', deb: 'sysstat' },
  traceroute: { rpm: 'traceroute', deb: 'traceroute' },
  dig: { rpm: 'bind-utils', deb: 'dnsutils' },
  netstat: { rpm: 'net-tools', deb: 'net-tools' },
  ss: { rpm: 'iproute', deb: 'iproute2' },
  getfacl: { rpm: 'acl', deb: 'acl' },
  setfacl: { rpm: 'acl', deb: 'acl' },
  smartctl: { rpm: 'smartmontools', deb: 'smartmontools' },
  fio: { rpm: 'fio', deb: 'fio' },
  lsof: { rpm: 'lsof', deb: 'lsof' },
  chronyc: { rpm: 'chrony', deb: 'chrony' },
  openssl: { rpm: 'openssl', deb: 'openssl' },
  curl: { rpm: 'curl', deb: 'curl' },
  tar: { rpm: 'tar', deb: 'tar' },
};

/**
 * Resolve a CLI binary name to the distro-specific OS package name.
 */
export function resolvePackageName(bin: string, platform: PlatformInfo): string {
  const entry = BINARY_PACKAGE_MAP[bin];
  if (!entry) {
    return bin;
  }
  const useDeb =
    platform.pkgManager === 'apt' ||
    (platform.pkgManager === 'none' && platform.distroFamily === 'debian');
  return useDeb ? entry.deb : entry.rpm;
}

async function defaultFileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function getOfflineConfigPath(platform: PlatformInfo, paths?: RepoPaths): string {
  if (platform.pkgManager === 'apt') {
    const dir = paths?.aptSourcesListDir ?? '/etc/apt/sources.list.d';
    return path.join(dir, 'ant-eyes-offline.list');
  }
  const dir = paths?.yumReposDir ?? '/etc/yum.repos.d';
  return path.join(dir, 'ant-eyes-offline.repo');
}

function buildProbeCommand(pkgManager: PlatformInfo['pkgManager']): { bin: string; args: string[] } | null {
  switch (pkgManager) {
    case 'dnf':
      return { bin: 'dnf', args: ['makecache', '-q'] };
    case 'yum':
      return { bin: 'yum', args: ['makecache', '-q'] };
    case 'apt':
      return { bin: 'apt-get', args: ['update', '-qq'] };
    default:
      return null;
  }
}

function buildOfflineProbeCommand(
  pkgManager: PlatformInfo['pkgManager'],
  offlineConfigPath: string,
): { bin: string; args: string[] } | null {
  switch (pkgManager) {
    case 'dnf':
      return {
        bin: 'dnf',
        args: ['makecache', '-q', '--disablerepo=*', '--enablerepo=ant-eyes-offline'],
      };
    case 'yum':
      return {
        bin: 'yum',
        args: ['makecache', '-q', '--disablerepo=*', '--enablerepo=ant-eyes-offline'],
      };
    case 'apt':
      return {
        bin: 'apt-get',
        args: [
          'update',
          '-qq',
          '-o',
          `Dir::Etc::sourcelist=${offlineConfigPath}`,
          '-o',
          'Dir::Etc::sourceparts=-',
        ],
      };
    default:
      return null;
  }
}

/**
 * Probe system package repository health with an 8s timeout and detect configured offline repo.
 */
export async function checkRepoHealth(
  platform: PlatformInfo,
  runner: Runner = runCommand,
  opts: RepoHealthOptions = {},
): Promise<{ healthy: boolean; hasOfflineRepo: boolean; offlineOnly: boolean; detail: string }> {
  const fileExists = opts.fileExists ?? defaultFileExists;
  const offlineConfigPath = getOfflineConfigPath(platform, opts.paths);
  const hasOfflineRepo = await fileExists(offlineConfigPath);

  if (platform.pkgManager === 'none') {
    return {
      healthy: false,
      hasOfflineRepo,
      offlineOnly: false,
      detail: '未检测到可用包管理器 (dnf/yum/apt-get)',
    };
  }

  const probe = buildProbeCommand(platform.pkgManager);
  if (!probe) {
    return {
      healthy: false,
      hasOfflineRepo,
      offlineOnly: false,
      detail: '不支持的包管理器',
    };
  }

  const mainRes = await runner(probe.bin, probe.args, { timeoutMs: REPO_PROBE_TIMEOUT_MS });
  if (mainRes.code === 0) {
    return {
      healthy: true,
      hasOfflineRepo,
      offlineOnly: false,
      detail: `${probe.bin} 仓库元数据可用`,
    };
  }

  if (hasOfflineRepo) {
    const offlineProbe = buildOfflineProbeCommand(platform.pkgManager, offlineConfigPath);
    if (offlineProbe) {
      const offlineRes = await runner(offlineProbe.bin, offlineProbe.args, {
        timeoutMs: REPO_PROBE_TIMEOUT_MS,
      });
      if (offlineRes.code === 0) {
        return {
          healthy: true,
          hasOfflineRepo: true,
          offlineOnly: true,
          detail: '本地离线仓库源 (ant-eyes-offline) 可用',
        };
      }
    }
  }

  return {
    healthy: false,
    hasOfflineRepo,
    offlineOnly: false,
    detail: mainRes.stderr.trim() || mainRes.stdout.trim() || `${probe.bin} exited with code ${mainRes.code}`,
  };
}

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;

    const finish = (ok: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

async function defaultProbeNetwork(runner: Runner, hasCustomRunner: boolean): Promise<boolean> {
  const probeUrls = [
    'https://mirrors.aliyun.com',
    'https://mirrors.tuna.tsinghua.edu.cn',
  ];

  if (hasCustomRunner) {
    for (const url of probeUrls) {
      const res = await runner(
        'curl',
        ['-fsSLI', '--connect-timeout', '4', '--max-time', '6', url],
        { timeoutMs: REPO_PROBE_TIMEOUT_MS },
      );
      if (res.code === 0) {
        return true;
      }
    }
    return false;
  }

  if (await commandExists('curl')) {
    for (const url of probeUrls) {
      const res = await runner(
        'curl',
        ['-fsSLI', '--connect-timeout', '4', '--max-time', '6', url],
        { timeoutMs: REPO_PROBE_TIMEOUT_MS },
      );
      if (res.code === 0) {
        return true;
      }
    }
    return false;
  }

  return (
    (await tcpProbe('mirrors.aliyun.com', 443, NETWORK_PROBE_TIMEOUT_MS)) ||
    (await tcpProbe('mirrors.tuna.tsinghua.edu.cn', 443, NETWORK_PROBE_TIMEOUT_MS))
  );
}

function buildInstallCommand(
  pkgManager: PlatformInfo['pkgManager'],
  packageName: string,
  offlineOnly = false,
  offlineConfigPath?: string,
): { bin: string; args: string[]; env?: NodeJS.ProcessEnv } {
  if (pkgManager === 'apt') {
    const args =
      offlineOnly && offlineConfigPath
        ? [
            'install',
            '-y',
            '-o',
            `Dir::Etc::sourcelist=${offlineConfigPath}`,
            '-o',
            'Dir::Etc::sourceparts=-',
            packageName,
          ]
        : ['install', '-y', packageName];
    return {
      bin: 'apt-get',
      args,
      env: { DEBIAN_FRONTEND: 'noninteractive' },
    };
  }
  const bin = pkgManager === 'dnf' ? 'dnf' : 'yum';
  const args = offlineOnly
    ? ['install', '-y', '--disablerepo=*', '--enablerepo=ant-eyes-offline', packageName]
    : ['install', '-y', packageName];
  return { bin, args };
}

async function checkConsent(opts: EnsureCommandOptions, message: string): Promise<boolean> {
  if (opts.global.autoInstall || opts.global.yes) {
    return true;
  }
  if (opts.confirm) {
    return opts.confirm(message);
  }
  return false;
}

async function runInstallPackage(
  platform: PlatformInfo,
  packageName: string,
  runner: Runner,
  dryRun: boolean,
  hasOfflineRepo: boolean,
  offlineOnly: boolean,
  offlineConfigPath: string,
  actions: string[],
): Promise<boolean> {
  if (offlineOnly) {
    const offlineCmd = buildInstallCommand(platform.pkgManager, packageName, true, offlineConfigPath);
    const offRes = await runner(offlineCmd.bin, offlineCmd.args, {
      dryRun,
      env: offlineCmd.env,
      timeoutMs: 60000,
    });
    actions.push(offRes.command || `${offlineCmd.bin} ${offlineCmd.args.join(' ')}`);
    return offRes.code === 0;
  }

  const cmd = buildInstallCommand(platform.pkgManager, packageName, false);
  const res = await runner(cmd.bin, cmd.args, { dryRun, env: cmd.env, timeoutMs: 60000 });
  actions.push(res.command || `${cmd.bin} ${cmd.args.join(' ')}`);
  if (res.code === 0) {
    return true;
  }

  if (hasOfflineRepo) {
    const offlineCmd = buildInstallCommand(platform.pkgManager, packageName, true, offlineConfigPath);
    const offRes = await runner(offlineCmd.bin, offlineCmd.args, {
      dryRun,
      env: offlineCmd.env,
      timeoutMs: 60000,
    });
    actions.push(offRes.command || `${offlineCmd.bin} ${offlineCmd.args.join(' ')}`);
    return offRes.code === 0;
  }

  return false;
}

/**
 * 4-level dependency resolution:
 * - L1/Present: binary exists -> `'present'`
 * - L2: repo healthy (or offline repo configured) -> confirm/autoInstall -> `'installed'` (or `'declined'`)
 * - L3: repo broken + mirror online -> confirm/autoInstall -> backup repo -> write mirror -> refresh -> install -> `'mirror-switched-and-installed'`
 * - L4: offline / unreachable -> `'offline-needed'` with `sys repo --load-offline` hint (never throws)
 */
export async function ensureCommand(
  bin: string,
  opts: EnsureCommandOptions,
): Promise<DependencyResolution> {
  const { platform, global } = opts;
  if (!bin || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(bin)) {
    throw new Error(`Invalid binary name: ${bin}`);
  }
  const packageName = resolvePackageName(bin, platform);
  const existsFn = opts.commandExistsFn ?? commandExists;
  const runner = opts.runner ?? runCommand;
  const dryRun = Boolean(global.dryRun);
  const actions: string[] = [];

  if (await existsFn(bin)) {
    return {
      status: 'present',
      packageName,
      actions: [],
    };
  }

  if (platform.pkgManager === 'none') {
    return {
      status: 'offline-needed',
      packageName,
      actions: ['No supported package manager available'],
      hint: OFFLINE_LOAD_HINT,
    };
  }

  const health = await checkRepoHealth(platform, runner, {
    paths: opts.paths,
    fileExists: opts.fileExistsFn,
  });

  if (health.healthy) {
    const approved = await checkConsent(
      opts,
      `缺少依赖命令 ${bin}，是否通过 ${platform.pkgManager} 安装软件包 ${packageName}?`,
    );
    if (!approved) {
      actions.push(`Skipped installing ${packageName} (declined)`);
      return {
        status: 'declined',
        packageName,
        actions,
      };
    }

    const offlineConfigPath = getOfflineConfigPath(platform, opts.paths);
    const ok = await runInstallPackage(
      platform,
      packageName,
      runner,
      dryRun,
      health.hasOfflineRepo,
      health.offlineOnly,
      offlineConfigPath,
      actions,
    );
    if (ok) {
      return {
        status: 'installed',
        packageName,
        actions,
      };
    }
  }

  // L3: Repository unhealthy/unreachable (or install failed) -> probe mirror network connectivity
  const online = opts.probeNetworkFn
    ? await opts.probeNetworkFn(runner)
    : await defaultProbeNetwork(runner, Boolean(opts.runner));

  if (!online) {
    actions.push(`Repo unhealthy (${health.detail}) and mirror network unreachable`);
    return {
      status: 'offline-needed',
      packageName,
      actions,
      hint: OFFLINE_LOAD_HINT,
    };
  }

  const mirror: MirrorProvider = opts.mirror ?? 'aliyun';
  const approvedSwitch = await checkConsent(
    opts,
    `当前软件源不可用 (${health.detail})，检测到外网可达。是否备份原配置、切换 ${mirror} 国内镜像并安装 ${packageName}?`,
  );
  if (!approvedSwitch) {
    actions.push(`Skipped mirror switch and ${packageName} installation (declined)`);
    return {
      status: 'declined',
      packageName,
      actions,
    };
  }

  const repoModule = await import('../modules/sys/repo.js');
  const mirrorConfigs = repoModule.generateMirrorConfigs(platform, mirror);

  if (mirrorConfigs.length === 0) {
    actions.push(`No mirror template available for ${platform.osId || 'unknown'}`);
    return {
      status: 'offline-needed',
      packageName,
      actions,
      hint: OFFLINE_LOAD_HINT,
    };
  }

  try {
    if (opts.backupRepoFn || opts.writeConfigsFn) {
      if (opts.backupRepoFn) {
        const backups = await opts.backupRepoFn(platform, dryRun);
        actions.push(...backups.map((b) => `backup: ${b}`));
      }
      if (opts.writeConfigsFn) {
        await opts.writeConfigsFn(mirrorConfigs, dryRun);
        actions.push(...mirrorConfigs.map((c) => `write: ${c.path}`));
      }
    } else {
      const { backups, writtenPaths } = await repoModule.applyMirrorConfigs(
        platform,
        mirrorConfigs,
        dryRun,
        opts.paths,
      );
      actions.push(...backups.map((b) => `backup: ${b}`));
      actions.push(...writtenPaths.map((p) => `write: ${p}`));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    actions.push(`Failed to update repo config: ${msg}`);
    return {
      status: 'offline-needed',
      packageName,
      actions,
      hint: OFFLINE_LOAD_HINT,
    };
  }

  const refreshProbe = buildProbeCommand(platform.pkgManager);
  if (refreshProbe) {
    const refreshArgs = platform.pkgManager === 'apt' ? ['update'] : ['makecache'];
    const refreshRes = await runner(refreshProbe.bin, refreshArgs, {
      dryRun,
      timeoutMs: 30000,
    });
    actions.push(refreshRes.command || `${refreshProbe.bin} ${refreshArgs.join(' ')}`);
    if (!dryRun && refreshRes.code !== 0) {
      return {
        status: 'offline-needed',
        packageName,
        actions,
        hint: OFFLINE_LOAD_HINT,
      };
    }
  }

  const installedAfterSwitch = await runInstallPackage(
    platform,
    packageName,
    runner,
    dryRun,
    false,
    false,
    getOfflineConfigPath(platform, opts.paths),
    actions,
  );
  if (installedAfterSwitch) {
    return {
      status: 'mirror-switched-and-installed',
      packageName,
      actions,
    };
  }

  return {
    status: 'offline-needed',
    packageName,
    actions,
    hint: OFFLINE_LOAD_HINT,
  };
}
