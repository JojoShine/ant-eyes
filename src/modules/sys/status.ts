import fs from 'node:fs/promises';
import os from 'node:os';
import { runCommand } from '../../core/exec.js';
import { detectPlatform, type PlatformInfo } from '../../core/platform.js';
import type {
  CommandRunner,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../core/types.js';

export interface MemInfo {
  memTotalBytes: number;
  memAvailableBytes: number;
  memUsedBytes: number;
  usedPercent: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
  swapUsedBytes: number;
  swapUsedPercent: number;
}

export interface DfCapacityEntry {
  filesystem: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
  mount: string;
}

export interface DfInodeEntry {
  filesystem: string;
  inodes: number;
  inodeUsed: number;
  inodeFree: number;
  inodePercent: number;
  mount: string;
}

export interface DiskSnapshot {
  filesystem?: string;
  mount: string;
  totalBytes?: number;
  usedBytes?: number;
  availableBytes?: number;
  usedPercent: number;
  inodes?: number;
  inodeUsed?: number;
  inodeFree?: number;
  inodePercent: number;
}

export interface CpuUsage {
  userPercent: number;
  sysPercent: number;
  iowaitPercent: number;
  idlePercent: number;
  usedPercent: number;
}

export interface ProcessInfo {
  pid: number;
  user: string;
  cpuPercent: number;
  memPercent: number;
  stat: string;
  command: string;
}

export interface SystemFindingsInput {
  cpuPercent: number;
  memPercent: number;
  load1: number;
  cpuCores: number;
  disks: DiskSnapshot[];
  failedServices: string[];
}

export interface SystemSnapshot extends SystemFindingsInput {
  hostname: string;
  osName: string;
  kernel: string;
  uptimeSeconds: number;
  cpu: CpuUsage;
  memory: MemInfo;
  load: [number, number, number];
  topProcesses: ProcessInfo[];
}

export interface SysStatusOptions extends GlobalOptions {
  runner?: CommandRunner;
  readFile?: (filePath: string) => Promise<string>;
  platform?: PlatformInfo;
  sampleIntervalMs?: number;
  cpuCoresOverride?: number;
}

interface ProcStatSample {
  user: number;
  nice: number;
  system: number;
  idle: number;
  iowait: number;
  irq: number;
  softirq: number;
  steal: number;
  total: number;
}

const PSEUDO_FS_NAMES = new Set([
  'tmpfs',
  'devtmpfs',
  'udev',
  'proc',
  'sysfs',
  'devpts',
  'cgroup',
  'cgroup2',
  'pstore',
  'bpf',
  'tracefs',
  'debugfs',
  'securityfs',
  'hugetlbfs',
  'mqueue',
  'configfs',
  'fusectl',
  'binfmt_misc',
  'efivarfs',
  'none',
  'ramfs',
  'autofs',
  'rpc_pipefs',
  'nsfs',
  'shm',
  'devfs',
  'squashfs',
]);

const CONTAINER_OVERLAY_PREFIXES = [
  '/var/lib/docker/',
  '/var/lib/containerd/',
  '/run/containerd/',
  '/var/lib/containers/',
];

function round1(val: number): number {
  if (!Number.isFinite(val)) {
    return 0;
  }
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  if (!Number.isFinite(val)) {
    return 0;
  }
  return Math.round(val * 100) / 100;
}

function unitMultiplier(unit: string | undefined): number {
  switch ((unit ?? 'kb').toLowerCase()) {
    case 'b':
      return 1;
    case 'kb':
      return 1024;
    case 'mb':
      return 1024 * 1024;
    case 'gb':
      return 1024 * 1024 * 1024;
    default:
      return 1024;
  }
}

function shouldSkipFilesystem(fsName: string, mount: string): boolean {
  const normalizedFs = fsName.trim().toLowerCase();
  if (
    !normalizedFs ||
    normalizedFs === 'map' ||
    PSEUDO_FS_NAMES.has(normalizedFs) ||
    normalizedFs.startsWith('map ')
  ) {
    return true;
  }
  if (normalizedFs === 'overlay' && CONTAINER_OVERLAY_PREFIXES.some((p) => mount.startsWith(p))) {
    return true;
  }
  if (mount.startsWith('/snap/')) {
    return true;
  }
  return false;
}

function parsePercentToken(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '-') {
    return 0;
  }
  const num = Number.parseFloat(trimmed.replace(/%$/, ''));
  return Number.isFinite(num) ? Math.min(100, Math.max(0, num)) : 0;
}

