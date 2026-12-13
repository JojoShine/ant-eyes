import fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandExists, runCommand } from '../../core/exec.js';
import { validateSafePath } from '../../core/guard.js';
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
  isValidSingleIp,
  normalizeIpLiteral,
  readTextSafe,
  sanitizeTerminalText,
} from './common.js';
import { readTrailingLines } from './nginx-log.js';

export interface AuthSuccessEntry {
  time: string;
  user: string;
  ip: string;
  method: string;
}

export interface IpCount {
  ip: string;
  count: number;
}

export interface UserCount {
  user: string;
  count: number;
}

export interface SudoCommandEntry {
  time: string;
  user: string;
  runAs: string;
  command: string;
}

export interface ParsedAuthLog {
  recentSuccess: AuthSuccessEntry[];
  topBruteIps: IpCount[];
  topTargetedUsers: UserCount[];
  sudoCommands: SudoCommandEntry[];
}

export interface SensitiveFileChange {
  path: string;
  mtimeIso: string;
  daysAgo: number;
}

export interface AuthAuditData extends ParsedAuthLog {
  source: string;
  lastLogins: string[];
  lastbFailures: string[];
  sensitiveFileChanges: SensitiveFileChange[];
  extraUidZeroUsers: string[];
}

export interface OpsAuditOptions extends GlobalOptions {
  authLogPath?: string;
  authLogCandidates?: string[];
  sensitiveFiles?: string[];
  passwdPath?: string;
  maxLogLines?: number;
  nowMs?: number;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  readFileFn?: (filePath: string) => Promise<string>;
  statFn?: (filePath: string) => Promise<Stats>;
}

const DEFAULT_AUTH_CANDIDATES = ['/var/log/secure', '/var/log/auth.log'];
const LOCALHOST_IPS = new Set(['127.0.0.1', '::1']);

