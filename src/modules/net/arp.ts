import fs from 'node:fs/promises';
import net from 'node:net';
import { commandExists, runCommand } from '../../core/exec.js';
import type {
  CommandRunner,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../core/types.js';

export interface ArpEntry {
  ip: string;
  mac: string;
  dev: string;
  state: string;
}

export interface NetArpOptions extends GlobalOptions {
  runner?: CommandRunner;
  readFile?: (filePath: string) => Promise<string>;
  commandExistsFn?: (bin: string) => Promise<boolean>;
}

const NEIGH_STATES = new Set([
  'REACHABLE',
  'STALE',
  'DELAY',
  'PROBE',
  'FAILED',
  'INCOMPLETE',
  'PERMANENT',
  'NOARP',
  'NONE',
]);

const ZERO_MAC_RE = /^00(?::00){5}$/;
const BROADCAST_MAC_RE = /^ff(?::ff){5}$/i;

function isIgnoredMac(mac: string): boolean {
  const clean = mac.trim().toLowerCase();
  return !clean || ZERO_MAC_RE.test(clean) || BROADCAST_MAC_RE.test(clean);
}

function normalizeMac(mac: string): string {
  const parts = mac.trim().toLowerCase().split(':');
  if (parts.length === 6 && parts.every((p) => /^[0-9a-f]{1,2}$/.test(p))) {
    return parts.map((p) => p.padStart(2, '0')).join(':');
  }
  return mac.trim().toLowerCase();
}

function parseProcNetArpFlags(flagsRaw: string, mac: string): string {
  const flags = flagsRaw.trim().toLowerCase();
  if (flags === '0x0' || isIgnoredMac(mac)) {
    return 'INCOMPLETE';
  }
  if (flags === '0x6') {
    return 'PERMANENT';
  }
  return 'REACHABLE';
}

/**
 * Parse `ip neigh show` or `/proc/net/arp` output into structured `ArpEntry[]`.
 */
export function parseIpNeigh(raw: string): ArpEntry[] {
  const entries: ArpEntry[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (/^IP\s+address\s+HW\s+type/i.test(trimmed)) {
      continue;
    }

    const tokens = trimmed.split(/\s+/);
    if (tokens.length < 3) {
      continue;
    }

    // `/proc/net/arp` format: <ip> <hw_type> <flags> <hw_addr> <mask> <device>
    if (tokens.length >= 6 && /^0x[0-9a-f]+$/i.test(tokens[1]) && /^0x[0-9a-f]+$/i.test(tokens[2])) {
      const ip = tokens[0];
      const mac = normalizeMac(tokens[3]);
      const dev = tokens[5];
      const state = parseProcNetArpFlags(tokens[2], mac);
      entries.push({ ip, mac, dev, state });
      continue;
    }

    // `ip neigh show` format: <ip> dev <dev> [lladdr <mac>] [router] <STATE>
    const ip = tokens[0];
    let dev = '';
    let mac = '';
    let state = 'UNKNOWN';

    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === 'dev' && tokens[i + 1]) {
        dev = tokens[i + 1];
        i++;
        continue;
      }
      if (tok === 'lladdr' && tokens[i + 1]) {
        mac = normalizeMac(tokens[i + 1]);
        i++;
        continue;
      }
    }

    for (let i = tokens.length - 1; i >= 1; i--) {
      const upper = tokens[i].toUpperCase();
      if (NEIGH_STATES.has(upper)) {
        state = upper;
        break;
      }
    }

    entries.push({ ip, mac, dev, state });
  }

  return entries;
}

function parseBsdArp(raw: string): ArpEntry[] {
  const entries: ArpEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = /\(([^)]+)\)\s+at\s+(\S+)\s+on\s+(\S+)/i.exec(line.trim());
    if (!match) {
      continue;
    }
    const ip = match[1];
    const macToken = match[2];
    const dev = match[3];
    const incomplete = macToken.toLowerCase() === '(incomplete)';
    entries.push({
      ip,
      mac: incomplete ? '' : normalizeMac(macToken),
      dev,
      state: incomplete ? 'INCOMPLETE' : 'REACHABLE',
    });
  }
  return entries;
}

/**
 * Detect FAILED/INCOMPLETE ARP neighbors and anomalous shared MAC addresses across distinct IPs
 * within the same interface and IP family (excluding zero and broadcast MACs).
 */
