import fs from 'node:fs/promises';
import path from 'node:path';
import { commandExists, runCommand } from '../../../core/exec.js';
import { backupFile, validateSafePath } from '../../../core/guard.js';
import { detectPlatform, type PlatformInfo } from '../../../core/platform.js';
import type { CommandRunner, Finding, GlobalOptions, ModuleResult, NextStep } from '../../../core/types.js';
import { C_ENV, checkWriteConsent, isPortAvailable } from '../common.js';
import {
  backupAndWriteFile,
  buildNativeCancelledResult,
  buildNativeFailureResult,
  buildUnsupportedPkgManagerResult,
  defaultFileExists,
  executeNativeCommands,
  formatNativeCommands,
  resolveDebSlugAndCodename,
  resolveRpmReleaseVar,
  type NativeCommandSpec,
  type NativeFsDeps,
} from './common.js';

export type NginxInstallSource = 'distro' | 'official';

export interface InstallNginxOptions extends GlobalOptions, NativeFsDeps {
  version?: string;
  source?: NginxInstallSource;
  yumReposDir?: string;
  aptSourcesListDir?: string;
  aptKeyringsDir?: string;
  nginxConfDir?: string;
  readdirFn?: (dirPath: string) => Promise<string[]>;
  isPortAvailableFn?: (port: number, host?: string) => Promise<boolean>;
  platform?: PlatformInfo;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  confirm?: (msg: string) => Promise<boolean>;
}

const NGINX_VERSION_RE = /^[0-9]+(?:\.[0-9]+){0,3}(?:[-.~_][A-Za-z0-9]+)*$/;
const NGINX_MAIN_CONFIG_PATH = '/etc/nginx/nginx.conf';

export function validateNginxVersion(version: string): string {
  const trimmed = version.trim();
  if (trimmed.length === 0 || trimmed.length > 64 || !NGINX_VERSION_RE.test(trimmed)) {
    throw new Error(
      `Invalid Nginx version "${version}": expected numeric/tag format like 1.24 or 1.26.2`,
    );
  }
  return trimmed;
}

function isMainlineVersion(version?: string): boolean {
  if (!version) {
    return false;
  }
  const match = /^1\.(\d+)/.exec(version);
  if (!match) {
    return false;
  }
  const minor = Number.parseInt(match[1], 10);
  return Number.isFinite(minor) && minor % 2 === 1;
}

function assertNotNginxConfigTarget(targetPath: string, nginxConfDir: string): void {
  const normTarget = path.posix.normalize(targetPath);
  const normNginx = path.posix.normalize(nginxConfDir).replace(/\/+$/, '');
  if (
    normTarget === '/etc/nginx' ||
    normTarget.startsWith('/etc/nginx/') ||
    normTarget === normNginx ||
    normTarget.startsWith(`${normNginx}/`)
  ) {
    throw new Error(
      `Anti-panel red line violation: refusing to overwrite Nginx config path "${targetPath}"`,
    );
  }
}

async function discoverExistingNginxConfigs(
  nginxConfDir: string,
  fileExistsFn: (p: string) => Promise<boolean>,
  readdirFn: (dir: string) => Promise<string[]>,
): Promise<string[]> {
  const preserved: string[] = [];
  const mainConf = path.posix.join(nginxConfDir, 'nginx.conf');
  if (await fileExistsFn(mainConf)) {
    preserved.push(mainConf);
  }

  for (const sub of ['conf.d', 'sites-enabled', 'sites-available']) {
    const dir = path.posix.join(nginxConfDir, sub);
    try {
      const entries = await readdirFn(dir);
      for (const name of entries.sort()) {
        preserved.push(path.posix.join(dir, name));
      }
    } catch {
      // Subdirectory absent or unreadable
    }
  }

  return preserved;
}

interface NginxInstallPlan {
  repoConfigPath?: string;
  repoConfigContent?: string;
  commands: NativeCommandSpec[];
}

