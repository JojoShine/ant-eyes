import fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { ensureCommand, type DependencyResolution, type EnsureCommandOptions } from '../../core/deps.js';
import { commandExists, runCommand } from '../../core/exec.js';
import { validateSafePath } from '../../core/guard.js';
import { detectPlatform, type PlatformInfo } from '../../core/platform.js';
import type {
  CommandRunner,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../core/types.js';
import {
  C_ENV,
  listProcPids,
  normalizeCmdlineBytes,
  parseProcPidStat,
  readProcNames,
  readTextSafe,
  sanitizeTerminalText,
} from './common.js';

export type OpsIoMode = 'bottleneck' | 'smart' | 'fio';

export interface ProcDiskstatEntry {
  device: string;
  readsCompleted: number;
  sectorsRead: number;
  readTimeMs: number;
  writesCompleted: number;
  sectorsWritten: number;
  writeTimeMs: number;
  ioInProgress: number;
  ioTimeMs: number;
  weightedIoTimeMs: number;
}

export interface DiskIoRate {
  device: string;
  readMBps: number;
  writeMBps: number;
  readIops: number;
  writeIops: number;
  awaitMs: number;
  utilPercent: number;
  ioInProgress: number;
}

export interface ProcPidIoEntry {
  rchar: number;
  wchar: number;
  readBytes: number;
  writeBytes: number;
}

export interface DStateProcess {
  pid: number;
  ppid: number;
  comm: string;
  cmdline: string;
  wchan: string;
}

export interface ProcessIoRate {
  pid: number;
  comm: string;
  cmdline: string;
  readBytesPerSec: number;
  writeBytesPerSec: number;
  rcharPerSec: number;
  wcharPerSec: number;
}

export interface DeletedOpenFile {
  pid: number;
  fd: string;
  comm: string;
  path: string;
  sizeBytes: number;
  sizeMB: number;
}

export interface SmartAttrSummary {
  id: string;
  name: string;
  rawValue: string;
}

export interface OpsIoBottleneckData {
  mode: 'bottleneck';
  diskSource: 'iostat' | 'proc-diskstats' | 'unavailable';
  dStateProcesses: DStateProcess[];
  diskRates: DiskIoRate[];
  topIoProcesses: ProcessIoRate[];
  deletedOpenFiles: DeletedOpenFile[];
}

export interface OpsIoSmartData {
  mode: 'smart';
  device: string;
  dryRun?: boolean;
  plannedCommand?: string;
  healthStatus?: 'PASSED' | 'FAILED' | 'UNKNOWN';
  temperatureC?: number | null;
  attributes?: SmartAttrSummary[];
  rawOutput?: string;
  dependencyStatus?: DependencyResolution['status'];
}

export interface OpsIoFioData {
  mode: 'fio';
  targetDir: string;
  testFile: string;
  dryRun?: boolean;
  cancelled?: boolean;
  plannedCommand: string;
  exitCode?: number;
  readSummary?: string;
  writeSummary?: string;
  rawOutput?: string;
  dependencyStatus?: DependencyResolution['status'];
}

export type OpsIoData = OpsIoBottleneckData | OpsIoSmartData | OpsIoFioData;

export interface OpsIoOptions extends GlobalOptions {
  mode?: OpsIoMode;
  device?: string;
  targetDir?: string;
  intervalSec?: number;
  procDir?: string;
  deletedMinMB?: number;
  fioSizeMB?: number;
  fioRuntimeSec?: number;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  readFileFn?: (filePath: string) => Promise<string>;
  statFn?: (filePath: string) => Promise<Stats>;
  readlinkFn?: (filePath: string) => Promise<string>;
  readdirFn?: (dirPath: string) => Promise<string[]>;
  removeFileFn?: (filePath: string) => Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
  platform?: PlatformInfo;
  confirm?: (msg: string) => Promise<boolean>;
  ensureCommandFn?: (bin: string, opts: EnsureCommandOptions) => Promise<DependencyResolution>;
}

const VALID_MODES = new Set<string>(['bottleneck', 'smart', 'fio']);
const DEVICE_PATH_RE = /^\/dev\/[a-zA-Z0-9_-]+$/;
const PSEUDO_DISK_RE = /^(?:loop|ram|zram|fd|sr)\d*$/;
const DEFAULT_DELETED_MIN_MB = 50;

function round1(val: number): number {
  return Number.isFinite(val) ? Math.round(val * 10) / 10 : 0;
}

function round2(val: number): number {
  return Number.isFinite(val) ? Math.round(val * 100) / 100 : 0;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse `/proc/diskstats` lines into structured sector, operation, and IO-time counters,
 * filtering out empty lines and virtual `loop`/`ram`/`zram` devices while keeping real disks.
 */
export function parseProcDiskstats(raw: string): ProcDiskstatEntry[] {
  if (typeof raw !== 'string') {
    return [];
  }
  const entries: ProcDiskstatEntry[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const cols = trimmed.split(/\s+/);
    if (cols.length < 14) {
      continue;
    }
    const device = cols[2];
    if (!device || PSEUDO_DISK_RE.test(device)) {
      continue;
    }

    const readsCompleted = Number(cols[3]);
    const sectorsRead = Number(cols[5]);
    const readTimeMs = Number(cols[6]);
    const writesCompleted = Number(cols[7]);
    const sectorsWritten = Number(cols[9]);
    const writeTimeMs = Number(cols[10]);
    const ioInProgress = Number(cols[11]);
    const ioTimeMs = Number(cols[12]);
    const weightedIoTimeMs = Number(cols[13]);

    const nums = [
      readsCompleted,
      sectorsRead,
      readTimeMs,
      writesCompleted,
      sectorsWritten,
      writeTimeMs,
      ioInProgress,
      ioTimeMs,
      weightedIoTimeMs,
    ];
    if (nums.some((n) => !Number.isFinite(n) || n < 0)) {
      continue;
    }

    entries.push({
      device,
      readsCompleted,
      sectorsRead,
      readTimeMs,
      writesCompleted,
      sectorsWritten,
      writeTimeMs,
      ioInProgress,
      ioTimeMs,
      weightedIoTimeMs,
    });
  }

  return entries;
}

/**
 * Compute per-device disk throughput (MB/s), IOPS, average IO await latency (ms),
 * and utilization percentage between two `/proc/diskstats` snapshots.
 */
export function computeDiskIoRates(
  prev: ProcDiskstatEntry[],
  curr: ProcDiskstatEntry[],
  elapsedSec: number,
): DiskIoRate[] {
  const prevMap = new Map<string, ProcDiskstatEntry>();
  for (const entry of prev) {
    prevMap.set(entry.device, entry);
  }

  const validElapsed = Number.isFinite(elapsedSec) && elapsedSec > 0 ? elapsedSec : 0;
  const rates: DiskIoRate[] = [];

  for (const c of curr) {
    const p = prevMap.get(c.device);
    if (!p) {
      continue;
    }

    const dReads = Math.max(0, c.readsCompleted - p.readsCompleted);
    const dSectRead = Math.max(0, c.sectorsRead - p.sectorsRead);
    const dReadMs = Math.max(0, c.readTimeMs - p.readTimeMs);
    const dWrites = Math.max(0, c.writesCompleted - p.writesCompleted);
    const dSectWritten = Math.max(0, c.sectorsWritten - p.sectorsWritten);
    const dWriteMs = Math.max(0, c.writeTimeMs - p.writeTimeMs);
    const dIoMs = Math.max(0, c.ioTimeMs - p.ioTimeMs);

    const totalOps = dReads + dWrites;
    const readMBps = validElapsed > 0 ? round2((dSectRead * 512) / (1024 * 1024) / validElapsed) : 0;
    const writeMBps =
      validElapsed > 0 ? round2((dSectWritten * 512) / (1024 * 1024) / validElapsed) : 0;
    const readIops = validElapsed > 0 ? round2(dReads / validElapsed) : 0;
    const writeIops = validElapsed > 0 ? round2(dWrites / validElapsed) : 0;
    const awaitMs = totalOps > 0 ? round2((dReadMs + dWriteMs) / totalOps) : 0;
    const utilPercent =
      validElapsed > 0
        ? round2(Math.min(100, Math.max(0, (dIoMs / (validElapsed * 1000)) * 100)))
        : 0;

    rates.push({
      device: c.device,
      readMBps,
      writeMBps,
      readIops,
      writeIops,
      awaitMs,
      utilPercent,
      ioInProgress: c.ioInProgress,
    });
  }

  return rates;
}

function parseThroughputCol(
  cols: string[],
  headers: string[],
  prefix: 'r' | 'w',
): number {
  const mbIdx = headers.indexOf(`${prefix}mb/s`);
  if (mbIdx !== -1 && cols[mbIdx] !== undefined) {
    const val = Number.parseFloat(cols[mbIdx]);
    return Number.isFinite(val) ? round2(val) : 0;
  }
  const kbIdx = headers.indexOf(`${prefix}kb/s`);
  if (kbIdx !== -1 && cols[kbIdx] !== undefined) {
    const val = Number.parseFloat(cols[kbIdx]);
    return Number.isFinite(val) ? round2(val / 1024) : 0;
  }
  const bIdx = headers.indexOf(`${prefix}b/s`);
  if (bIdx !== -1 && cols[bIdx] !== undefined) {
    const val = Number.parseFloat(cols[bIdx]);
    return Number.isFinite(val) ? round2(val / (1024 * 1024)) : 0;
  }
  return 0;
}

/**
 * Parse the latest interval table emitted by `iostat -xz 1 2` (supporting both sysstat 10 and 12 headers).
 */
export function parseIostatOutput(raw: string): DiskIoRate[] {
  if (typeof raw !== 'string' || !raw.trim()) {
    return [];
  }

  const lines = raw.split(/\r?\n/);
  let lastHeaderIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^Device:?\s+/i.test(lines[i].trim())) {
      lastHeaderIdx = i;
    }
  }
  if (lastHeaderIdx === -1) {
    return [];
  }

  const headers = lines[lastHeaderIdx]
    .trim()
    .split(/\s+/)
    .map((h) => h.toLowerCase());
  const rpsIdx = headers.indexOf('r/s');
  const wpsIdx = headers.indexOf('w/s');
  const awaitIdx = headers.indexOf('await');
  const rAwaitIdx = headers.indexOf('r_await');
  const wAwaitIdx = headers.indexOf('w_await');
  const utilIdx = headers.indexOf('%util');
  const aquIdx = headers.findIndex((h) => h === 'aqu-sz' || h === 'avgqu-sz');

  const rates: DiskIoRate[] = [];
  for (let i = lastHeaderIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      break;
    }
    const cols = trimmed.split(/\s+/);
    if (cols.length < headers.length) {
      continue;
    }
    const device = cols[0];
    if (!device || PSEUDO_DISK_RE.test(device)) {
      continue;
    }

    const readIops = rpsIdx !== -1 ? Number.parseFloat(cols[rpsIdx]) || 0 : 0;
    const writeIops = wpsIdx !== -1 ? Number.parseFloat(cols[wpsIdx]) || 0 : 0;
    const readMBps = parseThroughputCol(cols, headers, 'r');
    const writeMBps = parseThroughputCol(cols, headers, 'w');

    let awaitMs = 0;
    if (awaitIdx !== -1) {
      awaitMs = round2(Number.parseFloat(cols[awaitIdx]) || 0);
    } else if (rAwaitIdx !== -1 || wAwaitIdx !== -1) {
      const rAwait = rAwaitIdx !== -1 ? Number.parseFloat(cols[rAwaitIdx]) || 0 : 0;
      const wAwait = wAwaitIdx !== -1 ? Number.parseFloat(cols[wAwaitIdx]) || 0 : 0;
      const totalOps = readIops + writeIops;
      awaitMs =
        totalOps > 0
          ? round2((readIops * rAwait + writeIops * wAwait) / totalOps)
          : round2(Math.max(rAwait, wAwait));
    }

    const utilPercent =
      utilIdx !== -1
        ? round2(Math.min(100, Math.max(0, Number.parseFloat(cols[utilIdx]) || 0)))
        : 0;
    const ioInProgress = aquIdx !== -1 ? round2(Number.parseFloat(cols[aquIdx]) || 0) : 0;

    rates.push({
      device,
      readMBps,
      writeMBps,
      readIops: round2(readIops),
      writeIops: round2(writeIops),
      awaitMs,
      utilPercent,
      ioInProgress,
    });
  }

  return rates;
}