const SYSLOG_TS_RE = /^([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+(.*)$/;
const ISO_TS_RE =
  /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(.*)$/;

const ACCEPTED_RE =
  /sshd(?:-session)?(?:\[\d+\])?:\s+Accepted\s+(\S+)\s+for\s+(?:invalid\s+user\s+)?(\S+)\s+from\s+(\S+)(?:\s+port\s+\d+)?/i;
const FAILED_PASS_RE =
  /sshd(?:-session)?(?:\[\d+\])?:\s+Failed\s+(?:password|none|keyboard-interactive[^\s]*)\s+for\s+(?:invalid\s+user\s+)?(\S+)\s+from\s+(\S+)(?:\s+port\s+\d+)?/i;
const INVALID_USER_RE =
  /sshd(?:-session)?(?:\[\d+\])?:\s+Invalid\s+user\s+(\S+)\s+from\s+(\S+)(?:\s+port\s+\d+)?/i;
const PREAUTH_USER_RE =
  /sshd(?:-session)?(?:\[\d+\])?:\s+(?:Connection\s+closed|Disconnected)\s+(?:by|from)\s+(?:authenticating|invalid)\s+user\s+(\S+)\s+(\S+)(?:\s+port\s+\d+)?\s+\[preauth\]/i;
const PREAUTH_ANON_RE =
  /sshd(?:-session)?(?:\[\d+\])?:\s+(?:Connection\s+closed|Disconnected)\s+(?:by|from)\s+(\S+)\s+port\s+\d+\s+\[preauth\]/i;
const SUDO_CMD_RE =
  /sudo(?:\[\d+\])?:\s+([^\s:]+)\s*:\s*.*?\bUSER=([^\s;]+)\s*;\s*(?:.*?;\s*)?COMMAND=(.+)$/i;

function stripOptionalHostname(rest: string): string {
  const spaceIdx = rest.search(/\s/);
  if (spaceIdx === -1) {
    return rest;
  }
  const firstToken = rest.slice(0, spaceIdx);
  if (firstToken.endsWith(':')) {
    return rest;
  }
  return rest.slice(spaceIdx).trimStart();
}

function extractTimestampAndBody(line: string): { time: string; body: string } {
  const sysMatch = SYSLOG_TS_RE.exec(line);
  if (sysMatch) {
    return {
      time: sanitizeTerminalText(sysMatch[1]),
      body: stripOptionalHostname(sysMatch[2]),
    };
  }
  const isoMatch = ISO_TS_RE.exec(line);
  if (isoMatch) {
    return {
      time: sanitizeTerminalText(isoMatch[1]),
      body: stripOptionalHostname(isoMatch[2]),
    };
  }
  return { time: '-', body: line };
}

function sortCountMap<K extends string>(
  counts: Map<string, number>,
  keyName: K,
  limit = 10,
): Array<Record<K, string> & { count: number }> {
  return Array.from(counts.entries())
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, limit)
    .map(([key, count]) => ({ [keyName]: key, count }) as Record<K, string> & { count: number });
}

/**
 * Parse `/var/log/secure`, `/var/log/auth.log`, or `journalctl` SSH/sudo records into
 * recent successful logins, top brute-force IPs, top targeted usernames, and sanitized sudo commands.
 */
export function parseAuthLog(raw: string): ParsedAuthLog {
  if (typeof raw !== 'string' || !raw.trim()) {
    return {
      recentSuccess: [],
      topBruteIps: [],
      topTargetedUsers: [],
      sudoCommands: [],
    };
  }

  const recentSuccess: AuthSuccessEntry[] = [];
  const sudoCommands: SudoCommandEntry[] = [];
  const ipCounts = new Map<string, number>();
  const userCounts = new Map<string, number>();

  const recordFailure = (rawIp: string, rawUser?: string) => {
    const ip = normalizeIpLiteral(rawIp);
    if (isValidSingleIp(ip)) {
      ipCounts.set(ip, (ipCounts.get(ip) ?? 0) + 1);
    }
    if (rawUser) {
      const user = sanitizeTerminalText(rawUser);
      if (user) {
        userCounts.set(user, (userCounts.get(user) ?? 0) + 1);
      }
    }
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }

    const { time, body } = extractTimestampAndBody(line);

    const accMatch = ACCEPTED_RE.exec(body);
    if (accMatch) {
      const method = sanitizeTerminalText(accMatch[1]);
      const user = sanitizeTerminalText(accMatch[2]);
      const ip = normalizeIpLiteral(accMatch[3]);
      if (user && ip) {
        recentSuccess.push({ time, user, ip, method });
      }
      continue;
    }

    const failedMatch = FAILED_PASS_RE.exec(body);
    if (failedMatch) {
      recordFailure(failedMatch[2], failedMatch[1]);
      continue;
    }

    const invalidUserMatch = INVALID_USER_RE.exec(body);
    if (invalidUserMatch) {
      recordFailure(invalidUserMatch[2], invalidUserMatch[1]);
      continue;
    }

    const preauthUserMatch = PREAUTH_USER_RE.exec(body);
    if (preauthUserMatch) {
      recordFailure(preauthUserMatch[2], preauthUserMatch[1]);
      continue;
    }

    const preauthAnonMatch = PREAUTH_ANON_RE.exec(body);
    if (preauthAnonMatch) {
      recordFailure(preauthAnonMatch[1]);
      continue;
    }

    const sudoMatch = SUDO_CMD_RE.exec(body);
    if (sudoMatch) {
      const user = sanitizeTerminalText(sudoMatch[1]);
      const runAs = sanitizeTerminalText(sudoMatch[2]);
      const command = sanitizeTerminalText(sudoMatch[3]);
      if (user && command) {
        sudoCommands.push({ time, user, runAs: runAs || 'root', command });
      }
    }
  }

  return {
    recentSuccess: recentSuccess.slice(-50).reverse(),
    topBruteIps: sortCountMap(ipCounts, 'ip', 10),
    topTargetedUsers: sortCountMap(userCounts, 'user', 10),
    sudoCommands: sudoCommands.slice(-50).reverse(),
  };
}

async function readAuthLogText(
  filePath: string,
  maxLines: number,
  readFileFn?: (p: string) => Promise<string>,
): Promise<string | null> {
  if (readFileFn) {
    return readTextSafe(filePath, readFileFn);
  }
  try {
    const lines = await readTrailingLines(filePath, maxLines);
    return lines.join('\n');
  } catch {
    return null;
  }
}