function buildNginxInstallPlan(
  platform: PlatformInfo,
  opts: {
    version?: string;
    source: NginxInstallSource;
    yumReposDir: string;
    aptSourcesListDir: string;
    aptKeyringsDir: string;
  },
): NginxInstallPlan {
  const mainline = isMainlineVersion(opts.version);
  const branchPath = mainline ? 'mainline/' : '';

  if (platform.pkgManager === 'apt') {
    const aptEnv = { ...C_ENV, DEBIAN_FRONTEND: 'noninteractive' };
    const pkgSpec = opts.version ? `nginx=${opts.version}*` : 'nginx';

    if (opts.source === 'distro') {
      return {
        commands: [
          { bin: 'apt-get', args: ['update', '-qq'], env: aptEnv, timeoutMs: 60_000 },
          { bin: 'apt-get', args: ['install', '-y', pkgSpec], env: aptEnv, timeoutMs: 240_000 },
        ],
      };
    }

    const { slug, codename } = resolveDebSlugAndCodename(platform);
    const keyringPath = path.posix.join(opts.aptKeyringsDir, 'nginx.asc');
    const repoConfigPath = path.posix.join(opts.aptSourcesListDir, 'nginx.list');
    const repoConfigContent = [
      '# Managed by ant-eyes (Nginx official repository)',
      `deb [signed-by=${keyringPath}] https://nginx.org/packages/${branchPath}${slug} ${codename} nginx`,
      '',
    ].join('\n');

    return {
      repoConfigPath,
      repoConfigContent,
      commands: [
        { bin: 'apt-get', args: ['update', '-qq'], env: aptEnv, timeoutMs: 60_000 },
        { bin: 'apt-get', args: ['install', '-y', 'curl', 'ca-certificates'], env: aptEnv },
        { bin: 'install', args: ['-m', '0755', '-d', opts.aptKeyringsDir] },
        {
          bin: 'curl',
          args: ['-fsSL', 'https://nginx.org/keys/nginx_signing.key', '-o', keyringPath],
          timeoutMs: 30_000,
        },
        { bin: 'chmod', args: ['0644', keyringPath] },
        { bin: 'apt-get', args: ['update', '-qq'], env: aptEnv, timeoutMs: 60_000 },
        { bin: 'apt-get', args: ['install', '-y', pkgSpec], env: aptEnv, timeoutMs: 240_000 },
      ],
    };
  }

  const pkgBin = platform.pkgManager === 'dnf' ? 'dnf' : 'yum';
  const pkgSpec = opts.version ? `nginx-${opts.version}*` : 'nginx';

  if (opts.source === 'distro') {
    return {
      commands: [{ bin: pkgBin, args: ['install', '-y', pkgSpec], timeoutMs: 240_000 }],
    };
  }

  const relVar = resolveRpmReleaseVar(platform);
  const repoConfigPath = path.posix.join(opts.yumReposDir, 'nginx.repo');
  const repoConfigContent = [
    '# Managed by ant-eyes (Nginx official repository)',
    '[nginx-stable]',
    'name=nginx stable repo',
    `baseurl=https://nginx.org/packages/centos/${relVar}/$basearch/`,
    'gpgcheck=1',
    `enabled=${mainline ? '0' : '1'}`,
    'gpgkey=https://nginx.org/keys/nginx_signing.key',
    '',
    '[nginx-mainline]',
    'name=nginx mainline repo',
    `baseurl=https://nginx.org/packages/mainline/centos/${relVar}/$basearch/`,
    'gpgcheck=1',
    `enabled=${mainline ? '1' : '0'}`,
    'gpgkey=https://nginx.org/keys/nginx_signing.key',
    '',
  ].join('\n');

  return {
    repoConfigPath,
    repoConfigContent,
    commands: [
      { bin: pkgBin, args: ['makecache', '-q'], timeoutMs: 60_000 },
      { bin: pkgBin, args: ['install', '-y', pkgSpec], timeoutMs: 240_000 },
    ],
  };
}

