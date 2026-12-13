import fs from 'node:fs/promises';
import path from 'node:path';
import { commandExists, runCommand } from '../../../core/exec.js';
import { validateSafePath } from '../../../core/guard.js';
import type {
  CommandRunner,
  ExecResult,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../../core/types.js';
import { stripAnsi } from '../../../core/ui.js';
import {
  C_ENV,
  DEFAULT_SERVICES_ROOT,
  checkDiskFreeBytes,
  checkWriteConsent,
  isPortAvailable,
  maskEnvContent,
  parseDotEnv,
  quoteEnvValue,
  validateInstanceName,
  type StatfsProvider,
} from '../common.js';
import {
  COMPOSE_SERVICES,
  renderComposeBundle,
  type ComposeServiceName,
} from './templates.js';

export type ComposeManageAction = 'up' | 'down' | 'restart' | 'logs';

export interface InstallComposeOptions extends GlobalOptions {
  version?: string;
  port?: number;
  secondaryPort?: number;
  dir?: string;
  servicesRoot?: string;
  registryPrefix?: string;
  bindHost?: string;
  memLimit?: string;
  password?: string;
  username?: string;
  database?: string;
  advertisedHost?: string;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  confirm?: (msg: string) => Promise<boolean>;
  isPortAvailableFn?: (port: number, host?: string) => Promise<boolean>;
  statfsFn?: StatfsProvider;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface InstallLsOptions extends GlobalOptions {
  servicesRoot?: string;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
}

export interface InstallManageOptions extends GlobalOptions {
  action?: ComposeManageAction;
  servicesRoot?: string;
  tail?: number;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  confirm?: (msg: string) => Promise<boolean>;
}

export interface ComposeInstanceSummary {
  instance: string;
  dir: string;
  composeFile: string;
  hasEnvFile: boolean;
  image: string;
  ports: string[];
  memLimit: string;
  status: 'running' | 'stopped' | 'degraded' | 'unknown';
  health: 'healthy' | 'starting' | 'unhealthy' | 'none' | 'unknown';
  detail: string;
}

const MIN_REQUIRED_FREE_BYTES = 100 * 1024 * 1024;
const WARN_LOW_FREE_BYTES = 512 * 1024 * 1024;
const VALID_MANAGE_ACTIONS = new Set<string>(['up', 'down', 'restart', 'logs']);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readFileOptional(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

const PROTECTED_SYSTEM_DIRS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/proc',
  '/root',
  '/sbin',
  '/sys',
  '/usr',
  '/var',
]);

function resolveTargetPaths(
  service: ComposeServiceName,
  port: number,
  opts: { dir?: string; servicesRoot?: string },
): { servicesRoot: string; targetDir: string; instanceName: string } {
  const rawRoot = (opts.servicesRoot ?? DEFAULT_SERVICES_ROOT).trim();
  if (!validateSafePath(rawRoot)) {
    throw new Error(`Invalid servicesRoot path: "${rawRoot}"`);
  }
  const servicesRoot = path.posix.normalize(rawRoot).replace(/\/+$/, '') || '/';
  if (PROTECTED_SYSTEM_DIRS.has(servicesRoot)) {
    throw new Error(`Refusing protected system directory as servicesRoot: "${servicesRoot}"`);
  }

  let targetDir: string;
  let instanceName: string;

  if (opts.dir !== undefined && opts.dir.trim().length > 0) {
    const rawDir = opts.dir.trim();
    if (!validateSafePath(rawDir)) {
      throw new Error(`Invalid target installation directory: "${opts.dir}"`);
    }
    targetDir = path.posix.normalize(rawDir).replace(/\/+$/, '') || '/';
    if (PROTECTED_SYSTEM_DIRS.has(targetDir)) {
      throw new Error(`Refusing protected system directory for installation: "${targetDir}"`);
    }
    const base = path.posix.basename(targetDir);
    instanceName = validateInstanceName(base) ? base : `${service}-${port}`;
  } else {
    instanceName = `${service}-${port}`;
    targetDir = path.posix.join(servicesRoot, instanceName);
  }

  return { servicesRoot, targetDir, instanceName };
}

function interpolateEnvVars(raw: string, envMap: Record<string, string>): string {
  return raw.replace(/\$\{([A-Za-z0-9_]+)(?::?-([^}]*))?\}/g, (_m, key: string, fallback?: string) => {
    if (envMap[key] !== undefined) {
      return envMap[key];
    }
    return fallback ?? '';
  });
}

