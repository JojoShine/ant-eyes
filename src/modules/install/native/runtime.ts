import fs from 'node:fs/promises';
import os from 'node:os';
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
  readOptionalFile,
  validateHttpUrl,
  type NativeCommandSpec,
  type NativeFsDeps,
} from './common.js';

export const NVM_CHINA_SOURCE = 'https://gitee.com/mirrors/nvm.git';
export const NVM_NODEJS_ORG_MIRROR = 'https://npmmirror.com/mirrors/node';
export const NPM_CHINA_REGISTRY = 'https://registry.npmmirror.com';
export const DEFAULT_PIP_MIRROR = 'https://mirrors.aliyun.com/pypi/simple/';
export const TUNA_PIP_MIRROR = 'https://pypi.tuna.tsinghua.edu.cn/simple/';

const NVM_INSTALL_SCRIPT_URL = 'https://gitee.com/mirrors/nvm/raw/v0.40.1/install.sh';
const NODE_VERSION_RE = /^(lts|lts\/\*|v?\d+(?:\.\d+){0,2})$/;
const PYTHON_VERSION_RE = /^3(?:\.\d{1,2}){0,2}$/;

const NVM_BLOCK_START = '# >>> ant-eyes nvm >>>';
const NVM_BLOCK_END = '# <<< ant-eyes nvm <<<';
const NVM_BLOCK_RE = /# >>> ant-eyes nvm >>>[\s\S]*?# <<< ant-eyes nvm <<</;

export interface InstallNvmOptions extends GlobalOptions, NativeFsDeps {
  nodeVersion?: string;
  nvmSource?: string;
  homeDir?: string;
  nvmDir?: string;
  profilePath?: string;
  platform?: PlatformInfo;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  confirm?: (msg: string) => Promise<boolean>;
}

export interface InstallPythonOptions extends GlobalOptions, NativeFsDeps {
  version?: string;
  pipMirror?: string;
  homeDir?: string;
  pipConfPath?: string;
  platform?: PlatformInfo;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  confirm?: (msg: string) => Promise<boolean>;
}

export function validateNodeVersion(ver: string): string {
  const trimmed = ver.trim();
  if (!NODE_VERSION_RE.test(trimmed)) {
    throw new Error(
      `Invalid Node.js version "${ver}": must match /^(lts|lts\\/\\*|v?\\d+(?:\\.\\d+){0,2})$/`,
    );
  }
  return trimmed;
}

export function validatePythonVersion(ver: string): string {
  const trimmed = ver.trim();
  if (!PYTHON_VERSION_RE.test(trimmed)) {
    throw new Error(
      `Invalid Python 3 version "${ver}": expected format like 3, 3.11, or 3.12.1`,
    );
  }
  return trimmed;
}

export function resolvePipMirrorUrl(rawMirror?: string): string {
  if (!rawMirror || rawMirror === 'aliyun') {
    return DEFAULT_PIP_MIRROR;
  }
  if (rawMirror === 'tuna') {
    return TUNA_PIP_MIRROR;
  }
  return validateHttpUrl(rawMirror, 'pip mirror URL');
}

export function buildNvmProfileSnippet(nvmDirExpr = '$HOME/.nvm'): string {
  return [
    NVM_BLOCK_START,
    `export NVM_DIR="${nvmDirExpr}"`,
    `export NVM_NODEJS_ORG_MIRROR="${NVM_NODEJS_ORG_MIRROR}"`,
    '[ -s "$NVM_DIR/nvm.sh" ] && \\. "$NVM_DIR/nvm.sh"',
    NVM_BLOCK_END,
  ].join('\n');
}

export function upsertNvmProfileContent(
  existing: string,
  snippet: string,
): { content: string; changed: boolean } {
  if (NVM_BLOCK_RE.test(existing)) {
    const updated = existing.replace(NVM_BLOCK_RE, snippet);
    return {
      content: updated.endsWith('\n') ? updated : `${updated}\n`,
      changed: updated !== existing,
    };
  }

  if (existing.includes('NVM_NODEJS_ORG_MIRROR') && existing.includes('nvm.sh')) {
    return { content: existing, changed: false };
  }

  const trimmedEnd = existing.replace(/\s+$/, '');
  const content = trimmedEnd.length > 0 ? `${trimmedEnd}\n\n${snippet}\n` : `${snippet}\n`;
  return { content, changed: true };
}