function parseNonNegNumber(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '-') {
    return 0;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

/**
 * Parse `/proc/meminfo` text into byte-normalized memory and swap metrics.
 * Falls back to `MemFree + Buffers + Cached` when `MemAvailable` is absent.
 */
export function parseMeminfo(raw: string): MemInfo {
  const values = new Map<string, number>();

  for (const line of raw.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)(?:\s+([A-Za-z]+))?/.exec(line.trim());
    if (!match) {
      continue;
    }
    const key = match[1];
    const num = Number(match[2]);
    if (!Number.isFinite(num)) {
      continue;
    }
    values.set(key, num * unitMultiplier(match[3]));
  }

  const memTotalBytes = values.get('MemTotal') ?? 0;
  const memFreeBytes = values.get('MemFree') ?? 0;
  const buffersBytes = values.get('Buffers') ?? 0;
  const cachedBytes = values.get('Cached') ?? 0;

  const rawAvailable = values.get('MemAvailable');
  const memAvailableBytes =
    rawAvailable !== undefined
      ? Math.min(memTotalBytes, rawAvailable)
      : Math.min(memTotalBytes, memFreeBytes + buffersBytes + cachedBytes);

  const memUsedBytes = Math.max(0, memTotalBytes - memAvailableBytes);
  const usedPercent = memTotalBytes > 0 ? round1((memUsedBytes / memTotalBytes) * 100) : 0;

  const swapTotalBytes = values.get('SwapTotal') ?? 0;
  const swapFreeBytes = Math.min(swapTotalBytes, values.get('SwapFree') ?? 0);
  const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);
  const swapUsedPercent = swapTotalBytes > 0 ? round1((swapUsedBytes / swapTotalBytes) * 100) : 0;

  return {
    memTotalBytes,
    memAvailableBytes,
    memUsedBytes,
    usedPercent,
    swapTotalBytes,
    swapFreeBytes,
    swapUsedBytes,
    swapUsedPercent,
  };
}

/**
 * Parse POSIX `df -P -B1` (or `df -P -k`) capacity output, filtering pseudo filesystems.
 */
export function parseDfOutput(raw: string, blockSizeOverride?: number): DfCapacityEntry[] {
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return [];
  }

  let blockSize = blockSizeOverride ?? 1;
  const entries: DfCapacityEntry[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^Filesystem\s+/i.test(trimmed)) {
      if (blockSizeOverride === undefined) {
        if (/1024-blocks|1k-blocks/i.test(trimmed)) {
          blockSize = 1024;
        } else if (/512-blocks/i.test(trimmed)) {
          blockSize = 512;
        } else {
          blockSize = 1;
        }
      }
      continue;
    }

    const parts = trimmed.split(/\s+/);
    if (parts.length < 6) {
      continue;
    }

    const filesystem = parts[0];
    const mount = parts.slice(5).join(' ');
    if (shouldSkipFilesystem(filesystem, mount)) {
      continue;
    }

    const totalBytes = parseNonNegNumber(parts[1]) * blockSize;
    const usedBytes = parseNonNegNumber(parts[2]) * blockSize;
    const availableBytes = parseNonNegNumber(parts[3]) * blockSize;
    let usedPercent = parsePercentToken(parts[4]);
    if (parts[4] === '-' && usedBytes + availableBytes > 0) {
      usedPercent = round1((usedBytes / (usedBytes + availableBytes)) * 100);
    }

    entries.push({
      filesystem,
      totalBytes,
      usedBytes,
      availableBytes,
      usedPercent,
      mount,
    });
  }

  return entries;
}

/**
 * Parse POSIX `df -P -i` inode output, filtering pseudo filesystems and safely handling `-` values.
 */
