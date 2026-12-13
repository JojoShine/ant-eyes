import fs from 'node:fs/promises';
import os from 'node:os';
import { commandExists, runCommand } from '../../core/exec.js';
import type {
  CommandRunner,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../core/types.js';

export interface NetInterface {
  name: string;
  state: string;
  ipv4: string[];
  ipv6: string[];
  mac: string;
  mtu: number;
  speed: string | null;
  rxBytes: number;
  rxPackets: number;
  rxErrors: number;
  rxDropped: number;
  txBytes: number;
  txPackets: number;
  txErrors: number;
  txDropped: number;
}

export interface RouteEntry {
  destination: string;
  gateway: string | null;
  dev: string | null;
  proto: string | null;
  scope: string | null;
  src: string | null;
  metric: number | null;
  raw: string;
}

export interface ResolvConfData {
  nameservers: string[];
  search: string[];
}

export interface NetInfoData {
  source: 'ip-json' | 'ip-text' | 'proc-os';
  interfaces: NetInterface[];
  routes: RouteEntry[];
  dns: ResolvConfData;
}

export interface NetInfoOptions extends GlobalOptions {
  runner?: CommandRunner;
  readFile?: (filePath: string) => Promise<string>;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  networkInterfacesFn?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

interface RawIpJsonStatsDir {
  bytes?: unknown;
  packets?: unknown;
  errors?: unknown;
  dropped?: unknown;
}

interface RawIpJsonAddrInfo {
  family?: unknown;
  local?: unknown;
  prefixlen?: unknown;
}

interface RawIpJsonEntry {
  ifname?: unknown;
  flags?: unknown;
  mtu?: unknown;
  operstate?: unknown;
  address?: unknown;
  addr_info?: unknown;
  stats64?: { rx?: RawIpJsonStatsDir; tx?: RawIpJsonStatsDir };
  stats?: { rx?: RawIpJsonStatsDir; tx?: RawIpJsonStatsDir };
}

interface ProcNetDevRow {
  rxBytes: number;
  rxPackets: number;
  rxErrors: number;
  rxDropped: number;
  txBytes: number;
  txPackets: number;
  txErrors: number;
  txDropped: number;
}

const SAFE_IFACE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const ROUTE_TYPE_PREFIXES = new Set([
  'unicast',
  'local',
  'broadcast',
  'anycast',
  'multicast',
  'unreachable',
  'blackhole',
  'prohibit',
  'throw',
  'nat',
]);

function toNonNegInt(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    return Math.trunc(val);
  }
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }
  return 0;
}

function createEmptyInterface(name: string): NetInterface {
  return {
    name,
    state: 'UNKNOWN',
    ipv4: [],
    ipv6: [],
    mac: '',
    mtu: 0,
    speed: null,
    rxBytes: 0,
    rxPackets: 0,
    rxErrors: 0,
    rxDropped: 0,
    txBytes: 0,
    txPackets: 0,
    txErrors: 0,
    txDropped: 0,
  };
}

function isValidJsonArrayText(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[')) {
    return false;
  }
  try {
    return Array.isArray(JSON.parse(trimmed));
  } catch {
    return false;
  }
}

/**
 * Parse `ip -j addr` or `ip -j -s link` JSON output.
 * Never throws on malformed JSON or legacy `iproute2` error strings; returns `[]` on invalid input.
 */