/**
 * Parse `/proc/<pid>/io` cumulative byte counters (`rchar`, `wchar`, `read_bytes`, `write_bytes`).
 */
export function parseProcPidIo(raw: string): ProcPidIoEntry {
  const result: ProcPidIoEntry = {
    rchar: 0,
    wchar: 0,
    readBytes: 0,
    writeBytes: 0,
  };
  if (typeof raw !== 'string') {
    return result;
  }

  for (const line of raw.split(/\r?\n/)) {
    const match = /^([a-z_]+)\s*:\s*(\d+)/i.exec(line.trim());
    if (!match) {
      continue;
    }
    const key = match[1].toLowerCase();
    const val = Number.parseInt(match[2], 10);
    if (!Number.isFinite(val) || val < 0) {
      continue;
    }
    if (key === 'rchar') {
      result.rchar = val;
    } else if (key === 'wchar') {
      result.wchar = val;
    } else if (key === 'read_bytes') {
      result.readBytes = val;
    } else if (key === 'write_bytes') {
      result.writeBytes = val;
    }
  }

  return result;
}

async function sampleProcPidIoMap(
  procDir: string,
  pids: number[],
  readFileFn?: (filePath: string) => Promise<string>,
): Promise<Map<number, ProcPidIoEntry>> {
  const map = new Map<number, ProcPidIoEntry>();
  await Promise.all(
    pids.map(async (pid) => {
      const raw = await readTextSafe(path.join(procDir, String(pid), 'io'), readFileFn);
      if (raw !== null) {
        map.set(pid, parseProcPidIo(raw));
      }
    }),
  );
  return map;
}

