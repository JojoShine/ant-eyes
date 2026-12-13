import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { commandExists, runCommand } from '../../core/exec.js';
import type {
  CommandRunner,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../core/types.js';
import {
  C_ENV,
  isModifiedWithinDays,
  listProcPids,
  normalizeCmdlineBytes,
  parseProcPidStat,
  readTextSafe,
  sanitizeTerminalText,
  splitHostPort,
} from './common.js';

export interface ThreatProcessEntry {
  pid: number;
  ppid: number;
  cpu: number;
  comm: string;
  cmdline: string;
  exe?: string;
  user?: string;
}

export interface ThreatConnectionEntry {
  pid: number | null;
  remoteIp: string;
  remotePort: number;
  localPort?: number;
  process?: string;
}

export interface ThreatSystemdServiceEntry {
  path: string;
  mtimeMs: number;
}

export interface ThreatAuthorizedKeyEntry {
  path: string;
  mtimeMs?: number;
  lines: string[];
}

export interface ThreatSuidBinaryEntry {
  path: string;
  mtimeMs: number;
}

export interface ThreatSnapshot {
  processes: ThreatProcessEntry[];
  connections: ThreatConnectionEntry[];
  crontabs: string[];
  ldPreload?: string;
  systemdServices?: ThreatSystemdServiceEntry[];
  authorizedKeys?: ThreatAuthorizedKeyEntry[];
  suidBinaries?: ThreatSuidBinaryEntry[];
  nowMs?: number;
  cpuWhitelist?: string[];
}

export interface OpsThreatOptions extends GlobalOptions {
  procDir?: string;
  ldPreloadPath?: string;
  crontabFiles?: string[];
  cronDirs?: string[];
  systemdDir?: string;
  authorizedKeyPaths?: string[];
  suidScanDirs?: string[];
  suidMaxPerDir?: number;
  nowMs?: number;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  readFileFn?: (filePath: string) => Promise<string>;
}

const DEFAULT_CPU_WHITELIST = new Set([
  'gzip',
  'pigz',
  'bzip2',
  'xz',
  'zstd',
  'tar',
  'rsync',
  'gcc',
  'g++',
  'cc1',
  'cc1plus',
  'rustc',
  'clang',
]);

const STANDARD_SUID_NAMES = new Set([
  'sudo',
  'su',
  'passwd',
  'chsh',
  'chfn',
  'gpasswd',
  'newgrp',
  'mount',
  'umount',
  'ping',
  'ping6',
  'pkexec',
  'polkit-agent-helper-1',
  'ssh-keysign',
  'dbus-daemon-launch-helper',
  'unix_chkpwd',
  'fusermount',
  'fusermount3',
  'crontab',
  'at',
  'chage',
  'expiry',
  'wall',
  'write',
  'pam_timestamp_check',
  'pt_chown',
  'mount.nfs',
  'mount.cifs',
]);

const SUSPICIOUS_EXEC_PREFIX_RE = /^(?:\/tmp|\/dev\/shm|\/var\/tmp)\//;
const FAKE_KTHREAD_RE = /^\[.+\]$/;
const TRUNCATED_KTHREAD_RE = /^\[.+/;
const MINER_KEYWORD_RE =
  /(?:\b(?:xmrig|minerd|cpuminer|kdevtmpfsi|kinsing|moneroocean|nanominer)\b|stratum\+(?:tcp|ssl)|--donate-level\b|--coin\b)/i;
export const THREAT_POOL_PORTS = new Set([3333, 4444, 5555, 7777, 14444, 33333]);

const CRON_CURL_SH_RE = /\bcurl\b[^\n]*\|\s*(?:\/[\w/.-]+\/)?(?:ba)?sh\b/i;
const CRON_WGET_SH_RE = /\bwget\b[^\n]*\|\s*(?:\/[\w/.-]+\/)?(?:ba)?sh\b/i;
const CRON_BASE64_DECODE_RE = /\bbase64\s+(?:-d|--decode)\b/i;
const CRON_TMP_EXEC_RE = /(?:^|[\s"'=])(?:\/tmp|\/dev\/shm|\/var\/tmp)\//;

const AUTH_KEY_SUSPICIOUS_CMD_RE =
  /command\s*=\s*"[^"]*(?:curl|wget|bash|\bsh\b|python|perl|\bnc\b|base64|\/tmp\/|\/dev\/shm\/)/i;

function extractExecutableToken(cmdline: string): string {
  const trimmed = cmdline.trim();
  if (!trimmed) {
    return '';
  }
  const first = trimmed.split(/\s+/)[0] ?? '';
  return first.replace(/["']/g, '');
}

function matchFakeKernelThread(
  p: ThreatProcessEntry,
  cleanComm: string,
  cmdBin: string,
): string | null {
  if (p.ppid === 2 || p.pid === 2) {
    return null;
  }
  if (
    FAKE_KTHREAD_RE.test(cleanComm) ||
    (cleanComm.length === 15 && TRUNCATED_KTHREAD_RE.test(cleanComm))
  ) {
    return cleanComm;
  }
  if (FAKE_KTHREAD_RE.test(cmdBin)) {
    return cmdBin;
  }
  return null;
}

/** Check whether a process triggers any suspicious-process or miner-keyword rule. */
export function isSuspiciousThreatProcess(p: ThreatProcessEntry): boolean {
  const cleanComm = sanitizeTerminalText(p.comm);
  const cleanCmdline = sanitizeTerminalText(p.cmdline);
  const cleanExe = sanitizeTerminalText(p.exe ?? '');
  const exeNoDeleted = cleanExe.replace(/\s*\(deleted\)\s*$/i, '').trim();
  const cmdBin = extractExecutableToken(cleanCmdline);
  return (
    p.cpu > 80 ||
    /\(deleted\)\s*$/i.test(cleanExe) ||
    SUSPICIOUS_EXEC_PREFIX_RE.test(exeNoDeleted) ||
    SUSPICIOUS_EXEC_PREFIX_RE.test(cmdBin) ||
    matchFakeKernelThread(p, cleanComm, cmdBin) !== null ||
    MINER_KEYWORD_RE.test(`${cleanComm} ${cleanCmdline}`)
  );
}

function buildProcessEvidence(p: ThreatProcessEntry): string {
  const comm = sanitizeTerminalText(p.comm) || '-';
  const exe = sanitizeTerminalText(p.exe ?? '') || '-';
  const cmdline = sanitizeTerminalText(p.cmdline) || '-';
  return `PID=${p.pid}, PPID=${p.ppid}, CPU=${p.cpu}%, comm=${comm}, exe=${exe}, cmd="${cmdline}"`;
}

function manualProcessCommand(pid: number): string {
  return `ls -l /proc/${pid}/exe && ss -tunp | grep ${pid} # 确认恶意后可先冻结: kill -STOP ${pid}`;
}

/**
 * Pure-function read-only threat rule evaluator covering:
 * 1) Suspicious process behaviors (CPU > 80%, `(deleted)` exe, `/tmp|/dev/shm|/var/tmp`, fake `[kthread]`),
 * 2) Miner keywords & outbound mining pool ports,
 * 3) Persistence backdoors (suspicious crontab, `/etc/ld.so.preload`, recent systemd services,
 *    suspicious/recent `authorized_keys`, recent unexpected SUID binaries).
 * Never terminates processes or deletes files.
 */
export function evaluateThreatSnapshot(snapshot: ThreatSnapshot): {
  findings: Finding[];
  nextSteps: NextStep[];
} {
  const findings: Finding[] = [];
  const nextSteps: NextStep[] = [];
  const seenSteps = new Set<string>();

  const addNextStep = (label: string, command: string) => {
    if (!seenSteps.has(command)) {
      seenSteps.add(command);
      nextSteps.push({ label, command });
    }
  };

  const nowMs = snapshot.nowMs ?? Date.now();
  const whitelist = snapshot.cpuWhitelist
    ? new Set(snapshot.cpuWhitelist.map((s) => s.toLowerCase()))
    : DEFAULT_CPU_WHITELIST;

  const procByPid = new Map<number, ThreatProcessEntry>();
  for (const p of snapshot.processes) {
    procByPid.set(p.pid, p);
  }

  for (const p of snapshot.processes) {
    const cleanComm = sanitizeTerminalText(p.comm);
    const cleanCmdline = sanitizeTerminalText(p.cmdline);
    const cleanExe = sanitizeTerminalText(p.exe ?? '');
    const exeNoDeleted = cleanExe.replace(/\s*\(deleted\)\s*$/i, '').trim();
    const cmdBin = extractExecutableToken(cleanCmdline);
    const evidence = buildProcessEvidence(p);
    const hintCmd = manualProcessCommand(p.pid);

    // 1a. Non-whitelisted process with CPU > 80% (MEDIUM / warn)
    const baseComm = path.posix.basename(cleanComm || cmdBin).toLowerCase();
    if (p.cpu > 80 && !whitelist.has(baseComm)) {
      findings.push({
        severity: 'warn',
        title: `高 CPU 占用非白名单进程 (PID ${p.pid}: ${cleanComm || cmdBin})`,
        detail: `${evidence}`,
        nextCommand: `kill -STOP ${p.pid}`,
      });
    }

    // 1b. /proc/<pid>/exe pointing to (deleted) (HIGH / crit)
    if (/\(deleted\)\s*$/i.test(cleanExe)) {
      findings.push({
        severity: 'crit',
        title: `进程可执行文件已被删除仍在内存中运行 (PID ${p.pid})`,
        detail: `${evidence}`,
        nextCommand: hintCmd,
      });
      addNextStep(`冻结并核查被删除可执行进程 PID ${p.pid}`, `kill -STOP ${p.pid}`);
    }

    // 1c. Executable path in /tmp/, /dev/shm/, /var/tmp/ (HIGH / crit)
    if (
      SUSPICIOUS_EXEC_PREFIX_RE.test(exeNoDeleted) ||
      SUSPICIOUS_EXEC_PREFIX_RE.test(cmdBin)
    ) {
      findings.push({
        severity: 'crit',
        title: `进程从临时高危目录 (/tmp /dev/shm /var/tmp) 启动 (PID ${p.pid})`,
        detail: `${evidence}`,
        nextCommand: hintCmd,
      });
      addNextStep(`排查临时目录启动进程 PID ${p.pid}`, `ls -l /proc/${p.pid}/exe`);
    }

    // 1d. Fake kernel thread (incl. Linux 15-char comm truncation and argv[0]-only spoofing) with ppid !== 2 && pid !== 2 (HIGH / crit)
    const fakeKthreadLabel = matchFakeKernelThread(p, cleanComm, cmdBin);
    if (fakeKthreadLabel) {
      findings.push({
        severity: 'crit',
        title: `疑似伪装内核线程进程 ${fakeKthreadLabel} (PID ${p.pid}, PPID=${p.ppid} != 2)`,
        detail: `${evidence}`,
        nextCommand: hintCmd,
      });
      addNextStep(`冻结伪装内核线程 PID ${p.pid}`, `kill -STOP ${p.pid}`);
    }

    // 2a. Miner keywords in cmdline or comm (HIGH / crit)
    const combinedText = `${cleanComm} ${cleanCmdline}`;
    if (MINER_KEYWORD_RE.test(combinedText)) {
      findings.push({
        severity: 'crit',
        title: `进程命中挖矿木马/矿池特征关键词 (PID ${p.pid})`,
        detail: `${evidence}`,
        nextCommand: hintCmd,
      });
      addNextStep(`暂停并采样疑似挖矿进程 PID ${p.pid}`, `kill -STOP ${p.pid}`);
    }
  }

  // 2b. Outbound connections to common mining pool ports (HIGH / crit)
  for (const conn of snapshot.connections) {
    if (!THREAT_POOL_PORTS.has(conn.remotePort)) {
      continue;
    }
    const cleanIp = sanitizeTerminalText(conn.remoteIp);
    const proc = conn.pid !== null ? procByPid.get(conn.pid) : undefined;
    const procDesc = proc
      ? buildProcessEvidence(proc)
      : `PID=${conn.pid ?? 'unknown'}, process=${sanitizeTerminalText(conn.process ?? '-') || '-'}`;
    const remoteAddr = `${cleanIp}:${conn.remotePort}`;
    const grepTarget = conn.pid !== null ? String(conn.pid) : remoteAddr;
    findings.push({
      severity: 'crit',
      title: `检测到疑似连接常见矿池端口 (${remoteAddr})`,
      detail: `外连目标 ${remoteAddr} | ${procDesc}`,
      nextCommand:
        conn.pid !== null
          ? `ss -tunp | grep ${conn.pid} # 人工核验后可冻结: kill -STOP ${conn.pid}`
          : `ss -tunp | grep ${grepTarget}`,
    });
    if (conn.pid !== null) {
      addNextStep(`查看矿池外连进程 PID ${conn.pid} 网络句柄`, `ss -tunp | grep ${conn.pid}`);
    }
  }

  // 3a. Suspicious crontab entries (HIGH / crit)
  for (const rawCron of snapshot.crontabs) {
    const trimmed = sanitizeTerminalText(rawCron);
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    if (
      CRON_CURL_SH_RE.test(trimmed) ||
      CRON_WGET_SH_RE.test(trimmed) ||
      CRON_BASE64_DECODE_RE.test(trimmed) ||
      CRON_TMP_EXEC_RE.test(trimmed)
    ) {
      findings.push({
        severity: 'crit',
        title: '发现可疑持久化定时任务 (Crontab)',
        detail: `可疑条目: ${trimmed}`,
        nextCommand: 'crontab -l && ls -la /etc/cron.d /var/spool/cron',
      });
      addNextStep('人工核验定时任务与系统 cron 目录', 'crontab -l');
    }
  }

  // 3b. Non-empty /etc/ld.so.preload (HIGH / crit)
  if (snapshot.ldPreload) {
    const activeLines = snapshot.ldPreload
      .split(/\r?\n/)
      .map((l) => sanitizeTerminalText(l))
      .filter((l) => l.length > 0 && !l.startsWith('#'));
    if (activeLines.length > 0) {
      findings.push({
        severity: 'crit',
        title: '/etc/ld.so.preload 存在非空动态库预加载配置',
        detail: `内容: ${activeLines.join('; ')}`,
        nextCommand: 'cat /etc/ld.so.preload',
      });
      addNextStep('核查 /etc/ld.so.preload 劫持文件', 'cat /etc/ld.so.preload');
    }
  }

  // 3c. Recently modified /etc/systemd/system/*.service within 7 days (MEDIUM / warn)
  for (const svc of snapshot.systemdServices ?? []) {
    if (isModifiedWithinDays(svc.mtimeMs, nowMs, 7)) {
      const cleanPath = sanitizeTerminalText(svc.path);
      findings.push({
        severity: 'warn',
        title: '近 7 天内存在新修改的 systemd 服务单元',
        detail: `服务文件 ${cleanPath} 修改时间 ${new Date(svc.mtimeMs).toISOString()}`,
        nextCommand: `systemctl cat ${path.posix.basename(cleanPath)}`,
      });
    }
  }

  // 3d. Suspicious authorized_keys entries or recently modified authorized_keys (MEDIUM / warn)
  for (const ak of snapshot.authorizedKeys ?? []) {
    const cleanPath = sanitizeTerminalText(ak.path);
    const badLine = ak.lines
      .map((l) => sanitizeTerminalText(l))
      .find((l) => l.length > 0 && !l.startsWith('#') && AUTH_KEY_SUSPICIOUS_CMD_RE.test(l));

    if (badLine) {
      findings.push({
        severity: 'warn',
        title: `SSH authorized_keys 包含可疑 forced command`,
        detail: `文件 ${cleanPath}: ${badLine.slice(0, 140)}`,
        nextCommand: `cat ${cleanPath}`,
      });
    } else if (ak.mtimeMs !== undefined && isModifiedWithinDays(ak.mtimeMs, nowMs, 7)) {
      findings.push({
        severity: 'warn',
        title: 'SSH authorized_keys 近 7 天内发生变更',
        detail: `文件 ${cleanPath} 修改时间 ${new Date(ak.mtimeMs).toISOString()}`,
        nextCommand: `cat ${cleanPath}`,
      });
    }
  }

  // 3e. Recently modified unexpected SUID binaries (MEDIUM / warn)
  for (const suid of snapshot.suidBinaries ?? []) {
    const cleanPath = sanitizeTerminalText(suid.path);
    const base = path.posix.basename(cleanPath);
    const inTempOrHome = /^(?:\/tmp|\/dev\/shm|\/var\/tmp|\/home)\//.test(cleanPath);
    const isRecentUnexpected =
      isModifiedWithinDays(suid.mtimeMs, nowMs, 7) && !STANDARD_SUID_NAMES.has(base);

    if (inTempOrHome || isRecentUnexpected) {
      findings.push({
        severity: 'warn',
        title: '发现异常或近期修改的 SUID 特权二进制文件',
        detail: `路径 ${cleanPath} (mtime=${new Date(suid.mtimeMs).toISOString()})`,
        nextCommand: `ls -la ${cleanPath}`,
      });
    }
  }

  if (findings.length === 0) {
    findings.push({
      severity: 'ok',
      title: '未发现挖矿木马、异常隐藏执行或持久化后门特征',
      detail: `已只读检查 ${snapshot.processes.length} 个进程、${snapshot.connections.length} 条网络连接与 ${snapshot.crontabs.length} 条定时任务规则。`,
    });
  } else {
    addNextStep('审计 SSH 登录与 sudo 提权来源', 'ant-eyes ops audit');
    addNextStep('查看实时外连对端 IP 与网卡速率', 'ant-eyes ops traffic --once');
  }

  return { findings, nextSteps };
}

function parsePsArgsOutput(
  raw: string,
  hasCpuCol = true,
): Map<number, { ppid: number; cpu: number; user: string; cmdline: string }> {
  const map = new Map<number, { ppid: number; cpu: number; user: string; cmdline: string }>();
  const minCols = hasCpuCol ? 5 : 4;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^PID\s+/i.test(trimmed)) {
      continue;
    }
    const cols = trimmed.split(/\s+/);
    if (cols.length < minCols) {
      continue;
    }
    const pid = Number.parseInt(cols[0], 10);
    const ppid = Number.parseInt(cols[1], 10);
    const cpu = hasCpuCol ? Number.parseFloat(cols[2]) : 0;
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(cpu)) {
      continue;
    }
    const user = sanitizeTerminalText(cols[hasCpuCol ? 3 : 2]);
    const cmdline = sanitizeTerminalText(cols.slice(hasCpuCol ? 4 : 3).join(' '));
    map.set(pid, { ppid, cpu, user, cmdline });
  }
  return map;
}

function parsePsCommOutput(raw: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^PID\s+/i.test(trimmed)) {
      continue;
    }
    const m = /^(\d+)\s+(.+)$/.exec(trimmed);
    if (!m) {
      continue;
    }
    const pid = Number.parseInt(m[1], 10);
    if (Number.isFinite(pid)) {
      map.set(pid, sanitizeTerminalText(m[2]));
    }
  }
  return map;
}