export function parseDfInodeOutput(raw: string): DfInodeEntry[] {
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const entries: DfInodeEntry[] = [];
  let isBsdFormat = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^Filesystem\s+/i.test(trimmed)) {
      isBsdFormat = /\biused\b/i.test(trimmed) && /%iused/i.test(trimmed);
      continue;
    }

    const parts = trimmed.split(/\s+/);
    if (isBsdFormat && parts.length >= 9) {
      const filesystem = parts[0];
      const mount = parts.slice(8).join(' ');
      if (shouldSkipFilesystem(filesystem, mount)) {
        continue;
      }
      const inodeUsed = parseNonNegNumber(parts[5]);
      const inodeFree = parseNonNegNumber(parts[6]);
      entries.push({
        filesystem,
        inodes: inodeUsed + inodeFree,
        inodeUsed,
        inodeFree,
        inodePercent: parsePercentToken(parts[7]),
        mount,
      });
      continue;
    }

    if (parts.length < 6) {
      continue;
    }

    const filesystem = parts[0];
    const mount = parts.slice(5).join(' ');
    if (shouldSkipFilesystem(filesystem, mount)) {
      continue;
    }

    entries.push({
      filesystem,
      inodes: parseNonNegNumber(parts[1]),
      inodeUsed: parseNonNegNumber(parts[2]),
      inodeFree: parseNonNegNumber(parts[3]),
      inodePercent: parsePercentToken(parts[4]),
      mount,
    });
  }

  return entries;
}

export function parseProcStatCpu(raw: string): ProcStatSample | null {
  for (const line of raw.split(/\r?\n/)) {
    if (!/^cpu\s+/.test(line)) {
      continue;
    }
    const nums = line
      .trim()
      .split(/\s+/)
      .slice(1)
      .map((t) => Number(t) || 0);
    if (nums.length < 4) {
      return null;
    }
    const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] =
      nums;
    const total = user + nice + system + idle + iowait + irq + softirq + steal;
    return { user, nice, system, idle, iowait, irq, softirq, steal, total };
  }
  return null;
}

function computeCpuUsageFromSamples(s1: ProcStatSample, s2: ProcStatSample): CpuUsage {
  const dTotal = Math.max(0, s2.total - s1.total);
  if (dTotal <= 0) {
    return { userPercent: 0, sysPercent: 0, iowaitPercent: 0, idlePercent: 100, usedPercent: 0 };
  }
  const dUser = Math.max(0, s2.user + s2.nice - s1.user - s1.nice);
  const dSys = Math.max(
    0,
    s2.system + s2.irq + s2.softirq + s2.steal - s1.system - s1.irq - s1.softirq - s1.steal,
  );
  const dIowait = Math.max(0, s2.iowait - s1.iowait);
  const dIdle = Math.max(0, s2.idle - s1.idle);

  const userPercent = round1((dUser / dTotal) * 100);
  const sysPercent = round1((dSys / dTotal) * 100);
  const iowaitPercent = round1((dIowait / dTotal) * 100);
  const idlePercent = round1((dIdle / dTotal) * 100);
  const usedPercent = round1(Math.min(100, Math.max(0, ((dTotal - dIdle - dIowait) / dTotal) * 100)));

  return { userPercent, sysPercent, iowaitPercent, idlePercent, usedPercent };
}

function sampleOsCpus(): ProcStatSample {
  let user = 0;
  let nice = 0;
  let system = 0;
  let idle = 0;
  let irq = 0;
  for (const cpu of os.cpus()) {
    user += cpu.times.user;
    nice += cpu.times.nice;
    system += cpu.times.sys;
    idle += cpu.times.idle;
    irq += cpu.times.irq;
  }
  const total = user + nice + system + idle + irq;
  return { user, nice, system, idle, iowait: 0, irq, softirq: 0, steal: 0, total };
}

export function parseProcLoadavg(raw: string): [number, number, number] | null {
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 3) {
    return null;
  }
  const l1 = Number.parseFloat(parts[0]);
  const l5 = Number.parseFloat(parts[1]);
  const l15 = Number.parseFloat(parts[2]);
  if (!Number.isFinite(l1) || !Number.isFinite(l5) || !Number.isFinite(l15)) {
    return null;
  }
  return [round2(l1), round2(l5), round2(l15)];
}

export function parsePsOutput(raw: string, limit = 10): ProcessInfo[] {
  const procs: ProcessInfo[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^PID\s+/i.test(trimmed)) {
      continue;
    }
    const parts = trimmed.split(/\s+/);
    if (parts.length < 6) {
      continue;
    }
    const pid = Number.parseInt(parts[0], 10);
    const cpuPercent = Number.parseFloat(parts[2]);
    const memPercent = Number.parseFloat(parts[3]);
    if (!Number.isFinite(pid) || !Number.isFinite(cpuPercent)) {
      continue;
    }
    procs.push({
      pid,
      user: parts[1],
      cpuPercent: round1(cpuPercent),
      memPercent: Number.isFinite(memPercent) ? round1(memPercent) : 0,
      stat: parts[4],
      command: parts.slice(5).join(' '),
    });
  }

  procs.sort((a, b) => b.cpuPercent - a.cpuPercent || b.memPercent - a.memPercent);
  return procs.slice(0, limit);
}