async function scanProcStateAndDeletedFiles(
  procDir: string,
  pids: number[],
  deletedMinBytes: number,
  opts: OpsIoOptions,
): Promise<{ dStateProcesses: DStateProcess[]; deletedOpenFiles: DeletedOpenFile[] }> {
  const readFileFn = opts.readFileFn;
  const statFn = opts.statFn ?? ((p: string) => fs.stat(p));
  const readlinkFn = opts.readlinkFn ?? ((p: string) => fs.readlink(p));
  const readdirFn = opts.readdirFn ?? ((p: string) => fs.readdir(p));

  const dStateProcesses: DStateProcess[] = [];
  const deletedOpenFiles: DeletedOpenFile[] = [];

  for (const pid of pids) {
    const pidDir = path.join(procDir, String(pid));
    const statRaw = await readTextSafe(path.join(pidDir, 'stat'), readFileFn);
    const statInfo = statRaw ? parseProcPidStat(statRaw) : null;

    if (statInfo && statInfo.state === 'D') {
      const [wchanRaw, cmdlineRaw] = await Promise.all([
        readTextSafe(path.join(pidDir, 'wchan'), readFileFn),
        readTextSafe(path.join(pidDir, 'cmdline'), readFileFn),
      ]);
      const cmdline = cmdlineRaw ? normalizeCmdlineBytes(cmdlineRaw) : '';
      dStateProcesses.push({
        pid: statInfo.pid,
        ppid: statInfo.ppid,
        comm: statInfo.comm,
        cmdline: cmdline || statInfo.comm,
        wchan: wchanRaw ? sanitizeTerminalText(wchanRaw) : '-',
      });
    }

    const fdDir = path.join(pidDir, 'fd');
    let fds: string[];
    try {
      fds = await readdirFn(fdDir);
    } catch {
      continue;
    }

    let cachedComm: string | null = statInfo?.comm ?? null;
    for (const fd of fds) {
      const fdPath = path.join(fdDir, fd);
      let target: string;
      try {
        target = await readlinkFn(fdPath);
      } catch {
        continue;
      }
      if (!target.endsWith(' (deleted)')) {
        continue;
      }

      try {
        const st = await statFn(fdPath);
        if (st.size >= deletedMinBytes) {
          if (cachedComm === null) {
            const names = await readProcNames(procDir, pid, readFileFn);
            cachedComm = names.comm || names.cmdline || String(pid);
          }
          deletedOpenFiles.push({
            pid,
            fd,
            comm: cachedComm,
            path: sanitizeTerminalText(target),
            sizeBytes: st.size,
            sizeMB: round1(st.size / (1024 * 1024)),
          });
        }
      } catch {
        // Ignore vanished or inaccessible file descriptors
      }
    }
  }

  deletedOpenFiles.sort((a, b) => b.sizeBytes - a.sizeBytes);
  return { dStateProcesses, deletedOpenFiles };
}