export function parseIpAddrJson(raw: string): NetInterface[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  const result: NetInterface[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const entry = item as RawIpJsonEntry;
    if (typeof entry.ifname !== 'string' || !entry.ifname.trim()) {
      continue;
    }

    const name = entry.ifname.trim().split('@')[0];
    const iface = createEmptyInterface(name);

    const flags = Array.isArray(entry.flags)
      ? entry.flags.filter((f): f is string => typeof f === 'string').map((f) => f.toUpperCase())
      : [];

    if (typeof entry.operstate === 'string' && entry.operstate.trim()) {
      iface.state = entry.operstate.trim().toUpperCase();
    } else if (flags.includes('UP')) {
      iface.state = 'UP';
    } else if (flags.length > 0) {
      iface.state = 'DOWN';
    }

    iface.mtu = toNonNegInt(entry.mtu);
    if (typeof entry.address === 'string') {
      iface.mac = entry.address.trim().toLowerCase();
    }

    if (Array.isArray(entry.addr_info)) {
      for (const rawAddr of entry.addr_info) {
        if (!rawAddr || typeof rawAddr !== 'object') {
          continue;
        }
        const addr = rawAddr as RawIpJsonAddrInfo;
        if (typeof addr.local !== 'string' || !addr.local.trim()) {
          continue;
        }
        const local = addr.local.trim();
        const hasPrefix = typeof addr.prefixlen === 'number' && Number.isFinite(addr.prefixlen);
        const cidr = hasPrefix ? `${local}/${addr.prefixlen}` : local;

        if (addr.family === 'inet') {
          iface.ipv4.push(cidr);
        } else if (addr.family === 'inet6') {
          iface.ipv6.push(cidr);
        }
      }
    }

    const stats = entry.stats64 ?? entry.stats;
    if (stats && typeof stats === 'object') {
      if (stats.rx) {
        iface.rxBytes = toNonNegInt(stats.rx.bytes);
        iface.rxPackets = toNonNegInt(stats.rx.packets);
        iface.rxErrors = toNonNegInt(stats.rx.errors);
        iface.rxDropped = toNonNegInt(stats.rx.dropped);
      }
      if (stats.tx) {
        iface.txBytes = toNonNegInt(stats.tx.bytes);
        iface.txPackets = toNonNegInt(stats.tx.packets);
        iface.txErrors = toNonNegInt(stats.tx.errors);
        iface.txDropped = toNonNegInt(stats.tx.dropped);
      }
    }

    result.push(iface);
  }

  return result;
}

/**
 * Parse legacy plain-text `ip addr`, `ip -s addr`, or `ip -s link` output (CentOS 7 fallback).
 */
export function parseIpAddrText(raw: string): NetInterface[] {
  const lines = raw.split(/\r?\n/);
  const interfaces: NetInterface[] = [];
  let current: NetInterface | null = null;
  let pendingStats: { dir: 'RX' | 'TX'; cols: string[] } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    if (pendingStats) {
      if (/^\d+(?:\s+\d+)*$/.test(trimmed)) {
        const nums = trimmed.split(/\s+/).map((tok) => toNonNegInt(tok));
        if (current) {
          const idxOf = (col: string, fallback: number): number => {
            const idx = pendingStats!.cols.indexOf(col);
            return idx !== -1 ? idx : fallback;
          };
          const bytes = nums[idxOf('bytes', 0)] ?? 0;
          const packets = nums[idxOf('packets', 1)] ?? 0;
          const errors = nums[idxOf('errors', 2)] ?? 0;
          const dropped = nums[idxOf('dropped', 3)] ?? 0;
          if (pendingStats.dir === 'RX') {
            current.rxBytes = bytes;
            current.rxPackets = packets;
            current.rxErrors = errors;
            current.rxDropped = dropped;
          } else {
            current.txBytes = bytes;
            current.txPackets = packets;
            current.txErrors = errors;
            current.txDropped = dropped;
          }
        }
        pendingStats = null;
        continue;
      }
      pendingStats = null;
    }

    const headerMatch = /^\d+:\s+([^:\s@]+)(?:@[^:\s]+)?:\s+<([^>]*)>(.*)$/.exec(trimmed);
    if (headerMatch) {
      current = createEmptyInterface(headerMatch[1]);
      const flags = headerMatch[2].split(',').map((f) => f.trim().toUpperCase());
      const rest = headerMatch[3];

      const mtuMatch = /\bmtu\s+(\d+)/i.exec(rest);
      if (mtuMatch) {
        current.mtu = toNonNegInt(mtuMatch[1]);
      }

      const stateMatch = /\bstate\s+(\S+)/i.exec(rest);
      if (stateMatch) {
        current.state = stateMatch[1].toUpperCase();
      } else if (flags.includes('UP')) {
        current.state = 'UP';
      } else {
        current.state = 'DOWN';
      }

      interfaces.push(current);
      continue;
    }

    if (!current) {
      continue;
    }

    const linkMatch = /^link\/\S+(?:\s+([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5,}))?(?:\s|$)/.exec(trimmed);
    if (linkMatch) {
      if (linkMatch[1]) {
        current.mac = linkMatch[1].toLowerCase();
      }
      continue;
    }

    const inetMatch = /^inet\s+([^\s]+)(?:\s|$)/.exec(trimmed);
    if (inetMatch) {
      current.ipv4.push(inetMatch[1]);
      continue;
    }

    const inet6Match = /^inet6\s+([^\s]+)(?:\s|$)/.exec(trimmed);
    if (inet6Match) {
      current.ipv6.push(inet6Match[1]);
      continue;
    }

    const statsHeaderMatch = /^(RX|TX):\s+(.+)$/i.exec(trimmed);
    if (statsHeaderMatch) {
      const dir = statsHeaderMatch[1].toUpperCase() as 'RX' | 'TX';
      const cols = statsHeaderMatch[2].trim().toLowerCase().split(/\s+/);
      pendingStats = { dir, cols };
    }
  }

  return interfaces;
}

