import fs from 'node:fs/promises';
import os from 'node:os';
import {
  confirm,
  intro,
  isCancel,
  log,
  note,
  outro,
  select,
  spinner,
  text,
} from '@clack/prompts';
import { runCommand } from './core/exec.js';
import {
  validateCronExpr,
  validateImageTag,
  validateIpOrCidr,
  validatePortSpec,
  validateRegistryPrefix,
  validateSafePath,
} from './core/guard.js';
import { detectPlatform } from './core/platform.js';
import type { CommandGroup, GlobalOptions, ModuleResult, Severity } from './core/types.js';
import {
  COMMANDS,
  TOP_GROUPS,
  findCommandByCliString,
  formatCommandOutput,
  getCommandsByGroup,
  parseCliCommandString,
  type RegistryCommand,
} from './registry.js';
import { parseDfOutput, parseMeminfo, parseProcStatCpu } from './modules/sys/status.js';
import { CRON_PRESETS, runSysCron, validateCronCommand } from './modules/sys/cron.js';
import { runSysTime, validateTimezone } from './modules/sys/time.js';
import { normalizeMountPoint, runSysDisk, type SysDiskData } from './modules/sys/disk.js';
import { runSysRepo, type MirrorProvider } from './modules/sys/repo.js';
import { parseProbeTarget, runNetProbe } from './modules/net/probe.js';
import { runSecFw, type TransportProto } from './modules/sec/firewall.js';
import { runSecRich, type RichRuleKind } from './modules/sec/rich.js';
import { runSecWhitelist } from './modules/sec/whitelist.js';
import { runSecAcl } from './modules/sec/acl.js';
import { runSecCert, type CertIssueMethod } from './modules/sec/cert.js';
import { runOpsTraffic } from './modules/ops/traffic.js';
import { discoverNginxLogPaths, runOpsNginxLog } from './modules/ops/nginx-log.js';
import { runOpsIo } from './modules/ops/io.js';
import { DEFAULT_SERVICES_ROOT, validateInstanceName } from './modules/install/common.js';
import { COMPOSE_SERVICES, type ComposeServiceName } from './modules/install/compose/templates.js';
import {
  runInstallCompose,
  runInstallLs,
  runInstallManage,
  type ComposeManageAction,
} from './modules/install/compose/engine.js';
import {
  runInstallDocker,
  validateDockerVersion,
  type DockerRepoMirror,
} from './modules/install/native/docker.js';
import {
  runInstallNginx,
  validateNginxVersion,
  type NginxInstallSource,
} from './modules/install/native/nginx.js';
import {
  runInstallNvm,
  runInstallPython,
  validateNodeVersion,
  validatePythonVersion,
} from './modules/install/native/runtime.js';
import { validateHttpUrl } from './modules/install/native/common.js';

/** Real-time host status snapshot displayed in the interactive top bar. */
export interface HeaderSnapshot {
  hostname: string;
  osName: string;
  kernel: string;
  primaryIp: string;
  cpuPercent: number;
  memPercent: number;
  diskPercent: number;
  isRoot: boolean;
}

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
} as const;

function safeTrim(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function shouldUseColor(noColor?: boolean): boolean {
  if (noColor) {
    return false;
  }
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') {
    return false;
  }
  return Boolean(process.stdout.isTTY);
}

function metricSeverity(percent: number): Severity {
  if (percent >= 90) {
    return 'crit';
  }
  if (percent >= 80) {
    return 'warn';
  }
  return 'ok';
}

function colorizeBadge(severity: Severity, useColor: boolean): string {
  const textLabel = `[${severity.toUpperCase()}]`;
  if (!useColor) {
    return textLabel;
  }
  switch (severity) {
    case 'ok':
      return `${ANSI.green}${textLabel}${ANSI.reset}`;
    case 'warn':
      return `${ANSI.yellow}${textLabel}${ANSI.reset}`;
    case 'crit':
      return `${ANSI.red}${textLabel}${ANSI.reset}`;
  }
}

function detectPrimaryIp(): string {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) {
      continue;
    }
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && entry.address) {
        return entry.address;
      }
    }
  }
  return 'N/A';
}

async function readSafe(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

function sampleOsCpuTotals(): { busy: number; total: number } {
  let busy = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    const cpuTotal = t.user + t.nice + t.sys + t.idle + t.irq;
    busy += t.user + t.nice + t.sys + t.irq;
    total += cpuTotal;
  }
  return { busy, total };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sampleQuickCpuPercent(): Promise<number> {
  const p1 = await readSafe('/proc/stat');
  const s1 = p1 ? parseProcStatCpu(p1) : null;
  const os1 = s1 ? null : sampleOsCpuTotals();

  await sleep(60);

  if (s1) {
    const p2 = await readSafe('/proc/stat');
    const s2 = p2 ? parseProcStatCpu(p2) : null;
    if (s2) {
      const dTotal = Math.max(0, s2.total - s1.total);
      if (dTotal <= 0) {
        return 0;
      }
      const dIdle = Math.max(0, s2.idle - s1.idle);
      const dIowait = Math.max(0, s2.iowait - s1.iowait);
      return Math.round(Math.min(100, Math.max(0, ((dTotal - dIdle - dIowait) / dTotal) * 100)));
    }
    return 0;
  }

  const os2 = sampleOsCpuTotals();
  const dTotal = Math.max(0, os2.total - os1!.total);
  if (dTotal <= 0) {
    return 0;
  }
  const dBusy = Math.max(0, os2.busy - os1!.busy);
  return Math.round(Math.min(100, Math.max(0, (dBusy / dTotal) * 100)));
}

/**
 * Collect a fast, non-blocking snapshot of hostname, OS, primary IPv4, CPU/Mem/Disk utilization, and privilege.
 */
export async function collectHeaderSnapshot(): Promise<HeaderSnapshot> {
  const [platform, cpuPercent, meminfoRaw, dfRes] = await Promise.all([
    detectPlatform(),
    sampleQuickCpuPercent(),
    readSafe('/proc/meminfo'),
    runCommand('df', ['-P', '-k', '/'], { timeoutMs: 1500, env: { LC_ALL: 'C', LANG: 'C' } }),
  ]);

  let memPercent = 0;
  if (meminfoRaw) {
    memPercent = Math.round(parseMeminfo(meminfoRaw).usedPercent);
  } else {
    const total = os.totalmem();
    const free = os.freemem();
    memPercent = total > 0 ? Math.round(((total - free) / total) * 100) : 0;
  }

  let diskPercent = 0;
  if (dfRes.code === 0 && dfRes.stdout) {
    const parsed = parseDfOutput(dfRes.stdout, 1024);
    diskPercent = parsed.reduce((max, entry) => Math.max(max, Math.round(entry.usedPercent)), 0);
  }

  const osName = platform.osName
    ? `${platform.osName}${platform.versionId ? ` ${platform.versionId}` : ''}`
    : os.type();

  return {
    hostname: os.hostname(),
    osName,
    kernel: os.release(),
    primaryIp: detectPrimaryIp(),
    cpuPercent,
    memPercent,
    diskPercent,
    isRoot: platform.isRoot,
  };
}

/**
 * Render the single-line live server status header respecting `--no-color`, `NO_COLOR`, and non-TTY fallback.
 */
export function renderLiveStatusHeader(
  snapshot: HeaderSnapshot,
  opts: GlobalOptions = {},
): string {
  const useColor = shouldUseColor(opts.noColor);
  const cpuPct = Math.round(snapshot.cpuPercent);
  const memPct = Math.round(snapshot.memPercent);
  const diskPct = Math.round(snapshot.diskPercent);

  const cpuBadge = colorizeBadge(metricSeverity(cpuPct), useColor);
  const memBadge = colorizeBadge(metricSeverity(memPct), useColor);
  const diskBadge = colorizeBadge(metricSeverity(diskPct), useColor);

  const privText = snapshot.isRoot ? 'root' : '普通用户';
  const privBadge = useColor
    ? snapshot.isRoot
      ? `${ANSI.yellow}${ANSI.bold}${privText}${ANSI.reset}`
      : `${ANSI.cyan}${privText}${ANSI.reset}`
    : privText;

  return [
    `主机: ${snapshot.hostname}`,
    `OS: ${snapshot.osName} (${snapshot.kernel})`,
    `IP: ${snapshot.primaryIp}`,
    `CPU: ${cpuPct}% ${cpuBadge}`,
    `内存: ${memPct}% ${memBadge}`,
    `磁盘: ${diskPct}% ${diskBadge}`,
    `权限: ${privBadge}`,
  ].join(' | ');
}

function toCamelCase(flagName: string): string {
  return flagName.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

export function parseEntryArgsToOpts(
  entry: RegistryCommand,
  args: string[],
): { opts: Record<string, unknown>; positional: string[] } {
  const optionLookup = new Map<string, { key: string; kind: 'required' | 'optional' | 'boolean' }>();

  for (const def of entry.options ?? []) {
    const flagPart = def.flags.split(/\s+/).filter((t) => t.startsWith('-'));
    const hasRequired = /<[^>]+>/.test(def.flags);
    const hasOptional = /\[[^\]]+\]/.test(def.flags);
    const kind: 'required' | 'optional' | 'boolean' = hasRequired
      ? 'required'
      : hasOptional
        ? 'optional'
        : 'boolean';
    const longToken = flagPart.find((t) => t.startsWith('--'));
    const key = longToken
      ? toCamelCase(longToken.replace(/^--/, '').replace(/,+$/, ''))
      : toCamelCase(flagPart[0].replace(/^-/, '').replace(/,+$/, ''));

    for (const rawFlag of flagPart) {
      const clean = rawFlag.replace(/,+$/, '');
      optionLookup.set(clean, { key, kind });
    }
  }

  const opts: Record<string, unknown> = {};
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (token === '--yes' || token === '-y') {
      opts.yes = true;
      continue;
    }
    if (token === '--json') {
      opts.json = true;
      continue;
    }
    if (token === '--auto-install') {
      opts.autoInstall = true;
      continue;
    }
    if (token === '--no-color') {
      opts.noColor = true;
      continue;
    }

    const spec = optionLookup.get(token);
    if (spec) {
      if (spec.kind === 'required') {
        const nextVal = args[i + 1];
        if (nextVal !== undefined) {
          opts[spec.key] = nextVal;
          i++;
        }
      } else if (spec.kind === 'optional') {
        const nextVal = args[i + 1];
        if (nextVal !== undefined && !nextVal.startsWith('-')) {
          opts[spec.key] = nextVal;
          i++;
        } else {
          opts[spec.key] = true;
        }
      } else {
        opts[spec.key] = true;
      }
      continue;
    }

    if (token.startsWith('--') && token.includes('=')) {
      const eqIdx = token.indexOf('=');
      const flag = token.slice(0, eqIdx);
      const inlineVal = token.slice(eqIdx + 1);
      const eqSpec = optionLookup.get(flag);
      if (eqSpec && (eqSpec.kind === 'required' || eqSpec.kind === 'optional')) {
        opts[eqSpec.key] = inlineVal;
        continue;
      }
    }

    if (!token.startsWith('-')) {
      positional.push(token);
    }
  }

  return { opts, positional };
}