async function collectProcesses(
  procDir: string,
  runner: CommandRunner,
  existsFn: (bin: string) => Promise<boolean>,
  readFileFn?: (p: string) => Promise<string>,
): Promise<ThreatProcessEntry[]> {
  let psArgsMap = new Map<number, { ppid: number; cpu: number; user: string; cmdline: string }>();
  let psCommMap = new Map<number, string>();

  if (await existsFn('ps')) {
    let argsRes = await runner('ps', ['-eo', 'pid=,ppid=,%cpu=,user=,args='], {
      timeoutMs: 4000,
      env: C_ENV,
    });
    let hasCpuCol = true;
    if (argsRes.code !== 0) {
      argsRes = await runner('ps', ['-eo', 'pid,ppid,%cpu,user,args'], {
        timeoutMs: 4000,
        env: C_ENV,
      });
    }
    if (argsRes.code !== 0) {
      hasCpuCol = false;
      argsRes = await runner('ps', ['-eo', 'pid,ppid,user,args'], {
        timeoutMs: 4000,
        env: C_ENV,
      });
    }
    if (argsRes.code === 0 && argsRes.stdout) {
      psArgsMap = parsePsArgsOutput(argsRes.stdout, hasCpuCol);
    }

    let commRes = await runner('ps', ['-eo', 'pid=,comm='], { timeoutMs: 4000, env: C_ENV });
    if (commRes.code !== 0) {
      commRes = await runner('ps', ['-eo', 'pid,comm'], { timeoutMs: 4000, env: C_ENV });
    }
    if (commRes.code === 0 && commRes.stdout) {
      psCommMap = parsePsCommOutput(commRes.stdout);
    }
  }

  const pids = await listProcPids(procDir);
  if (pids.length > 0) {
    const entries = await Promise.all(
      pids.map(async (pid): Promise<ThreatProcessEntry | null> => {
        const pidDir = path.join(procDir, String(pid));
        const [statRaw, cmdlineRaw, exeLink] = await Promise.all([
          readTextSafe(path.join(pidDir, 'stat'), readFileFn),
          readTextSafe(path.join(pidDir, 'cmdline'), readFileFn),
          fs.readlink(path.join(pidDir, 'exe')).catch(() => undefined),
        ]);
        const statInfo = statRaw ? parseProcPidStat(statRaw) : null;
        const psInfo = psArgsMap.get(pid);
        if (!statInfo && !psInfo) {
          return null;
        }
        const cmdline = cmdlineRaw
          ? normalizeCmdlineBytes(cmdlineRaw)
          : psInfo?.cmdline ?? '';
        const comm = statInfo?.comm || psCommMap.get(pid) || cmdline.split(/\s+/)[0] || String(pid);
        return {
          pid,
          ppid: statInfo?.ppid ?? psInfo?.ppid ?? 0,
          cpu: psInfo?.cpu ?? 0,
          comm,
          cmdline,
          ...(exeLink ? { exe: sanitizeTerminalText(exeLink) } : {}),
          ...(psInfo?.user ? { user: psInfo.user } : {}),
        };
      }),
    );
    return entries.filter((e): e is ThreatProcessEntry => e !== null);
  }

  // Fallback for macOS /proc-less environments using ps snapshot
  const fallback: ThreatProcessEntry[] = [];
  for (const [pid, info] of psArgsMap.entries()) {
    const comm = psCommMap.get(pid) || path.posix.basename(info.cmdline.split(/\s+/)[0] || '') || String(pid);
    fallback.push({
      pid,
      ppid: info.ppid,
      cpu: info.cpu,
      comm,
      cmdline: info.cmdline,
      user: info.user,
    });
  }
  return fallback;
}

