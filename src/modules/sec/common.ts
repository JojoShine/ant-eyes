import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import { runCommand } from '../../core/exec.js';
import {
  assertSshNotLockedOut,
  extractSshClientIp,
  validatePortSpec,
} from '../../core/guard.js';
import { detectPlatform, type FirewallEngine, type PlatformInfo } from '../../core/platform.js';
import type {
  CommandRunner,
  ExecResult,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../core/types.js';

export interface PlannedCommand {
  bin: string;
  args: string[];
}

export interface SecCommonOptions extends GlobalOptions {
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  platform?: PlatformInfo;
  readFileFn?: (filePath: string) => Promise<string>;
  confirm?: (msg: string) => Promise<boolean>;
  sshConnEnv?: string;
}

export const C_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C', LANG: 'C' };

const IPV4_MAPPED_EXACT_RE = /^(?:::ffff:|(?:0+:){5}ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/i;

export function formatPlannedCommands(commands: PlannedCommand[]): string[] {
  return commands.map((cmd) => `${cmd.bin} ${cmd.args.join(' ')}`);
}

export async function checkWriteConsent(
  opts: { dryRun?: boolean; yes?: boolean; confirm?: (msg: string) => Promise<boolean> },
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

export async function resolveFirewallEngine(opts: {
  platform?: PlatformInfo;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
}): Promise<{ engine: FirewallEngine; platform: PlatformInfo }> {
  if (opts.platform) {
    return { engine: opts.platform.firewall, platform: opts.platform };
  }
  const platform = await detectPlatform({
    commandExists: opts.commandExistsFn,
    runner: opts.runner,
  });
  return { engine: platform.firewall, platform };
}

export function normalizeIpLiteral(ipOrCidr: string): string {
  if (ipOrCidr.includes('/')) {
    return ipOrCidr;
  }
  const match = IPV4_MAPPED_EXACT_RE.exec(ipOrCidr);
  if (match && net.isIPv4(match[1])) {
    return match[1];
  }
  return ipOrCidr;
}

export function ipFamilyForSpec(ipOrCidr: string): 'ipv4' | 'ipv6' {
  const normalized = normalizeIpLiteral(ipOrCidr);
  return normalized.includes(':') ? 'ipv6' : 'ipv4';
}

export async function readFileSafe(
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
 * Detect active SSH daemon port from `/etc/ssh/sshd_config` (or `$SSH_CONNECTION` 4th token), falling back to `22`.
 */
export function detectCurrentSshPort(sshdConfigRaw?: string, sshConnEnv?: string): number {
  let configRaw = sshdConfigRaw;
  if (configRaw === undefined) {
    try {
      configRaw = fsSync.readFileSync('/etc/ssh/sshd_config', 'utf8');
    } catch {
      configRaw = '';
    }
  }

  const rawConn = sshConnEnv !== undefined ? sshConnEnv : process.env.SSH_CONNECTION;
  let sshConnPort: number | null = null;
  if (rawConn) {
    const tokens = rawConn.trim().split(/\s+/);
    if (tokens.length >= 4 && /^\d+$/.test(tokens[3])) {
      const parsed = Number.parseInt(tokens[3], 10);
      if (parsed >= 1 && parsed <= 65535) {
        sshConnPort = parsed;
      }
    }
  }

  const sshdPorts: number[] = [];
  for (const line of configRaw.split(/\r?\n/)) {
    const stripped = line.replace(/#.*$/, '').trim();
    if (!stripped) {
      continue;
    }
    const match = /^Port\s+(\d+)$/i.exec(stripped);
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (parsed >= 1 && parsed <= 65535) {
        sshdPorts.push(parsed);
      }
    }
  }

  if (sshConnPort !== null) {
    return sshConnPort;
  }

  if (sshdPorts.length > 0) {
    return sshdPorts[0];
  }

  return 22;
}

/**
 * Prevent locking out the active SSH session when adding a ban/deny rule for `ipOrCidr`.
 * Unconditionally checks `$SSH_CONNECTION` client IP (normalizing IPv4-mapped `::ffff:` addresses).
 */
export function assertIpNotMatchingSshClient(
  ipOrCidr: string,
  sshConnEnv?: string,
  actionLabel = 'block',
): void {
  const clientIp = extractSshClientIp(sshConnEnv);
  if (!clientIp) {
    return;
  }

  let matchesActiveSshClient = false;
  try {
    assertSshNotLockedOut(22, 22, [ipOrCidr], sshConnEnv);
    matchesActiveSshClient = true;
  } catch {
    matchesActiveSshClient = false;
  }

  if (matchesActiveSshClient) {
    throw new Error(
      `SSH anti-lockout check failed: cannot ${actionLabel} ${ipOrCidr} because it matches active SSH client IP ${clientIp}. Remove your management IP from the target range.`,
    );
  }
}

/**
 * Check whether a validated port or range spec (`80` or `8000-8010`) covers `targetPort`.
 */
export function portSpecCoversPort(portSpec: string, targetPort: number): boolean {
  if (!validatePortSpec(portSpec)) {
    return false;
  }
  const dashIdx = portSpec.indexOf('-');
  if (dashIdx === -1) {
    return Number.parseInt(portSpec, 10) === targetPort;
  }
  const start = Number.parseInt(portSpec.slice(0, dashIdx), 10);
  const end = Number.parseInt(portSpec.slice(dashIdx + 1), 10);
  return targetPort >= start && targetPort <= end;
}

export async function executePlannedCommands(
  commands: PlannedCommand[],
  runner: CommandRunner = runCommand,
  dryRun = false,
  timeoutMs = 15000,
): Promise<{
  ok: boolean;
  results: ExecResult[];
  executedCommands: string[];
  failedResult?: ExecResult;
}> {
  const results: ExecResult[] = [];
  const executedCommands: string[] = [];

  for (const cmd of commands) {
    const res = await runner(cmd.bin, cmd.args, {
      dryRun,
      timeoutMs,
      env: C_ENV,
    });
    results.push(res);
    executedCommands.push(res.command || `${cmd.bin} ${cmd.args.join(' ')}`);
    if (!dryRun && res.code !== 0) {
      return {
        ok: false,
        results,
        executedCommands,
        failedResult: res,
      };
    }
  }

  return {
    ok: true,
    results,
    executedCommands,
  };
}

export function buildCancelledResult(
  title: string,
  actionLabel: string,
  plannedCommands: string[],
  extraData: Record<string, unknown> = {},
  nextSteps: NextStep[] = [],
): ModuleResult<Record<string, unknown>> {
  return {
    title,
    summary: '操作已取消 (未获确认)',
    data: {
      cancelled: true,
      plannedCommands,
      ...extraData,
    },
    findings: [
      {
        severity: 'warn',
        title: `已取消${actionLabel}`,
        detail:
          plannedCommands.length > 0
            ? `拟执行命令未执行: ${plannedCommands.join(' && ')}`
            : '未获确认，未对系统做任何修改',
      },
    ],
    nextSteps,
  };
}

export function buildWriteFailureResult(
  title: string,
  failed: ExecResult,
  executedCommands: string[],
  extraData: Record<string, unknown> = {},
): ModuleResult<Record<string, unknown>> {
  const detail = failed.stderr.trim() || failed.stdout.trim() || `${failed.command} exited with code ${failed.code}`;
  return {
    title,
    summary: `执行失败: ${failed.command}`,
    data: {
      failedCommand: failed.command,
      exitCode: failed.code,
      stderr: failed.stderr,
      executedCommands,
      ...extraData,
    },
    findings: [
      {
        severity: 'crit',
        title: '防火墙/安全命令执行失败',
        detail,
      },
    ],
    nextSteps: [],
  };
}

export function buildUnsupportedFirewallResult(
  title: string,
  engine: FirewallEngine,
  readOnlyHint: string,
  nextSteps: NextStep[] = [],
): ModuleResult<Record<string, unknown>> {
  const findings: Finding[] = [
    {
      severity: 'warn',
      title: `当前防火墙引擎 (${engine}) 不支持自动修改`,
      detail: readOnlyHint,
    },
  ];
  return {
    title,
    summary: `当前检测到防火墙后端为 ${engine}，未执行自动修改`,
    data: { engine, unsupported: true },
    findings,
    nextSteps,
  };
}