export function parseFailedServices(raw: string): string[] {
  const units: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line.replace(/^[●*\s]+/, '').trim();
    if (!cleaned || /^UNIT\s+/i.test(cleaned) || /^\d+\s+loaded\s+units/i.test(cleaned)) {
      continue;
    }
    const unit = cleaned.split(/\s+/)[0];
    if (unit && unit.includes('.')) {
      units.push(unit);
    }
  }
  return units;
}

/**
 * Evaluate system metrics against spec thresholds (>= 80% WARN, >= 90% CRIT; load1 > 1.5x/2.5x cores).
 */
export function evaluateSystemFindings(snapshot: SystemFindingsInput): {
  findings: Finding[];
  nextSteps: NextStep[];
} {
  const findings: Finding[] = [];
  const nextSteps: NextStep[] = [];
  const seenCommands = new Set<string>();

  const addNextStep = (label: string, command: string) => {
    if (!seenCommands.has(command)) {
      seenCommands.add(command);
      nextSteps.push({ label, command });
    }
  };

  if (snapshot.cpuPercent >= 90) {
    findings.push({
      severity: 'crit',
      title: 'CPU 使用率过高',
      detail: `当前 CPU 使用率 ${snapshot.cpuPercent}% (>= 90%)`,
      nextCommand: 'ant-eyes ops threat',
    });
    addNextStep('排查高 CPU 占用或异常进程', 'ant-eyes ops threat');
  } else if (snapshot.cpuPercent >= 80) {
    findings.push({
      severity: 'warn',
      title: 'CPU 使用率偏高',
      detail: `当前 CPU 使用率 ${snapshot.cpuPercent}% (>= 80%)`,
      nextCommand: 'ant-eyes ops threat',
    });
    addNextStep('排查高 CPU 占用或异常进程', 'ant-eyes ops threat');
  }

  if (snapshot.memPercent >= 90) {
    findings.push({
      severity: 'crit',
      title: '内存使用率过高',
      detail: `当前内存使用率 ${snapshot.memPercent}% (>= 90%)`,
    });
  } else if (snapshot.memPercent >= 80) {
    findings.push({
      severity: 'warn',
      title: '内存使用率偏高',
      detail: `当前内存使用率 ${snapshot.memPercent}% (>= 80%)`,
    });
  }

  if (snapshot.cpuCores > 0) {
    const ratio = snapshot.load1 / snapshot.cpuCores;
    if (ratio > 2.5) {
      findings.push({
        severity: 'crit',
        title: '系统负载过高',
        detail: `1 分钟负载 ${snapshot.load1} (${round1(ratio)}x / ${snapshot.cpuCores} 核，> 2.5x)`,
        nextCommand: 'ant-eyes ops threat',
      });
      addNextStep('排查高负载来源进程与流量', 'ant-eyes ops threat');
    } else if (ratio > 1.5) {
      findings.push({
        severity: 'warn',
        title: '系统负载偏高',
        detail: `1 分钟负载 ${snapshot.load1} (${round1(ratio)}x / ${snapshot.cpuCores} 核，> 1.5x)`,
        nextCommand: 'ant-eyes ops threat',
      });
      addNextStep('排查高负载来源进程与流量', 'ant-eyes ops threat');
    }
  }

  for (const disk of snapshot.disks) {
    if (disk.usedPercent >= 90) {
      findings.push({
        severity: 'crit',
        title: `磁盘空间严重不足 (${disk.mount})`,
        detail: `挂载点 ${disk.mount} 容量使用率 ${disk.usedPercent}% (>= 90%)`,
        nextCommand: 'ant-eyes ops io',
      });
      addNextStep('排查磁盘 IO 阻塞与幽灵已删除文件', 'ant-eyes ops io');
    } else if (disk.usedPercent >= 80) {
      findings.push({
        severity: 'warn',
        title: `磁盘空间偏高 (${disk.mount})`,
        detail: `挂载点 ${disk.mount} 容量使用率 ${disk.usedPercent}% (>= 80%)`,
        nextCommand: 'ant-eyes ops io',
      });
      addNextStep('排查磁盘 IO 阻塞与幽灵已删除文件', 'ant-eyes ops io');
    }

    if (disk.inodePercent >= 90) {
      findings.push({
        severity: 'crit',
        title: `磁盘 inode 耗尽风险 (${disk.mount})`,
        detail: `挂载点 ${disk.mount} inode 使用率 ${disk.inodePercent}% (>= 90%)`,
        nextCommand: 'ant-eyes ops io',
      });
      addNextStep('排查磁盘 IO 阻塞与幽灵已删除文件', 'ant-eyes ops io');
    } else if (disk.inodePercent >= 80) {
      findings.push({
        severity: 'warn',
        title: `磁盘 inode 使用率偏高 (${disk.mount})`,
        detail: `挂载点 ${disk.mount} inode 使用率 ${disk.inodePercent}% (>= 80%)`,
        nextCommand: 'ant-eyes ops io',
      });
      addNextStep('排查磁盘 IO 阻塞与幽灵已删除文件', 'ant-eyes ops io');
    }
  }

  for (const unit of snapshot.failedServices) {
    const cmd = `systemctl status ${unit}`;
    findings.push({
      severity: 'warn',
      title: `存在异常服务 (${unit})`,
      detail: `systemd 服务 ${unit} 处于 failed 状态`,
      nextCommand: cmd,
    });
    addNextStep(`查看异常服务详情 (${unit})`, cmd);
  }

  if (findings.length === 0) {
    findings.push({
      severity: 'ok',
      title: '系统资源状态正常',
      detail: `CPU ${snapshot.cpuPercent}% | 内存 ${snapshot.memPercent}% | 1m负载 ${snapshot.load1}/${snapshot.cpuCores}核`,
    });
  }

  return { findings, nextSteps };
}