export function parseSsThreatConnections(raw: string): ThreatConnectionEntry[] {
  const entries: ThreatConnectionEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^(?:Netid|State|Recv-Q|Proto)\s+/i.test(trimmed)) {
      continue;
    }
    const cols = trimmed.split(/\s+/);
    if (cols.length < 5) {
      continue;
    }

    const col0 = cols[0].toLowerCase();
    let state = '';
    let localAddrPort = '';
    let peerAddrPort = '';
    let procRest = '';

    if (col0.startsWith('tcp') || col0.startsWith('udp')) {
      if (/^\d+$/.test(cols[1])) {
        localAddrPort = cols[3];
        peerAddrPort = cols[4];
        procRest = cols.slice(5).join(' ');
      } else {
        if (cols.length < 6) {
          continue;
        }
        state = cols[1].toUpperCase();
        localAddrPort = cols[4];
        peerAddrPort = cols[5];
        procRest = cols.slice(6).join(' ');
      }
    } else {
      continue;
    }

    if (state === 'LISTEN' || state === 'UNCONN') {
      continue;
    }

    const { port: localPort } = splitHostPort(localAddrPort);
    const { host: remoteIp, port: remotePort } = splitHostPort(peerAddrPort);
    if (!remoteIp || remoteIp === '*' || remoteIp === '0.0.0.0' || remoteIp === '::' || remotePort === null || remotePort <= 0) {
      continue;
    }

    const pidMatch = /\bpid=(\d+)/.exec(procRest);
    const nameMatch = /"([^"]+)"/.exec(procRest);
    entries.push({
      pid: pidMatch ? Number.parseInt(pidMatch[1], 10) : null,
      remoteIp,
      remotePort,
      ...(localPort !== null ? { localPort } : {}),
      ...(nameMatch ? { process: sanitizeTerminalText(nameMatch[1]) } : {}),
    });
  }
  return entries;
}