async function handleBottleneckMode(opts: OpsIoOptions): Promise<ModuleResult<OpsIoBottleneckData>> {
  const intervalSec = opts.intervalSec ?? 1;
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
    throw new Error(`Invalid --interval value: "${String(opts.intervalSec)}" (must be > 0)`);
  }

  const procDir = opts.procDir ?? '/proc';
  const deletedMinMB = opts.deletedMinMB ?? DEFAULT_DELETED_MIN_MB;
  const deletedMinBytes = Math.max(1, deletedMinMB) * 1024 * 1024;
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const sleepFn = opts.sleepFn ?? defaultSleep;
  const intervalMs = Math.max(1, Math.round(intervalSec * 1000));

  const initialPids = await listProcPids(procDir);
  const ioSnap1 = await sampleProcPidIoMap(procDir, initialPids, opts.readFileFn);

  let diskSource: OpsIoBottleneckData['diskSource'] = 'unavailable';
  let diskRates: DiskIoRate[] = [];
  let measuredIoElapsedSec = intervalSec;

  const t1 = Date.now();
  if (await existsFn('iostat')) {
    const iostatRes = await runner('iostat', ['-xz', '1', '2'], {
      timeoutMs: 8000,
      env: C_ENV,
    });
    if (iostatRes.code === 0 && iostatRes.stdout.trim()) {
      const parsed = parseIostatOutput(iostatRes.stdout);
      if (parsed.length > 0) {
        diskSource = 'iostat';
        diskRates = parsed;
      }
    }
  }

  const diskstatsPath = path.join(procDir, 'diskstats');
  let diskstats1: ProcDiskstatEntry[] = [];
  if (diskSource === 'unavailable') {
    const raw1 = await readTextSafe(diskstatsPath, opts.readFileFn);
    diskstats1 = raw1 ? parseProcDiskstats(raw1) : [];
    if (diskstats1.length > 0 || ioSnap1.size > 0) {
      await sleepFn(intervalMs);
    }
    const raw2 = await readTextSafe(diskstatsPath, opts.readFileFn);
    const diskstats2 = raw2 ? parseProcDiskstats(raw2) : [];
    if (diskstats1.length > 0 && diskstats2.length > 0) {
      diskSource = 'proc-diskstats';
      diskRates = computeDiskIoRates(diskstats1, diskstats2, intervalSec);
    }
  } else if (ioSnap1.size > 0) {
    const elapsedMs = Date.now() - t1;
    if (elapsedMs < intervalMs * 0.5 && opts.sleepFn) {
      await sleepFn(intervalMs);
      measuredIoElapsedSec = intervalSec;
    } else if (elapsedMs >= 50) {
      measuredIoElapsedSec = elapsedMs / 1000;
    }
  }

  const latestPids = initialPids.length > 0 ? initialPids : await listProcPids(procDir);
  const ioSnap2 = await sampleProcPidIoMap(procDir, latestPids, opts.readFileFn);

  const ioRatesRaw: {
    pid: number;
    readBytesPerSec: number;
    writeBytesPerSec: number;
    rcharPerSec: number;
    wcharPerSec: number;
  }[] = [];

  for (const [pid, curr] of ioSnap2.entries()) {
    const prev = ioSnap1.get(pid);
    if (!prev) {
      continue;
    }
    const dRead = Math.max(0, curr.readBytes - prev.readBytes);
    const dWrite = Math.max(0, curr.writeBytes - prev.writeBytes);
    const dRchar = Math.max(0, curr.rchar - prev.rchar);
    const dWchar = Math.max(0, curr.wchar - prev.wchar);
    if (dRead + dWrite + dRchar + dWchar === 0) {
      continue;
    }
    ioRatesRaw.push({
      pid,
      readBytesPerSec: Math.round(dRead / measuredIoElapsedSec),
      writeBytesPerSec: Math.round(dWrite / measuredIoElapsedSec),
      rcharPerSec: Math.round(dRchar / measuredIoElapsedSec),
      wcharPerSec: Math.round(dWchar / measuredIoElapsedSec),
    });
  }

  ioRatesRaw.sort(
    (a, b) =>
      b.readBytesPerSec + b.writeBytesPerSec - (a.readBytesPerSec + a.writeBytesPerSec) ||
      b.rcharPerSec + b.wcharPerSec - (a.rcharPerSec + a.wcharPerSec),
  );

  const topIoProcesses: ProcessIoRate[] = await Promise.all(
    ioRatesRaw.slice(0, 10).map(async (item) => {
      const names = await readProcNames(procDir, item.pid, opts.readFileFn);
      return {
        pid: item.pid,
        comm: names.comm || String(item.pid),
        cmdline: names.cmdline || names.comm || String(item.pid),
        readBytesPerSec: item.readBytesPerSec,
        writeBytesPerSec: item.writeBytesPerSec,
        rcharPerSec: item.rcharPerSec,
        wcharPerSec: item.wcharPerSec,
      };
    }),
  );

  const { dStateProcesses, deletedOpenFiles } = await scanProcStateAndDeletedFiles(
    procDir,
    latestPids,
    deletedMinBytes,
    opts,
  );

  const findings: Finding[] = [];
  const nextSteps: NextStep[] = [];

  if (dStateProcesses.length > 0) {
    const severity = dStateProcesses.length >= 5 ? 'crit' : 'warn';
    const preview = dStateProcesses
      .slice(0, 5)
      .map((p) => `PID ${p.pid} (${p.comm}, wchan=${p.wchan})`)
      .join('; ');
    findings.push({
      severity,
      title: `发现 ${dStateProcesses.length} 个 D 状态 (不可中断 IO 睡眠) 进程`,
      detail: preview,
      nextCommand: `ps -eo pid,stat,wchan:24,comm | grep ' D '`,
    });
  }

  for (const disk of diskRates) {
    if (disk.awaitMs >= 50 || disk.utilPercent >= 90) {
      findings.push({
        severity: 'crit',
        title: `磁盘 ${disk.device} 严重饱和/高延迟`,
        detail: `await=${disk.awaitMs}ms, %util=${disk.utilPercent}%, 读 ${disk.readMBps} MB/s, 写 ${disk.writeMBps} MB/s`,
      });
    } else if (disk.awaitMs >= 20 || disk.utilPercent >= 80) {
      findings.push({
        severity: 'warn',
        title: `磁盘 ${disk.device} IO 负载或延迟偏高`,
        detail: `await=${disk.awaitMs}ms, %util=${disk.utilPercent}%, 读 ${disk.readMBps} MB/s, 写 ${disk.writeMBps} MB/s`,
      });
    }
  }

  for (const ghost of deletedOpenFiles) {
    findings.push({
      severity: ghost.sizeMB >= 1024 ? 'crit' : 'warn',
      title: `发现幽灵已删除大文件占用 (${ghost.sizeMB} MB)`,
      detail: `PID ${ghost.pid} (${ghost.comm}) 仍持有已删除文件句柄 ${ghost.path} (${ghost.sizeMB} MB)，重启对应进程或截断 fd 可释放空间`,
      nextCommand: `ls -l /proc/${ghost.pid}/fd/${ghost.fd}`,
    });
  }

  if (
    diskSource === 'unavailable' &&
    dStateProcesses.length === 0 &&
    topIoProcesses.length === 0 &&
    deletedOpenFiles.length === 0
  ) {
    findings.push({
      severity: 'warn',
      title: '当前环境缺少 iostat 与 /proc 统计接口',
      detail: '无法采集 Linux 块设备与进程 IO 数据（可能运行在非 Linux 主机或受限容器内）。',
    });
  } else if (findings.length === 0) {
    findings.push({
      severity: 'ok',
      title: '磁盘 IO 与阻塞状态正常',
      detail: `监控 ${diskRates.length} 个块设备 (${diskSource})，无 D 状态进程，无 >= ${deletedMinMB}MB 幽灵已删除句柄。`,
    });
  }

  nextSteps.push(
    { label: '查看磁盘容量、inode 与 CPU/内存总览', command: 'ant-eyes sys status' },
    { label: '排查异常高占用或隐藏执行进程', command: 'ant-eyes ops threat' },
  );
  const wholeDisk = diskRates.find((d) => /^(?:sd[a-z]+|vd[a-z]+|nvme\d+n\d+)$/.test(d.device));
  if (wholeDisk) {
    nextSteps.push({
      label: `检查磁盘 /dev/${wholeDisk.device} SMART 健康状态`,
      command: `ant-eyes ops io --mode smart --device /dev/${wholeDisk.device}`,
    });
  }

  return {
    title: 'IO 阻塞定位与磁盘吞吐排查 (ops io)',
    summary: `来源: ${diskSource} | 设备 ${diskRates.length} 个 | D状态进程 ${dStateProcesses.length} 个 | 高IO进程 ${topIoProcesses.length} 个 | 幽灵大文件 ${deletedOpenFiles.length} 个`,
    data: {
      mode: 'bottleneck',
      diskSource,
      dStateProcesses,
      diskRates,
      topIoProcesses,
      deletedOpenFiles,
    },
    findings,
    nextSteps,
  };
}