/**
 * Parse `ip route show` lines into structured `RouteEntry` records.
 */
export function parseIpRoute(raw: string): RouteEntry[] {
  const routes: RouteEntry[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const tokens = trimmed.split(/\s+/);
    if (tokens.length === 0) {
      continue;
    }

    let idx = 0;
    let destination = tokens[0];
    if (ROUTE_TYPE_PREFIXES.has(tokens[0].toLowerCase()) && tokens[1]) {
      destination = tokens[0].toLowerCase() === 'unicast' ? tokens[1] : `${tokens[0]} ${tokens[1]}`;
      idx = 2;
    } else {
      idx = 1;
    }

    let gateway: string | null = null;
    let dev: string | null = null;
    let proto: string | null = null;
    let scope: string | null = null;
    let src: string | null = null;
    let metric: number | null = null;

    while (idx < tokens.length) {
      const key = tokens[idx];
      const next = tokens[idx + 1];
      if (key === 'via' && next) {
        gateway = next;
        idx += 2;
        continue;
      }
      if (key === 'dev' && next) {
        dev = next;
        idx += 2;
        continue;
      }
      if (key === 'proto' && next) {
        proto = next;
        idx += 2;
        continue;
      }
      if (key === 'scope' && next) {
        scope = next;
        idx += 2;
        continue;
      }
      if (key === 'src' && next) {
        src = next;
        idx += 2;
        continue;
      }
      if (key === 'metric' && next) {
        const parsedMetric = Number(next);
        metric = Number.isFinite(parsedMetric) ? parsedMetric : null;
        idx += 2;
        continue;
      }
      idx += 1;
    }

    routes.push({
      destination,
      gateway,
      dev,
      proto,
      scope,
      src,
      metric,
      raw: trimmed,
    });
  }

  return routes;
}

/**
 * Parse `/etc/resolv.conf` into `nameservers` and `search` domains.
 */
