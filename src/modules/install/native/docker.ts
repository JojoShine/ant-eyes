import path from 'node:path';
import { commandExists, runCommand } from '../../../core/exec.js';
import { backupFile, validateSafePath } from '../../../core/guard.js';
import { detectPlatform, type PlatformInfo } from '../../../core/platform.js';
import type { CommandRunner, Finding, GlobalOptions, ModuleResult, NextStep } from '../../../core/types.js';
import { C_ENV, checkWriteConsent } from '../common.js';
import {
  backupAndWriteFile,
  buildNativeCancelledResult,
  buildNativeFailureResult,
  buildUnsupportedPkgManagerResult,
  defaultFileExists,
  executeNativeCommands,
  formatNativeCommands,
  mapAptArch,
  readOptionalFile,
  resolveDebSlugAndCodename,
  resolveRpmReleaseVar,
  validateHttpUrl,
  type NativeCommandSpec,
  type NativeFsDeps,
} from './common.js';

export type DockerRepoMirror = 'aliyun' | 'tuna';

export interface InstallDockerOptions extends GlobalOptions, NativeFsDeps {
  version?: string;
  mirror?: string;
  mirrors?: string[];
  liveRestore?: boolean;
  repoMirror?: DockerRepoMirror;
  daemonJsonPath?: string;
  yumReposDir?: string;
  aptSourcesListDir?: string;
  aptKeyringsDir?: string;
  arch?: string;
  platform?: PlatformInfo;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  confirm?: (msg: string) => Promise<boolean>;
}

const DOCKER_VERSION_RE = /^[0-9][0-9A-Za-z._:~-]{0,63}$/;
const DEFAULT_DAEMON_JSON_PATH = '/etc/docker/daemon.json';

const DOCKER_REPO_BASES: Record<DockerRepoMirror, string> = {
  aliyun: 'https://mirrors.aliyun.com/docker-ce/linux',
  tuna: 'https://mirrors.tuna.tsinghua.edu.cn/docker-ce/linux',
};

export function validateDockerVersion(version: string): string {
  const trimmed = version.trim();
  if (!DOCKER_VERSION_RE.test(trimmed)) {
    throw new Error(
      `Invalid Docker version "${version}": must match /^[0-9][0-9A-Za-z._:~-]{0,63}$/`,
    );
  }
  return trimmed;
}

function resolveMirrorsList(opts: { mirror?: string; mirrors?: string[] }): string[] {
  const rawList: string[] = [];
  if (opts.mirrors !== undefined) {
    rawList.push(...opts.mirrors);
  }
  if (opts.mirror !== undefined) {
    const parts = opts.mirror.split(',');
    for (const part of parts) {
      rawList.push(part);
    }
  }
  return rawList.map((m) => validateHttpUrl(m, 'registry mirror URL'));
}

/**
 * Generate `/etc/docker/daemon.json` with log rotation (`json-file`, 20m x 3),
 * `live-restore`, and optional strictly validated `registry-mirrors`.
 */
export function buildDockerDaemonJson(
  opts: { mirrors?: string[]; liveRestore?: boolean } = {},
): string {
  const mirrors = (opts.mirrors ?? []).map((m) => validateHttpUrl(m, 'registry mirror URL'));
  const cfg: Record<string, unknown> = {
    'log-driver': 'json-file',
    'log-opts': {
      'max-size': '20m',
      'max-file': '3',
    },
    'live-restore': opts.liveRestore ?? true,
  };
  if (mirrors.length > 0) {
    cfg['registry-mirrors'] = mirrors;
  }
  return `${JSON.stringify(cfg, null, 2)}\n`;
}