function parseComposeMetadata(
  composeRaw: string,
  envMap: Record<string, string>,
): { image: string; ports: string[]; memLimit: string } {
  let image = '-';
  let memLimit = '-';
  const ports: string[] = [];
  let inPorts = false;

  for (const rawLine of composeRaw.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    if (inPorts) {
      if (/^-\s+/.test(trimmed)) {
        const val = trimmed.replace(/^-\s+/, '').replace(/^["']|["']$/g, '').trim();
        if (val) {
          ports.push(interpolateEnvVars(val, envMap));
        }
        continue;
      }
      if (!/^\s+/.test(line) || /^[A-Za-z0-9_-]+:/.test(trimmed)) {
        inPorts = false;
      }
    }

    const imageMatch = /^image:\s*(.+)$/.exec(trimmed);
    if (imageMatch && image === '-') {
      image = interpolateEnvVars(imageMatch[1].replace(/^["']|["']$/g, '').trim(), envMap);
      continue;
    }

    const memMatch = /^mem_limit:\s*(.+)$/.exec(trimmed);
    if (memMatch && memLimit === '-') {
      memLimit = interpolateEnvVars(memMatch[1].replace(/^["']|["']$/g, '').trim(), envMap);
      continue;
    }

    if (/^ports:\s*$/.test(trimmed)) {
      inPorts = true;
    }
  }

  return { image, ports, memLimit };
}

interface ParsedComposePsEntry {
  service: string;
  state: string;
  health: string;
  statusText: string;
}

function parseComposePsOutput(stdout: string): ParsedComposePsEntry[] {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return [];
  }

  const normalizeRecord = (rec: Record<string, unknown>): ParsedComposePsEntry => ({
    service: String(rec.Service ?? rec.Name ?? ''),
    state: String(rec.State ?? '').toLowerCase(),
    health: String(rec.Health ?? '').toLowerCase(),
    statusText: String(rec.Status ?? ''),
  });

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
          .map(normalizeRecord);
      }
    } catch {
      // Fallback to NDJSON or text parsing below
    }
  }

  if (trimmed.startsWith('{')) {
    const entries: ParsedComposePsEntry[] = [];
    let jsonOk = true;
    for (const line of trimmed.split(/\r?\n/)) {
      const l = line.trim();
      if (!l) {
        continue;
      }
      try {
        const obj = JSON.parse(l) as Record<string, unknown>;
        entries.push(normalizeRecord(obj));
      } catch {
        jsonOk = false;
        break;
      }
    }
    if (jsonOk && entries.length > 0) {
      return entries;
    }
  }

  // Fallback for plain text `docker compose ps` table output.
  const entries: ParsedComposePsEntry[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const l = line.trim();
    if (!l || /^NAME\s+/i.test(l) || /^SERVICE\s+/i.test(l) || /^-+/.test(l)) {
      continue;
    }
    const lower = l.toLowerCase();
    const health = lower.includes('(healthy)')
      ? 'healthy'
      : lower.includes('(unhealthy)')
        ? 'unhealthy'
        : lower.includes('starting')
          ? 'starting'
          : '';
    const state = /\bup\b|\brunning\b/i.test(l)
      ? 'running'
      : /\bexited\b|\bdead\b|\bstopped\b/i.test(l)
        ? 'exited'
        : 'unknown';
    entries.push({
      service: l.split(/\s+/)[0] ?? '',
      state,
      health,
      statusText: l,
    });
  }
  return entries;
}

function classifyPsHealth(
  entries: ParsedComposePsEntry[],
): {
  status: ComposeInstanceSummary['status'];
  health: ComposeInstanceSummary['health'];
  detail: string;
} {
  if (entries.length === 0) {
    return { status: 'stopped', health: 'none', detail: '未运行容器' };
  }

  const states = entries.map((e) => e.state);
  const healths = entries.map((e) => e.health);

  if (healths.some((h) => h === 'unhealthy')) {
    return { status: 'degraded', health: 'unhealthy', detail: '容器健康检查异常 (unhealthy)' };
  }
  if (states.some((s) => s === 'exited' || s === 'dead')) {
    return {
      status: states.some((s) => s === 'running') ? 'degraded' : 'stopped',
      health: 'none',
      detail: entries.map((e) => e.statusText || e.state).join('; '),
    };
  }
  if (states.every((s) => s === 'running')) {
    if (healths.every((h) => h === 'healthy')) {
      return { status: 'running', health: 'healthy', detail: 'running (healthy)' };
    }
    if (healths.some((h) => h === 'starting')) {
      return { status: 'running', health: 'starting', detail: 'running (health: starting)' };
    }
    return { status: 'running', health: 'none', detail: 'running' };
  }
  return {
    status: 'unknown',
    health: 'unknown',
    detail: entries.map((e) => e.statusText || e.state).join('; ') || 'unknown',
  };
}

async function queryComposePs(
  composeFile: string,
  envFile: string,
  hasEnvFile: boolean,
  cwd: string,
  runner: CommandRunner,
): Promise<ParsedComposePsEntry[]> {
  const baseArgs = ['compose', '-f', composeFile, ...(hasEnvFile ? ['--env-file', envFile] : [])];
  const jsonRes = await runner('docker', [...baseArgs, 'ps', '--format', 'json'], {
    cwd,
    timeoutMs: 8000,
    env: C_ENV,
  });
  if (jsonRes.code === 0) {
    return parseComposePsOutput(jsonRes.stdout);
  }
  const plainRes = await runner('docker', [...baseArgs, 'ps'], {
    cwd,
    timeoutMs: 8000,
    env: C_ENV,
  });
  if (plainRes.code === 0) {
    return parseComposePsOutput(plainRes.stdout);
  }
  return [];
}

async function checkDockerComposeReady(
  existsFn: (bin: string) => Promise<boolean>,
  runner: CommandRunner,
): Promise<{ ready: boolean; detail: string }> {
  if (!(await existsFn('docker'))) {
    return {
      ready: false,
      detail: '未检测到 docker 命令。请先运行 ant-eyes install docker 安装 Docker CE 与 compose 插件。',
    };
  }
  const verRes = await runner('docker', ['compose', 'version'], {
    timeoutMs: 5000,
    env: C_ENV,
  });
  if (verRes.code !== 0) {
    const errDetail = verRes.stderr.trim() || verRes.stdout.trim() || `exit=${verRes.code}`;
    return {
      ready: false,
      detail: `docker compose v2 不可用 (${errDetail})。请运行 ant-eyes install docker 安装或修复 compose 插件。`,
    };
  }
  return {
    ready: true,
    detail: verRes.stdout.trim() || 'docker compose v2 ready',
  };
}

function sanitizeLogsText(raw: string): string {
  return stripAnsi(raw)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, '')
    .trim();
}

function redactSecret(text: string, secret?: string | Array<string | undefined>): string {
  const candidates = Array.isArray(secret) ? secret : [secret];
  const unique = Array.from(new Set(candidates.filter((s): s is string => Boolean(s))))
    .sort((a, b) => b.length - a.length);
  if (unique.length === 0) {
    return text;
  }
  let out = text;
  for (const s of unique) {
    out = out.split(s).join('<REDACTED>');
  }
  return out;
}

/**
 * Deploy one of the 8 versioned Docker Compose middlewares (`redis`, `postgresql`, `mysql`, `mongodb`, `minio`, `rustfs`, `kafka`, `rabbitmq`)
 * with pre-flight port/disk/Docker checks, masked `.env` preview, `0600` `.env` enforcement, and healthcheck polling.
 */
export async function runInstallCompose(
  service: ComposeServiceName,
  opts: InstallComposeOptions = {},
): Promise<ModuleResult<unknown>> {
  const meta = COMPOSE_SERVICES[service];
  if (!meta) {
    throw new Error(`Unsupported Compose middleware: "${String(service)}"`);
  }

  const preliminaryPort = opts.port ?? meta.defaultPort;
  const { targetDir, instanceName } = resolveTargetPaths(service, preliminaryPort, opts);

  const bundle = renderComposeBundle(service, {
    version: opts.version,
    port: opts.port,
    secondaryPort: opts.secondaryPort,
    bindHost: opts.bindHost,
    memLimit: opts.memLimit,
    password: opts.password,
    username: opts.username,
    database: opts.database,
    registryPrefix: opts.registryPrefix,
    advertisedHost: opts.advertisedHost,
    instanceName,
    serviceDir: targetDir,
  });

  const composePath = path.posix.join(targetDir, 'docker-compose.yml');
  const envPath = path.posix.join(targetDir, '.env');
  const readmePath = path.posix.join(targetDir, 'README.txt');
  const extraFilePaths = Object.keys(bundle.extraFiles ?? {}).map((rel) =>
    path.posix.join(targetDir, rel),
  );
  const plannedFiles = [composePath, envPath, readmePath, ...extraFilePaths];
  const composeArgs = ['compose', '-f', composePath, '--env-file', envPath, 'up', '-d'];
  const plannedCommands = [`docker ${composeArgs.join(' ')}`];
  const maskedEnvPreview = maskEnvContent(bundle.envContent, envPath);

  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const isPortAvail = opts.isPortAvailableFn ?? isPortAvailable;
  const dryRun = Boolean(opts.dryRun);

  // Pre-flight 1: Target port(s) check BEFORE creating directories or writing any files.
  const portsToCheck = [
    bundle.port,
    ...(bundle.secondaryPort !== undefined ? [bundle.secondaryPort] : []),
  ];
  const occupiedPorts: number[] = [];
  for (const p of portsToCheck) {
    if (!(await isPortAvail(p, bundle.bindHost))) {
      occupiedPorts.push(p);
    }
  }

  if (occupiedPorts.length > 0 && !dryRun) {
    throw new Error(
      `Port conflict: target port(s) ${occupiedPorts.join(', ')} on ${bundle.bindHost} already in use (端口 ${occupiedPorts.join(', ')} 已被占用，已中止部署且未写入任何文件).`,
    );
  }

  // Pre-flight 2: Guard against overwriting existing docker-compose.yml or .env credentials.
  const [composeExists, envExists] = await Promise.all([
    pathExists(composePath),
    pathExists(envPath),
  ]);
  const existingFiles = [
    ...(composeExists ? [composePath] : []),
    ...(envExists ? [envPath] : []),
  ];
  const parentRoot = path.posix.dirname(targetDir);
  const manageUpCmd =
    parentRoot === DEFAULT_SERVICES_ROOT
      ? `ant-eyes install manage ${bundle.instanceName} --action up`
      : `ant-eyes install manage ${bundle.instanceName} --action up --dir ${parentRoot}`;

  if (existingFiles.length > 0 && !dryRun) {
    return {
      title: `部署 ${meta.title} (${bundle.instanceName})`,
      summary: `目标目录 ${targetDir} 已存在部署配置，已中止以防止覆盖 .env 凭据`,
      data: {
        service,
        instanceName: bundle.instanceName,
        dir: targetDir,
        existingFiles,
        aborted: true,
      },
      findings: [
        {
          severity: 'crit',
          title: '目标目录已存在部署配置（已中止防止覆盖 .env）',
          detail: `检测到已有文件 (${existingFiles.join(', ')})。为防止覆盖既有 .env 凭据导致 ./data 无法匹配，请改用 "${manageUpCmd}" 启动已有实例，或指定新的 --port / --dir。`,
          nextCommand: manageUpCmd,
        },
      ],
      nextSteps: [{ label: '启动已有实例', command: manageUpCmd }],
    };
  }

  // Pre-flight 2: Disk space check.
  const diskInfo = await checkDiskFreeBytes(targetDir, opts.statfsFn);
  const diskLow = diskInfo !== null && diskInfo.freeBytes < WARN_LOW_FREE_BYTES;
  const diskCritical = diskInfo !== null && diskInfo.freeBytes < MIN_REQUIRED_FREE_BYTES;

  if (diskCritical && !dryRun) {
    const freeMB = Math.floor(diskInfo!.freeBytes / (1024 * 1024));
    return {
      title: `部署 ${meta.title} (${bundle.instanceName})`,
      summary: `磁盘剩余空间不足 (${freeMB}MB < 100MB)，已中止部署`,
      data: {
        service,
        instanceName: bundle.instanceName,
        dir: targetDir,
        diskFreeBytes: diskInfo!.freeBytes,
      },
      findings: [
        {
          severity: 'crit',
          title: '目标磁盘可用空间不足',
          detail: `${diskInfo!.checkedPath} 仅剩 ${freeMB}MB，低于最低部署要求 100MB（未写入任何文件）。`,
          nextCommand: 'ant-eyes sys status',
        },
      ],
      nextSteps: [{ label: '查看系统磁盘占用', command: 'ant-eyes sys status' }],
    };
  }

  // Pre-flight 3: Docker & Compose v2 availability check.
  const dockerCheck = await checkDockerComposeReady(existsFn, runner);
  if (!dockerCheck.ready && !dryRun) {
    return {
      title: `部署 ${meta.title} (${bundle.instanceName})`,
      summary: '未检测到可用的 Docker / docker compose v2，已中止部署',
      data: {
        service,
        instanceName: bundle.instanceName,
        dir: targetDir,
        missingDocker: true,
      },
      findings: [
        {
          severity: 'crit',
          title: '缺少 Docker / docker compose v2',
          detail: dockerCheck.detail,
          nextCommand: 'ant-eyes install docker',
        },
      ],
      nextSteps: [{ label: '安装 Docker 与 Compose 插件', command: 'ant-eyes install docker' }],
    };
  }

  const preflightWarnings: Finding[] = [];
  if (occupiedPorts.length > 0) {
    preflightWarnings.push({
      severity: 'warn',
      title: '目标端口已被占用',
      detail: `端口 ${occupiedPorts.join(', ')} (${bundle.bindHost}) 当前已被监听，正式部署前请释放端口或改用 --port。`,
      nextCommand: 'ant-eyes net ports',
    });
  }
  if (existingFiles.length > 0) {
    preflightWarnings.push({
      severity: 'warn',
      title: '目标目录已存在部署文件',
      detail: `检测到已有文件 (${existingFiles.join(', ')})；正式部署将会中止以防止覆盖 .env 凭据，请使用 "${manageUpCmd}" 启动已有实例或更换 --port / --dir。`,
      nextCommand: manageUpCmd,
    });
  }
  if (diskLow && diskInfo) {
    const freeMB = Math.floor(diskInfo.freeBytes / (1024 * 1024));
    preflightWarnings.push({
      severity: diskCritical ? 'crit' : 'warn',
      title: '目标磁盘空间偏低',
      detail: `${diskInfo.checkedPath} 当前可用 ${freeMB}MB，建议保留至少 512MB 空闲空间。`,
    });
  }
  if (!dockerCheck.ready) {
    preflightWarnings.push({
      severity: 'warn',
      title: 'Docker / docker compose v2 尚未就绪',
      detail: dockerCheck.detail,
      nextCommand: 'ant-eyes install docker',
    });
  }

  const portsDisplay =
    bundle.secondaryPort !== undefined
      ? `${bundle.bindHost}:${bundle.port}, ${bundle.bindHost}:${bundle.secondaryPort}`
      : `${bundle.bindHost}:${bundle.port}`;

  if (dryRun) {
    const findings: Finding[] = [
      ...preflightWarnings,
      {
        severity: 'ok',
        title: 'Docker Compose 配置预览 (docker-compose.yml)',
        detail: bundle.composeYaml.trimEnd(),
      },
      {
        severity: 'ok',
        title: '.env 与目标文件规划 (权限 0600)',
        detail: [
          `目标目录: ${targetDir}`,
          `规划文件: ${plannedFiles.join(', ')}`,
          maskedEnvPreview.trimEnd(),
        ].join('\n'),
      },
      {
        severity: 'ok',
        title: '拟执行 Compose 启动命令',
        detail: plannedCommands.join(' && '),
      },
    ];

    const liveCmdParts = [
      `ant-eyes install ${service}`,
      `--version ${bundle.version}`,
      `--port ${bundle.port}`,
      `--dir ${targetDir}`,
      `--bind-host ${bundle.bindHost}`,
      `--mem-limit ${bundle.memLimit}`,
      ...(bundle.advertisedHost ? [`--advertised-host ${bundle.advertisedHost}`] : []),
      ...(bundle.normalizedRegistryPrefix
        ? [`--registry-prefix ${bundle.normalizedRegistryPrefix}`]
        : []),
    ];

    return {
      title: `部署 ${meta.title} (${bundle.instanceName})`,
      summary: `[DRY-RUN] 预览部署 ${bundle.imageRef} 至 ${targetDir} (端口 ${portsDisplay})`,
      data: {
        service,
        instanceName: bundle.instanceName,
        version: bundle.version,
        imageRef: bundle.imageRef,
        port: bundle.port,
        ...(bundle.secondaryPort !== undefined ? { secondaryPort: bundle.secondaryPort } : {}),
        bindHost: bundle.bindHost,
        memLimit: bundle.memLimit,
        registryPrefix: bundle.normalizedRegistryPrefix,
        dir: targetDir,
        dryRun: true,
        portsChecked: {
          ports: portsToCheck,
          available: occupiedPorts.length === 0,
          occupiedPorts,
        },
        plannedFiles,
        plannedCommands,
        composeYaml: bundle.composeYaml,
        envPreview: maskedEnvPreview,
        readmePreview: bundle.readmeContent,
        passwordLocation: envPath,
      },
      findings,
      nextSteps: [{ label: '确认正式部署', command: liveCmdParts.join(' ') }],
    };
  }

  const confirmMessage = [
    `确认部署 ${meta.title} (${bundle.imageRef})?`,
    `目标目录: ${targetDir}`,
    `绑定端口: ${portsDisplay} | 内存上限: ${bundle.memLimit}`,
    `生成文件: ${plannedFiles.join(', ')} (.env 强制 0600 权限)`,
    `--- docker-compose.yml 摘要 ---`,
    bundle.composeYaml.trimEnd(),
    `拟执行命令: ${plannedCommands.join(' && ')}`,
  ].join('\n');

  const approved = await checkWriteConsent(opts, confirmMessage);
  if (!approved) {
    return {
      title: `部署 ${meta.title} (${bundle.instanceName})`,
      summary: '操作已取消 (未获确认)',
      data: {
        service,
        instanceName: bundle.instanceName,
        dir: targetDir,
        cancelled: true,
        plannedFiles,
        plannedCommands,
      },
      findings: [
        {
          severity: 'warn',
          title: '已取消中间件部署',
          detail: `未获确认，未创建 ${targetDir} 或写入任何文件。`,
        },
      ],
      nextSteps: [],
    };
  }

  // Write directory layout & files with strict 0600 permissions on .env.
  await fs.mkdir(targetDir, { recursive: true });
  await fs.mkdir(path.posix.join(targetDir, 'data'), { recursive: true });
  await fs.mkdir(path.posix.join(targetDir, 'conf'), { recursive: true });

  await fs.writeFile(composePath, bundle.composeYaml, 'utf8');
  await fs.writeFile(envPath, bundle.envContent, { encoding: 'utf8', mode: 0o600 });
  await fs.chmod(envPath, 0o600);
  await fs.writeFile(readmePath, bundle.readmeContent, 'utf8');

  for (const [relPath, content] of Object.entries(bundle.extraFiles ?? {})) {
    const absExtra = path.posix.join(targetDir, relPath);
    await fs.mkdir(path.posix.dirname(absExtra), { recursive: true });
    await fs.writeFile(absExtra, content, 'utf8');
  }

  const upRes: ExecResult = await runner('docker', composeArgs, {
    cwd: targetDir,
    timeoutMs: 180_000,
    env: C_ENV,
  });

  if (upRes.code !== 0) {
    const resolvedSecret = bundle.resolvedPassword;
    const quotedInner = quoteEnvValue(resolvedSecret).slice(1, -1);
    const secretVariants = [resolvedSecret, quotedInner];
    const safeStderr = redactSecret(upRes.stderr, secretVariants);
    const safeStdout = redactSecret(upRes.stdout, secretVariants);
    const errMsg = safeStderr.trim() || safeStdout.trim() || `exit=${upRes.code}`;
    return {
      title: `部署 ${meta.title} (${bundle.instanceName})`,
      summary: `Compose 启动失败 (exit=${upRes.code})`,
      data: {
        service,
        instanceName: bundle.instanceName,
        version: bundle.version,
        imageRef: bundle.imageRef,
        port: bundle.port,
        ...(bundle.secondaryPort !== undefined ? { secondaryPort: bundle.secondaryPort } : {}),
        bindHost: bundle.bindHost,
        memLimit: bundle.memLimit,
        dir: targetDir,
        passwordLocation: envPath,
        executedCommands: plannedCommands,
        exitCode: upRes.code,
        stderr: safeStderr,
      },
      findings: [
        {
          severity: 'crit',
          title: 'docker compose up -d 执行失败',
          detail: errMsg,
          nextCommand: `ant-eyes install manage ${bundle.instanceName} --action logs`,
        },
      ],
      nextSteps: [
        { label: '查看容器日志排错', command: `ant-eyes install manage ${bundle.instanceName} --action logs` },
      ],
    };
  }

  // Poll healthcheck up to maxWaitMs (default 60s).
  const maxWaitMs = opts.maxWaitMs ?? 60_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 2_000;
  const sleep = opts.sleepFn ?? defaultSleep;
  const startedAt = Date.now();

  let healthStatus: 'healthy' | 'starting' | 'unhealthy' = 'starting';
  let lastPsDetail = '等待容器健康检查就绪';

  while (true) {
    const entries = await queryComposePs(composePath, envPath, true, targetDir, runner);
    const classified = classifyPsHealth(entries);
    lastPsDetail = classified.detail;

    if (classified.health === 'healthy') {
      healthStatus = 'healthy';
      break;
    }
    if (classified.health === 'unhealthy' || classified.status === 'stopped') {
      healthStatus = 'unhealthy';
      break;
    }
    if (Date.now() - startedAt >= maxWaitMs) {
      healthStatus = 'starting';
      break;
    }
    await sleep(pollIntervalMs);
  }

  const findings: Finding[] = [...preflightWarnings];
  if (healthStatus === 'healthy') {
    findings.push({
      severity: 'ok',
      title: `${meta.title} 部署并健康就绪`,
      detail: `镜像 ${bundle.imageRef} 已在 ${portsDisplay} 运行 (${lastPsDetail})；凭据已写入 ${envPath} (权限 0600)。`,
    });
  } else if (healthStatus === 'unhealthy') {
    findings.push({
      severity: 'crit',
      title: '容器启动后健康检查异常',
      detail: `${bundle.instanceName} 状态异常: ${lastPsDetail}；请查看日志确认原因。`,
      nextCommand: `ant-eyes install manage ${bundle.instanceName} --action logs`,
    });
  } else {
    findings.push({
      severity: 'warn',
      title: '健康检查仍在初始化或超时',
      detail: `${bundle.instanceName} 已启动 (${lastPsDetail})，60s 内尚未报告 healthy，请查看日志确认进度。`,
      nextCommand: `ant-eyes install manage ${bundle.instanceName} --action logs`,
    });
  }

  findings.push({
    severity: 'ok',
    title: '配置文件与零锁定指引',
    detail: `Compose: ${composePath} | 凭据(.env 0600): ${envPath} | 运维说明: ${readmePath}`,
  });

  return {
    title: `部署 ${meta.title} (${bundle.instanceName})`,
    summary:
      healthStatus === 'healthy'
        ? `${bundle.imageRef} 已成功部署并健康运行 (${portsDisplay})`
        : `${bundle.imageRef} 已执行启动，当前状态: ${healthStatus} (${lastPsDetail})`,
    data: {
      service,
      instanceName: bundle.instanceName,
      version: bundle.version,
      imageRef: bundle.imageRef,
      port: bundle.port,
      ...(bundle.secondaryPort !== undefined ? { secondaryPort: bundle.secondaryPort } : {}),
      bindHost: bundle.bindHost,
      memLimit: bundle.memLimit,
      registryPrefix: bundle.normalizedRegistryPrefix,
      dir: targetDir,
      passwordLocation: envPath,
      readmeFile: readmePath,
      composeFile: composePath,
      healthStatus,
      executedCommands: plannedCommands,
      envPreview: maskedEnvPreview,
    },
    findings,
    nextSteps: [
      { label: '查看已部署中间件实例清单', command: 'ant-eyes install ls' },
      { label: '查看实例实时日志', command: `ant-eyes install manage ${bundle.instanceName} --action logs` },
    ],
  };
}

/**
 * Scan `servicesRoot` (default `/opt/ant-eyes/services`) for deployed Compose instances and query `docker compose ps`.
 */
export async function runInstallLs(
  opts: InstallLsOptions = {},
): Promise<ModuleResult<{ servicesRoot: string; instances: ComposeInstanceSummary[] }>> {
  const servicesRoot = (opts.servicesRoot ?? DEFAULT_SERVICES_ROOT).trim();
  if (!validateSafePath(servicesRoot)) {
    throw new Error(`Invalid servicesRoot path: "${servicesRoot}"`);
  }

  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const hasDocker = await existsFn('docker');

  let dirEntries: Array<{ name: string; isDirectory: () => boolean }> = [];
  try {
    dirEntries = await fs.readdir(servicesRoot, { withFileTypes: true });
  } catch {
    return {
      title: '已部署中间件实例清单 (install ls)',
      summary: `部署目录 ${servicesRoot} 尚不存在或为空 (0 个实例)`,
      data: { servicesRoot, instances: [] },
      findings: [
        {
          severity: 'ok',
          title: '尚未部署 Compose 中间件',
          detail: `可通过 ant-eyes install <中间件> 部署服务至 ${servicesRoot}。`,
          nextCommand: 'ant-eyes install redis --version 7.2-alpine --dry-run',
        },
      ],
      nextSteps: [
        { label: '演练部署 Redis 7.2', command: 'ant-eyes install redis --version 7.2-alpine --dry-run' },
      ],
    };
  }

  const instances: ComposeInstanceSummary[] = [];
  const subdirs = dirEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  for (const name of subdirs) {
    const dir = path.posix.join(servicesRoot.replace(/\/+$/, ''), name);
    const composeFile = path.posix.join(dir, 'docker-compose.yml');
    const composeRaw = await readFileOptional(composeFile);
    if (composeRaw === null) {
      continue;
    }

    const envFile = path.posix.join(dir, '.env');
    const envRaw = await readFileOptional(envFile);
    const hasEnvFile = envRaw !== null;
    const envMap = envRaw ? parseDotEnv(envRaw) : {};
    const parsedMeta = parseComposeMetadata(composeRaw, envMap);

    let status: ComposeInstanceSummary['status'] = 'unknown';
    let health: ComposeInstanceSummary['health'] = 'unknown';
    let detail = hasDocker ? '未查询到容器状态' : '未检测到 docker 命令';

    if (hasDocker) {
      const psEntries = await queryComposePs(composeFile, envFile, hasEnvFile, dir, runner);
      const classified = classifyPsHealth(psEntries);
      status = classified.status;
      health = classified.health;
      detail = classified.detail;
    }

    instances.push({
      instance: name,
      dir,
      composeFile,
      hasEnvFile,
      image: parsedMeta.image,
      ports: parsedMeta.ports,
      memLimit: parsedMeta.memLimit,
      status,
      health,
      detail,
    });
  }

  if (instances.length === 0) {
    return {
      title: '已部署中间件实例清单 (install ls)',
      summary: `目录 ${servicesRoot} 下暂无 Compose 实例 (0 个)`,
      data: { servicesRoot, instances },
      findings: [
        {
          severity: 'ok',
          title: '当前无 Compose 中间件实例',
          detail: `已扫描 ${servicesRoot}，未发现包含 docker-compose.yml 的子目录。`,
          nextCommand: 'ant-eyes install redis --version 7.2-alpine --dry-run',
        },
      ],
      nextSteps: [
        { label: '演练部署 Redis 7.2', command: 'ant-eyes install redis --version 7.2-alpine --dry-run' },
      ],
    };
  }

  const runningCount = instances.filter((i) => i.status === 'running').length;
  const degradedCount = instances.filter((i) => i.status === 'degraded' || i.health === 'unhealthy').length;

  const findings: Finding[] = instances.map((inst) => ({
    severity:
      inst.health === 'unhealthy' || inst.status === 'degraded'
        ? 'crit'
        : inst.status === 'running'
          ? 'ok'
          : 'warn',
    title: `${inst.instance} (${inst.image})`,
    detail: `状态: ${inst.status}/${inst.health} | 端口: ${inst.ports.join(', ') || '-'} | 目录: ${inst.dir}`,
    nextCommand: `ant-eyes install manage ${inst.instance} --action logs`,
  }));

  return {
    title: '已部署中间件实例清单 (install ls)',
    summary: `共发现 ${instances.length} 个实例 (${runningCount} 运行中, ${degradedCount} 异常)`,
    data: { servicesRoot, instances },
    findings,
    nextSteps: [
      {
        label: `查看 ${instances[0].instance} 日志`,
        command: `ant-eyes install manage ${instances[0].instance} --action logs`,
      },
    ],
  };
}

/**
 * Manage a deployed Compose middleware instance (`up`, `down`, `restart`, `logs`).
 * Strictly validates `instance` against path traversal and requires consent for mutating actions (`up`/`down`/`restart`).
 */
export async function runInstallManage(
  instance: string | undefined,
  opts: InstallManageOptions = {},
): Promise<ModuleResult<unknown>> {
  const trimmedInstance = instance?.trim() ?? '';
  if (!trimmedInstance || !validateInstanceName(trimmedInstance)) {
    throw new Error(
      `Invalid instance name "${instance ?? ''}": must match [a-zA-Z0-9][a-zA-Z0-9._-]{0,63} without path traversal.`,
    );
  }

  const action: ComposeManageAction = opts.action ?? 'logs';
  if (!VALID_MANAGE_ACTIONS.has(action)) {
    throw new Error(`Invalid manage action "${String(action)}" (expected up | down | restart | logs)`);
  }

  const servicesRoot = (opts.servicesRoot ?? DEFAULT_SERVICES_ROOT).trim();
  if (!validateSafePath(servicesRoot)) {
    throw new Error(`Invalid servicesRoot path: "${servicesRoot}"`);
  }
  const normalizedRoot = path.posix.normalize(servicesRoot).replace(/\/+$/, '') || '/';
  const instanceDir = path.posix.join(normalizedRoot, trimmedInstance);
  if (path.posix.dirname(instanceDir) !== normalizedRoot) {
    throw new Error(`Instance path escapes servicesRoot: "${trimmedInstance}"`);
  }

  const composeFile = path.posix.join(instanceDir, 'docker-compose.yml');
  const envFile = path.posix.join(instanceDir, '.env');
  const composeExists = await pathExists(composeFile);
  const hasEnvFile = await pathExists(envFile);
  const dryRun = Boolean(opts.dryRun);

  if (!composeExists && !dryRun) {
    throw new Error(
      `Instance "${trimmedInstance}" not found (missing ${composeFile}). Run "ant-eyes install ls" to view deployed instances.`,
    );
  }

  const tail = opts.tail ?? 100;
  if (!Number.isInteger(tail) || tail < 1 || tail > 10000) {
    throw new Error(`Invalid --tail value: ${String(tail)} (expected integer 1-10000)`);
  }

  const baseArgs = ['compose', '-f', composeFile, ...(hasEnvFile ? ['--env-file', envFile] : [])];
  let actionArgs: string[];
  switch (action) {
    case 'up':
      actionArgs = [...baseArgs, 'up', '-d'];
      break;
    case 'down':
      actionArgs = [...baseArgs, 'down'];
      break;
    case 'restart':
      actionArgs = [...baseArgs, 'restart'];
      break;
    case 'logs':
      actionArgs = [...baseArgs, 'logs', '--tail', String(tail)];
      break;
  }

  const plannedCommands = [`docker ${actionArgs.join(' ')}`];
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;

  if (dryRun) {
    const findings: Finding[] = [];
    if (!composeExists) {
      findings.push({
        severity: 'warn',
        title: '实例配置文件当前不存在',
        detail: `未在磁盘找到 ${composeFile}；确认路径或先运行 ant-eyes install ls 检查实例名。`,
        nextCommand: 'ant-eyes install ls',
      });
    }
    findings.push({
      severity: 'ok',
      title: `预览实例操作 (${action})`,
      detail: `拟执行命令: ${plannedCommands.join(' && ')} (工作目录: ${instanceDir})`,
    });

    return {
      title: `实例运维管理 ${trimmedInstance} (${action})`,
      summary: `[DRY-RUN] 预览执行 ${plannedCommands[0]}`,
      data: {
        instance: trimmedInstance,
        action,
        dir: instanceDir,
        composeFile,
        dryRun: true,
        composeExists,
        plannedCommands,
      },
      findings,
      nextSteps: [{ label: '查看实例列表', command: 'ant-eyes install ls' }],
    };
  }

  const dockerCheck = await checkDockerComposeReady(existsFn, runner);
  if (!dockerCheck.ready) {
    return {
      title: `实例运维管理 ${trimmedInstance} (${action})`,
      summary: '未检测到可用的 Docker / docker compose v2',
      data: {
        instance: trimmedInstance,
        action,
        dir: instanceDir,
        missingDocker: true,
      },
      findings: [
        {
          severity: 'crit',
          title: '缺少 Docker / docker compose v2',
          detail: dockerCheck.detail,
          nextCommand: 'ant-eyes install docker',
        },
      ],
      nextSteps: [{ label: '安装 Docker 与 Compose 插件', command: 'ant-eyes install docker' }],
    };
  }

  const isMutating = action !== 'logs';
  if (isMutating) {
    const approved = await checkWriteConsent(
      opts,
      `确认对实例 ${trimmedInstance} 执行 ${action}?\n目录: ${instanceDir}\n命令: ${plannedCommands.join(' && ')}`,
    );
    if (!approved) {
      return {
        title: `实例运维管理 ${trimmedInstance} (${action})`,
        summary: '操作已取消 (未获确认)',
        data: {
          instance: trimmedInstance,
          action,
          dir: instanceDir,
          cancelled: true,
          plannedCommands,
        },
        findings: [
          {
            severity: 'warn',
            title: `已取消 ${action} 操作`,
            detail: `拟执行命令未执行: ${plannedCommands.join(' && ')}`,
          },
        ],
        nextSteps: [],
      };
    }
  }

  const res = await runner('docker', actionArgs, {
    cwd: instanceDir,
    timeoutMs: action === 'up' ? 120_000 : 60_000,
    env: C_ENV,
  });

  if (res.code !== 0) {
    const errText = sanitizeLogsText(res.stderr || res.stdout) || `exit=${res.code}`;
    return {
      title: `实例运维管理 ${trimmedInstance} (${action})`,
      summary: `实例 ${trimmedInstance} 执行 ${action} 失败 (exit=${res.code})`,
      data: {
        instance: trimmedInstance,
        action,
        dir: instanceDir,
        exitCode: res.code,
        stderr: res.stderr,
        executedCommands: plannedCommands,
      },
      findings: [
        {
          severity: 'crit',
          title: `docker compose ${action} 失败`,
          detail: errText,
        },
      ],
      nextSteps: [{ label: '查看实例列表', command: 'ant-eyes install ls' }],
    };
  }

  const cleanedOut = sanitizeLogsText(res.stdout || res.stderr);
  return {
    title: `实例运维管理 ${trimmedInstance} (${action})`,
    summary:
      action === 'logs'
        ? `已获取 ${trimmedInstance} 最近 ${tail} 行容器日志`
        : `实例 ${trimmedInstance} 已完成 ${action}`,
    data: {
      instance: trimmedInstance,
      action,
      dir: instanceDir,
      composeFile,
      exitCode: res.code,
      executedCommands: plannedCommands,
      ...(action === 'logs' ? { logs: cleanedOut } : { output: cleanedOut }),
    },
    findings: [
      {
        severity: 'ok',
        title: action === 'logs' ? `${trimmedInstance} 日志输出` : `${trimmedInstance} ${action} 成功`,
        detail: cleanedOut || `已执行: ${plannedCommands.join(' && ')}`,
      },
    ],
    nextSteps:
      action === 'down'
        ? [{ label: '重新启动实例', command: `ant-eyes install manage ${trimmedInstance} --action up` }]
        : [{ label: '查看所有实例状态', command: 'ant-eyes install ls' }],
  };
}