export function parseResolvConf(raw: string): ResolvConfData {
  const nameservers: string[] = [];
  const search: string[] = [];
  let domainFallback: string | null = null;

  const pushUnique = (list: string[], value: string) => {
    if (value && !list.includes(value)) {
      list.push(value);
    }
  };

  for (const line of raw.split(/\r?\n/)) {
    const withoutComment = line.replace(/[;#].*$/, '').trim();
    if (!withoutComment) {
      continue;
    }
    const tokens = withoutComment.split(/\s+/);
    const directive = tokens[0]?.toLowerCase();
    if (directive === 'nameserver' && tokens[1]) {
      pushUnique(nameservers, tokens[1]);
    } else if (directive === 'search') {
      for (const dom of tokens.slice(1)) {
        pushUnique(search, dom);
      }
    } else if (directive === 'domain' && tokens[1]) {
      domainFallback = tokens[1];
    }
  }

  if (search.length === 0 && domainFallback) {
    search.push(domainFallback);
  }

  return { nameservers, search };
}

function parseProcNetDevSnapshot(raw: string): Map<string, ProcNetDevRow> {
  const map = new Map<string, ProcNetDevRow>();
  for (const line of raw.split(/\r?\n/)) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) {
      continue;
    }
    const dev = line.slice(0, colonIdx).trim();
    if (!dev || dev.includes('|')) {
      continue;
    }
    const fields = line
      .slice(colonIdx + 1)
      .trim()
      .split(/\s+/)
      .map((tok) => toNonNegInt(tok));
    if (fields.length < 12) {
      continue;
    }
    map.set(dev, {
      rxBytes: fields[0],
      rxPackets: fields[1],
      rxErrors: fields[2],
      rxDropped: fields[3],
      txBytes: fields[8],
      txPackets: fields[9],
      txErrors: fields[10],
      txDropped: fields[11],
    });
  }
  return map;
}

function mergeLinkStats(base: NetInterface[], linkStats: NetInterface[]): void {
  const statsByName = new Map(linkStats.map((entry) => [entry.name, entry]));
  for (const iface of base) {
    const st = statsByName.get(iface.name);
    if (!st) {
      continue;
    }
    iface.rxBytes = st.rxBytes;
    iface.rxPackets = st.rxPackets;
    iface.rxErrors = st.rxErrors;
    iface.rxDropped = st.rxDropped;
    iface.txBytes = st.txBytes;
    iface.txPackets = st.txPackets;
    iface.txErrors = st.txErrors;
    iface.txDropped = st.txDropped;
    if (!iface.mac && st.mac) {
      iface.mac = st.mac;
    }
    if (iface.mtu === 0 && st.mtu > 0) {
      iface.mtu = st.mtu;
    }
    if (iface.state === 'UNKNOWN' && st.state !== 'UNKNOWN') {
      iface.state = st.state;
    }
  }
}