function mergeDockerDaemonJson(
  existingRaw: string,
  opts: { mirrors: string[]; liveRestore: boolean },
  daemonJsonPath: string,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(existingRaw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Existing ${daemonJsonPath} is not valid JSON (${msg}); please fix or back it up manually before running install docker.`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Existing ${daemonJsonPath} must contain a JSON object`);
  }

  const existing = parsed as Record<string, unknown>;
  const existingLogOpts =
    existing['log-opts'] && typeof existing['log-opts'] === 'object' && !Array.isArray(existing['log-opts'])
      ? (existing['log-opts'] as Record<string, unknown>)
      : {};

  const merged: Record<string, unknown> = {
    ...existing,
    'log-driver': 'json-file',
    'log-opts': {
      ...existingLogOpts,
      'max-size': '20m',
      'max-file': '3',
    },
    'live-restore': opts.liveRestore,
  };

  if (opts.mirrors.length > 0) {
    merged['registry-mirrors'] = opts.mirrors;
  }

  return `${JSON.stringify(merged, null, 2)}\n`;
}

interface DockerRepoSetup {
  repoConfigPath: string;
  repoConfigContent: string;
  keyringPath?: string;
  gpgUrl: string;
  commands: NativeCommandSpec[];
}

function buildDockerInstallPlan(
  platform: PlatformInfo,
  opts: {
    version?: string;
    repoMirror: DockerRepoMirror;
    yumReposDir: string;
    aptSourcesListDir: string;
    aptKeyringsDir: string;
    arch?: string;
  },
): DockerRepoSetup {
  const mirrorBase = DOCKER_REPO_BASES[opts.repoMirror];

  if (platform.pkgManager === 'apt') {
    const { slug, codename } = resolveDebSlugAndCodename(platform);
    const dpkgArch = mapAptArch(opts.arch);
    const repoBase = `${mirrorBase}/${slug}`;
    const gpgUrl = `${repoBase}/gpg`;
    const keyringPath = path.posix.join(opts.aptKeyringsDir, 'docker.asc');
    const repoConfigPath = path.posix.join(opts.aptSourcesListDir, 'docker.list');
    const repoConfigContent = [
      '# Managed by ant-eyes (Docker CE China mirror)',
      `deb [arch=${dpkgArch} signed-by=${keyringPath}] ${repoBase} ${codename} stable`,
      '',
    ].join('\n');

    const dockerCePkg = opts.version ? `docker-ce=${opts.version}` : 'docker-ce';
    const dockerCliPkg = opts.version ? `docker-ce-cli=${opts.version}` : 'docker-ce-cli';
    const aptEnv = { ...C_ENV, DEBIAN_FRONTEND: 'noninteractive' };

    const commands: NativeCommandSpec[] = [
      { bin: 'apt-get', args: ['update', '-qq'], env: aptEnv },
      { bin: 'apt-get', args: ['install', '-y', 'ca-certificates', 'curl'], env: aptEnv },
      { bin: 'install', args: ['-m', '0755', '-d', opts.aptKeyringsDir] },
      { bin: 'curl', args: ['-fsSL', gpgUrl, '-o', keyringPath], timeoutMs: 30_000 },
      { bin: 'chmod', args: ['0644', keyringPath] },
      { bin: 'apt-get', args: ['update', '-qq'], env: aptEnv },
      {
        bin: 'apt-get',
        args: ['install', '-y', dockerCePkg, dockerCliPkg, 'containerd.io', 'docker-compose-plugin'],
        env: aptEnv,
        timeoutMs: 300_000,
      },
    ];

    return { repoConfigPath, repoConfigContent, keyringPath, gpgUrl, commands };
  }

  const pkgBin = platform.pkgManager === 'dnf' ? 'dnf' : 'yum';
  const relVar = resolveRpmReleaseVar(platform);
  const repoBase = `${mirrorBase}/centos`;
  const gpgUrl = `${repoBase}/gpg`;
  const repoConfigPath = path.posix.join(opts.yumReposDir, 'docker-ce.repo');
  const repoConfigContent = [
    '# Managed by ant-eyes (Docker CE China mirror)',
    '[docker-ce-stable]',
    `name=Docker CE Stable - $basearch (${opts.repoMirror})`,
    `baseurl=${repoBase}/${relVar}/$basearch/stable`,
    'enabled=1',
    'gpgcheck=1',
    `gpgkey=${gpgUrl}`,
    '',
  ].join('\n');

  const dockerCePkg = opts.version ? `docker-ce-${opts.version}` : 'docker-ce';
  const dockerCliPkg = opts.version ? `docker-ce-cli-${opts.version}` : 'docker-ce-cli';

  const commands: NativeCommandSpec[] = [
    { bin: pkgBin, args: ['makecache', '-q'], timeoutMs: 60_000 },
    {
      bin: pkgBin,
      args: ['install', '-y', dockerCePkg, dockerCliPkg, 'containerd.io', 'docker-compose-plugin'],
      timeoutMs: 300_000,
    },
  ];

  return { repoConfigPath, repoConfigContent, gpgUrl, commands };
}