function parseSmartOutput(stdout: string): {
  healthStatus: 'PASSED' | 'FAILED' | 'UNKNOWN';
  temperatureC: number | null;
  attributes: SmartAttrSummary[];
} {
  let healthStatus: 'PASSED' | 'FAILED' | 'UNKNOWN' = 'UNKNOWN';
  if (/overall-health.*:\s*PASSED|SMART Health Status:\s*OK/i.test(stdout)) {
    healthStatus = 'PASSED';
  } else if (/overall-health.*:\s*FAILED|SMART Health Status:\s*FAILED/i.test(stdout)) {
    healthStatus = 'FAILED';
  }

  let temperatureC: number | null = null;
  const attributes: SmartAttrSummary[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    const attrMatch = /^\s*(\d+)\s+(\S+)\s+0x[0-9a-f]+\s+\d+\s+\d+\s+\d+\s+\S+\s+\S+\s+\S+\s+(.+)$/i.exec(
      line,
    );
    if (attrMatch) {
      const [, id, name, rawValue] = attrMatch;
      attributes.push({
        id,
        name: sanitizeTerminalText(name),
        rawValue: sanitizeTerminalText(rawValue),
      });
      if (/temperature/i.test(name)) {
        const tempNum = Number.parseInt(rawValue.trim().split(/\s+/)[0], 10);
        if (Number.isFinite(tempNum)) {
          temperatureC = tempNum;
        }
      }
      continue;
    }

    const nvmeTemp = /^Temperature:\s*(\d+)\s*Celsius/i.exec(line.trim());
    if (nvmeTemp) {
      temperatureC = Number.parseInt(nvmeTemp[1], 10);
    }
  }

  return { healthStatus, temperatureC, attributes };
}