export function detectArpAnomalies(entries: ArpEntry[]): Finding[] {
  const findings: Finding[] = [];

  for (const entry of entries) {
    const state = entry.state.toUpperCase();
    if (state === 'FAILED' || state === 'INCOMPLETE') {
      findings.push({
        severity: 'warn',
        title: `ARP 邻居解析异常 (${state}): ${entry.ip}`,
        detail: `网卡 ${entry.dev || 'unknown'} 对目标 IP ${entry.ip} 的链路层解析处于 ${state} 状态`,
        nextCommand: `ant-eyes net probe ${entry.ip}`,
      });
    }
  }

  const macGroups = new Map<string, { dev: string; mac: string; ips: Set<string> }>();
  for (const entry of entries) {
    const mac = normalizeMac(entry.mac);
    if (isIgnoredMac(mac)) {
      continue;
    }
    const family = net.isIPv6(entry.ip) ? 'v6' : 'v4';
    const devKey = entry.dev || 'default';
    const key = `${devKey}::${family}::${mac}`;
    let group = macGroups.get(key);
    if (!group) {
      group = { dev: devKey, mac, ips: new Set<string>() };
      macGroups.set(key, group);
    }
    if (entry.ip) {
      group.ips.add(entry.ip);
    }
  }

  for (const group of macGroups.values()) {
    if (group.ips.size > 1) {
      const ipList = Array.from(group.ips).join(', ');
      findings.push({
        severity: 'warn',
        title: `检测到同网段多 IP 共享同一 MAC (${group.mac})`,
        detail: `网卡 ${group.dev} 上多个不同 IP [${ipList}] 映射到同一 MAC ${group.mac}，请排查 ARP 欺骗、IP 冲突或虚拟 VIP/代理 ARP 配置`,
      });
    }
  }

  return findings;
}

/**
 * Inspect host ARP / neighbor table and report FAILED/INCOMPLETE or shared-MAC anomalies.
 */
export async function runNetArp(opts: NetArpOptions = {}): Promise<ModuleResult<ArpEntry[]>> {
  const runner = opts.runner ?? runCommand;
  const readFile = opts.readFile ?? ((p: string) => fs.readFile(p, 'utf8'));
  const existsFn = opts.commandExistsFn ?? commandExists;
  const cEnv = { LC_ALL: 'C', LANG: 'C' };

  let entries: ArpEntry[] = [];
  let sourceLabel = 'ip neigh';
  let readSucceeded = false;

  if (await existsFn('ip')) {
    const res = await runner('ip', ['neigh', 'show'], { timeoutMs: 4000, env: cEnv });
    if (res.code === 0) {
      entries = parseIpNeigh(res.stdout);
      readSucceeded = true;
    }
  }

  if (!readSucceeded) {
    try {
      const procArpRaw = await readFile('/proc/net/arp');
      entries = parseIpNeigh(procArpRaw);
      sourceLabel = '/proc/net/arp';
      readSucceeded = true;
    } catch {
      // Fallback to BSD arp -an on non-Linux hosts if available
    }
  }

  if (!readSucceeded && (await existsFn('arp'))) {
    const arpRes = await runner('arp', ['-an'], { timeoutMs: 4000, env: cEnv });
    if (arpRes.code === 0) {
      entries = parseBsdArp(arpRes.stdout);
      sourceLabel = 'arp -an';
      readSucceeded = true;
    }
  }

  const findings = detectArpAnomalies(entries);
  if (!readSucceeded) {
    findings.push({
      severity: 'warn',
      title: '无法读取系统 ARP/邻居表',
      detail: '未检测到可用的 ip 命令、/proc/net/arp 或 arp 工具',
    });
  } else if (findings.length === 0) {
    findings.push({
      severity: 'ok',
      title: 'ARP / 邻居表状态正常',
      detail:
        entries.length > 0
          ? `共 ${entries.length} 条邻居记录 (${sourceLabel})，未检测到 FAILED/INCOMPLETE 或异常共享 MAC`
          : `当前 ARP / 邻居表为空 (${sourceLabel})`,
    });
  }

  const nextSteps: NextStep[] = [
    { label: '查看网卡、路由与 DNS 信息', command: 'ant-eyes net info' },
    { label: '查看端口监听与连接状态', command: 'ant-eyes net ports' },
  ];

  const anomalyCount = findings.filter((f) => f.severity !== 'ok').length;

  return {
    title: 'ARP 与邻居表检查 (net arp)',
    summary:
      anomalyCount > 0
        ? `共 ${entries.length} 条 ARP 记录，发现 ${anomalyCount} 项异常告警 (${sourceLabel})`
        : `共 ${entries.length} 条 ARP 记录，未发现异常 (${sourceLabel})`,
    data: entries,
    findings,
    nextSteps,
  };
}
