import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import type { GlobalOptions } from '../../core/types.js';

export const DEFAULT_SERVICES_ROOT = '/opt/ant-eyes/services';
export const C_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C', LANG: 'C' };

const UPPER_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER_CHARS = 'abcdefghijklmnopqrstuvwxyz';
const DIGIT_CHARS = '0123456789';
const SYMBOL_CHARS = '!@^_-+=.';
const PASSWORD_ALPHABET = `${UPPER_CHARS}${LOWER_CHARS}${DIGIT_CHARS}${SYMBOL_CHARS}`;

const INSTANCE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SENSITIVE_ENV_KEY_RE = /^(?:[A-Z0-9_]*(?:PASSWORD|PASS|SECRET_KEY|TOKEN|API_KEY))=/;

function unbiasedRandomIndex(maxExclusive: number): number {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0 || maxExclusive > 256) {
    throw new Error(`Invalid random bound: ${maxExclusive}`);
  }
  const limit = 256 - (256 % maxExclusive);
  while (true) {
    const buf = crypto.randomBytes(Math.max(16, maxExclusive));
    for (let i = 0; i < buf.length; i++) {
      const byte = buf[i];
      if (byte < limit) {
        return byte % maxExclusive;
      }
    }
  }
}

/**
 * Generate a high-entropy random password using `crypto.randomBytes` with unbiased rejection sampling.
 * Avoids quotes, backslashes, whitespace, and `$` that break YAML/shell/URL contexts.
 */
export function generateStrongPassword(len = 20): string {
  if (!Number.isInteger(len) || len < 1 || len > 256) {
    throw new Error(`Invalid password length: ${len}`);
  }

  const chars: string[] = [];
  if (len >= 4) {
    chars.push(
      UPPER_CHARS[unbiasedRandomIndex(UPPER_CHARS.length)],
      LOWER_CHARS[unbiasedRandomIndex(LOWER_CHARS.length)],
      DIGIT_CHARS[unbiasedRandomIndex(DIGIT_CHARS.length)],
      SYMBOL_CHARS[unbiasedRandomIndex(SYMBOL_CHARS.length)],
    );
  }

  while (chars.length < len) {
    chars.push(PASSWORD_ALPHABET[unbiasedRandomIndex(PASSWORD_ALPHABET.length)]);
  }

  // Unbiased Fisher-Yates shuffle using randomBytes-backed index selection.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = unbiasedRandomIndex(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  return chars.join('');
}

/**
 * Generate a valid 22-character base64url Kafka KRaft `CLUSTER_ID`.
 */
export function generateKafkaClusterId(): string {
  return crypto.randomBytes(16).toString('base64url');
}

/**
 * Safely quote a `.env` value for Docker Compose / `godotenv` and POSIX shells.
 * Uses single quotes when no apostrophe is present (avoiding `$` interpolation),
 * and double quotes with `\`, `"`, and `$` escaped when `'` is present.
 * Rejects newlines and null bytes.
 */
export function quoteEnvValue(val: string): string {
  if (typeof val !== 'string') {
    throw new Error('Environment value must be a string');
  }
  if (/[\r\n\0]/.test(val)) {
    throw new Error('Environment value must not contain newlines or null bytes');
  }
  if (!val.includes("'")) {
    return `'${val}'`;
  }
  const escaped = val
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$');
  return `"${escaped}"`;
}

/**
 * Mask secret values inside `.env` content before displaying in terminal summaries, confirm prompts, or JSON output.
 */
export function maskEnvContent(envContent: string, envFilePath = '.env'): string {
  return envContent
    .split(/\r?\n/)
    .map((line) => {
      if (SENSITIVE_ENV_KEY_RE.test(line)) {
        const eqIdx = line.indexOf('=');
        const key = line.slice(0, eqIdx);
        return `${key}=<MASKED; stored in ${envFilePath} (0600)>`;
      }
      return line;
    })
    .join('\n');
}

/**
 * Parse simple `KEY=VALUE` `.env` content (unquoting single/double quotes) for metadata lookups.
 */
export function parseDotEnv(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1).replace(/'\\''/g, "'");
    } else if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1).replace(/\\([\\"$])/g, '$1');
    }
    result[key] = val;
  }
  return result;
}

/**
 * Validate a service instance directory name (`[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}`, no path traversal).
 */
export function validateInstanceName(name: string): boolean {
  if (typeof name !== 'string') {
    return false;
  }
  if (!INSTANCE_NAME_RE.test(name)) {
    return false;
  }
  return !name.includes('..') && !name.includes('/') && !name.includes('\\');
}

function tryBindPort(port: number, host: string): Promise<{ ok: boolean; code?: string }> {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;

    const finish = (res: { ok: boolean; code?: string }) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(res);
    };

    server.unref();
    server.once('error', (err: NodeJS.ErrnoException) => {
      finish({ ok: false, code: err.code });
    });

    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => finish({ ok: true }));
    });
  });
}

function tryLoopbackConnect(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    let settled = false;

    const finish = (connected: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(connected);
    };

    socket.setTimeout(200);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

/**
 * Check whether `port` is available to bind on `host`.
 * Handles wildcard (`0.0.0.0`/`::`) and loopback (`127.0.0.1`/`::1`) cross-checks across Linux and macOS.
 */
export async function isPortAvailable(port: number, host = '127.0.0.1'): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }

  const primary = await tryBindPort(port, host);
  if (!primary.ok) {
    return false;
  }

  if (host === '0.0.0.0') {
    const loopback = await tryBindPort(port, '127.0.0.1');
    if (!loopback.ok) {
      return false;
    }
    const ipv6Any = await tryBindPort(port, '::');
    if (!ipv6Any.ok && (ipv6Any.code === 'EADDRINUSE' || ipv6Any.code === 'EACCES')) {
      return false;
    }
  } else if (host === '::') {
    const ipv4Any = await tryBindPort(port, '0.0.0.0');
    if (!ipv4Any.ok) {
      return false;
    }
    const loopback = await tryBindPort(port, '127.0.0.1');
    if (!loopback.ok) {
      return false;
    }
  } else if (host === '127.0.0.1' || host === '::1') {
    // On BSD/macOS, binding 127.0.0.1 can succeed even when a dual-stack/wildcard socket listens on the port.
    if (await tryLoopbackConnect(port, host)) {
      return false;
    }
  }

  return true;
}

export type StatfsProvider = (dirPath: string) => Promise<{ bavail: number; bsize: number }>;

/**
 * Check free bytes on the filesystem hosting `targetDir` (walking up to the nearest existing ancestor).
 * Returns `null` if `statfs` is unavailable on the current platform/filesystem.
 */
export async function checkDiskFreeBytes(
  targetDir: string,
  statfsFn?: StatfsProvider,
): Promise<{ freeBytes: number; checkedPath: string } | null> {
  let current = path.resolve(targetDir);
  while (true) {
    try {
      await fs.stat(current);
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      current = parent;
    }
  }

  try {
    if (statfsFn) {
      const stats = await statfsFn(current);
      return {
        freeBytes: Number(stats.bavail) * Number(stats.bsize),
        checkedPath: current,
      };
    }
    if (typeof fs.statfs === 'function') {
      const stats = await fs.statfs(current);
      return {
        freeBytes: Number(stats.bavail) * Number(stats.bsize),
        checkedPath: current,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export async function checkWriteConsent(
  opts: GlobalOptions & { confirm?: (msg: string) => Promise<boolean> },
  message: string,
): Promise<boolean> {
  if (opts.dryRun || opts.yes) {
    return true;
  }
  if (opts.confirm) {
    return opts.confirm(message);
  }
  return false;
}