async function handleSmartMode(opts: OpsIoOptions): Promise<ModuleResult<OpsIoSmartData>> {
  const device = opts.device?.trim() ?? '';
  if (!DEVICE_PATH_RE.test(device)) {
    throw new Error(
      `Invalid or missing --device "${opts.device ?? ''}" (must match /^\\/dev\\/[a-zA-Z0-9_-]+$/, e.g. /dev/sda)`,
    );
  }

  const plannedCommand = `smartctl -H -A ${device}`;
  if (opts.dryRun) {
    return {
      title: `磁盘 SMART 健康检查 (${device})`,
      summary: `[DRY-RUN] 预览只读 SMART 检查命令: ${plannedCommand}`,
      data: {
        mode: 'smart',
        device,
        dryRun: true,
        plannedCommand,
      },
      findings: [
        {
          severity: 'ok',
          title: '预览模式未执行实际检测',
          detail: `拟执行只读命令: ${plannedCommand}`,
        },
      ],
      nextSteps: [],
    };
  }

  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const platform =
    opts.platform ?? (await detectPlatform({ runner, commandExists: existsFn }));
  const ensureFn = opts.ensureCommandFn ?? ensureCommand;

  const dep = await ensureFn('smartctl', {
    platform,
    global: opts,
    confirm: opts.confirm,
    runner,
    commandExistsFn: existsFn,
  });

  if (dep.status !== 'present' && dep.status !== 'installed' && dep.status !== 'mirror-switched-and-installed') {
    return {
      title: `磁盘 SMART 健康检查 (${device})`,
      summary: `缺少 smartctl (${dep.status})`,
      data: {
        mode: 'smart',
        device,
        plannedCommand,
        dependencyStatus: dep.status,
      },
      findings: [
        {
          severity: 'warn',
          title: '未完成 smartmontools (smartctl) 依赖准备',
          detail: dep.hint ?? dep.actions.join('; ') ?? `依赖状态: ${dep.status}`,
        },
      ],
      nextSteps: dep.hint
        ? [{ label: '导入离线仓库包', command: 'ant-eyes sys repo --load-offline /opt/ant-eyes/offline-repo' }]
        : [],
    };
  }

  const res = await runner('smartctl', ['-H', '-A', device], { timeoutMs: 15000, env: C_ENV });
  const combined = sanitizeTerminalText(`${res.stdout}\n${res.stderr}`.trim());
  if (res.code !== 0 && !/SMART/i.test(res.stdout)) {
    return {
      title: `磁盘 SMART 健康检查 (${device})`,
      summary: `smartctl 执行失败 (exit=${res.code})`,
      data: {
        mode: 'smart',
        device,
        plannedCommand,
        rawOutput: combined,
        dependencyStatus: dep.status,
      },
      findings: [
        {
          severity: 'crit',
          title: `读取 ${device} SMART 信息失败`,
          detail: combined || `smartctl exited with code ${res.code}（虚拟化云盘或非 root 权限可能不支持 SMART）`,
        },
      ],
      nextSteps: [],
    };
  }

  const parsed = parseSmartOutput(res.stdout);
  const findings: Finding[] = [];
  if (parsed.healthStatus === 'FAILED') {
    findings.push({
      severity: 'crit',
      title: `${device} SMART 健康检查 FAILED`,
      detail: '硬件自检报告故障，请立即备份数据并安排换盘！',
    });
  } else {
    const warnAttrs = parsed.attributes.filter(
      (a) =>
        /Reallocated_Sector_Ct|Current_Pending_Sector|Offline_Uncorrectable/i.test(a.name) &&
        Number.parseInt(a.rawValue.split(/\s+/)[0], 10) > 0,
    );
    if (warnAttrs.length > 0) {
      findings.push({
        severity: 'warn',
        title: `${device} 存在异常坏道/重映射计数`,
        detail: warnAttrs.map((a) => `${a.name}=${a.rawValue}`).join(', '),
      });
    } else {
      findings.push({
        severity: parsed.healthStatus === 'PASSED' ? 'ok' : 'warn',
        title: `${device} SMART 状态: ${parsed.healthStatus}`,
        detail:
          parsed.temperatureC !== null
            ? `健康状态 ${parsed.healthStatus} | 当前温度 ${parsed.temperatureC}°C | 属性 ${parsed.attributes.length} 项`
            : `健康状态 ${parsed.healthStatus} | 属性 ${parsed.attributes.length} 项`,
      });
    }
  }

  return {
    title: `磁盘 SMART 健康检查 (${device})`,
    summary: `设备 ${device}: SMART ${parsed.healthStatus}`,
    data: {
      mode: 'smart',
      device,
      plannedCommand,
      healthStatus: parsed.healthStatus,
      temperatureC: parsed.temperatureC,
      attributes: parsed.attributes,
      rawOutput: sanitizeTerminalText(res.stdout),
      dependencyStatus: dep.status,
    },
    findings,
    nextSteps: [{ label: '返回无损 IO 阻塞排查', command: 'ant-eyes ops io' }],
  };
}