/**
 * Install Docker Engine + Compose v2 plugin via China mirrors, configure `/etc/docker/daemon.json`,
 * and enable/start the `docker` systemd service.
 */
export async function runInstallDocker(
  opts: InstallDockerOptions = {},
): Promise<ModuleResult<unknown>> {
  const version = opts.version !== undefined ? validateDockerVersion(opts.version) : undefined;
  const mirrors = resolveMirrorsList({ mirror: opts.mirror, mirrors: opts.mirrors });
  const liveRestore = opts.liveRestore ?? true;
  const repoMirror: DockerRepoMirror = opts.repoMirror ?? 'aliyun';
  if (repoMirror !== 'aliyun' && repoMirror !== 'tuna') {
    throw new Error(`Invalid Docker repo mirror "${repoMirror}": must be aliyun or tuna`);
  }

  const daemonJsonPath = opts.daemonJsonPath ?? DEFAULT_DAEMON_JSON_PATH;
  const yumReposDir = opts.yumReposDir ?? '/etc/yum.repos.d';
  const aptSourcesListDir = opts.aptSourcesListDir ?? '/etc/apt/sources.list.d';
  const aptKeyringsDir = opts.aptKeyringsDir ?? '/etc/apt/keyrings';

  for (const p of [daemonJsonPath, yumReposDir, aptSourcesListDir, aptKeyringsDir]) {
    if (!validateSafePath(p)) {
      throw new Error(`Unsafe filesystem path: ${p}`);
    }
  }

  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const fileExistsFn = opts.fileExistsFn ?? defaultFileExists;
  const backupFn = opts.backupFn ?? backupFile;
  const dryRun = Boolean(opts.dryRun);

  const platform =
    opts.platform ??
    (await detectPlatform({
      commandExists: existsFn,
      runner,
    }));

  if (platform.pkgManager === 'none') {
    return buildUnsupportedPkgManagerResult('本机安装 Docker Engine (install docker)', platform, {
      version,
      mirrors,
    });
  }

  const existingDaemonRaw = (await fileExistsFn(daemonJsonPath))
    ? await readOptionalFile(daemonJsonPath, opts.readFileFn)
    : null;

  const daemonJsonContent =
    existingDaemonRaw !== null && existingDaemonRaw.trim().length > 0
      ? mergeDockerDaemonJson(existingDaemonRaw, { mirrors, liveRestore }, daemonJsonPath)
      : buildDockerDaemonJson({ mirrors, liveRestore });

  const plan = buildDockerInstallPlan(platform, {
    version,
    repoMirror,
    yumReposDir,
    aptSourcesListDir,
    aptKeyringsDir,
    arch: opts.arch,
  });

  const serviceCmds: NativeCommandSpec[] = [
    { bin: 'systemctl', args: ['enable', 'docker'], timeoutMs: 30_000 },
    { bin: 'systemctl', args: ['restart', 'docker'], timeoutMs: 60_000 },
  ];
  const verifyCmds: NativeCommandSpec[] = [
    { bin: 'docker', args: ['--version'], timeoutMs: 10_000 },
    { bin: 'docker', args: ['compose', 'version'], timeoutMs: 10_000 },
  ];

  const allCommands = [...plan.commands, ...serviceCmds, ...verifyCmds];
  const plannedCommandStrings = formatNativeCommands(allCommands);

  if (dryRun) {
    const plannedBackups: string[] = [];
    if (await fileExistsFn(plan.repoConfigPath)) {
      plannedBackups.push(await backupFn(plan.repoConfigPath, true));
    }
    if (existingDaemonRaw !== null) {
      plannedBackups.push(await backupFn(daemonJsonPath, true));
    }

    const findings: Finding[] = [
      {
        severity: 'ok',
        title: `Docker CE 国内软件源预览 (${plan.repoConfigPath})`,
        detail: plan.repoConfigContent.trimEnd(),
      },
      {
        severity: 'ok',
        title: `daemon.json 配置预览 (${daemonJsonPath})`,
        detail: daemonJsonContent.trimEnd(),
      },
      {
        severity: 'ok',
        title: '拟执行安装与启动命令',
        detail: plannedCommandStrings.join(' && '),
      },
    ];

    const mirrorFlag = mirrors.length > 0 ? ` --mirror ${mirrors.join(',')}` : '';
    const versionFlag = version ? ` --version ${version}` : '';
    return {
      title: '本机安装 Docker Engine (install docker)',
      summary: `[DRY-RUN] 预览安装 Docker Engine (${platform.osId || platform.distroFamily}, ${repoMirror} 源)`,
      data: {
        dryRun: true,
        platform,
        version: version ?? 'latest',
        mirrors,
        repoMirror,
        repoConfigPath: plan.repoConfigPath,
        repoConfigContent: plan.repoConfigContent,
        daemonJsonPath,
        daemonJsonContent,
        plannedBackups,
        plannedCommands: plannedCommandStrings,
      },
      findings,
      nextSteps: [
        {
          label: '确认并执行安装',
          command: `ant-eyes install docker${versionFlag}${mirrorFlag} --yes`,
        },
        {
          label: '演练部署 Redis 中间件',
          command: 'ant-eyes install redis --dry-run',
        },
      ],
    };
  }

  const confirmMessage = [
    `即将安装 Docker Engine (${platform.osId || platform.distroFamily}, ${repoMirror} 源)${version ? ` 版本 ${version}` : ''}`,
    `写入源配置: ${plan.repoConfigPath}`,
    `写入守护配置: ${daemonJsonPath}`,
    daemonJsonContent.trimEnd(),
    `拟执行命令:\n  ${plannedCommandStrings.join('\n  ')}`,
    '确认继续安装?',
  ].join('\n');

  const retryCmd = `ant-eyes install docker${version ? ` --version ${version}` : ''}${mirrors.length > 0 ? ` --mirror ${mirrors.join(',')}` : ''}`;
  const approved = await checkWriteConsent(opts, confirmMessage);
  if (!approved) {
    return buildNativeCancelledResult(
      '本机安装 Docker Engine (install docker)',
      'Docker 安装',
      plannedCommandStrings,
      retryCmd,
      { repoConfigPath: plan.repoConfigPath, daemonJsonPath },
    );
  }

  const backups: string[] = [];
  const fsDeps = {
    dryRun: false,
    fileExistsFn,
    backupFn,
    mkdirFn: opts.mkdirFn,
    writeFileFn: opts.writeFileFn,
  };

  const executedCommands: string[] = [];
  if (platform.pkgManager === 'apt') {
    // APT prerequisites & GPG key must run before apt-get update on docker.list
    const prepRun = await executeNativeCommands(plan.commands.slice(0, 5), runner, false);
    executedCommands.push(...prepRun.executedCommands);
    if (!prepRun.ok && prepRun.failedResult) {
      return buildNativeFailureResult(
        '本机安装 Docker Engine (install docker)',
        prepRun.failedResult,
        executedCommands,
        { repoConfigPath: plan.repoConfigPath, daemonJsonPath, backups },
      );
    }

    const repoBackup = await backupAndWriteFile(plan.repoConfigPath, plan.repoConfigContent, fsDeps);
    if (repoBackup.backupPath) {
      backups.push(repoBackup.backupPath);
    }

    const installRun = await executeNativeCommands(plan.commands.slice(5), runner, false);
    executedCommands.push(...installRun.executedCommands);
    if (!installRun.ok && installRun.failedResult) {
      return buildNativeFailureResult(
        '本机安装 Docker Engine (install docker)',
        installRun.failedResult,
        executedCommands,
        { repoConfigPath: plan.repoConfigPath, daemonJsonPath, backups },
      );
    }
  } else {
    const repoBackup = await backupAndWriteFile(plan.repoConfigPath, plan.repoConfigContent, fsDeps);
    if (repoBackup.backupPath) {
      backups.push(repoBackup.backupPath);
    }

    const pkgRun = await executeNativeCommands(plan.commands, runner, false);
    executedCommands.push(...pkgRun.executedCommands);
    if (!pkgRun.ok && pkgRun.failedResult) {
      return buildNativeFailureResult(
        '本机安装 Docker Engine (install docker)',
        pkgRun.failedResult,
        executedCommands,
        { repoConfigPath: plan.repoConfigPath, daemonJsonPath, backups },
      );
    }
  }

  const daemonBackup = await backupAndWriteFile(daemonJsonPath, daemonJsonContent, fsDeps);
  if (daemonBackup.backupPath) {
    backups.push(daemonBackup.backupPath);
  }

  const postRun = await executeNativeCommands([...serviceCmds, ...verifyCmds], runner, false);
  executedCommands.push(...postRun.executedCommands);
  if (!postRun.ok && postRun.failedResult) {
    return buildNativeFailureResult(
      '本机安装 Docker Engine (install docker)',
      postRun.failedResult,
      executedCommands,
      { repoConfigPath: plan.repoConfigPath, daemonJsonPath, backups },
    );
  }

  const dockerVersion = postRun.results[2]?.stdout.trim() || 'installed';
  const composeVersion = postRun.results[3]?.stdout.trim() || 'installed';
  return buildDockerSuccessResult({
    platform,
    version: dockerVersion,
    composeVersion,
    repoMirror,
    mirrors,
    repoConfigPath: plan.repoConfigPath,
    daemonJsonPath,
    backups,
    executedCommands,
  });
}