async function collectCrontabs(
  opts: OpsThreatOptions,
  runner: CommandRunner,
  existsFn: (bin: string) => Promise<boolean>,
): Promise<string[]> {
  const lines: string[] = [];
  const crontabFiles = opts.crontabFiles ?? ['/etc/crontab'];
  const cronDirs = opts.cronDirs ?? ['/etc/cron.d', '/var/spool/cron', '/var/spool/cron/crontabs'];

  const pushLinesFromText = (raw: string | null) => {
    if (!raw) {
      return;
    }
    for (const line of raw.split(/\r?\n/)) {
      const clean = sanitizeTerminalText(line);
      if (clean && !clean.startsWith('#')) {
        lines.push(clean);
      }
    }
  };

  for (const filePath of crontabFiles) {
    pushLinesFromText(await readTextSafe(filePath, opts.readFileFn));
  }

  for (const dir of cronDirs) {
    try {
      const items = await fs.readdir(dir, { withFileTypes: true });
      for (const item of items) {
        if (item.isFile()) {
          pushLinesFromText(await readTextSafe(path.join(dir, item.name), opts.readFileFn));
        }
      }
    } catch {
      // Directory missing or permission denied
    }
  }

  if (await existsFn('crontab')) {
    const res = await runner('crontab', ['-l'], { timeoutMs: 3000, env: C_ENV });
    if (res.code === 0 && res.stdout) {
      pushLinesFromText(res.stdout);
    }
  }

  return lines;
}

