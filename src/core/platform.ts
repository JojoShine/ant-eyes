import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { runCommand, commandExists } from './exec.js';
import type { CommandRunner } from './types.js';

export type DistroFamily = 'rhel' | 'debian' | 'kylin' | 'uos' | 'unknown';
export type PkgManager = 'dnf' | 'yum' | 'apt' | 'none';
export type FirewallEngine = 'firewalld' | 'ufw' | 'iptables' | 'none';

/** Host OS, package manager, firewall backend, auth log, and privilege metadata. */
export interface PlatformInfo {
  osId: string;
  osName: string;
  versionId: string;
  distroFamily: DistroFamily;
  pkgManager: PkgManager;
  firewall: FirewallEngine;
  authLogPath: string | null;
  isRoot: boolean;
}

/** Optional filesystem/command hooks for deterministic unit testing of `detectPlatform`. */
export interface PlatformDetectDeps {
  readFile?: (filePath: string) => Promise<string>;
  fileExists?: (filePath: string) => Promise<boolean>;
  commandExists?: (bin: string) => Promise<boolean>;
  runner?: CommandRunner;
  geteuid?: () => number;
}

const RHEL_IDS = new Set(['centos', 'rhel', 'rocky', 'almalinux', 'ol']);
const DEBIAN_IDS = new Set(['ubuntu', 'debian']);
const KYLIN_IDS = new Set(['kylin', 'neokylin']);
const UOS_IDS = new Set(['uos', 'uniontech', 'uniontechos']);

function unquoteOsReleaseValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      const inner = trimmed.slice(1, -1);
      return first === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner;
    }
  }
  return trimmed;
}

function classifyDistroFamily(osId: string): DistroFamily {
  if (!osId) {
    return 'unknown';
  }
  if (KYLIN_IDS.has(osId) || osId.includes('kylin')) {
    return 'kylin';
  }
  if (UOS_IDS.has(osId) || osId.includes('uniontech')) {
    return 'uos';
  }
  if (RHEL_IDS.has(osId)) {
    return 'rhel';
  }
  if (DEBIAN_IDS.has(osId)) {
    return 'debian';
  }
  return 'unknown';
}

/**
 * Parse `/etc/os-release` content into normalized OS identity fields and distro family.
 */
export function parseOsRelease(
  content: string,
): Pick<PlatformInfo, 'osId' | 'osName' | 'versionId' | 'distroFamily'> {
  const fields: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim().toUpperCase();
    const val = unquoteOsReleaseValue(trimmed.slice(eqIdx + 1));
    fields[key] = val;
  }

  const osId = (fields.ID ?? '').trim().toLowerCase();
  const osName = (fields.NAME ?? fields.PRETTY_NAME ?? '').trim();
  const versionId = (fields.VERSION_ID ?? '').trim();
  const distroFamily = classifyDistroFamily(osId);

  return {
    osId,
    osName,
    versionId,
    distroFamily,
  };
}

async function defaultFileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function detectPackageManager(
  hasCommand: (bin: string) => Promise<boolean>,
): Promise<PkgManager> {
  if (await hasCommand('dnf')) {
    return 'dnf';
  }
  if (await hasCommand('yum')) {
    return 'yum';
  }
  if (await hasCommand('apt-get')) {
    return 'apt';
  }
  return 'none';
}

async function detectFirewall(
  hasCommand: (bin: string) => Promise<boolean>,
  runner: CommandRunner,
): Promise<FirewallEngine> {
  const cEnv = { LC_ALL: 'C', LANG: 'C' };

  if (await hasCommand('firewall-cmd')) {
    const res = await runner('firewall-cmd', ['--state'], { timeoutMs: 3000, env: cEnv });
    if (res.code === 0 && res.stdout.toLowerCase().includes('running')) {
      return 'firewalld';
    }
  }

  if (await hasCommand('ufw')) {
    const res = await runner('ufw', ['status'], { timeoutMs: 3000, env: cEnv });
    if (res.code === 0 && /status:\s*active/i.test(res.stdout)) {
      return 'ufw';
    }
  }

  if ((await hasCommand('iptables')) || (await hasCommand('nft'))) {
    return 'iptables';
  }

  return 'none';
}

async function detectAuthLogPath(
  distroFamily: DistroFamily,
  fileExists: (filePath: string) => Promise<boolean>,
): Promise<string | null> {
  const candidates =
    distroFamily === 'debian'
      ? ['/var/log/auth.log', '/var/log/secure']
      : ['/var/log/secure', '/var/log/auth.log'];

  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Probe host OS release, package manager, active firewall engine, auth log path, and root status.
 */
export async function detectPlatform(deps: PlatformDetectDeps = {}): Promise<PlatformInfo> {
  const readFile = deps.readFile ?? ((p: string) => fs.readFile(p, 'utf8'));
  const fileExists = deps.fileExists ?? defaultFileExists;
  const hasCommand = deps.commandExists ?? commandExists;
  const runner = deps.runner ?? runCommand;
  const geteuid =
    deps.geteuid ?? (() => (typeof process.geteuid === 'function' ? process.geteuid() : -1));

  let osReleaseRaw = '';
  try {
    osReleaseRaw = await readFile('/etc/os-release');
  } catch {
    try {
      osReleaseRaw = await readFile('/usr/lib/os-release');
    } catch {
      osReleaseRaw = '';
    }
  }

  const osInfo = parseOsRelease(osReleaseRaw);
  const [pkgManager, firewall, authLogPath] = await Promise.all([
    detectPackageManager(hasCommand),
    detectFirewall(hasCommand, runner),
    detectAuthLogPath(osInfo.distroFamily, fileExists),
  ]);

  return {
    ...osInfo,
    pkgManager,
    firewall,
    authLogPath,
    isRoot: geteuid() === 0,
  };
}