function buildDockerSuccessResult(info: {
  platform: PlatformInfo;
  version: string;
  composeVersion: string;
  repoMirror: DockerRepoMirror;
  mirrors: string[];
  repoConfigPath: string;
  daemonJsonPath: string;
  backups: string[];
  executedCommands: string[];
}): ModuleResult<unknown> {
  const findings: Finding[] = [
    {
      severity: 'ok',
      title: 'Docker Engine 与 Compose v2 已就绪',
      detail: `${info.version} | ${info.composeVersion}`,
    },
    {
      severity: 'ok',
      title: `守护配置已生效 (${info.daemonJsonPath})`,
      detail: `log-driver=json-file (max-size=20m, max-file=3), live-restore=true${
        info.mirrors.length > 0 ? `, registry-mirrors=${info.mirrors.join(', ')}` : ''
      }`,
    },
  ];

  if (info.backups.length > 0) {
    findings.push({
      severity: 'ok',
      title: '已自动备份原有配置',
      detail: info.backups.join(', '),
    });
  }

  const nextSteps: NextStep[] = [
    { label: '查看已部署中间件实例', command: 'ant-eyes install ls' },
    { label: '部署 Redis 示例 (演练)', command: 'ant-eyes install redis --dry-run' },
  ];

  return {
    title: '本机安装 Docker Engine (install docker)',
    summary: `Docker Engine 安装并启动成功 (${info.version})`,
    data: {
      dryRun: false,
      platform: info.platform,
      dockerVersion: info.version,
      composeVersion: info.composeVersion,
      repoMirror: info.repoMirror,
      mirrors: info.mirrors,
      repoConfigPath: info.repoConfigPath,
      daemonJsonPath: info.daemonJsonPath,
      backups: info.backups,
      executedCommands: info.executedCommands,
    },
    findings,
    nextSteps,
  };
}
