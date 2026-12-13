import fs from 'node:fs/promises';
import net from 'node:net';

const CONTROL_OR_WS_RE = /[\x00-\x1f\x7f\s]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SHELL_METACHAR_RE = /[;|&$`<>(){}\[\]!*?\\'"]/;
const CRON_DISALLOWED_RE = /[;|&$`<>(){}\[\]!?\\'"]/;
const PATH_SHELL_METACHAR_RE = /[;|&$`<>\\]/;
const IPV4_MAPPED_PREFIX_RE = /^(?:::ffff:|(?:0+:){5}ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/i;
const IPV6_ALLOWED_CHARS_RE = /^[0-9a-fA-F:.]+$/;
const PORT_SPEC_RE = /^([1-9]\d{0,4})(?:-([1-9]\d{0,4}))?$/;
const IMAGE_TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
const REGISTRY_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

function normalizeIpv4Mapped(ip: string): string {
  const match = IPV4_MAPPED_PREFIX_RE.exec(ip);
  if (match && net.isIPv4(match[1])) {
    return match[1];
  }
  return ip;
}

/** Validate an IPv4/IPv6 address or CIDR notation, rejecting whitespace and shell metacharacters. */
export function validateIpOrCidr(val: string): boolean {
  if (typeof val !== 'string' || val.length === 0) {
    return false;
  }
  if (CONTROL_OR_WS_RE.test(val) || SHELL_METACHAR_RE.test(val)) {
    return false;
  }

  const parts = val.split('/');
  if (parts.length > 2) {
    return false;
  }

  const [ip, prefixStr] = parts;
  // Require strict IP characters because net.isIPv6 accepts arbitrary `%zoneId` suffixes.
  if (!ip || !IPV6_ALLOWED_CHARS_RE.test(ip)) {
    return false;
  }

  const isV4 = net.isIPv4(ip);
  const isV6 = !isV4 && net.isIPv6(ip);
  if (!isV4 && !isV6) {
    return false;
  }

  if (prefixStr === undefined) {
    return true;
  }

  if (!/^(0|[1-9]\d{0,2})$/.test(prefixStr)) {
    return false;
  }
  const prefix = Number(prefixStr);
  return isV4 ? prefix <= 32 : prefix <= 128;
}

/** Validate a single port (`1-65535`) or inclusive range `start-end`. */
export function validatePortSpec(val: string): boolean {
  if (typeof val !== 'string' || val.length === 0) {
    return false;
  }
  const match = PORT_SPEC_RE.exec(val);
  if (!match) {
    return false;
  }

  const start = Number(match[1]);
  if (start < 1 || start > 65535) {
    return false;
  }
  if (match[2] === undefined) {
    return true;
  }

  const end = Number(match[2]);
  return end >= 1 && end <= 65535 && start <= end;
}

/** Validate an OCI / Docker image tag (`[A-Za-z0-9_][A-Za-z0-9._-]{0,127}`). */
export function validateImageTag(val: string): boolean {
  if (typeof val !== 'string') {
    return false;
  }
  return IMAGE_TAG_RE.test(val);
}

/**
 * Validate and normalize a custom Docker registry prefix (`hostname[:port][/path]`).
 * Returns `''` when `val` is empty; strips trailing slashes; throws on invalid input.
 */
export function validateRegistryPrefix(val: string): string {
  if (typeof val !== 'string') {
    throw new Error('Registry prefix must be a string');
  }
  if (val === '') {
    return '';
  }
  if (CONTROL_OR_WS_RE.test(val) || SHELL_METACHAR_RE.test(val)) {
    throw new Error(`Invalid characters or whitespace in registry prefix: ${val}`);
  }
  if (val.includes('://')) {
    throw new Error(`Registry prefix must not include a protocol scheme: ${val}`);
  }

  const normalized = val.replace(/\/+$/, '');
  if (!normalized || normalized.startsWith('/') || normalized.includes('//')) {
    throw new Error(`Invalid registry prefix path structure: ${val}`);
  }

  const slashIdx = normalized.indexOf('/');
  const hostPort = slashIdx === -1 ? normalized : normalized.slice(0, slashIdx);
  const pathPart = slashIdx === -1 ? undefined : normalized.slice(slashIdx + 1);

  const colonIdx = hostPort.indexOf(':');
  if (colonIdx !== -1) {
    if (hostPort.indexOf(':', colonIdx + 1) !== -1) {
      throw new Error(`Invalid host:port in registry prefix: ${val}`);
    }
    const host = hostPort.slice(0, colonIdx);
    const portStr = hostPort.slice(colonIdx + 1);
    if (!HOSTNAME_RE.test(host) || !validatePortSpec(portStr) || portStr.includes('-')) {
      throw new Error(`Invalid host or port in registry prefix: ${val}`);
    }
  } else if (!HOSTNAME_RE.test(hostPort)) {
    throw new Error(`Invalid hostname in registry prefix: ${val}`);
  }

  if (pathPart !== undefined) {
    const segments = pathPart.split('/');
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..' || !REGISTRY_SEGMENT_RE.test(seg)) {
        throw new Error(`Invalid path segment in registry prefix: ${val}`);
      }
    }
  }

  return normalized;
}

function parseCronAtom(
  token: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
): number | null {
  if (/^\d{1,2}$/.test(token)) {
    const n = Number(token);
    return n >= min && n <= max ? n : null;
  }
  if (aliases) {
    const mapped = aliases[token.toLowerCase()];
    if (mapped !== undefined && mapped >= min && mapped <= max) {
      return mapped;
    }
  }
  return null;
}

function validateCronField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
): boolean {
  if (!field) {
    return false;
  }
  const items = field.split(',');
  for (const item of items) {
    if (!item) {
      return false;
    }
    const slashParts = item.split('/');
    if (slashParts.length > 2) {
      return false;
    }

    const [rangePart, stepPart] = slashParts;
    if (!rangePart) {
      return false;
    }
    if (stepPart !== undefined && !/^[1-9]\d*$/.test(stepPart)) {
      return false;
    }

    if (rangePart === '*') {
      continue;
    }

    const dashParts = rangePart.split('-');
    if (dashParts.length === 1) {
      if (parseCronAtom(dashParts[0], min, max, aliases) === null) {
        return false;
      }
      continue;
    }
    if (dashParts.length === 2) {
      const start = parseCronAtom(dashParts[0], min, max, aliases);
      const end = parseCronAtom(dashParts[1], min, max, aliases);
      if (start === null || end === null || start > end) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

/** Validate a standard 5-field cron expression (`minute hour dom month dow`). */
export function validateCronExpr(val: string): boolean {
  if (typeof val !== 'string' || val.length === 0) {
    return false;
  }
  if (CONTROL_CHAR_RE.test(val) || val !== val.trim() || CRON_DISALLOWED_RE.test(val)) {
    return false;
  }

  const fields = val.split(/ +/);
  if (fields.length !== 5) {
    return false;
  }

  return (
    validateCronField(fields[0], 0, 59) &&
    validateCronField(fields[1], 0, 23) &&
    validateCronField(fields[2], 1, 31) &&
    validateCronField(fields[3], 1, 12, MONTH_ALIASES) &&
    validateCronField(fields[4], 0, 7, DOW_ALIASES)
  );
}

/** Validate that a filesystem path is absolute, has no `..` traversal segments, and contains no control/shell metacharacters. */
export function validateSafePath(val: string): boolean {
  if (typeof val !== 'string' || val.length === 0 || !val.startsWith('/')) {
    return false;
  }
  if (CONTROL_CHAR_RE.test(val) || PATH_SHELL_METACHAR_RE.test(val)) {
    return false;
  }
  return !val.split('/').includes('..');
}

/**
 * Extract the client IP from `$SSH_CONNECTION`, normalizing IPv4-mapped IPv6 (`::ffff:x.x.x.x`).
 * Returns `null` when absent or invalid.
 */
export function extractSshClientIp(sshConnEnv?: string): string | null {
  const raw = sshConnEnv !== undefined ? sshConnEnv : process.env.SSH_CONNECTION;
  if (!raw) {
    return null;
  }

  const firstToken = raw.trim().split(/\s+/)[0];
  if (!firstToken) {
    return null;
  }

  const normalized = normalizeIpv4Mapped(firstToken);
  if (!validateIpOrCidr(normalized) || normalized.includes('/')) {
    return null;
  }
  return normalized;
}

function ipv4ToUint32(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function ipv6ToBigInt(ip: string): bigint | null {
  let addr = ip;
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const tail = addr.slice(lastColon + 1);
    if (!net.isIPv4(tail)) {
      return null;
    }
    const v4 = ipv4ToUint32(tail);
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) {
    return null;
  }

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) {
    return null;
  }

  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8) {
    return null;
  }

  let result = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) {
      return null;
    }
    result = (result << 16n) | BigInt(parseInt(g, 16));
  }
  return result;
}

function ipMatchesCidr(clientIp: string, cidrEntry: string): boolean {
  if (!validateIpOrCidr(cidrEntry)) {
    return false;
  }

  const slashIdx = cidrEntry.indexOf('/');
  const rawNet = slashIdx === -1 ? cidrEntry : cidrEntry.slice(0, slashIdx);
  const rawPrefix = slashIdx === -1 ? undefined : Number(cidrEntry.slice(slashIdx + 1));

  // Normalize exact IPv4-mapped entries (e.g. `::ffff:10.0.0.5`) to dotted IPv4 when no prefix is given.
  const netIp = rawPrefix === undefined ? normalizeIpv4Mapped(rawNet) : rawNet;

  if (net.isIPv4(clientIp) && net.isIPv4(netIp)) {
    const prefix = rawPrefix ?? 32;
    // Handle `/0` explicitly because JS bit shifts wrap `shift % 32` (so `<< 32` becomes `<< 0`).
    const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
    return ((ipv4ToUint32(clientIp) & mask) >>> 0) === ((ipv4ToUint32(netIp) & mask) >>> 0);
  }

  if (net.isIPv6(netIp)) {
    const clientV6 = net.isIPv4(clientIp)
      ? 0xffff00000000n | BigInt(ipv4ToUint32(clientIp))
      : ipv6ToBigInt(clientIp);
    const netV6 = ipv6ToBigInt(netIp);
    if (clientV6 === null || netV6 === null) {
      return false;
    }

    // Plain IPv4 client only matches IPv4-mapped IPv6 rules (not general IPv6 like ::/0).
    if (net.isIPv4(clientIp) && !/^::ffff:/i.test(netIp) && !/^(?:0+:){5}ffff:/i.test(netIp)) {
      return false;
    }

    const prefix = rawPrefix ?? 128;
    const allOnes = (1n << 128n) - 1n;
    const mask = prefix === 0 ? 0n : (allOnes << BigInt(128 - prefix)) & allOnes;
    return (clientV6 & mask) === (netV6 & mask);
  }

  return false;
}

/**
 * Prevent locking out the active SSH session when restricting `sshPort`.
 * Throws an actionable error mentioning `SSH` if the caller's IP is not covered by `allowedCidrs`.
 */
export function assertSshNotLockedOut(
  port: number,
  sshPort: number,
  allowedCidrs: string[],
  sshConnEnv?: string,
): void {
  if (port !== sshPort) {
    return;
  }

  const clientIp = extractSshClientIp(sshConnEnv);
  if (!clientIp) {
    return;
  }

  const covered = allowedCidrs.some((entry) => ipMatchesCidr(clientIp, entry));
  if (!covered) {
    const currentList = allowedCidrs.length > 0 ? allowedCidrs.join(', ') : '(empty)';
    throw new Error(
      `SSH anti-lockout check failed for port ${sshPort}: active SSH client IP ${clientIp} is not covered by allowed list [${currentList}]. Add ${clientIp} (or an enclosing CIDR) to the allowlist before applying firewall restrictions.`,
    );
  }
}

function formatBackupTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}` +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

/**
 * Create a timestamped backup `<filePath>.ant-eyes.bak.<YYYYMMDDHHMMSS>`.
 * When `dryRun` is true, returns the planned backup path without modifying the filesystem.
 */
export async function backupFile(filePath: string, dryRun = false): Promise<string> {
  if (!validateSafePath(filePath)) {
    throw new Error(`Unsafe file path for backup: ${filePath}`);
  }

  const backupPath = `${filePath}.ant-eyes.bak.${formatBackupTimestamp(new Date())}`;
  if (dryRun) {
    return backupPath;
  }

  await fs.copyFile(filePath, backupPath);
  return backupPath;
}