async function collectSystemdServices(systemdDir: string): Promise<ThreatSystemdServiceEntry[]> {
  const out: ThreatSystemdServiceEntry[] = [];
  try {
    const entries = await fs.readdir(systemdDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.name.endsWith('.service')) {
        continue;
      }
      const fullPath = path.join(systemdDir, entry.name);
      try {
        const st = await fs.stat(fullPath);
        if (st.isFile()) {
          out.push({ path: fullPath, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Ignore broken symlink or unreadable file
      }
    }
  } catch {
    // Missing systemd dir
  }
  return out;
}

async function collectAuthorizedKeys(
  explicitPaths?: string[],
  readFileFn?: (p: string) => Promise<string>,
): Promise<ThreatAuthorizedKeyEntry[]> {
  const pathSet = new Set<string>(explicitPaths ?? []);
  if (!explicitPaths) {
    pathSet.add('/root/.ssh/authorized_keys');
    pathSet.add(path.join(os.homedir(), '.ssh', 'authorized_keys'));
    try {
      const homeEntries = await fs.readdir('/home', { withFileTypes: true });
      for (const entry of homeEntries) {
        if (entry.isDirectory()) {
          pathSet.add(path.join('/home', entry.name, '.ssh', 'authorized_keys'));
        }
      }
    } catch {
      // Ignore missing /home
    }
  }

  const out: ThreatAuthorizedKeyEntry[] = [];
  for (const keyPath of pathSet) {
    const content = await readTextSafe(keyPath, readFileFn);
    if (content === null) {
      continue;
    }
    let mtimeMs: number | undefined;
    try {
      mtimeMs = (await fs.stat(keyPath)).mtimeMs;
    } catch {
      mtimeMs = undefined;
    }
    out.push({
      path: keyPath,
      mtimeMs,
      lines: content.split(/\r?\n/),
    });
  }
  return out;
}

async function collectSuidBinaries(
  scanDirs: string[],
  maxPerDir = 20_000,
): Promise<ThreatSuidBinaryEntry[]> {
  const found: ThreatSuidBinaryEntry[] = [];

  for (const dir of scanDirs) {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    let checked = 0;
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      if (checked >= maxPerDir) {
        break;
      }
      checked++;
      const fullPath = path.join(dir, entry.name);
      try {
        const st = await fs.lstat(fullPath);
        if (st.isFile() && (st.mode & 0o4000) !== 0) {
          found.push({ path: fullPath, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Ignore transient or unreadable files
      }
    }
  }

  return found;
}

/**
 * Strictly read-only threat triage (`ant-eyes ops threat`):
 * Collects process behavior, `ss -tunp` outbound connections, crontabs, `/etc/ld.so.preload`,
 * systemd units, `authorized_keys`, and bounded SUID binaries, then evaluates threat rules.
 * NEVER kills processes or deletes/modifies any file.
 */
export async function runOpsThreat(
  opts: OpsThreatOptions = {},
): Promise<ModuleResult<ThreatSnapshot>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const procDir = opts.procDir ?? '/proc';
  const ldPreloadPath = opts.ldPreloadPath ?? '/etc/ld.so.preload';
  const systemdDir = opts.systemdDir ?? '/etc/systemd/system';
  const suidScanDirs = opts.suidScanDirs ?? [
    '/bin',
    '/sbin',
    '/usr/bin',
    '/usr/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    '/tmp',
    '/dev/shm',
    '/var/tmp',
  ];

  const [processes, ssRes, crontabs, ldPreloadRaw, systemdServices, authorizedKeys, suidBinaries] =
    await Promise.all([
      collectProcesses(procDir, runner, existsFn, opts.readFileFn),
      existsFn('ss').then((ok) =>
        ok ? runner('ss', ['-tunp'], { timeoutMs: 4000, env: C_ENV }) : null,
      ),
      collectCrontabs(opts, runner, existsFn),
      readTextSafe(ldPreloadPath, opts.readFileFn),
      collectSystemdServices(systemdDir),
      collectAuthorizedKeys(opts.authorizedKeyPaths, opts.readFileFn),
      collectSuidBinaries(suidScanDirs, opts.suidMaxPerDir),
    ]);

  const connections =
    ssRes && ssRes.code === 0 && ssRes.stdout ? parseSsThreatConnections(ssRes.stdout) : [];

  const snapshot: ThreatSnapshot = {
    processes,
    connections,
    crontabs,
    ldPreload: ldPreloadRaw ?? '',
    systemdServices,
    authorizedKeys,
    suidBinaries,
    ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
  };

  const { findings, nextSteps } = evaluateThreatSnapshot(snapshot);
  const critCount = findings.filter((f) => f.severity === 'crit').length;
  const warnCount = findings.filter((f) => f.severity === 'warn').length;

  return {
    title: '挖矿与异常程序只读排查 (ops threat)',
    summary: `只读扫描完成 | 进程 ${processes.length} | 外连 ${connections.length} | 高危(CRIT) ${critCount} | 中危(WARN) ${warnCount}`,
    data: snapshot,
    findings,
    nextSteps,
  };
}