function createInteractiveConfirm(globalOpts: GlobalOptions): ((msg: string) => Promise<boolean>) | undefined {
  if (globalOpts.yes || globalOpts.dryRun) {
    return undefined;
  }
  return async (msg: string): Promise<boolean> => {
    const ans = await confirm({ message: msg, initialValue: false });
    if (isCancel(ans)) {
      return false;
    }
    return Boolean(ans);
  };
}

async function runInteractiveSysCron(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const action = await select({
    message: '定时任务管理 (sys cron) — 请选择操作:',
    options: [
      { value: 'list', label: '[只读] 查看当前定时任务列表', hint: 'crontab -l' },
      { value: 'add', label: '[修改] 添加定时任务 (支持预设/自定义)', hint: '内置 5 字段表达式校验' },
      { value: 'delete', label: '[修改] 按编号删除定时任务', hint: '先列举现有任务编号' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });

  if (isCancel(action) || action === 'back') {
    return null;
  }

  if (action === 'list') {
    return runSysCron({ ...globalOpts, action: 'list' });
  }

  if (action === 'add') {
    const presetId = await select({
      message: '选择执行周期模板:',
      options: CRON_PRESETS.map((p) => ({
        value: p.id,
        label: p.expr ? `${p.label} (${p.expr})` : p.label,
        hint: p.description,
      })),
    });
    if (isCancel(presetId)) {
      return null;
    }

    const chosenPreset = CRON_PRESETS.find((p) => p.id === presetId);
    let expr = chosenPreset?.expr ?? '';
    if (!expr) {
      const customExpr = await text({
        message: '请输入 5 字段 Cron 表达式 (分 时 日 月 周):',
        placeholder: '0 2 * * *',
        validate: (val) => (validateCronExpr(safeTrim(val)) ? undefined : '请输入合法的 5 字段 Cron 表达式'),
      });
      if (isCancel(customExpr)) {
        return null;
      }
      expr = safeTrim(customExpr);
    }

    const cmdInput = await text({
      message: '请输入要定时执行的命令:',
      placeholder: '/usr/local/bin/backup.sh',
      validate: (val) =>
        validateCronCommand(safeTrim(val))
          ? undefined
          : '命令不能为空且禁止包含控制字符或 Shell 注入符号 (;|&$`<>)',
    });
    if (isCancel(cmdInput)) {
      return null;
    }

    return runSysCron({
      ...globalOpts,
      action: 'add',
      expr,
      command: safeTrim(cmdInput),
      confirm: confirmFn,
    });
  }

  // delete
  const current = await runSysCron({ ...globalOpts, action: 'list' });
  const entries = ((current.data as { entries?: { index: number; expr: string; command: string; description: string }[] })?.entries) ?? [];
  if (entries.length === 0) {
    return current;
  }

  const targetIdx = await select({
    message: '选择要删除的定时任务:',
    options: [
      ...entries.map((e) => ({
        value: String(e.index),
        label: `#${e.index} [${e.expr}] ${e.command}`,
        hint: e.description,
      })),
      { value: 'back', label: '← 取消返回' },
    ],
  });
  if (isCancel(targetIdx) || targetIdx === 'back') {
    return null;
  }

  return runSysCron({
    ...globalOpts,
    action: 'delete',
    deleteIndex: Number(targetIdx),
    confirm: confirmFn,
  });
}

async function runInteractiveSysTime(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const action = await select({
    message: '系统时间与同步 (sys time) — 请选择操作:',
    options: [
      { value: 'status', label: '[只读] 查看时区与 NTP/Chrony 同步状态' },
      { value: 'timezone', label: '[修改] 切换系统时区 (Asia/Shanghai / UTC / 自定义)' },
      { value: 'sync', label: '[修改] 立即执行 NTP 时间同步 (chronyc / ntpdate)' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });

  if (isCancel(action) || action === 'back') {
    return null;
  }

  if (action === 'status') {
    return runSysTime(globalOpts);
  }

  if (action === 'timezone') {
    const tzChoice = await select({
      message: '请选择目标系统时区:',
      options: [
        { value: 'Asia/Shanghai', label: 'Asia/Shanghai (中国标准时间 CST)' },
        { value: 'UTC', label: 'UTC (协调世界时)' },
        { value: '__custom__', label: '手动输入其他 IANA 时区' },
        { value: 'back', label: '← 取消返回' },
      ],
    });
    if (isCancel(tzChoice) || tzChoice === 'back') {
      return null;
    }

    let setTimezone: string = tzChoice;
    if (tzChoice === '__custom__') {
      const customTz = await text({
        message: '请输入 IANA 时区名称:',
        placeholder: 'America/New_York',
        validate: (val) => (validateTimezone(safeTrim(val)) ? undefined : '请输入合法的 IANA 时区名称'),
      });
      if (isCancel(customTz)) {
        return null;
      }
      setTimezone = safeTrim(customTz);
    }

    return runSysTime({ ...globalOpts, setTimezone, confirm: confirmFn });
  }

  return runSysTime({ ...globalOpts, syncNow: true, confirm: confirmFn });
}

async function runInteractiveSysDisk(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const action = await select({
    message: '磁盘与挂载管理 (sys disk) — 请选择操作:',
    options: [
      { value: 'list', label: '[只读] 查看块设备与磁盘挂载清单' },
      { value: 'mount', label: '[修改] 向导式格式化并 UUID 挂载空闲数据盘' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });

  if (isCancel(action) || action === 'back') {
    return null;
  }

  if (action === 'list') {
    return runSysDisk({ ...globalOpts, action: 'list' });
  }

  const inventory = await runSysDisk({ ...globalOpts, action: 'list' });
  const data = inventory.data as SysDiskData;
  if (!data.safeMountable || data.safeMountable.length === 0) {
    note('未检测到可安全格式化挂载的空闲块设备（已自动隔离系统盘与已挂载分区）。', 'sys disk');
    return inventory;
  }

  const devChoice = await select({
    message: '请选择要格式化挂载的空闲块设备 (已自动排除系统盘):',
    options: [
      ...data.safeMountable.map((d) => ({
        value: d.path ?? `/dev/${d.name}`,
        label: `${d.path ?? `/dev/${d.name}`} (${d.size || '未知大小'})`,
        hint: d.model || '未格式化空闲块设备',
      })),
      { value: 'back', label: '← 取消返回' },
    ],
  });
  if (isCancel(devChoice) || devChoice === 'back') {
    return null;
  }

  const mountInput = await text({
    message: '请输入目标挂载目录 (禁止系统目录如 /、/boot、/etc):',
    initialValue: '/data',
    validate: (val) => {
      try {
        normalizeMountPoint(safeTrim(val));
        return undefined;
      } catch {
        return '请输入安全的绝对路径 (如 /data)';
      }
    },
  });
  if (isCancel(mountInput)) {
    return null;
  }

  const fsType = await select({
    message: '请选择文件系统类型:',
    options: [
      { value: 'ext4', label: 'ext4 (通用稳定推荐)' },
      { value: 'xfs', label: 'xfs (大文件/CentOS 默认)' },
      { value: 'btrfs', label: 'btrfs' },
    ],
  });
  if (isCancel(fsType)) {
    return null;
  }

  return runSysDisk({
    ...globalOpts,
    action: 'mount',
    device: devChoice,
    mountPoint: safeTrim(mountInput),
    fsType,
    confirm: confirmFn,
  });
}

async function runInteractiveSysRepo(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const action = await select({
    message: '软件源与离线仓库 (sys repo) — 请选择操作:',
    options: [
      { value: 'check', label: '[只读] 体检当前软件源连通性与元数据' },
      { value: 'switch', label: '[修改] 备份并切换国内镜像源 (阿里云 / 清华)' },
      { value: 'load-offline', label: '[修改] 挂载本地离线软件仓库源' },
      { value: 'restore', label: '[修改] 从 .ant-eyes.bak.* 备份回滚软件源' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });

  if (isCancel(action) || action === 'back') {
    return null;
  }

  if (action === 'check') {
    return runSysRepo({ ...globalOpts, action: 'check' });
  }

  if (action === 'switch') {
    const mirror = await select({
      message: '请选择国内镜像源:',
      options: [
        { value: 'aliyun', label: '阿里云镜像 (mirrors.aliyun.com)' },
        { value: 'tuna', label: '清华大学镜像 (mirrors.tuna.tsinghua.edu.cn)' },
        { value: 'back', label: '← 取消返回' },
      ],
    });
    if (isCancel(mirror) || mirror === 'back') {
      return null;
    }
    return runSysRepo({
      ...globalOpts,
      action: 'switch',
      mirror: mirror as MirrorProvider,
      confirm: confirmFn,
    });
  }

  if (action === 'load-offline') {
    const offlineDir = await text({
      message: '请输入本地离线仓库目录路径:',
      initialValue: '/opt/ant-eyes/offline-repo',
      validate: (val) => (safeTrim(val).startsWith('/') ? undefined : '请输入绝对路径'),
    });
    if (isCancel(offlineDir)) {
      return null;
    }
    return runSysRepo({
      ...globalOpts,
      action: 'load-offline',
      offlineDir: safeTrim(offlineDir),
      confirm: confirmFn,
    });
  }

  return runSysRepo({ ...globalOpts, action: 'restore', confirm: confirmFn });
}

async function runInteractiveNetProbe(
  globalOpts: GlobalOptions,
): Promise<ModuleResult<unknown> | null> {
  const targetInput = await text({
    message: '请输入探测目标 (域名 / IP / host:port / http(s)://...):',
    placeholder: '127.0.0.1:80 或 https://example.com',
    validate: (val) => {
      try {
        parseProbeTarget(safeTrim(val));
        return undefined;
      } catch (err) {
        return err instanceof Error ? err.message : '探测目标格式无效';
      }
    },
  });
  if (isCancel(targetInput)) {
    return null;
  }

  const dnsInput = await text({
    message: '可选：输入对比 DNS 服务器 IP (直接回车跳过):',
    placeholder: '223.5.5.5',
    defaultValue: '',
    validate: (val) => {
      const trimmed = safeTrim(val);
      if (!trimmed) {
        return undefined;
      }
      return validateIpOrCidr(trimmed) && !trimmed.includes('/')
        ? undefined
        : '请输入合法的 DNS 服务器单播 IP';
    },
  });
  if (isCancel(dnsInput)) {
    return null;
  }

  const target = safeTrim(targetInput);
  const dns = safeTrim(dnsInput) || undefined;
  const s = spinner();
  s.start(`正在执行多协议探测 (${target})...`);
  try {
    const result = await runNetProbe(target, { ...globalOpts, dns });
    s.stop(`多协议探测 (${target}) 完成`);
    return result;
  } catch (err) {
    s.stop(`多协议探测 (${target}) 失败`, 1);
    throw err;
  }
}

async function runInteractiveSecFw(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const action = await select({
    message: '防火墙状态与端口管理 (sec fw) — 请选择操作:',
    options: [
      { value: 'status', label: '[只读] 查看防火墙状态、开放端口与 SELinux/AppArmor' },
      { value: 'open', label: '[修改] 放行端口或端口段' },
      { value: 'close', label: '[修改] 关闭已放行端口 (含 SSH 防锁死检查)' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });
  if (isCancel(action) || action === 'back') {
    return null;
  }
  if (action === 'status') {
    return runSecFw({ ...globalOpts, action: 'status' });
  }

  const portInput = await text({
    message: '请输入端口或端口段 (如 80 或 8000-8010):',
    placeholder: '443',
    validate: (val) => (validatePortSpec(safeTrim(val)) ? undefined : '请输入合法端口 (1-65535) 或端口段'),
  });
  if (isCancel(portInput)) {
    return null;
  }

  const proto = await select({
    message: '请选择传输协议:',
    options: [
      { value: 'tcp', label: 'TCP' },
      { value: 'udp', label: 'UDP' },
    ],
  });
  if (isCancel(proto)) {
    return null;
  }

  const scope = await select({
    message: '请选择生效范围:',
    options: [
      { value: 'permanent', label: '永久生效 + 立即重载 (推荐)' },
      { value: 'temporary', label: '仅临时生效 (重启防火墙失效)' },
    ],
  });
  if (isCancel(scope)) {
    return null;
  }

  return runSecFw({
    ...globalOpts,
    action: action as 'open' | 'close',
    port: safeTrim(portInput),
    proto: proto as TransportProto,
    temporary: scope === 'temporary',
    confirm: confirmFn,
  });
}

async function runInteractiveSecRich(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const action = await select({
    message: '防火墙富规则管理 (sec rich) — 请选择操作:',
    options: [
      { value: 'list', label: '[只读] 查看当前富规则 / 编号规则' },
      { value: 'add', label: '[修改] 添加富规则 (源IP限制/端口转发/限速/自定义)' },
      { value: 'delete', label: '[修改] 按编号删除规则' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });
  if (isCancel(action) || action === 'back') {
    return null;
  }
  if (action === 'list') {
    return runSecRich({ ...globalOpts, action: 'list' });
  }

  if (action === 'delete') {
    const idxInput = await text({
      message: '请输入要删除的规则编号 (>= 1):',
      placeholder: '1',
      validate: (val) => (/^[1-9]\d*$/.test(safeTrim(val)) ? undefined : '请输入 >= 1 的整数编号'),
    });
    if (isCancel(idxInput)) {
      return null;
    }
    return runSecRich({
      ...globalOpts,
      action: 'delete',
      index: Number(safeTrim(idxInput)),
      confirm: confirmFn,
    });
  }

  const kind = await select({
    message: '请选择富规则类型:',
    options: [
      { value: 'allow-src', label: '1. 指定源 IP/CIDR 允许访问端口' },
      { value: 'deny-src', label: '2. 指定源 IP/CIDR 拒绝访问' },
      { value: 'forward-port', label: '3. 端口转发 (firewalld 完整支持)' },
      { value: 'rate-limit', label: '4. 连接速率限制 (如 10/m)' },
      { value: 'custom', label: '5. 手动输入自定义富规则字符串' },
    ],
  });
  if (isCancel(kind)) {
    return null;
  }

  const ruleKind = kind as RichRuleKind;
  if (ruleKind === 'custom') {
    const rawRule = await text({
      message: '请输入完整 firewalld 富规则字符串:',
      placeholder: 'rule family="ipv4" service name="https" accept',
      validate: (val) => (safeTrim(val) ? undefined : '富规则字符串不能为空'),
    });
    if (isCancel(rawRule)) {
      return null;
    }
    return runSecRich({
      ...globalOpts,
      action: 'add',
      kind: 'custom',
      rule: safeTrim(rawRule),
      confirm: confirmFn,
    });
  }

  let cidr: string | undefined;
  if (ruleKind === 'allow-src' || ruleKind === 'deny-src') {
    const cidrIn = await text({
      message: '请输入来源 IP 或 CIDR:',
      placeholder: '10.0.0.0/24',
      validate: (val) => (validateIpOrCidr(safeTrim(val)) ? undefined : '请输入合法 IPv4/IPv6 或 CIDR'),
    });
    if (isCancel(cidrIn)) {
      return null;
    }
    cidr = safeTrim(cidrIn);
  }

  const allowEmptyPort = ruleKind === 'allow-src' || ruleKind === 'deny-src';
  const portIn = await text({
    message: '请输入目标端口 (allow/deny 可留空表示全部端口):',
    ...(allowEmptyPort ? { defaultValue: '', placeholder: '留空表示全部端口' } : { initialValue: '22' }),
    validate: (val) => {
      const t = safeTrim(val);
      if (!t && allowEmptyPort) {
        return undefined;
      }
      return validatePortSpec(t) ? undefined : '请输入合法端口或端口段';
    },
  });
  if (isCancel(portIn)) {
    return null;
  }
  const port = safeTrim(portIn) || undefined;

  let toPort: string | undefined;
  let toAddr: string | undefined;
  let limit: string | undefined;

  if (ruleKind === 'forward-port') {
    const tpIn = await text({
      message: '请输入转发目标端口:',
      placeholder: '80',
      validate: (val) => (validatePortSpec(safeTrim(val)) ? undefined : '请输入合法目标端口'),
    });
    if (isCancel(tpIn)) {
      return null;
    }
    toPort = safeTrim(tpIn);
    const taIn = await text({
      message: '可选：转发目标 IP (本机转发直接回车跳过):',
      defaultValue: '',
      validate: (val) => {
        const t = safeTrim(val);
        if (!t) return undefined;
        return validateIpOrCidr(t) && !t.includes('/') ? undefined : '请输入合法单播 IP';
      },
    });
    if (isCancel(taIn)) {
      return null;
    }
    toAddr = safeTrim(taIn) || undefined;
  } else if (ruleKind === 'rate-limit') {
    const limIn = await text({
      message: '请输入连接速率上限 (格式 <数值>/<s|m|h|d>，如 10/m):',
      initialValue: '10/m',
      validate: (val) => (/^[1-9]\d*\/[smhd]$/.test(safeTrim(val)) ? undefined : '格式如 10/m'),
    });
    if (isCancel(limIn)) {
      return null;
    }
    limit = safeTrim(limIn);
  }

  return runSecRich({
    ...globalOpts,
    action: 'add',
    kind: ruleKind,
    cidr,
    port,
    proto: 'tcp',
    toPort,
    toAddr,
    limit,
    confirm: confirmFn,
  });
}

async function runInteractiveSecWhitelist(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const action = await select({
    message: '端口白名单与 IP 封禁 (sec whitelist) — 请选择操作:',
    options: [
      { value: 'list', label: '[只读] 查看当前白名单与封禁规则' },
      { value: 'whitelist', label: '[修改] 配置端口来源 IP/CIDR 白名单 (含 SSH 防锁死)' },
      { value: 'ban', label: '[修改] 快捷封禁恶意 IP / CIDR' },
      { value: 'unban', label: '[修改] 解封已封禁 IP / CIDR' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });
  if (isCancel(action) || action === 'back') {
    return null;
  }
  if (action === 'list') {
    return runSecWhitelist({ ...globalOpts, action: 'list' });
  }
  if (action === 'ban' || action === 'unban') {
    const ipIn = await text({
      message: `请输入要${action === 'ban' ? '封禁' : '解封'}的 IP 或 CIDR:`,
      placeholder: '1.2.3.4',
      validate: (val) => (validateIpOrCidr(safeTrim(val)) ? undefined : '请输入合法 IPv4/IPv6 或 CIDR'),
    });
    if (isCancel(ipIn)) {
      return null;
    }
    return runSecWhitelist({
      ...globalOpts,
      action,
      ip: safeTrim(ipIn),
      confirm: confirmFn,
    });
  }

  const portIn = await text({
    message: '请输入要配置白名单的目标端口 (如 22 / 5432 / 6379):',
    initialValue: '22',
    validate: (val) => {
      const t = safeTrim(val);
      return /^\d+$/.test(t) && Number(t) >= 1 && Number(t) <= 65535
        ? undefined
        : '请输入 1-65535 的端口号';
    },
  });
  if (isCancel(portIn)) {
    return null;
  }

  const cidrsIn = await text({
    message: '请输入允许访问的来源 IP/CIDR (多个用逗号分隔):',
    placeholder: '10.0.0.0/24,192.168.1.10',
    validate: (val) => {
      const items = safeTrim(val)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return items.length > 0 && items.every((c) => validateIpOrCidr(c)) ? undefined : '请输入合法 IP/CIDR 列表';
    },
  });
  if (isCancel(cidrsIn)) {
    return null;
  }

  return runSecWhitelist({
    ...globalOpts,
    action: 'whitelist',
    port: Number(safeTrim(portIn)),
    proto: 'tcp',
    cidrs: safeTrim(cidrsIn),
    confirm: confirmFn,
  });
}

async function runInteractiveSecAcl(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const kind = await select({
    message: '网络分组与文件 ACL (sec acl) — 请选择分类:',
    options: [
      { value: 'hosts', label: 'TCP Wrappers (/etc/hosts.allow & hosts.deny)' },
      { value: 'ipset', label: 'firewalld ipset 网络分组' },
      { value: 'posix', label: '文件 POSIX ACL (getfacl / setfacl)' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });
  if (isCancel(kind) || kind === 'back') {
    return null;
  }

  if (kind === 'hosts') {
    return runSecAcl({ ...globalOpts, kind: 'hosts', action: 'list', confirm: confirmFn });
  }
  if (kind === 'ipset') {
    return runSecAcl({ ...globalOpts, kind: 'ipset', action: 'list', confirm: confirmFn });
  }

  const pathIn = await text({
    message: '请输入要查看 POSIX ACL 的文件或目录绝对路径:',
    placeholder: '/var/log/nginx',
    validate: (val) => (validateSafePath(safeTrim(val)) ? undefined : '请输入安全的绝对路径'),
  });
  if (isCancel(pathIn)) {
    return null;
  }
  return runSecAcl({
    ...globalOpts,
    kind: 'posix',
    action: 'list',
    targetPath: safeTrim(pathIn),
    confirm: confirmFn,
  });
}

async function runInteractiveSecCert(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const action = await select({
    message: 'SSL 证书巡检与 Certbot (sec cert) — 请选择操作:',
    options: [
      { value: 'scan', label: '[只读] 扫描本地 SSL 证书到期时间' },
      { value: 'check-timer', label: '[只读] 检查 Certbot 自动续期定时任务' },
      { value: 'install', label: '[修改] 安装 Certbot' },
      { value: 'issue', label: '[修改] 签发新 SSL 证书 (nginx/standalone/webroot)' },
      { value: 'renew', label: '[修改] 立即触发证书续期' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });
  if (isCancel(action) || action === 'back') {
    return null;
  }

  if (action === 'scan' || action === 'check-timer') {
    return runSecCert({ ...globalOpts, action });
  }
  if (action === 'install' || action === 'renew') {
    return runSecCert({ ...globalOpts, action, confirm: confirmFn });
  }

  const domainIn = await text({
    message: '请输入申请证书的域名 (多域名用逗号分隔):',
    placeholder: 'example.com,www.example.com',
    validate: (val) => (safeTrim(val) ? undefined : '请输入至少一个合法域名'),
  });
  if (isCancel(domainIn)) {
    return null;
  }
  const emailIn = await text({
    message: '请输入通知邮箱:',
    placeholder: 'ops@example.com',
    validate: (val) => (safeTrim(val) ? undefined : '请输入有效的通知邮箱'),
  });
  if (isCancel(emailIn)) {
    return null;
  }
  const method = await select({
    message: '请选择验证方式:',
    options: [
      { value: 'nginx', label: 'nginx (通过 Nginx 插件验证)' },
      { value: 'standalone', label: 'standalone (临时占用 80 端口)' },
      { value: 'webroot', label: 'webroot (指定静态目录)' },
    ],
  });
  if (isCancel(method)) {
    return null;
  }

  let webroot: string | undefined;
  if (method === 'webroot') {
    const wrIn = await text({
      message: '请输入 webroot 目录绝对路径:',
      initialValue: '/var/www/html',
      validate: (val) => (validateSafePath(safeTrim(val)) ? undefined : '请输入安全的绝对路径'),
    });
    if (isCancel(wrIn)) {
      return null;
    }
    webroot = safeTrim(wrIn);
  }

  return runSecCert({
    ...globalOpts,
    action: 'issue',
    domain: safeTrim(domainIn),
    email: safeTrim(emailIn),
    method: method as CertIssueMethod,
    webroot,
    confirm: confirmFn,
  });
}

async function runInteractiveOpsNginxLog(
  globalOpts: GlobalOptions,
): Promise<ModuleResult<unknown> | null> {
  const discoverSpinner = spinner();
  discoverSpinner.start('正在自动发现本机可读的 Nginx 访问日志...');
  let discovered: string[] = [];
  try {
    discovered = await discoverNginxLogPaths();
    discoverSpinner.stop(
      discovered.length > 0
        ? `已发现 ${discovered.length} 个可读 Nginx 访问日志`
        : '未自动发现可读 Nginx 访问日志',
    );
  } catch {
    discoverSpinner.stop('Nginx 日志自动发现完成');
  }

  let selectedFile: string | undefined;
  if (discovered.length > 0) {
    const picked = await select({
      message: 'Nginx 日志风控分析 (ops nginx-log) — 请选择要分析的日志文件:',
      options: [
        ...discovered.map((p) => ({
          value: p,
          label: p,
          hint: '自动发现 (只读尾部解析)',
        })),
        { value: '__manual__', label: '手动输入其他日志文件路径' },
        { value: 'back', label: '← 返回上级菜单' },
      ],
    });
    if (isCancel(picked) || picked === 'back') {
      return null;
    }
    if (picked !== '__manual__') {
      selectedFile = picked;
    }
  }

  if (!selectedFile) {
    const manualIn = await text({
      message: '请输入 Nginx 访问日志绝对路径:',
      initialValue: '/var/log/nginx/access.log',
      validate: (val) => (validateSafePath(safeTrim(val)) ? undefined : '请输入安全的绝对路径'),
    });
    if (isCancel(manualIn)) {
      return null;
    }
    selectedFile = safeTrim(manualIn);
  }

  const analyzeSpinner = spinner();
  analyzeSpinner.start(`正在分析 ${selectedFile} 尾部日志...`);
  try {
    const result = await runOpsNginxLog({
      ...globalOpts,
      file: selectedFile,
    });
    analyzeSpinner.stop(`Nginx 日志风控分析完成 (${selectedFile})`);
    return result;
  } catch (err) {
    analyzeSpinner.stop(`Nginx 日志分析失败 (${selectedFile})`, 1);
    throw err;
  }
}

async function runInteractiveOpsIo(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const mode = await select({
    message: 'IO 阻塞排查与性能体检 (ops io) — 请选择模式:',
    options: [
      {
        value: 'bottleneck',
        label: '[只读] IO 阻塞点排查 (D状态进程 / 磁盘 await / 高 IO 进程 / >=50MB 幽灵删除文件)',
        hint: '零业务干扰',
      },
      {
        value: 'smart',
        label: '[只读] 磁盘 SMART 健康检查 (smartctl -H -A)',
        hint: '需指定 /dev/<disk>',
      },
      {
        value: 'fio',
        label: '[修改/压测] FIO 磁盘基准压测 (会产生真实磁盘负载，需二次确认)',
        hint: '自动清理临时测试文件',
      },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });
  if (isCancel(mode) || mode === 'back') {
    return null;
  }

  if (mode === 'bottleneck') {
    const s = spinner();
    s.start('正在采样磁盘与进程 IO 状态...');
    try {
      const result = await runOpsIo({ ...globalOpts, mode: 'bottleneck' });
      s.stop('IO 阻塞排查完成');
      return result;
    } catch (err) {
      s.stop('IO 阻塞排查失败', 1);
      throw err;
    }
  }

  if (mode === 'smart') {
    const devIn = await text({
      message: '请输入要检测 SMART 状态的块设备路径:',
      initialValue: '/dev/sda',
      validate: (val) =>
        /^\/dev\/[a-zA-Z0-9_-]+$/.test(safeTrim(val))
          ? undefined
          : '设备路径必须匹配 /dev/<name> (如 /dev/sda 或 /dev/nvme0n1)',
    });
    if (isCancel(devIn)) {
      return null;
    }
    return runOpsIo({
      ...globalOpts,
      mode: 'smart',
      device: safeTrim(devIn),
      confirm: confirmFn,
    });
  }

  const dirIn = await text({
    message: '请输入 FIO 基准压测目标目录 (测试完成后会自动清理临时文件):',
    initialValue: '/tmp',
    validate: (val) => (validateSafePath(safeTrim(val)) ? undefined : '请输入安全的绝对路径'),
  });
  if (isCancel(dirIn)) {
    return null;
  }

  return runOpsIo({
    ...globalOpts,
    mode: 'fio',
    targetDir: safeTrim(dirIn),
    confirm: confirmFn,
  });
}

async function runInteractiveInstallManage(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const lsRes = await runInstallLs(globalOpts);
  const instances = lsRes.data?.instances ?? [];
  let selectedInstance = '';

  if (instances.length > 0) {
    const picked = await select({
      message: '实例运维管理 (install manage) — 请选择要管理的中间件实例:',
      options: [
        ...instances.map((inst) => ({
          value: inst.instance,
          label: `${inst.instance} (${inst.image})`,
          hint: `${inst.status}/${inst.health} | ${inst.ports.join(', ') || inst.dir}`,
        })),
        { value: '__manual__', label: '手动输入其他实例名称' },
        { value: 'back', label: '← 返回上级菜单' },
      ],
    });
    if (isCancel(picked) || picked === 'back') {
      return null;
    }
    if (picked !== '__manual__') {
      selectedInstance = picked;
    }
  }

  if (!selectedInstance) {
    const instIn = await text({
      message: `请输入实例名称 (${DEFAULT_SERVICES_ROOT}/<instance>):`,
      placeholder: 'redis-6379',
      validate: (val) =>
        validateInstanceName(safeTrim(val))
          ? undefined
          : '实例名必须匹配 [a-zA-Z0-9][a-zA-Z0-9._-]{0,63} 且不能包含路径遍历',
    });
    if (isCancel(instIn)) {
      return null;
    }
    selectedInstance = safeTrim(instIn);
  }

  const action = await select({
    message: `请选择对实例 "${selectedInstance}" 执行的操作:`,
    options: [
      { value: 'logs', label: '[只读] 查看最近日志 (logs --tail 100)' },
      { value: 'up', label: '[修改] 启动实例 (up -d)' },
      { value: 'restart', label: '[修改] 重启实例 (restart)' },
      { value: 'down', label: '[修改] 停止并移除容器 (down，保留 data)' },
      { value: 'back', label: '← 取消返回' },
    ],
  });
  if (isCancel(action) || action === 'back') {
    return null;
  }

  return runInstallManage(selectedInstance, {
    ...globalOpts,
    action: action as ComposeManageAction,
    confirm: confirmFn,
  });
}

async function runInteractiveInstallCompose(
  service: ComposeServiceName,
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const meta = COMPOSE_SERVICES[service];
  const verChoice = await select({
    message: `部署 ${meta.title} — 请选择镜像版本 Tag:`,
    options: [
      ...meta.recommendedVersions.map((ver, idx) => ({
        value: ver,
        label: idx === 0 ? `${ver} (推荐默认)` : ver,
        hint: `${meta.image}:${ver}`,
      })),
      { value: '__custom__', label: '手动输入其他镜像版本 Tag' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });
  if (isCancel(verChoice) || verChoice === 'back') {
    return null;
  }

  let version = verChoice;
  if (verChoice === '__custom__') {
    const customVer = await text({
      message: `请输入 ${meta.image} 版本 Tag:`,
      initialValue: meta.defaultVersion,
      validate: (val) => (validateImageTag(safeTrim(val)) ? undefined : '请输入合法的 Docker 镜像 Tag'),
    });
    if (isCancel(customVer)) {
      return null;
    }
    version = safeTrim(customVer);
  }

  const portIn = await text({
    message: `请输入宿主机映射主端口 (1-65535${meta.secondaryPort ? `，另含管理端口` : ''}):`,
    initialValue: String(meta.defaultPort),
    validate: (val) => {
      const t = safeTrim(val);
      return /^\d+$/.test(t) && Number(t) >= 1 && Number(t) <= 65535
        ? undefined
        : '请输入 1-65535 的整数端口';
    },
  });
  if (isCancel(portIn)) {
    return null;
  }
  const port = Number(safeTrim(portIn));

  const dirIn = await text({
    message: '请输入实例安装目录:',
    initialValue: `${DEFAULT_SERVICES_ROOT}/${service}-${port}`,
    validate: (val) => (validateSafePath(safeTrim(val)) ? undefined : '请输入安全的绝对路径'),
  });
  if (isCancel(dirIn)) {
    return null;
  }
  const dir = safeTrim(dirIn);

  const bindChoice = await select({
    message: '请选择宿主机监听绑定地址:',
    options: [
      { value: '127.0.0.1', label: '127.0.0.1 (仅本机安全访问，推荐)' },
      { value: '0.0.0.0', label: '0.0.0.0 (允许外部网络访问，请配合防火墙)' },
      { value: '__custom__', label: '手动输入其他本机 IP' },
    ],
  });
  if (isCancel(bindChoice)) {
    return null;
  }

  let bindHost: string = bindChoice;
  if (bindChoice === '__custom__') {
    const customBind = await text({
      message: '请输入绑定 IP 地址:',
      initialValue: '127.0.0.1',
      validate: (val) => {
        const t = safeTrim(val);
        return validateIpOrCidr(t) && !t.includes('/') ? undefined : '请输入合法 IPv4/IPv6 地址';
      },
    });
    if (isCancel(customBind)) {
      return null;
    }
    bindHost = safeTrim(customBind);
  }

  const memIn = await text({
    message: '请输入容器内存上限 (mem_limit，如 512m / 1g):',
    initialValue: meta.defaultMemLimit,
    validate: (val) => (/^[1-9]\d*[kmgKMG]$/.test(safeTrim(val)) ? undefined : '格式如 512m 或 1g'),
  });
  if (isCancel(memIn)) {
    return null;
  }
  const memLimit = safeTrim(memIn);

  const prefixIn = await text({
    message: '可选：自定义镜像仓库前缀以加速拉取 (直接回车使用默认 Docker Hub):',
    defaultValue: '',
    placeholder: 'registry.cn-hangzhou.aliyuncs.com/my-ns',
    validate: (val) => {
      const t = safeTrim(val);
      if (!t) {
        return undefined;
      }
      try {
        validateRegistryPrefix(t);
        return undefined;
      } catch (err) {
        return err instanceof Error ? err.message : '镜像仓库前缀格式无效';
      }
    },
  });
  if (isCancel(prefixIn)) {
    return null;
  }
  const registryPrefix = safeTrim(prefixIn) || undefined;

  let advertisedHost: string | undefined;
  if (service === 'kafka') {
    const advIn = await text({
      message: '请输入 Kafka 对外宣告地址 ADVERTISED_HOST (供客户端连接):',
      initialValue: bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost,
      validate: (val) => (safeTrim(val) ? undefined : '对外宣告地址不能为空'),
    });
    if (isCancel(advIn)) {
      return null;
    }
    advertisedHost = safeTrim(advIn);
  }

  return runInstallCompose(service, {
    ...globalOpts,
    version,
    port,
    dir,
    bindHost,
    memLimit,
    registryPrefix,
    advertisedHost,
    confirm: confirmFn,
  });
}

async function runInteractiveInstallDocker(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const repoMirror = await select({
    message: '本机安装 Docker Engine — 请选择 Docker CE 软件包国内镜像源:',
    options: [
      { value: 'aliyun', label: '阿里云镜像 (mirrors.aliyun.com，推荐)' },
      { value: 'tuna', label: '清华大学镜像 (mirrors.tuna.tsinghua.edu.cn)' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });
  if (isCancel(repoMirror) || repoMirror === 'back') {
    return null;
  }

  const versionIn = await text({
    message: '可选：指定 Docker CE 版本号 (直接回车安装最新稳定版):',
    defaultValue: '',
    placeholder: '26.1.4',
    validate: (val) => {
      const t = safeTrim(val);
      if (!t) return undefined;
      try {
        validateDockerVersion(t);
        return undefined;
      } catch (err) {
        return err instanceof Error ? err.message : '版本号格式不合法';
      }
    },
  });
  if (isCancel(versionIn)) {
    return null;
  }

  const mirrorIn = await text({
    message: '可选：配置 daemon.json registry-mirrors 镜像加速地址 (逗号分隔多个 URL，回车跳过):',
    defaultValue: '',
    placeholder: 'https://docker.m.daocloud.io',
    validate: (val) => {
      const t = safeTrim(val);
      if (!t) return undefined;
      try {
        for (const item of t.split(',')) {
          validateHttpUrl(item.trim(), 'registry mirror URL');
        }
        return undefined;
      } catch (err) {
        return err instanceof Error ? err.message : '镜像加速 URL 无效';
      }
    },
  });
  if (isCancel(mirrorIn)) {
    return null;
  }

  const mirrorTrimmed = safeTrim(mirrorIn);
  const mirrorNormalized = mirrorTrimmed
    ? mirrorTrimmed.split(',').map((s) => s.trim()).join(',')
    : undefined;

  return runInstallDocker({
    ...globalOpts,
    repoMirror: repoMirror as DockerRepoMirror,
    version: safeTrim(versionIn) || undefined,
    mirror: mirrorNormalized,
    confirm: confirmFn,
  });
}

async function runInteractiveInstallNginx(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const source = await select({
    message: '本机安装 Nginx (零覆盖保护) — 请选择安装源:',
    options: [
      { value: 'distro', label: 'distro — 操作系统默认软件源稳定版 (推荐)' },
      { value: 'official', label: 'official — Nginx 官方仓库源 (可选 1.24 / 1.26 等版本)' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });
  if (isCancel(source) || source === 'back') {
    return null;
  }

  const verIn = await text({
    message: '可选：指定 Nginx 主次版本号 (直接回车安装默认版本):',
    defaultValue: '',
    placeholder: '1.26',
    validate: (val) => {
      const t = safeTrim(val);
      if (!t) return undefined;
      try {
        validateNginxVersion(t);
        return undefined;
      } catch (err) {
        return err instanceof Error ? err.message : '请输入合法版本号 (如 1.24 或 1.26)';
      }
    },
  });
  if (isCancel(verIn)) {
    return null;
  }

  return runInstallNginx({
    ...globalOpts,
    source: source as NginxInstallSource,
    version: safeTrim(verIn) || undefined,
    confirm: confirmFn,
  });
}

async function runInteractiveInstallNvm(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const verChoice = await select({
    message: '安装/配置 nvm 与 Node.js — 请选择目标 Node 版本:',
    options: [
      { value: '20', label: 'Node.js 20 LTS (默认推荐)' },
      { value: '22', label: 'Node.js 22 LTS' },
      { value: 'lts/*', label: '最新 LTS (lts/*)' },
      { value: '__custom__', label: '手动输入其他版本号' },
      { value: 'back', label: '← 返回上级菜单' },
    ],
  });
  if (isCancel(verChoice) || verChoice === 'back') {
    return null;
  }

  let nodeVersion: string = verChoice;
  if (verChoice === '__custom__') {
    const customIn = await text({
      message: '请输入 Node.js 版本 (如 20 / 22.11.0 / lts/*):',
      initialValue: '20',
      validate: (val) => {
        try {
          validateNodeVersion(safeTrim(val));
          return undefined;
        } catch (err) {
          return err instanceof Error ? err.message : 'Node 版本格式无效';
        }
      },
    });
    if (isCancel(customIn)) {
      return null;
    }
    nodeVersion = safeTrim(customIn);
  }

  return runInstallNvm({
    ...globalOpts,
    nodeVersion,
    confirm: confirmFn,
  });
}

async function runInteractiveInstallPython(
  globalOpts: GlobalOptions,
  confirmFn: ((msg: string) => Promise<boolean>) | undefined,
): Promise<ModuleResult<unknown> | null> {
  const verIn = await text({
    message: '可选：指定 Python 3 版本 (直接回车检测/使用系统默认 Python 3):',
    defaultValue: '',
    placeholder: '3.11',
    validate: (val) => {
      const t = safeTrim(val);
      if (!t) return undefined;
      try {
        validatePythonVersion(t);
        return undefined;
      } catch (err) {
        return err instanceof Error ? err.message : 'Python 版本格式无效';
      }
    },
  });
  if (isCancel(verIn)) {
    return null;
  }

  const mirrorChoice = await select({
    message: '请选择 pip 国内加速镜像源:',
    options: [
      { value: 'aliyun', label: '阿里云 PyPI 镜像 (mirrors.aliyun.com，推荐)' },
      { value: 'tuna', label: '清华大学 PyPI 镜像 (pypi.tuna.tsinghua.edu.cn)' },
      { value: '__custom__', label: '手动输入其他 PyPI 镜像 URL' },
      { value: 'back', label: '← 取消返回' },
    ],
  });
  if (isCancel(mirrorChoice) || mirrorChoice === 'back') {
    return null;
  }

  let pipMirror: string = mirrorChoice;
  if (mirrorChoice === '__custom__') {
    const customMirror = await text({
      message: '请输入 PyPI 镜像 URL (http:// 或 https://):',
      placeholder: 'https://mirrors.aliyun.com/pypi/simple/',
      validate: (val) => {
        try {
          validateHttpUrl(safeTrim(val), 'pip mirror URL');
          return undefined;
        } catch (err) {
          return err instanceof Error ? err.message : 'PyPI 镜像 URL 无效';
        }
      },
    });
    if (isCancel(customMirror)) {
      return null;
    }
    pipMirror = safeTrim(customMirror);
  }

  return runInstallPython({
    ...globalOpts,
    version: safeTrim(verIn) || undefined,
    pipMirror,
    confirm: confirmFn,
  });
}

async function executeEntryInteractively(
  entry: RegistryCommand,
  globalOpts: GlobalOptions,
): Promise<ModuleResult<unknown> | void | null> {
  const confirmFn = createInteractiveConfirm(globalOpts);

  if (entry.id.startsWith('install.') && entry.id !== 'install.ls' && entry.id !== 'install.manage') {
    const svc = entry.name as ComposeServiceName;
    if (svc in COMPOSE_SERVICES) {
      return runInteractiveInstallCompose(svc, globalOpts, confirmFn);
    }
  }

  switch (entry.id) {
    case 'sys.cron':
      return runInteractiveSysCron(globalOpts, confirmFn);
    case 'sys.time':
      return runInteractiveSysTime(globalOpts, confirmFn);
    case 'sys.disk':
      return runInteractiveSysDisk(globalOpts, confirmFn);
    case 'sys.repo':
      return runInteractiveSysRepo(globalOpts, confirmFn);
    case 'net.probe':
      return runInteractiveNetProbe(globalOpts);
    case 'sec.fw':
      return runInteractiveSecFw(globalOpts, confirmFn);
    case 'sec.rich':
      return runInteractiveSecRich(globalOpts, confirmFn);
    case 'sec.whitelist':
      return runInteractiveSecWhitelist(globalOpts, confirmFn);
    case 'sec.acl':
      return runInteractiveSecAcl(globalOpts, confirmFn);
    case 'sec.cert':
      return runInteractiveSecCert(globalOpts, confirmFn);
    case 'ops.traffic':
      return runOpsTraffic(globalOpts);
    case 'ops.nginx-log':
      return runInteractiveOpsNginxLog(globalOpts);
    case 'ops.io':
      return runInteractiveOpsIo(globalOpts, confirmFn);
    case 'install.manage':
      return runInteractiveInstallManage(globalOpts, confirmFn);
    case 'install.docker':
      return runInteractiveInstallDocker(globalOpts, confirmFn);
    case 'install.nginx':
      return runInteractiveInstallNginx(globalOpts, confirmFn);
    case 'install.nvm':
      return runInteractiveInstallNvm(globalOpts, confirmFn);
    case 'install.python':
      return runInteractiveInstallPython(globalOpts, confirmFn);
    default: {
      if (entry.mode === 'read') {
        const s = spinner();
        s.start(`正在执行 ${entry.title} (${entry.command})...`);
        try {
          const result = await entry.run(globalOpts);
          s.stop(`${entry.title} 执行完成`);
          return result;
        } catch (err) {
          s.stop(`${entry.title} 执行失败`, 1);
          throw err;
        }
      }
      const runOpts = { ...globalOpts, confirm: confirmFn } as GlobalOptions;
      return entry.run(runOpts);
    }
  }
}

async function executeCliJump(
  cliCommand: string,
  globalOpts: GlobalOptions,
): Promise<{ entry: RegistryCommand; result: ModuleResult<unknown> | void } | null> {
  const parsed = parseCliCommandString(cliCommand);
  if (!parsed) {
    return null;
  }
  const { entry, args } = parsed;
  const { opts: parsedOpts, positional } = parseEntryArgsToOpts(entry, args);
  const mergedOpts = {
    ...globalOpts,
    ...parsedOpts,
    confirm: createInteractiveConfirm({ ...globalOpts, ...parsedOpts }),
  } as GlobalOptions & { once?: boolean };

  const bypassSpinner = entry.id === 'ops.traffic' && !mergedOpts.once;
  if (entry.mode === 'read' && !bypassSpinner) {
    const s = spinner();
    s.start(`正在执行 ${cliCommand}...`);
    try {
      const result = await entry.run(mergedOpts, ...positional);
      s.stop(`${cliCommand} 完成`);
      return { entry, result };
    } catch (err) {
      s.stop(`${cliCommand} 失败`, 1);
      throw err;
    }
  }

  const result = await entry.run(mergedOpts, ...positional);
  return { entry, result };
}

async function presentResultAndOfferJumps(
  initialEntry: RegistryCommand,
  initialResult: ModuleResult<unknown> | void,
  globalOpts: GlobalOptions,
): Promise<void> {
  let currentEntry: RegistryCommand | undefined = initialEntry;
  let currentResult = initialResult;

  while (currentResult && typeof currentResult === 'object') {
    console.log('');
    console.log(formatCommandOutput(currentEntry, currentResult, globalOpts));
    console.log('');

    if (globalOpts.json) {
      break;
    }

    const jumpable = currentResult.nextSteps.filter((step) => Boolean(findCommandByCliString(step.command)));
    if (jumpable.length === 0) {
      break;
    }

    const jumpChoice = await select({
      message: '发现可执行后续建议，是否直接跳转执行?',
      options: [
        ...jumpable.map((step) => ({
          value: step.command,
          label: `执行: ${step.label}`,
          hint: step.command,
        })),
        { value: '__stay__', label: '← 返回菜单' },
      ],
    });

    if (isCancel(jumpChoice) || jumpChoice === '__stay__') {
      break;
    }

    const jumped = await executeCliJump(jumpChoice, globalOpts);
    if (!jumped) {
      break;
    }
    currentEntry = jumped.entry;
    currentResult = jumped.result;
  }
}

/**
 * Launch the interactive submenu for a specific functional group (`sys`, `net`, `sec`, `install`, `ops`).
 * Pressing `Esc` or selecting Back returns cleanly without throwing.
 */
export async function startInteractiveGroup(
  groupId: CommandGroup,
  globalOpts: GlobalOptions = {},
): Promise<void> {
  if (!process.stdin.isTTY) {
    console.log('当前为非交互式终端 (non-TTY)，请使用子命令或运行 "ant-eyes --help"。');
    return;
  }

  if (globalOpts.noColor && !process.env.NO_COLOR) {
    process.env.NO_COLOR = '1';
  }

  const groupMeta = TOP_GROUPS.find((g) => g.id === groupId);
  const groupTitle = groupMeta ? `${groupMeta.title} (${groupMeta.id})` : groupId;

  while (true) {
    const entries = getCommandsByGroup(groupId);
    if (entries.length === 0) {
      note(
        `分组 "${groupTitle}" 的模块功能尚未注册，将在后续任务中启用。`,
        groupTitle,
      );
      return;
    }

    const selectedId = await select({
      message: `${groupTitle} — 请选择功能 (Esc 返回主菜单):`,
      options: [
        ...entries.map((entry, idx) => {
          const badge = entry.mode === 'read' ? '[只读]' : '[修改]';
          return {
            value: entry.id,
            label: `${idx + 1}. ${entry.name} ${badge} ${entry.title}`,
            hint: entry.description,
          };
        }),
        { value: '__back__', label: '← 返回主菜单 (Esc)' },
      ],
    });

    if (isCancel(selectedId) || selectedId === '__back__') {
      return;
    }

    const entry = entries.find((e) => e.id === selectedId);
    if (!entry) {
      continue;
    }

    try {
      const result = await executeEntryInteractively(entry, globalOpts);
      if (result !== null && result !== undefined) {
        await presentResultAndOfferJumps(entry, result, globalOpts);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`执行 ${entry.command} 失败: ${msg}`);
    }
  }
}

/**
 * Launch the main interactive navigation panel with a live one-line status header,
 * 5 top-level groups, optional `guide` quick entry, and clean `Esc` / exit handling.
 */
export async function startInteractiveHome(globalOpts: GlobalOptions = {}): Promise<void> {
  if (!process.stdin.isTTY) {
    console.log('当前为非交互式终端 (non-TTY)，请直接指定子命令或运行 "ant-eyes --help" 查看帮助。');
    return;
  }

  if (globalOpts.noColor && !process.env.NO_COLOR) {
    process.env.NO_COLOR = '1';
  }

  intro('ant-eyes v4.0.0 — Linux 服务器运维与中间件部署面板');

  try {
    const snapshot = await collectHeaderSnapshot();
    console.log(renderLiveStatusHeader(snapshot, globalOpts));
  } catch {
    // Non-fatal header collection fallback
  }

  const guideEntry = COMMANDS.find((c) => c.group === 'guide');

  while (true) {
    const menuOptions = [
      ...TOP_GROUPS.map((group, idx) => ({
        value: group.id as string,
        label: `${idx + 1}. ${group.title} (${group.id})`,
        hint: group.description,
      })),
      ...(guideEntry
        ? [
            {
              value: '__guide__',
              label: `${TOP_GROUPS.length + 1}. ${guideEntry.title} (guide)`,
              hint: guideEntry.description,
            },
          ]
        : []),
      {
        value: '__exit__',
        label: '0. 退出 (Exit)',
      },
    ];

    const choice = await select({
      message: '主导航面板 — 请选择功能分组 (上下键/回车确认，Esc 退出):',
      options: menuOptions,
    });

    if (isCancel(choice) || choice === '__exit__') {
      outro('已退出 ant-eyes，感谢使用。');
      return;
    }

    if (choice === '__guide__' && guideEntry) {
      try {
        const res = await guideEntry.run(globalOpts);
        if (res && typeof res === 'object') {
          await presentResultAndOfferJumps(guideEntry, res, globalOpts);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`运行故障向导失败: ${msg}`);
      }
      continue;
    }

    await startInteractiveGroup(choice as CommandGroup, globalOpts);
  }
}