function buildInterfacesFromOsAndProc(
  osIfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
  procStats: Map<string, ProcNetDevRow>,
): NetInterface[] {
  const byName = new Map<string, NetInterface>();

  for (const [name, addrs] of Object.entries(osIfaces)) {
    if (!addrs) {
      continue;
    }
    const iface = createEmptyInterface(name);
    iface.state = 'UP';
    for (const addr of addrs) {
      if (!iface.mac && addr.mac && addr.mac !== '00:00:00:00:00:00') {
        iface.mac = addr.mac.toLowerCase();
      }
      const value = addr.cidr || addr.address;
      if (!value) {
        continue;
      }
      if (addr.family === 'IPv4' && !iface.ipv4.includes(value)) {
        iface.ipv4.push(value);
      } else if (addr.family === 'IPv6' && !iface.ipv6.includes(value)) {
        iface.ipv6.push(value);
      }
    }
    byName.set(name, iface);
  }

  for (const [dev, stats] of procStats.entries()) {
    let iface = byName.get(dev);
    if (!iface) {
      iface = createEmptyInterface(dev);
      byName.set(dev, iface);
    }
    iface.rxBytes = stats.rxBytes;
    iface.rxPackets = stats.rxPackets;
    iface.rxErrors = stats.rxErrors;
    iface.rxDropped = stats.rxDropped;
    iface.txBytes = stats.txBytes;
    iface.txPackets = stats.txPackets;
    iface.txErrors = stats.txErrors;
    iface.txDropped = stats.txDropped;
  }

  return Array.from(byName.values());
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

async function enrichFromSysfs(
  interfaces: NetInterface[],
  readFile: (filePath: string) => Promise<string>,
): Promise<void> {
  await Promise.all(
    interfaces.map(async (iface) => {
      if (!SAFE_IFACE_NAME_RE.test(iface.name) || iface.name === '.' || iface.name === '..') {
        return;
      }
      const [speedRaw, operstateRaw] = await Promise.all([
        readSafe(readFile, `/sys/class/net/${iface.name}/speed`),
        readSafe(readFile, `/sys/class/net/${iface.name}/operstate`),
      ]);
      if (speedRaw !== null) {
        const mbps = Number.parseInt(speedRaw.trim(), 10);
        if (Number.isFinite(mbps) && mbps > 0) {
          iface.speed = `${mbps}Mb/s`;
        }
      }
      if (operstateRaw !== null) {
        const op = operstateRaw.trim().toUpperCase();
        if (op && op !== 'UNKNOWN' && (iface.state === 'UNKNOWN' || !iface.state)) {
          iface.state = op;
        }
      }
    }),
  );
}

function evaluateNetInfoFindings(data: NetInfoData): { findings: Finding[]; nextSteps: NextStep[] } {
  const findings: Finding[] = [];
  const nextSteps: NextStep[] = [
    { label: '查看 ARP 邻居表', command: 'ant-eyes net arp' },
    { label: '查看端口监听与 TCP 状态', command: 'ant-eyes net ports' },
    { label: '实时网卡流量速率监控', command: 'ant-eyes ops traffic' },
  ];

  for (const iface of data.interfaces) {
    if (
      iface.rxErrors > 0 ||
      iface.rxDropped > 0 ||
      iface.txErrors > 0 ||
      iface.txDropped > 0
    ) {
      findings.push({
        severity: 'warn',
        title: `网卡 ${iface.name} 存在丢包或错包`,
        detail: `RX 错包=${iface.rxErrors}, 丢包=${iface.rxDropped}; TX 错包=${iface.txErrors}, 丢包=${iface.txDropped}`,
        nextCommand: 'ant-eyes ops traffic',
      });
    }
  }

  const nonLoopback = data.interfaces.filter(
    (i) => i.name !== 'lo' && !i.name.startsWith('lo'),
  );
  if (
    nonLoopback.length > 0 &&
    !nonLoopback.some((i) => i.ipv4.length > 0 || i.ipv6.length > 0)
  ) {
    findings.push({
      severity: 'warn',
      title: '非回环网卡未配置有效 IP 地址',
      detail: `已检测 ${nonLoopback.length} 块非回环网卡，均无 IPv4/IPv6 地址`,
    });
  }

  if (data.dns.nameservers.length === 0) {
    findings.push({
      severity: 'warn',
      title: '未检测到 DNS nameserver 配置',
      detail: '/etc/resolv.conf 中未配置有效的 nameserver，域名解析可能失败',
    });
  }

  if (data.routes.length > 0 && !data.routes.some((r) => r.destination === 'default')) {
    findings.push({
      severity: 'warn',
      title: '未检测到默认路由 (default route)',
      detail: '路由表中缺少 default 网关记录，主机可能无法访问外部网络',
    });
  }

  if (findings.length === 0) {
    const upCount = data.interfaces.filter((i) => i.state === 'UP').length;
    const defaultGw = data.routes.find((r) => r.destination === 'default')?.gateway ?? '-';
    findings.push({
      severity: 'ok',
      title: '网卡、路由与 DNS 配置正常',
      detail: `共 ${data.interfaces.length} 个接口 (UP=${upCount})，默认网关 ${defaultGw}，DNS [${data.dns.nameservers.join(', ') || '无'}]`,
    });
  }

  return { findings, nextSteps };
}

/**
 * Collect host network interfaces, link error/drop counters, routing table, and DNS configuration.
 */
export async function runNetInfo(opts: NetInfoOptions = {}): Promise<ModuleResult<NetInfoData>> {
  const runner = opts.runner ?? runCommand;
  const readFile = opts.readFile ?? ((p: string) => fs.readFile(p, 'utf8'));
  const existsFn = opts.commandExistsFn ?? commandExists;
  const osIfacesFn = opts.networkInterfacesFn ?? os.networkInterfaces;
  const cEnv = { LC_ALL: 'C', LANG: 'C' };

  let source: NetInfoData['source'] = 'proc-os';
  let interfaces: NetInterface[] = [];
  let routes: RouteEntry[] = [];

  const hasIp = await existsFn('ip');
  if (hasIp) {
    const [addrJsonRes, linkJsonRes, routeRes] = await Promise.all([
      runner('ip', ['-j', 'addr'], { timeoutMs: 4000, env: cEnv }),
      runner('ip', ['-j', '-s', 'link'], { timeoutMs: 4000, env: cEnv }),
      runner('ip', ['route', 'show'], { timeoutMs: 4000, env: cEnv }),
    ]);

    if (routeRes.code === 0 && routeRes.stdout) {
      routes = parseIpRoute(routeRes.stdout);
    }

    if (addrJsonRes.code === 0 && isValidJsonArrayText(addrJsonRes.stdout)) {
      interfaces = parseIpAddrJson(addrJsonRes.stdout);
      source = 'ip-json';

      if (linkJsonRes.code === 0 && isValidJsonArrayText(linkJsonRes.stdout)) {
        mergeLinkStats(interfaces, parseIpAddrJson(linkJsonRes.stdout));
      } else {
        const linkTextRes = await runner('ip', ['-s', 'link'], { timeoutMs: 4000, env: cEnv });
        if (linkTextRes.code === 0 && linkTextRes.stdout) {
          mergeLinkStats(interfaces, parseIpAddrText(linkTextRes.stdout));
        }
      }
    } else {
      const [addrTextRes, linkTextRes] = await Promise.all([
        runner('ip', ['addr'], { timeoutMs: 4000, env: cEnv }),
        runner('ip', ['-s', 'link'], { timeoutMs: 4000, env: cEnv }),
      ]);
      if (addrTextRes.code === 0 && addrTextRes.stdout) {
        interfaces = parseIpAddrText(addrTextRes.stdout);
        source = 'ip-text';
        if (linkTextRes.code === 0 && linkTextRes.stdout) {
          mergeLinkStats(interfaces, parseIpAddrText(linkTextRes.stdout));
        }
      }
    }
  }

  if (interfaces.length === 0) {
    const procRaw = await readSafe(readFile, '/proc/net/dev');
    const procStats = procRaw ? parseProcNetDevSnapshot(procRaw) : new Map<string, ProcNetDevRow>();
    interfaces = buildInterfacesFromOsAndProc(osIfacesFn(), procStats);
    source = 'proc-os';
  }

  await enrichFromSysfs(interfaces, readFile);

  const resolvRaw = (await readSafe(readFile, '/etc/resolv.conf')) ?? '';
  const dns = parseResolvConf(resolvRaw);

  const data: NetInfoData = {
    source,
    interfaces,
    routes,
    dns,
  };

  const { findings, nextSteps } = evaluateNetInfoFindings(data);
  const warnCount = findings.filter((f) => f.severity !== 'ok').length;

  return {
    title: '网络接口、路由与 DNS 信息 (net info)',
    summary:
      warnCount > 0
        ? `检测到 ${interfaces.length} 个网络接口，存在 ${warnCount} 项告警 (数据来源: ${source})`
        : `网络配置正常，共 ${interfaces.length} 个网络接口，${routes.length} 条路由 (数据来源: ${source})`,
    data,
    findings,
    nextSteps,
  };
}