async function collectDefaultSensitiveFiles(): Promise<string[]> {
  const candidates = new Set<string>([
    '/etc/passwd',
    '/etc/shadow',
    '/etc/sudoers',
    '/root/.ssh/authorized_keys',
    path.join(os.homedir(), '.ssh', 'authorized_keys'),
  ]);

  try {
    const homeEntries = await fs.readdir('/home', { withFileTypes: true });
    for (const entry of homeEntries) {
      if (entry.isDirectory()) {
        candidates.add(path.join('/home', entry.name, '.ssh', 'authorized_keys'));
      }
    }
  } catch {
    // /home absent or unreadable
  }

  return Array.from(candidates);
}

function parseLastLines(raw: string): string[] {
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const clean = sanitizeTerminalText(line);
    if (!clean || /^(?:wtmp|btmp)\s+begins\b/i.test(clean)) {
      continue;
    }
    out.push(clean);
  }
  return out;
}

function findExtraUidZeroUsers(passwdRaw: string): string[] {
  const extra: string[] = [];
  for (const line of passwdRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const parts = trimmed.split(':');
    if (parts.length >= 3 && parts[2] === '0' && parts[0] !== 'root') {
      extra.push(sanitizeTerminalText(parts[0]));
    }
  }
  return extra;
}

/**
 * Audit SSH access logs (`/var/log/secure`, `/var/log/auth.log`, or `journalctl`),
 * `last`/`lastb` session history, and recent changes to sensitive account/SSH files.
 */
