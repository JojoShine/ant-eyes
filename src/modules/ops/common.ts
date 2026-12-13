import fs from 'node:fs/promises';
import path from 'node:path';
import { validateIpOrCidr } from '../../core/guard.js';
import { stripAnsi } from '../../core/ui.js';

export const C_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C', LANG: 'C' };
export const MS_PER_DAY = 86_400_000;

const IPV4_MAPPED_RE = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

export interface ProcPidStatInfo {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
}

/**
 * Strip ANSI escape sequences and control characters before terminal display or JSON storage.
 */
export function sanitizeTerminalText(raw: string): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return stripAnsi(raw).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
}

/**
 * Read a UTF-8 file safely, returning `null` on ENOENT, EACCES, or other read errors.
 */
export async function readTextSafe(
  filePath: string,
  readFileFn?: (p: string) => Promise<string>,
): Promise<string | null> {
  try {
    const reader = readFileFn ?? ((p: string) => fs.readFile(p, 'utf8'));
    return await reader(filePath);
  } catch {
    return null;
  }
}

/**
 * List numeric PID directory entries under a `/proc`-style root without throwing.
 */
export async function listProcPids(procDir = '/proc'): Promise<number[]> {
  try {
    const entries = await fs.readdir(procDir, { withFileTypes: true });
    const pids: number[] = [];
    for (const entry of entries) {
      if (entry.isDirectory() && /^\d+$/.test(entry.name)) {
        const pid = Number.parseInt(entry.name, 10);
        if (Number.isFinite(pid) && pid > 0) {
          pids.push(pid);
        }
      }
    }
    return pids;
  } catch {
    return [];
  }
}

/**
 * Parse `/proc/<pid>/stat` using the first `(` and last `)` so process `comm` names
 * containing spaces or nested parentheses do not corrupt `state` or `ppid`.
 */
export function parseProcPidStat(raw: string): ProcPidStatInfo | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const openIdx = raw.indexOf('(');
  const closeIdx = raw.lastIndexOf(')');
  if (openIdx <= 0 || closeIdx <= openIdx) {
    return null;
  }

  const pid = Number.parseInt(raw.slice(0, openIdx).trim(), 10);
  if (!Number.isFinite(pid) || pid <= 0) {
    return null;
  }

  const comm = sanitizeTerminalText(raw.slice(openIdx + 1, closeIdx));
  const after = raw.slice(closeIdx + 1).trim().split(/\s+/);
  if (after.length < 2) {
    return null;
  }

  const state = after[0];
  const ppid = Number.parseInt(after[1], 10);
  if (!state || !Number.isFinite(ppid) || ppid < 0) {
    return null;
  }

  return { pid, comm, state, ppid };
}

/**
 * Normalize NUL-delimited `/proc/<pid>/cmdline` content into a sanitized single-line string.
 */
export function normalizeCmdlineBytes(raw: string): string {
  return sanitizeTerminalText(raw.replace(/\0+/g, ' '));
}

/**
 * Read sanitized `comm` and `cmdline` metadata for a PID under `procDir`.
 */
export async function readProcNames(
  procDir: string,
  pid: number,
  readFileFn?: (p: string) => Promise<string>,
): Promise<{ comm: string; cmdline: string }> {
  const pidDir = path.join(procDir, String(pid));
  const [commRaw, cmdlineRaw] = await Promise.all([
    readTextSafe(path.join(pidDir, 'comm'), readFileFn),
    readTextSafe(path.join(pidDir, 'cmdline'), readFileFn),
  ]);
  const comm = commRaw ? sanitizeTerminalText(commRaw) : '';
  const cmdline = cmdlineRaw ? normalizeCmdlineBytes(cmdlineRaw) : '';
  return { comm, cmdline };
}

/**
 * Normalize IP literals (stripping brackets, `%zone`, and `::ffff:` IPv4-mapped prefix).
 */
export function normalizeIpLiteral(raw: string): string {
  let cleaned = sanitizeTerminalText(raw);
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }
  cleaned = cleaned.split('%')[0];
  const mapped = IPV4_MAPPED_RE.exec(cleaned);
  return mapped ? mapped[1] : cleaned;
}

/**
 * Check whether `rawIp` is a valid single IPv4 or IPv6 host address (no CIDR slash).
 */
export function isValidSingleIp(rawIp: string): boolean {
  const normalized = normalizeIpLiteral(rawIp);
  return Boolean(normalized) && !normalized.includes('/') && validateIpOrCidr(normalized);
}

/**
 * Split `<addr>:<port>` (supporting IPv4, bracketed IPv6, and `::ffff:` addresses).
 */
export function splitHostPort(addrPort: string): { host: string; port: number | null } {
  const trimmed = addrPort.trim();
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon === -1) {
    return { host: normalizeIpLiteral(trimmed), port: null };
  }

  const hostPart = trimmed.slice(0, lastColon);
  const portStr = trimmed.slice(lastColon + 1);
  const host = normalizeIpLiteral(hostPart);
  const port = /^\d+$/.test(portStr) ? Number.parseInt(portStr, 10) : null;
  return {
    host,
    port: port !== null && port >= 0 && port <= 65535 ? port : null,
  };
}

/**
 * Check whether `mtimeMs` falls within the past `days` days relative to `nowMs`.
 */
export function isModifiedWithinDays(mtimeMs: number, nowMs: number, days = 7): boolean {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) {
    return false;
  }
  const ageMs = nowMs - mtimeMs;
  return ageMs >= -300_000 && ageMs <= days * MS_PER_DAY;
}