function mergeDiskEntries(capacity: DfCapacityEntry[], inodes: DfInodeEntry[]): DiskSnapshot[] {
  const inodeByMount = new Map<string, DfInodeEntry>();
  for (const entry of inodes) {
    inodeByMount.set(entry.mount, entry);
  }

  return capacity.map((cap) => {
    const inode = inodeByMount.get(cap.mount);
    return {
      filesystem: cap.filesystem,
      mount: cap.mount,
      totalBytes: cap.totalBytes,
      usedBytes: cap.usedBytes,
      availableBytes: cap.availableBytes,
      usedPercent: cap.usedPercent,
      inodes: inode?.inodes ?? 0,
      inodeUsed: inode?.inodeUsed ?? 0,
      inodeFree: inode?.inodeFree ?? 0,
      inodePercent: inode?.inodePercent ?? 0,
    };
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readSafe(
  readFile: (filePath: string) => Promise<string>,
  filePath: string,
): Promise<string | null> {
  try {
    return await readFile(filePath);
  } catch {
    return null;
  }
}

/**
 * Run read-only host resource and service health check (`ant-eyes sys status`).
 */
export async function runSysStatus(
  opts: SysStatusOptions = {},
): Promise<ModuleResult<SystemSnapshot>> {
  const runner = opts.runner ?? runCommand;
  const readFile = opts.readFile ?? ((p: string) => fs.readFile(p, 'utf8'));
  const sampleIntervalMs = opts.sampleIntervalMs ?? 150;
  const cEnv = { LC_ALL: 'C', LANG: 'C' };

  const platform =
    opts.platform ??
    (await detectPlatform({
      readFile,
      runner,
    }));

  // Sample CPU twice with a short interval for real-time utilization.
  const procStat1Raw = await readSafe(readFile, '/proc/stat');
  const sample1 = procStat1Raw ? parseProcStatCpu(procStat1Raw) : null;
  const osSample1 = sample1 ? null : sampleOsCpus();

  if (sampleIntervalMs > 0) {
    await sleep(sampleIntervalMs);
  }

  let cpu: CpuUsage;
  if (sample1) {
    const procStat2Raw = await readSafe(readFile, '/proc/stat');
    const sample2 = procStat2Raw ? parseProcStatCpu(procStat2Raw) : null;
    cpu = sample2 ? computeCpuUsageFromSamples(sample1, sample2) : computeCpuUsageFromSamples(sample1, sample1);
  } else {
    const osSample2 = sampleOsCpus();
    cpu = computeCpuUsageFromSamples(osSample1!, osSample2);
  }

  // Memory
  const meminfoRaw = await readSafe(readFile, '/proc/meminfo');
  let memory: MemInfo;
  if (meminfoRaw) {
    memory = parseMeminfo(meminfoRaw);
  } else {
    const total = os.totalmem();
    const free = os.freemem();
    const used = Math.max(0, total - free);
    memory = {
      memTotalBytes: total,
      memAvailableBytes: free,
      memUsedBytes: used,
      usedPercent: total > 0 ? round1((used / total) * 100) : 0,
      swapTotalBytes: 0,
      swapFreeBytes: 0,
      swapUsedBytes: 0,
      swapUsedPercent: 0,
    };
  }

  // Load average
  const loadavgRaw = await readSafe(readFile, '/proc/loadavg');
  const parsedLoad = loadavgRaw ? parseProcLoadavg(loadavgRaw) : null;
  const rawOsLoad = os.loadavg();
  const load: [number, number, number] = parsedLoad ?? [
    round2(rawOsLoad[0] ?? 0),
    round2(rawOsLoad[1] ?? 0),
    round2(rawOsLoad[2] ?? 0),
  ];

  // Disk capacity & inodes
  let dfBlockSizeOverride: number | undefined;
  let dfRes = await runner('df', ['-P', '-B1'], { timeoutMs: 4000, env: cEnv });
  if (dfRes.code !== 0) {
    dfRes = await runner('df', ['-P', '-k'], { timeoutMs: 4000, env: cEnv });
    dfBlockSizeOverride = 1024;
  }
  const capacity = dfRes.code === 0 ? parseDfOutput(dfRes.stdout, dfBlockSizeOverride) : [];

  const dfInodeRes = await runner('df', ['-P', '-i'], { timeoutMs: 4000, env: cEnv });
  const inodes = dfInodeRes.code === 0 ? parseDfInodeOutput(dfInodeRes.stdout) : [];
  const disks = mergeDiskEntries(capacity, inodes);

  // Top CPU processes (GNU ps --sort fallback to generic POSIX ps sorted in JS)
  let psRes = await runner('ps', ['-eo', 'pid,user,%cpu,%mem,stat,comm', '--sort=-%cpu'], {
    timeoutMs: 4000,
    env: cEnv,
  });
  if (psRes.code !== 0) {
    psRes = await runner('ps', ['-eo', 'pid,user,%cpu,%mem,stat,comm'], {
      timeoutMs: 4000,
      env: cEnv,
    });
  }
  const topProcesses = psRes.code === 0 ? parsePsOutput(psRes.stdout, 10) : [];

  // Failed systemd units (gracefully empty in containers without systemd)
  let failedServices: string[] = [];
  const sysRes = await runner('systemctl', ['--failed', '--no-legend', '--plain'], {
    timeoutMs: 4000,
    env: cEnv,
  });
  if (sysRes.code === 0) {
    failedServices = parseFailedServices(sysRes.stdout);
  }

  const cpuCores = opts.cpuCoresOverride ?? Math.max(1, os.cpus().length);
  const osLabel = platform.osName
    ? `${platform.osName}${platform.versionId ? ` ${platform.versionId}` : ''}`
    : `${os.type()} ${os.release()}`;

  const snapshot: SystemSnapshot = {
    hostname: os.hostname(),
    osName: osLabel,
    kernel: os.release(),
    uptimeSeconds: Math.floor(os.uptime()),
    cpuCores,
    cpuPercent: cpu.usedPercent,
    memPercent: memory.usedPercent,
    load1: load[0],
    cpu,
    memory,
    load,
    disks,
    topProcesses,
    failedServices,
  };

  const { findings, nextSteps } = evaluateSystemFindings(snapshot);
  const maxDiskPct = disks.reduce((max, d) => Math.max(max, d.usedPercent), 0);

  return {
    title: '系统状态体检 (sys status)',
    summary: `${snapshot.hostname} (${snapshot.osName}) | CPU ${snapshot.cpuPercent}% | 内存 ${snapshot.memPercent}% | 磁盘最高 ${maxDiskPct}% | 1m负载 ${snapshot.load1}`,
    data: snapshot,
    findings,
    nextSteps,
  };
}