export async function runOpsAudit(
  opts: OpsAuditOptions = {},
): Promise<ModuleResult<AuthAuditData>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const statFn = opts.statFn ?? ((p: string) => fs.stat(p));
  const maxLines = opts.maxLogLines ?? 10_000;
  const nowMs = opts.nowMs ?? Date.now();

  if (opts.authLogPath !== undefined && !validateSafePath(opts.authLogPath)) {
    throw new Error(`Unsafe --file auth log path: ${opts.authLogPath}`);
  }

  let source = 'unavailable';
  let rawLog = '';

  if (opts.authLogPath) {
    const content = await readAuthLogText(opts.authLogPath, maxLines, opts.readFileFn);
    if (content !== null) {
      source = opts.authLogPath;
      rawLog = content;
    }
  } else {
    const candidates = opts.authLogCandidates ?? DEFAULT_AUTH_CANDIDATES;
    let emptyReadableSource: string | null = null;

    for (const candidate of candidates) {
      const content = await readAuthLogText(candidate, maxLines, opts.readFileFn);
      if (content !== null) {
        if (content.trim().length > 0) {
          source = candidate;
          rawLog = content;
          break;
        }
        emptyReadableSource ??= candidate;
      }
    }

    if (!rawLog.trim() && (await existsFn('journalctl'))) {
      const jRes = await runner(
        'journalctl',
        ['-u', 'sshd', '-u', 'ssh', '-n', '5000', '--no-pager'],
        { timeoutMs: 6000, env: C_ENV },
      );
      if (jRes.code === 0 && jRes.stdout.trim()) {
        source = 'journalctl';
        rawLog = jRes.stdout;
      }
    }

    if (source === 'unavailable' && emptyReadableSource) {
      source = emptyReadableSource;
    }
  }

  const parsed = parseAuthLog(rawLog);

  let lastLogins: string[] = [];
  if (await existsFn('last')) {
    const lastRes = await runner('last', ['-n', '20'], { timeoutMs: 4000, env: C_ENV });
    if (lastRes.code === 0 && lastRes.stdout) {
      lastLogins = parseLastLines(lastRes.stdout);
    }
  }

  let lastbFailures: string[] = [];
  if (await existsFn('lastb')) {
    const lastbRes = await runner('lastb', ['-n', '50'], { timeoutMs: 4000, env: C_ENV });
    if (lastbRes.code === 0 && lastbRes.stdout) {
      lastbFailures = parseLastLines(lastbRes.stdout);
    }
  }

  const sensitiveFiles = opts.sensitiveFiles ?? (await collectDefaultSensitiveFiles());
  const sensitiveFileChanges: SensitiveFileChange[] = [];
  for (const filePath of sensitiveFiles) {
    try {
      const st = await statFn(filePath);
      if (isModifiedWithinDays(st.mtimeMs, nowMs, 7)) {
        sensitiveFileChanges.push({
          path: filePath,
          mtimeIso: new Date(st.mtimeMs).toISOString(),
          daysAgo: Math.max(0, Math.round(((nowMs - st.mtimeMs) / 86_400_000) * 10) / 10),
        });
      }
    } catch {
      // File missing or inaccessible
    }
  }

  const passwdPath = opts.passwdPath ?? '/etc/passwd';
  const passwdRaw = await readTextSafe(passwdPath, opts.readFileFn);
  const extraUidZeroUsers = passwdRaw ? findExtraUidZeroUsers(passwdRaw) : [];

  const findings: Finding[] = [];
  const nextSteps: NextStep[] = [];
  const seenCommands = new Set<string>();
  const addStep = (label: string, command: string) => {
    if (!seenCommands.has(command)) {
      seenCommands.add(command);
      nextSteps.push({ label, command });
    }
  };

  if (source === 'unavailable') {
    findings.push({
      severity: 'warn',
      title: '未读取到系统 SSH 认证日志',
      detail: '未找到可读的 /var/log/secure、/var/log/auth.log 或 journalctl sshd 日志（非 root 用户或非 Linux 主机可能受限）。',
    });
  }

  const bannableIps = parsed.topBruteIps.filter((item) => !LOCALHOST_IPS.has(item.ip));
  const totalBrute = parsed.topBruteIps.reduce((sum, item) => sum + item.count, 0);
  if (bannableIps.length > 0) {
    const topIp = bannableIps[0];
    findings.push({
      severity: topIp.count >= 50 ? 'crit' : 'warn',
      title: `检测到 SSH 爆破/认证失败来源 IP (${bannableIps.length} 个 IP，共 ${totalBrute} 次)`,
      detail: `最高频来源: ${bannableIps
        .slice(0, 3)
        .map((x) => `${x.ip} (${x.count}次)`)
        .join(', ')}`,
      nextCommand: `ant-eyes sec whitelist ban ${topIp.ip}`,
    });
    for (const entry of bannableIps.slice(0, 3)) {
      addStep(`封禁 SSH 爆破来源 IP ${entry.ip} (${entry.count} 次)`, `ant-eyes sec whitelist ban ${entry.ip}`);
    }
  }

  for (const chg of sensitiveFileChanges) {
    findings.push({
      severity: 'warn',
      title: `高敏账户/密钥文件近 7 天内发生修改`,
      detail: `文件 ${chg.path} 修改时间 ${chg.mtimeIso} (${chg.daysAgo} 天前)，请核实是否为预期变更`,
    });
  }

  if (extraUidZeroUsers.length > 0) {
    findings.push({
      severity: 'crit',
      title: `发现非 root 的 UID=0 特权账号`,
      detail: `${passwdPath} 中存在 UID 0 账号: ${extraUidZeroUsers.join(', ')}`,
    });
  }

  if (findings.length === 0) {
    findings.push({
      severity: 'ok',
      title: '认证日志与高敏账户文件状态正常',
      detail: `日志源 ${source}：近期成功登录 ${parsed.recentSuccess.length} 条，sudo 记录 ${parsed.sudoCommands.length} 条，未发现爆破告警或近 7 天高敏文件变更。`,
    });
  }

  if (bannableIps.length > 0 || sensitiveFileChanges.length > 0 || extraUidZeroUsers.length > 0) {
    addStep('进一步排查异常挖矿与持久化后门', 'ant-eyes ops threat');
  }
  addStep('查看防火墙状态与白名单配置', 'ant-eyes sec fw');

  return {
    title: '系统访问审计与登录溯源 (ops audit)',
    summary: `来源: ${source} | 成功登录 ${parsed.recentSuccess.length} | 爆破 IP ${parsed.topBruteIps.length} | sudo ${parsed.sudoCommands.length} | 高敏变更 ${sensitiveFileChanges.length}`,
    data: {
      source,
      recentSuccess: parsed.recentSuccess,
      topBruteIps: parsed.topBruteIps,
      topTargetedUsers: parsed.topTargetedUsers,
      sudoCommands: parsed.sudoCommands,
      lastLogins,
      lastbFailures,
      sensitiveFileChanges,
      extraUidZeroUsers,
    },
    findings,
    nextSteps,
  };
}