export function buildPipConfContent(mirrorInput?: string): { url: string; content: string } {
  const url = resolvePipMirrorUrl(mirrorInput);
  const parsed = new URL(url);
  const content = [
    '[global]',
    `index-url = ${url}`,
    `trusted-host = ${parsed.hostname}`,
    'timeout = 60',
    '',
  ].join('\n');
  return { url, content };
}

async function detectShellProfilePath(
  homeDir: string,
  fileExistsFn: (p: string) => Promise<boolean>,
): Promise<string> {
  const shellEnv = process.env.SHELL ?? '';
  const bashrc = path.posix.join(homeDir, '.bashrc');
  const zshrc = path.posix.join(homeDir, '.zshrc');
  if (shellEnv.endsWith('zsh') || ((await fileExistsFn(zshrc)) && !(await fileExistsFn(bashrc)))) {
    return zshrc;
  }
  return bashrc;
}

/**
 * Install/configure `nvm` + Node.js LTS with China mirrors (`NVM_NODEJS_ORG_MIRROR` & `npmmirror`),
 * aligning with `scripts/bootstrap.sh` without clobbering existing shell profiles.
 */
export async function runInstallNvm(
  opts: InstallNvmOptions = {},
): Promise<ModuleResult<unknown>> {
  const nodeVersion = validateNodeVersion(opts.nodeVersion ?? '20');
  const nvmSource = validateHttpUrl(opts.nvmSource ?? NVM_CHINA_SOURCE, 'NVM_SOURCE');
  const homeDir = opts.homeDir ?? os.homedir();
  const nvmDir = opts.nvmDir ?? path.posix.join(homeDir, '.nvm');

  for (const p of [homeDir, nvmDir]) {
    if (!validateSafePath(p)) {
      throw new Error(`Unsafe filesystem path: ${p}`);
    }
  }

  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const fileExistsFn = opts.fileExistsFn ?? defaultFileExists;
  const backupFn = opts.backupFn ?? backupFile;
  const dryRun = Boolean(opts.dryRun);

  const profilePath = opts.profilePath ?? (await detectShellProfilePath(homeDir, fileExistsFn));
  if (!validateSafePath(profilePath)) {
    throw new Error(`Unsafe shell profile path: ${profilePath}`);
  }

  const platform =
    opts.platform ??
    (await detectPlatform({
      commandExists: existsFn,
      runner,
    }));

  const nvmScriptPath = path.posix.join(nvmDir, 'nvm.sh');
  const nvmInstalled = await fileExistsFn(nvmScriptPath);

  const nvmDirExpr = nvmDir.startsWith(`${homeDir}/`)
    ? `$HOME/${nvmDir.slice(homeDir.length + 1)}`
    : nvmDir;
  const profileSnippet = buildNvmProfileSnippet(nvmDirExpr);
  const existingProfile = (await fileExistsFn(profilePath))
    ? (await readOptionalFile(profilePath, opts.readFileFn)) ?? ''
    : '';
  const { content: nextProfileContent, changed: profileChanged } = upsertNvmProfileContent(
    existingProfile,
    profileSnippet,
  );

  const tmpScriptPreview = '/tmp/ant-eyes-nvm-install.sh';
  const nvmNodeArg = nodeVersion === 'lts' ? 'lts/*' : nodeVersion;

  const buildCommands = (installScriptPath: string): NativeCommandSpec[] => {
    const cmds: NativeCommandSpec[] = [];
    if (!nvmInstalled) {
      cmds.push(
        {
          bin: 'curl',
          args: ['-fsSL', NVM_INSTALL_SCRIPT_URL, '-o', installScriptPath],
          timeoutMs: 30_000,
        },
        {
          bin: 'bash',
          args: [installScriptPath],
          env: {
            ...C_ENV,
            NVM_DIR: nvmDir,
            PROFILE: '/dev/null',
            NVM_SOURCE: nvmSource,
            NVM_NODEJS_ORG_MIRROR,
          },
          timeoutMs: 120_000,
        },
      );
    }

    // Pass all dynamic values via positional arguments ($1..$4) with zero shell interpolation.
    cmds.push({
      bin: 'bash',
      args: [
        '-c',
        'export NVM_DIR="$1" NVM_NODEJS_ORG_MIRROR="$2"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" && nvm install "$3" && nvm alias default "$3" && npm config set registry "$4"',
        'ant-eyes-nvm',
        nvmDir,
        NVM_NODEJS_ORG_MIRROR,
        nvmNodeArg,
        NPM_CHINA_REGISTRY,
      ],
      timeoutMs: 300_000,
    });
    cmds.push({
      bin: 'bash',
      args: [
        '-c',
        'export NVM_DIR="$1"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" && node -v && npm -v',
        'ant-eyes-nvm-verify',
        nvmDir,
      ],
      timeoutMs: 15_000,
    });
    return cmds;
  };

  const previewCommands = formatNativeCommands(buildCommands(tmpScriptPreview));
  const preflightFindings: Finding[] = [];
  if (platform.osId === 'centos' && platform.versionId.startsWith('7')) {
    preflightFindings.push({
      severity: 'warn',
      title: 'CentOS 7 glibc 2.17 提示',
      detail: 'Node.js >= 18 官方二进制通常要求 glibc >= 2.28；CentOS 7 如遇 GLIBC_2.28 报错请选用 Node 16 或 glibc 2.17 兼容构建。',
    });
  }

  if (dryRun) {
    const plannedBackups: string[] = [];
    if (profileChanged && (await fileExistsFn(profilePath))) {
      plannedBackups.push(await backupFn(profilePath, true));
    }

    const findings: Finding[] = [
      ...preflightFindings,
      {
        severity: 'ok',
        title: `国内镜像环境变量与 Shell 配置片段 (${profilePath})`,
        detail: `${profileSnippet}\nNVM_SOURCE=${nvmSource}`,
      },
      {
        severity: 'ok',
        title: 'npm 国内镜像源',
        detail: `npm config set registry ${NPM_CHINA_REGISTRY}`,
      },
      {
        severity: 'ok',
        title: '拟执行安装与切换命令',
        detail: previewCommands.join(' && '),
      },
    ];

    return {
      title: '安装/配置 nvm 与 Node.js (install nvm)',
      summary: `[DRY-RUN] 预览通过 nvm 安装/切换 Node.js ${nodeVersion} (国内加速源)`,
      data: {
        dryRun: true,
        nodeVersion,
        nvmDir,
        nvmInstalled,
        profilePath,
        profileChanged,
        profileSnippet,
        nvmSource,
        nvmMirror: NVM_NODEJS_ORG_MIRROR,
        npmRegistry: NPM_CHINA_REGISTRY,
        plannedBackups,
        plannedCommands: previewCommands,
      },
      findings,
      nextSteps: [
        { label: '确认并执行安装', command: `ant-eyes install nvm --node-version ${nodeVersion} --yes` },
      ],
    };
  }

  const confirmMsg = [
    `即将配置 nvm (${nvmDir}) 并安装/切换 Node.js ${nodeVersion}`,
    `nvm 仓库源 (NVM_SOURCE): ${nvmSource}`,
    `Node 镜像 (NVM_NODEJS_ORG_MIRROR): ${NVM_NODEJS_ORG_MIRROR}`,
    `npm 源: ${NPM_CHINA_REGISTRY}`,
    `Shell 配置 (${profilePath})${profileChanged ? ' 将安全追加受管片段 (先备份)' : ' 已包含镜像配置 (保持不变)'}:\n${profileSnippet}`,
    `拟执行命令:\n  ${previewCommands.join('\n  ')}`,
    '确认继续?',
  ].join('\n');

  const retryCmd = `ant-eyes install nvm --node-version ${nodeVersion}`;
  const approved = await checkWriteConsent(opts, confirmMsg);
  if (!approved) {
    return buildNativeCancelledResult(
      '安装/配置 nvm 与 Node.js (install nvm)',
      'nvm/Node.js 配置',
      previewCommands,
      retryCmd,
      { nodeVersion, nvmDir, profilePath },
    );
  }

  const backups: string[] = [];
  if (profileChanged) {
    const profileBk = await backupAndWriteFile(profilePath, nextProfileContent, {
      dryRun: false,
      fileExistsFn,
      backupFn,
      mkdirFn: opts.mkdirFn,
      writeFileFn: opts.writeFileFn,
    });
    if (profileBk.backupPath) {
      backups.push(profileBk.backupPath);
    }
  }

  let tmpScriptDir: string | null = null;
  let actualTmpScript = tmpScriptPreview;
  if (!nvmInstalled) {
    tmpScriptDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ant-eyes-nvm-'));
    actualTmpScript = path.join(tmpScriptDir, 'install.sh');
  }

  try {
    const runRes = await executeNativeCommands(buildCommands(actualTmpScript), runner, false);
    if (!runRes.ok && runRes.failedResult) {
      return buildNativeFailureResult(
        '安装/配置 nvm 与 Node.js (install nvm)',
        runRes.failedResult,
        runRes.executedCommands,
        { nodeVersion, nvmDir, profilePath, backups },
      );
    }

    const verifyStdout = runRes.results[runRes.results.length - 1]?.stdout.trim() || '';
    const findings: Finding[] = [
      ...preflightFindings,
      {
        severity: 'ok',
        title: `Node.js ${nodeVersion} 与国内镜像源已就绪`,
        detail: `${verifyStdout ? `${verifyStdout.replace(/\n+/g, ' | ')} | ` : ''}NVM_NODEJS_ORG_MIRROR=${NVM_NODEJS_ORG_MIRROR}, registry=${NPM_CHINA_REGISTRY}`,
      },
    ];
    if (backups.length > 0) {
      findings.push({
        severity: 'ok',
        title: '已自动备份原 Shell 配置文件',
        detail: backups.join(', '),
      });
    }

    return {
      title: '安装/配置 nvm 与 Node.js (install nvm)',
      summary: `已配置 nvm 国内源并安装/切换 Node.js ${nodeVersion}`,
      data: {
        dryRun: false,
        nodeVersion,
        nvmDir,
        profilePath,
        profileUpdated: profileChanged,
        nvmSource,
        nvmMirror: NVM_NODEJS_ORG_MIRROR,
        npmRegistry: NPM_CHINA_REGISTRY,
        backups,
        executedCommands: runRes.executedCommands,
        verifyOutput: verifyStdout,
      },
      findings,
      nextSteps: [{ label: '加载当前终端环境变量', command: `source ${profilePath}` }],
    };
  } finally {
    if (tmpScriptDir) {
      await fs.rm(tmpScriptDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Detect or install Python 3 / pip3 and configure China `pip.conf` mirror (Aliyun/TUNA) with backup.
 */
export async function runInstallPython(
  opts: InstallPythonOptions = {},
): Promise<ModuleResult<unknown>> {
  const version = opts.version !== undefined ? validatePythonVersion(opts.version) : undefined;
  const { url: pipMirrorUrl, content: pipConfContent } = buildPipConfContent(opts.pipMirror);

  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const fileExistsFn = opts.fileExistsFn ?? defaultFileExists;
  const backupFn = opts.backupFn ?? backupFile;
  const dryRun = Boolean(opts.dryRun);
  const homeDir = opts.homeDir ?? os.homedir();

  const platform =
    opts.platform ??
    (await detectPlatform({
      commandExists: existsFn,
      runner,
    }));

  const pipConfPath =
    opts.pipConfPath ??
    (platform.isRoot ? '/etc/pip.conf' : path.posix.join(homeDir, '.config/pip/pip.conf'));
  if (!validateSafePath(pipConfPath)) {
    throw new Error(`Unsafe pip.conf path: ${pipConfPath}`);
  }

  const [hasPython3, hasPip3] = await Promise.all([existsFn('python3'), existsFn('pip3')]);
  let existingPythonVer = '';
  let existingPipVer = '';

  if (hasPython3) {
    const pyRes = await runner('python3', ['--version'], { timeoutMs: 5000, env: C_ENV });
    if (pyRes.code === 0) {
      existingPythonVer = (pyRes.stdout || pyRes.stderr).trim();
    }
  }
  if (hasPip3) {
    const pipRes = await runner('pip3', ['--version'], { timeoutMs: 5000, env: C_ENV });
    if (pipRes.code === 0) {
      existingPipVer = (pipRes.stdout || pipRes.stderr).trim();
    }
  }

  const versionMismatch = Boolean(version && !existingPythonVer.includes(version));
  const needsPkgInstall = !hasPython3 || !hasPip3 || versionMismatch;

  if (needsPkgInstall && platform.pkgManager === 'none' && !dryRun) {
    return buildUnsupportedPkgManagerResult('安装 Python 3 与配置 pip 源 (install python)', platform, {
      version,
      pipMirrorUrl,
      existingPythonVer,
      existingPipVer,
    });
  }

  const pkgCmds: NativeCommandSpec[] = [];
  if (needsPkgInstall && platform.pkgManager !== 'none') {
    const hasMinor = Boolean(version && version.includes('.'));
    if (platform.pkgManager === 'apt') {
      const aptEnv = { ...C_ENV, DEBIAN_FRONTEND: 'noninteractive' };
      const pkgs = hasMinor
        ? [`python${version}`, `python${version}-venv`, 'python3-pip']
        : ['python3', 'python3-pip', 'python3-venv'];
      pkgCmds.push(
        { bin: 'apt-get', args: ['update', '-qq'], env: aptEnv, timeoutMs: 60_000 },
        { bin: 'apt-get', args: ['install', '-y', ...pkgs], env: aptEnv, timeoutMs: 240_000 },
      );
    } else {
      const pkgBin = platform.pkgManager === 'dnf' ? 'dnf' : 'yum';
      const pkgs = hasMinor
        ? [`python${version}`, `python${version}-pip`]
        : ['python3', 'python3-pip'];
      pkgCmds.push({ bin: pkgBin, args: ['install', '-y', ...pkgs], timeoutMs: 240_000 });
    }
  }

  const verifyCmds: NativeCommandSpec[] = [
    { bin: 'python3', args: ['--version'], timeoutMs: 10_000 },
    { bin: 'pip3', args: ['--version'], timeoutMs: 10_000 },
  ];

  const allCmds = [...pkgCmds, ...verifyCmds];
  const plannedCommandStrings = formatNativeCommands(allCmds);

  const detectFinding: Finding = {
    severity: 'ok',
    title: '当前 Python 3 / pip3 环境探测',
    detail:
      hasPython3 || hasPip3
        ? `python3: ${existingPythonVer || '未安装'} | pip3: ${existingPipVer || '未安装'}`
        : '系统尚未安装 python3 / pip3，将通过包管理器安装',
  };

  if (dryRun) {
    const plannedBackups: string[] = [];
    if (await fileExistsFn(pipConfPath)) {
      plannedBackups.push(await backupFn(pipConfPath, true));
    }

    const findings: Finding[] = [
      detectFinding,
      {
        severity: 'ok',
        title: `pip 国内镜像配置预览 (${pipConfPath})`,
        detail: pipConfContent.trimEnd(),
      },
      {
        severity: 'ok',
        title: '拟执行命令',
        detail: plannedCommandStrings.join(' && '),
      },
    ];

    const verFlag = version ? ` --version ${version}` : '';
    const mirrorFlag = opts.pipMirror ? ` --pip-mirror ${opts.pipMirror}` : '';
    return {
      title: '安装 Python 3 与配置 pip 国内源 (install python)',
      summary: `[DRY-RUN] 预览 Python 3 ${needsPkgInstall ? '安装' : '就绪检测'}并写入 pip 镜像源 (${pipMirrorUrl})`,
      data: {
        dryRun: true,
        platform,
        version: version ?? 'distro-default',
        existingPythonVer,
        existingPipVer,
        needsPkgInstall,
        pipMirrorUrl,
        pipConfPath,
        pipConfContent,
        plannedBackups,
        plannedCommands: plannedCommandStrings,
      },
      findings,
      nextSteps: [
        {
          label: '确认并执行配置',
          command: `ant-eyes install python${verFlag}${mirrorFlag} --yes`,
        },
      ],
    };
  }

  const confirmMsg = [
    `即将${needsPkgInstall ? `安装 Python 3${version ? ` (${version})` : ''} 并` : ''}配置 pip 国内源`,
    `写入配置 (${pipConfPath}):\n${pipConfContent.trimEnd()}`,
    `拟执行命令:\n  ${plannedCommandStrings.join('\n  ')}`,
    '确认继续?',
  ].join('\n');

  const retryCmd = `ant-eyes install python${version ? ` --version ${version}` : ''}${opts.pipMirror ? ` --pip-mirror ${opts.pipMirror}` : ''}`;
  const approved = await checkWriteConsent(opts, confirmMsg);
  if (!approved) {
    return buildNativeCancelledResult(
      '安装 Python 3 与配置 pip 国内源 (install python)',
      'Python / pip 配置',
      plannedCommandStrings,
      retryCmd,
      { pipConfPath, pipMirrorUrl },
    );
  }

  const backups: string[] = [];
  if (pkgCmds.length > 0) {
    const pkgRun = await executeNativeCommands(pkgCmds, runner, false);
    if (!pkgRun.ok && pkgRun.failedResult) {
      return buildNativeFailureResult(
        '安装 Python 3 与配置 pip 国内源 (install python)',
        pkgRun.failedResult,
        pkgRun.executedCommands,
        { pipConfPath, pipMirrorUrl },
      );
    }
  }

  const pipBk = await backupAndWriteFile(pipConfPath, pipConfContent, {
    dryRun: false,
    fileExistsFn,
    backupFn,
    mkdirFn: opts.mkdirFn,
    writeFileFn: opts.writeFileFn,
  });
  if (pipBk.backupPath) {
    backups.push(pipBk.backupPath);
  }

  const verifyRun = await executeNativeCommands(verifyCmds, runner, false);
  const executedCommands = [
    ...formatNativeCommands(pkgCmds),
    ...verifyRun.executedCommands,
  ];

  const finalPythonVer = (verifyRun.results[0]?.stdout || verifyRun.results[0]?.stderr || existingPythonVer).trim();
  const finalPipVer = (verifyRun.results[1]?.stdout || verifyRun.results[1]?.stderr || existingPipVer).trim();

  const findings: Finding[] = [
    {
      severity: verifyRun.ok ? 'ok' : 'warn',
      title: 'Python 3 与 pip3 状态',
      detail: `${finalPythonVer || 'python3'} | ${finalPipVer || 'pip3'}`,
    },
    {
      severity: 'ok',
      title: `已配置 pip 国内镜像源 (${pipConfPath})`,
      detail: pipMirrorUrl,
    },
  ];
  if (backups.length > 0) {
    findings.push({
      severity: 'ok',
      title: '已备份原 pip.conf',
      detail: backups.join(', '),
    });
  }

  const nextSteps: NextStep[] = [
    { label: '验证 pip 配置', command: 'pip3 config list' },
  ];

  return {
    title: '安装 Python 3 与配置 pip 国内源 (install python)',
    summary: `已就绪 ${finalPythonVer || 'Python 3'} 并写入 pip 国内镜像源 (${pipMirrorUrl})`,
    data: {
      dryRun: false,
      platform,
      pythonVersion: finalPythonVer,
      pipVersion: finalPipVer,
      pipMirrorUrl,
      pipConfPath,
      backups,
      executedCommands,
    },
    findings,
    nextSteps,
  };
}