async function handleFioMode(opts: OpsIoOptions): Promise<ModuleResult<OpsIoFioData>> {
  const targetDirRaw = opts.targetDir === undefined ? '/tmp' : opts.targetDir.trim();
  if (!validateSafePath(targetDirRaw) || /\s/.test(targetDirRaw)) {
    throw new Error(`Unsafe --target-dir path for fio benchmark: "${opts.targetDir ?? ''}"`);
  }
  const targetDir = path.posix.normalize(targetDirRaw).replace(/\/+$/, '') || '/';
  if (!validateSafePath(targetDir)) {
    throw new Error(`Unsafe --target-dir path for fio benchmark: "${targetDir}"`);
  }

  const fioSizeMB = opts.fioSizeMB ?? 64;
  const fioRuntimeSec = opts.fioRuntimeSec ?? 10;
  const testFile = path.posix.join(
    targetDir,
    `.ant-eyes-fio-bench-${process.pid}-${Date.now()}.tmp`,
  );
  const fioArgs = [
    '--name=ant-eyes-bench',
    `--filename=${testFile}`,
    '--rw=randrw',
    '--bs=4k',
    `--size=${fioSizeMB}M`,
    '--numjobs=1',
    '--iodepth=1',
    '--ioengine=psync',
    `--runtime=${fioRuntimeSec}`,
    '--time_based',
    '--group_reporting',
  ];
  const plannedCommand = `fio ${fioArgs.join(' ')}`;
  const liveIoWarning =
    `警告：fio 基准压测会在 ${targetDir} 创建临时文件并产生真实随机读写 IO 负载，可能明显影响线上业务磁盘性能！`;

  if (opts.dryRun) {
    return {
      title: `FIO 磁盘基准压测 (${targetDir})`,
      summary: `[DRY-RUN] 预览 fio 压测命令 (未写入磁盘)`,
      data: {
        mode: 'fio',
        targetDir,
        testFile,
        dryRun: true,
        plannedCommand,
      },
      findings: [
        {
          severity: 'warn',
          title: '压测影响线上 IO 提示 (Dry-Run 预览)',
          detail: `${liveIoWarning} 拟执行命令: ${plannedCommand} (测试完毕后自动清理 ${testFile})`,
        },
      ],
      nextSteps: [],
    };
  }

  const approved = opts.yes
    ? true
    : opts.confirm
      ? await opts.confirm(`${liveIoWarning}\n拟执行: ${plannedCommand}\n确认执行?`)
      : false;

  if (!approved) {
    return {
      title: `FIO 磁盘基准压测 (${targetDir})`,
      summary: '操作已取消 (未获二次确认)',
      data: {
        mode: 'fio',
        targetDir,
        testFile,
        cancelled: true,
        plannedCommand,
      },
      findings: [
        {
          severity: 'warn',
          title: '已取消 FIO 压测（未产生任何磁盘写入）',
          detail: `${liveIoWarning} 如需非交互执行请显式传入 --yes。`,
        },
      ],
      nextSteps: [],
    };
  }

  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const platform =
    opts.platform ?? (await detectPlatform({ runner, commandExists: existsFn }));
  const ensureFn = opts.ensureCommandFn ?? ensureCommand;
  const removeFileFn =
    opts.removeFileFn ?? ((p: string) => fs.rm(p, { force: true }).catch(() => {}));

  const dep = await ensureFn('fio', {
    platform,
    global: opts,
    confirm: opts.confirm,
    runner,
    commandExistsFn: existsFn,
  });

  if (dep.status !== 'present' && dep.status !== 'installed' && dep.status !== 'mirror-switched-and-installed') {
    return {
      title: `FIO 磁盘基准压测 (${targetDir})`,
      summary: `缺少 fio (${dep.status})`,
      data: {
        mode: 'fio',
        targetDir,
        testFile,
        plannedCommand,
        dependencyStatus: dep.status,
      },
      findings: [
        {
          severity: 'warn',
          title: '未完成 fio 依赖准备',
          detail: dep.hint ?? dep.actions.join('; ') ?? `依赖状态: ${dep.status}`,
        },
      ],
      nextSteps: dep.hint
        ? [{ label: '导入离线仓库包', command: 'ant-eyes sys repo --load-offline /opt/ant-eyes/offline-repo' }]
        : [],
    };
  }

  let res;
  try {
    res = await runner('fio', fioArgs, {
      timeoutMs: (fioRuntimeSec + 30) * 1000,
      env: C_ENV,
    });
  } finally {
    await removeFileFn(testFile);
  }

  const readMatch = /^\s*read:\s*(.+)$/im.exec(res.stdout);
  const writeMatch = /^\s*write:\s*(.+)$/im.exec(res.stdout);
  const readSummary = readMatch ? sanitizeTerminalText(readMatch[1]) : undefined;
  const writeSummary = writeMatch ? sanitizeTerminalText(writeMatch[1]) : undefined;

  if (res.code !== 0) {
    return {
      title: `FIO 磁盘基准压测 (${targetDir})`,
      summary: `fio 压测执行失败 (exit=${res.code})，临时文件已清理`,
      data: {
        mode: 'fio',
        targetDir,
        testFile,
        plannedCommand,
        exitCode: res.code,
        rawOutput: sanitizeTerminalText(res.stderr || res.stdout),
        dependencyStatus: dep.status,
      },
      findings: [
        {
          severity: 'crit',
          title: 'FIO 压测执行失败',
          detail: sanitizeTerminalText(res.stderr || res.stdout) || `fio exited with code ${res.code}`,
        },
      ],
      nextSteps: [],
    };
  }

  return {
    title: `FIO 磁盘基准压测 (${targetDir})`,
    summary: `fio 压测完成 (已自动清理临时文件 ${testFile})`,
    data: {
      mode: 'fio',
      targetDir,
      testFile,
      plannedCommand,
      exitCode: res.code,
      readSummary,
      writeSummary,
      rawOutput: sanitizeTerminalText(res.stdout),
      dependencyStatus: dep.status,
    },
    findings: [
      {
        severity: 'ok',
        title: `FIO 4K 随机读写压测完成 (${targetDir})`,
        detail: [readSummary ? `Read: ${readSummary}` : '', writeSummary ? `Write: ${writeSummary}` : '']
          .filter(Boolean)
          .join(' | ') || '已完成基准测试并清理临时压测文件。',
      },
    ],
    nextSteps: [{ label: '返回无损 IO 阻塞排查', command: 'ant-eyes ops io' }],
  };
}

/**
 * Operations IO troubleshooting (`ant-eyes ops io`):
 * - `bottleneck` (default, strictly read-only): D-state PIDs, `iostat` or `/proc/diskstats` fallback,
 *   Top 10 high-IO processes via `/proc/<pid>/io`, and ghost `(deleted)` open files >= 50MB.
 * - `smart`: read-only SMART check via `ensureCommand('smartctl')`.
 * - `fio`: explicit live-IO warning + consent-gated benchmark with temp file cleanup.
 */
export async function runOpsIo(opts: OpsIoOptions = {}): Promise<ModuleResult<OpsIoData>> {
  const mode = opts.mode ?? 'bottleneck';
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid --mode "${String(opts.mode)}" (allowed: bottleneck | smart | fio)`);
  }

  if (mode === 'smart') {
    return handleSmartMode(opts);
  }
  if (mode === 'fio') {
    return handleFioMode(opts);
  }
  return handleBottleneckMode(opts);
}