/**
 * Install Nginx natively from distro or official repo without touching existing
 * `/etc/nginx/conf.d/*`, `/etc/nginx/sites-enabled/*`, `/etc/nginx/sites-available/*`, or `/etc/nginx/nginx.conf`.
 */
export async function runInstallNginx(
  opts: InstallNginxOptions = {},
): Promise<ModuleResult<unknown>> {
  const version = opts.version !== undefined ? validateNginxVersion(opts.version) : undefined;
  const source: NginxInstallSource = opts.source ?? 'distro';
  if (source !== 'distro' && source !== 'official') {
    throw new Error(`Invalid Nginx source "${source}": must be distro or official`);
  }

  const yumReposDir = opts.yumReposDir ?? '/etc/yum.repos.d';
  const aptSourcesListDir = opts.aptSourcesListDir ?? '/etc/apt/sources.list.d';
  const aptKeyringsDir = opts.aptKeyringsDir ?? '/etc/apt/keyrings';
  const nginxConfDir = opts.nginxConfDir ?? '/etc/nginx';

  for (const p of [yumReposDir, aptSourcesListDir, aptKeyringsDir, nginxConfDir]) {
    if (!validateSafePath(p)) {
      throw new Error(`Unsafe filesystem path: ${p}`);
    }
  }

  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const fileExistsFn = opts.fileExistsFn ?? defaultFileExists;
  const readdirFn = opts.readdirFn ?? ((dir: string) => fs.readdir(dir));
  const backupFn = opts.backupFn ?? backupFile;
  const portAvailFn = opts.isPortAvailableFn ?? isPortAvailable;
  const dryRun = Boolean(opts.dryRun);

  const platform =
    opts.platform ??
    (await detectPlatform({
      commandExists: existsFn,
      runner,
    }));

  if (platform.pkgManager === 'none') {
    return buildUnsupportedPkgManagerResult('本机安装 Nginx (install nginx)', platform, {
      version,
      source,
    });
  }

  const [port80Free, port443Free, preservedConfigs] = await Promise.all([
    portAvailFn(80, '0.0.0.0'),
    portAvailFn(443, '0.0.0.0'),
    discoverExistingNginxConfigs(nginxConfDir, fileExistsFn, readdirFn),
  ]);

  const portConflicts: number[] = [];
  if (!port80Free) {
    portConflicts.push(80);
  }
  if (!port443Free) {
    portConflicts.push(443);
  }

  const plan = buildNginxInstallPlan(platform, {
    version,
    source,
    yumReposDir,
    aptSourcesListDir,
    aptKeyringsDir,
  });

  if (plan.repoConfigPath) {
    assertNotNginxConfigTarget(plan.repoConfigPath, nginxConfDir);
  }

  const verifyCmds: NativeCommandSpec[] = [
    { bin: 'nginx', args: ['-t'], timeoutMs: 15_000 },
    { bin: 'nginx', args: ['-v'], timeoutMs: 10_000 },
  ];
  const serviceCmds: NativeCommandSpec[] = [
    { bin: 'systemctl', args: ['enable', 'nginx'], timeoutMs: 30_000 },
    { bin: 'systemctl', args: ['start', 'nginx'], timeoutMs: 30_000 },
  ];

  const allCommands = [...plan.commands, ...verifyCmds, ...serviceCmds];
  const plannedCommandStrings = formatNativeCommands(allCommands);

  const preflightFindings: Finding[] = [];
  if (portConflicts.length > 0) {
    preflightFindings.push({
      severity: 'warn',
      title: '检测到 80/443 端口冲突或受限',
      detail: `端口 ${portConflicts.join(', ')} 当前已被其他进程监听或受限；安装完成后启动 nginx 前请确认监听端口不冲突。`,
      nextCommand: 'ant-eyes net ports',
    });
  }
  if (preservedConfigs.length > 0) {
    preflightFindings.push({
      severity: 'ok',
      title: '零覆盖保护：保留既有 Nginx 业务配置',
      detail: `检测到 ${preservedConfigs.length} 项已有配置 (${preservedConfigs.slice(0, 6).join(', ')})，ant-eyes 绝不修改或覆盖任何业务 server 块。`,
    });
  }

  if (dryRun) {
    const findings: Finding[] = [...preflightFindings];
    if (plan.repoConfigPath && plan.repoConfigContent) {
      findings.push({
        severity: 'ok',
        title: `Nginx 官方软件源预览 (${plan.repoConfigPath})`,
        detail: plan.repoConfigContent.trimEnd(),
      });
    }
    findings.push({
      severity: 'ok',
      title: '拟执行安装与校验命令',
      detail: plannedCommandStrings.join(' && '),
    });

    const verFlag = version ? ` --version ${version}` : '';
    return {
      title: '本机安装 Nginx (install nginx)',
      summary: `[DRY-RUN] 预览从 ${source} 源安装 Nginx (${platform.osId || platform.distroFamily})`,
      data: {
        dryRun: true,
        platform,
        source,
        version: version ?? 'latest',
        mainConfigPath: NGINX_MAIN_CONFIG_PATH,
        portConflicts,
        preservedConfigs,
        repoConfigPath: plan.repoConfigPath ?? null,
        plannedCommands: plannedCommandStrings,
      },
      findings,
      nextSteps: [
        {
          label: '确认并执行安装',
          command: `ant-eyes install nginx --source ${source}${verFlag} --yes`,
        },
        { label: '查看当前端口监听占用', command: 'ant-eyes net ports' },
      ],
    };
  }

  const confirmMessage = [
    `即将安装 Nginx (源: ${source}${version ? `, 版本: ${version}` : ''})`,
    ...(portConflicts.length > 0 ? [`警告: 端口 ${portConflicts.join(', ')} 当前被占用或受限`] : []),
    ...(preservedConfigs.length > 0
      ? [`零覆盖保护: 保留现有 ${preservedConfigs.length} 个 Nginx 配置文件不变`]
      : []),
    ...(plan.repoConfigPath ? [`写入源配置: ${plan.repoConfigPath}`] : []),
    `拟执行命令:\n  ${plannedCommandStrings.join('\n  ')}`,
    '确认继续安装?',
  ].join('\n');

  const retryCmd = `ant-eyes install nginx --source ${source}${version ? ` --version ${version}` : ''}`;
  const approved = await checkWriteConsent(opts, confirmMessage);
  if (!approved) {
    return buildNativeCancelledResult(
      '本机安装 Nginx (install nginx)',
      'Nginx 安装',
      plannedCommandStrings,
      retryCmd,
      { source, portConflicts, preservedConfigs },
    );
  }

  const backups: string[] = [];
  const fsDeps = {
    dryRun: false,
    fileExistsFn,
    backupFn,
    mkdirFn: opts.mkdirFn,
    writeFileFn: (p: string, c: string) => {
      assertNotNginxConfigTarget(p, nginxConfDir);
      return opts.writeFileFn ? opts.writeFileFn(p, c) : fs.writeFile(p, c, 'utf8');
    },
  };

  let pkgExecuted: string[] = [];
  if (platform.pkgManager === 'apt' && plan.repoConfigPath && plan.repoConfigContent) {
    const prepRun = await executeNativeCommands(plan.commands.slice(0, 5), runner, false);
    pkgExecuted.push(...prepRun.executedCommands);
    if (!prepRun.ok && prepRun.failedResult) {
      return buildNativeFailureResult('本机安装 Nginx (install nginx)', prepRun.failedResult, pkgExecuted, {
        source,
        backups,
      });
    }

    const repoBk = await backupAndWriteFile(plan.repoConfigPath, plan.repoConfigContent, fsDeps);
    if (repoBk.backupPath) {
      backups.push(repoBk.backupPath);
    }

    const instRun = await executeNativeCommands(plan.commands.slice(5), runner, false);
    pkgExecuted.push(...instRun.executedCommands);
    if (!instRun.ok && instRun.failedResult) {
      return buildNativeFailureResult('本机安装 Nginx (install nginx)', instRun.failedResult, pkgExecuted, {
        source,
        backups,
      });
    }
  } else {
    if (plan.repoConfigPath && plan.repoConfigContent) {
      const repoBk = await backupAndWriteFile(plan.repoConfigPath, plan.repoConfigContent, fsDeps);
      if (repoBk.backupPath) {
        backups.push(repoBk.backupPath);
      }
    }

    const instRun = await executeNativeCommands(plan.commands, runner, false);
    pkgExecuted = instRun.executedCommands;
    if (!instRun.ok && instRun.failedResult) {
      return buildNativeFailureResult('本机安装 Nginx (install nginx)', instRun.failedResult, pkgExecuted, {
        source,
        backups,
      });
    }
  }

  // Validate syntax (`nginx -t`) and read version (`nginx -v`)
  const verifyRun = await executeNativeCommands(verifyCmds, runner, false);
  const executedAfterVerify = [...pkgExecuted, ...verifyRun.executedCommands];
  if (!verifyRun.ok && verifyRun.failedResult) {
    return buildNativeFailureResult(
      '本机安装 Nginx (install nginx)',
      verifyRun.failedResult,
      executedAfterVerify,
      { source, backups, mainConfigPath: NGINX_MAIN_CONFIG_PATH },
    );
  }

  const nginxTestDetail =
    (verifyRun.results[0]?.stderr || verifyRun.results[0]?.stdout || 'syntax is ok').trim();
  const nginxVersionRaw =
    (verifyRun.results[1]?.stderr || verifyRun.results[1]?.stdout || 'nginx').trim();

  // Enable and start systemd service
  const svcRun = await executeNativeCommands(serviceCmds, runner, false);
  const allExecuted = [...executedAfterVerify, ...svcRun.executedCommands];

  const findings: Finding[] = [
    ...preflightFindings,
    {
      severity: 'ok',
      title: 'Nginx 安装与语法校验通过 (nginx -t)',
      detail: `${nginxVersionRaw} | 主配置: ${NGINX_MAIN_CONFIG_PATH} | ${nginxTestDetail}`,
    },
  ];

  if (!svcRun.ok && svcRun.failedResult) {
    findings.push({
      severity: 'warn',
      title: 'Nginx 服务启动未成功',
      detail: `${svcRun.failedResult.stderr || svcRun.failedResult.stdout || `exit ${svcRun.failedResult.code}`}${
        portConflicts.length > 0 ? ` (可能由于端口 ${portConflicts.join('/')} 已被占用)` : ''
      }`,
      nextCommand: 'ant-eyes net ports',
    });
  } else {
    findings.push({
      severity: 'ok',
      title: 'Nginx 服务已设置开机自启并运行',
      detail: 'systemctl enable nginx && systemctl start nginx',
    });
  }

  const nextSteps: NextStep[] = [
    { label: '分析 Nginx 访问日志风控', command: 'ant-eyes ops nginx-log' },
    { label: '放行 80/443 防火墙端口', command: 'ant-eyes sec fw --action open --port 80' },
  ];

  return {
    title: '本机安装 Nginx (install nginx)',
    summary: `Nginx 安装成功 (${nginxVersionRaw})，主配置: ${NGINX_MAIN_CONFIG_PATH}`,
    data: {
      dryRun: false,
      platform,
      source,
      nginxVersion: nginxVersionRaw,
      mainConfigPath: NGINX_MAIN_CONFIG_PATH,
      nginxTestPassed: true,
      portConflicts,
      preservedConfigs,
      repoConfigPath: plan.repoConfigPath ?? null,
      backups,
      executedCommands: allExecuted,
    },
    findings,
    nextSteps,
  };
}
