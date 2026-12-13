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
import { validateCronExpr, validateIpOrCidr } from './core/guard.js';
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

function parseEntryArgsToOpts(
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
        validate: (val) => (validateCronExpr(val.trim()) ? undefined : '请输入合法的 5 字段 Cron 表达式'),
      });
      if (isCancel(customExpr)) {
        return null;
      }
      expr = customExpr.trim();
    }

    const cmdInput = await text({
      message: '请输入要定时执行的命令:',
      placeholder: '/usr/local/bin/backup.sh',
      validate: (val) =>
        validateCronCommand(val.trim())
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
      command: cmdInput.trim(),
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
        validate: (val) => (validateTimezone(val.trim()) ? undefined : '请输入合法的 IANA 时区名称'),
      });
      if (isCancel(customTz)) {
        return null;
      }
      setTimezone = customTz.trim();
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
        normalizeMountPoint(val.trim());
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
    mountPoint: mountInput.trim(),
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
      validate: (val) => (val.trim().startsWith('/') ? undefined : '请输入绝对路径'),
    });
    if (isCancel(offlineDir)) {
      return null;
    }
    return runSysRepo({
      ...globalOpts,
      action: 'load-offline',
      offlineDir: offlineDir.trim(),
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
        parseProbeTarget(val.trim());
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
      const trimmed = val.trim();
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

  const target = targetInput.trim();
  const dns = dnsInput.trim() || undefined;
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

async function executeEntryInteractively(
  entry: RegistryCommand,
  globalOpts: GlobalOptions,
): Promise<ModuleResult<unknown> | void | null> {
  const confirmFn = createInteractiveConfirm(globalOpts);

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
  } as GlobalOptions;

  if (entry.mode === 'read') {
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
