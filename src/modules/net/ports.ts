import { ensureCommand } from '../../core/deps.js';
import { commandExists, runCommand } from '../../core/exec.js';
import { detectPlatform, type PlatformInfo } from '../../core/platform.js';
import type {
  CommandRunner,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../core/types.js';

export interface ListeningPort {
  proto: 'tcp' | 'udp';
  bind: string;
  port: number;
  pid: number | null;
  process: string;
  exposedSensitive: boolean;
}

export interface RemoteIpCount {
  ip: string;
  count: number;
}

export interface TcpStateSummary {
  total: number;
  states: Record<string, number>;
  topRemoteIps: RemoteIpCount[];
}

export interface NetPortsData {
  source: 'ss' | 'netstat' | 'unavailable';
  listening: ListeningPort[];
  tcp: TcpStateSummary;
}

export interface NetPortsOptions extends GlobalOptions {
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  platform?: PlatformInfo;
  confirm?: (msg: string) => Promise<boolean>;
}

export const SENSITIVE_PORTS = new Set<number>([
  3306,
  5432,
  6379,
  27017,
  9000,
  9092,
  5672,
  15672,
]);

const WILDCARD_BINDS = new Set(['0.0.0.0', '::', '*', '[::]', '::ffff:0.0.0.0']);
const IPV4_MAPPED_RE = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

const TCP_STATE_MAP: Record<string, string> = {
  ESTAB: 'ESTABLISHED',
  ESTABLISHED: 'ESTABLISHED',
  'TIME-WAIT': 'TIME_WAIT',
  TIME_WAIT: 'TIME_WAIT',
  'CLOSE-WAIT': 'CLOSE_WAIT',
  CLOSE_WAIT: 'CLOSE_WAIT',
  'SYN-RECV': 'SYN_RECV',
  SYN_RECV: 'SYN_RECV',
  'SYN-SENT': 'SYN_SENT',
  SYN_SENT: 'SYN_SENT',
  'FIN-WAIT-1': 'FIN_WAIT_1',
  FIN_WAIT1: 'FIN_WAIT_1',
  'FIN-WAIT-2': 'FIN_WAIT_2',
  FIN_WAIT2: 'FIN_WAIT_2',
  'LAST-ACK': 'LAST_ACK',
  LAST_ACK: 'LAST_ACK',
  LISTEN: 'LISTEN',
  CLOSING: 'CLOSING',
  CLOSE: 'CLOSE',
  UNCONN: 'UNCONN',
};

function normalizeTcpState(rawState: string): string {
  const upper = rawState.trim().toUpperCase();
  return TCP_STATE_MAP[upper] ?? upper.replace(/-/g, '_');
}

function splitHostPort(addrPort: string): { host: string; port: number | null } {
  const trimmed = addrPort.trim();
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon === -1) {
    return { host: trimmed, port: null };
  }

  let host = trimmed.slice(0, lastColon);
  const portStr = trimmed.slice(lastColon + 1);

  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }

  const mapped = IPV4_MAPPED_RE.exec(host);
  if (mapped) {
    host = mapped[1];
  }

  const port = /^\d+$/.test(portStr) ? Number.parseInt(portStr, 10) : null;
  return {
    host,
    port: port !== null && port >= 0 && port <= 65535 ? port : null,
  };
}

function isWildcardBind(bind: string): boolean {
  const withoutZone = bind.split('%')[0].toLowerCase();
  return WILDCARD_BINDS.has(withoutZone);
}

function parseSsProcessInfo(rest: string): { pid: number | null; process: string } {
  const nameMatch = /"([^"]+)"/.exec(rest);
  const pidMatch = /\bpid=(\d+)/.exec(rest);
  return {
    pid: pidMatch ? Number.parseInt(pidMatch[1], 10) : null,
    process: nameMatch ? nameMatch[1] : '',
  };
}

function parseNetstatProgramInfo(token: string): { pid: number | null; process: string } {
  const trimmed = token.trim();
  if (!trimmed || trimmed === '-') {
    return { pid: null, process: '' };
  }
  const match = /^(\d+)\/(.+)$/.exec(trimmed);
  if (!match) {
    return { pid: null, process: trimmed };
  }
  const pid = Number.parseInt(match[1], 10);
  const proc = match[2].replace(/:.*$/, '').trim();
  return {
    pid: Number.isFinite(pid) ? pid : null,
    process: proc,
  };
}

/**
 * Parse `ss -tulnp` or `netstat -tulnp` listening socket output and flag sensitive ports
 * bound to wildcard addresses (`0.0.0.0`, `::`, `*`, `[::]`).
 */
export function parseSsListening(raw: string): ListeningPort[] {
  const ports: ListeningPort[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (
      /^Netid\s+/i.test(trimmed) ||
      /^State\s+/i.test(trimmed) ||
      /^Proto\s+/i.test(trimmed) ||
      /^Active\s+/i.test(trimmed)
    ) {
      continue;
    }

    const cols = trimmed.split(/\s+/);
    if (cols.length < 5) {
      continue;
    }

    const rawProto = cols[0].toLowerCase();
    if (!rawProto.startsWith('tcp') && !rawProto.startsWith('udp')) {
      continue;
    }
    const proto: 'tcp' | 'udp' = rawProto.startsWith('udp') ? 'udp' : 'tcp';

    // `netstat -tulnp` puts numeric Recv-Q in col[1] & Send-Q in col[2]; `ss -tulnp` puts State in col[1].
    const isNetstat = /^\d+$/.test(cols[1]) && /^\d+$/.test(cols[2]);

    let localAddrPort = '';
    let pid: number | null = null;
    let process = '';

    if (isNetstat) {
      if (cols.length < 6) {
        continue;
      }
      localAddrPort = cols[3];
      const stateOrProg = cols[5];
      if (stateOrProg === 'LISTEN' || stateOrProg === 'ESTABLISHED') {
        const progToken = cols.slice(6).join(' ');
        ({ pid, process } = parseNetstatProgramInfo(progToken));
      } else if (proto === 'udp') {
        // UDP lines in netstat often omit State, so cols[5] is directly PID/Program
        const progToken = cols.slice(5).join(' ');
        ({ pid, process } = parseNetstatProgramInfo(progToken));
      } else {
        continue;
      }
    } else {
      const state = cols[1].toUpperCase();
      if (proto === 'tcp' && state !== 'LISTEN') {
        continue;
      }
      if (proto === 'udp' && state !== 'UNCONN' && state !== 'LISTEN') {
        continue;
      }
      localAddrPort = cols[4];
      const procRest = cols.slice(6).join(' ');
      ({ pid, process } = parseSsProcessInfo(procRest));
    }

    const { host, port } = splitHostPort(localAddrPort);
    if (port === null || port <= 0) {
      continue;
    }

    const exposedSensitive = SENSITIVE_PORTS.has(port) && isWildcardBind(host);
    ports.push({
      proto,
      bind: host,
      port,
      pid,
      process,
      exposedSensitive,
    });
  }

  return ports;
}

/**
 * Parse `ss -tan` (or `netstat -tan`) output into normalized TCP state counts and Top 10 remote IPs.
 */
export function parseSsTcpStates(raw: string): TcpStateSummary {
  const states: Record<string, number> = {};
  const remoteCounts = new Map<string, number>();
  let total = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (
      /^State\s+/i.test(trimmed) ||
      /^Netid\s+/i.test(trimmed) ||
      /^Proto\s+/i.test(trimmed) ||
      /^Active\s+/i.test(trimmed)
    ) {
      continue;
    }

    const cols = trimmed.split(/\s+/);
    if (cols.length < 5) {
      continue;
    }

    let rawState = '';
    let peerAddrPort = '';

    const headLower = cols[0].toLowerCase();
    if ((headLower.startsWith('tcp') || headLower.startsWith('udp')) && /^\d+$/.test(cols[1])) {
      // `netstat -tan`: Proto Recv-Q Send-Q Local Foreign State
      if (cols.length < 6) {
        continue;
      }
      rawState = cols[5];
      peerAddrPort = cols[4];
    } else if (headLower === 'tcp' || headLower === 'tcp6') {
      // `ss` with Netid column
      if (cols.length < 6) {
        continue;
      }
      rawState = cols[1];
      peerAddrPort = cols[5];
    } else {
      // `ss -tan`: State Recv-Q Send-Q Local Peer
      rawState = cols[0];
      peerAddrPort = cols[4];
    }

    const state = normalizeTcpState(rawState);
    states[state] = (states[state] ?? 0) + 1;
    total++;

    if (state !== 'LISTEN' && state !== 'UNCONN') {
      const { host } = splitHostPort(peerAddrPort);
      const cleanIp = host.split('%')[0];
      if (
        cleanIp &&
        cleanIp !== '*' &&
        cleanIp !== '0.0.0.0' &&
        cleanIp !== '::'
      ) {
        remoteCounts.set(cleanIp, (remoteCounts.get(cleanIp) ?? 0) + 1);
      }
    }
  }

  const topRemoteIps = Array.from(remoteCounts.entries())
    .map(([ip, count]) => ({ ip, count }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.ip.localeCompare(b.ip)))
    .slice(0, 10);

  return {
    total,
    states,
    topRemoteIps,
  };
}

function evaluateNetPortsFindings(data: NetPortsData): { findings: Finding[]; nextSteps: NextStep[] } {
  const findings: Finding[] = [];
  const nextSteps: NextStep[] = [];

  const exposed = data.listening.filter((p) => p.exposedSensitive);
  for (const portEntry of exposed) {
    const procLabel = portEntry.process || 'unknown';
    findings.push({
      severity: 'warn',
      title: `敏感端口 ${portEntry.port} (${procLabel}) 暴露在全网监听地址 ${portEntry.bind}`,
      detail: `${portEntry.proto.toUpperCase()} 端口 ${portEntry.port} 当前监听在 ${portEntry.bind}${portEntry.pid ? ` (PID ${portEntry.pid})` : ''}，建议绑定内网/127.0.0.1 或通过防火墙白名单限制来源 IP`,
      nextCommand: 'ant-eyes sec whitelist',
    });
  }

  const closeWait = data.tcp.states.CLOSE_WAIT ?? 0;
  if (closeWait > 100) {
    findings.push({
      severity: 'warn',
      title: `TCP CLOSE_WAIT 连接数过高 (${closeWait})`,
      detail: `当前 CLOSE_WAIT=${closeWait} (告警阈值 > 100)，请排查对应后端服务是否存在连接未关闭或资源泄漏`,
    });
  }

  const synRecv = data.tcp.states.SYN_RECV ?? 0;
  if (synRecv > 200) {
    findings.push({
      severity: 'warn',
      title: `TCP SYN_RECV 半连接数过高 (${synRecv})`,
      detail: `当前 SYN_RECV=${synRecv} (告警阈值 > 200)，可能存在 SYN Flood 异常流量或服务端处理积压`,
      nextCommand: 'ant-eyes ops traffic',
    });
  }

  if (exposed.length > 0) {
    nextSteps.push({
      label: '使用端口白名单收敛敏感端口暴露',
      command: 'ant-eyes sec whitelist',
    });
  }
  nextSteps.push(
    { label: '查看防火墙当前放行规则', command: 'ant-eyes sec fw' },
    { label: '查看实时流量与异常连接', command: 'ant-eyes ops traffic' },
  );

  if (data.source === 'unavailable') {
    findings.push({
      severity: 'warn',
      title: '缺少 ss 与 netstat 工具，无法采集本机监听端口',
      detail: '请安装 iproute2 (提供 ss) 或 net-tools (提供 netstat)，或运行 ant-eyes sys repo --load-offline 导入离线包',
    });
  } else if (findings.length === 0) {
    const established = data.tcp.states.ESTABLISHED ?? 0;
    findings.push({
      severity: 'ok',
      title: '端口监听与 TCP 连接状态正常',
      detail: `共 ${data.listening.length} 个监听端口，TCP 连接总计 ${data.tcp.total} (ESTABLISHED=${established}, CLOSE_WAIT=${closeWait}, SYN_RECV=${synRecv})`,
    });
  }

  return { findings, nextSteps };
}

/**
 * Inspect listening TCP/UDP ports (with sensitive-port exposure warnings) and TCP connection states.
 */
export async function runNetPorts(opts: NetPortsOptions = {}): Promise<ModuleResult<NetPortsData>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const cEnv = { LC_ALL: 'C', LANG: 'C' };

  let source: NetPortsData['source'] = 'unavailable';
  let listeningRaw = '';
  let tcpRaw = '';

  let hasSs = await existsFn('ss');
  if (hasSs) {
    const [listenRes, tcpRes] = await Promise.all([
      runner('ss', ['-tulnp'], { timeoutMs: 4000, env: cEnv }),
      runner('ss', ['-tan'], { timeoutMs: 4000, env: cEnv }),
    ]);
    if (listenRes.code === 0) {
      source = 'ss';
      listeningRaw = listenRes.stdout;
      tcpRaw = tcpRes.code === 0 ? tcpRes.stdout : '';
    }
  }

  if (source === 'unavailable' && (await existsFn('netstat'))) {
    const [listenRes, tcpRes] = await Promise.all([
      runner('netstat', ['-tulnp'], { timeoutMs: 4000, env: cEnv }),
      runner('netstat', ['-tan'], { timeoutMs: 4000, env: cEnv }),
    ]);
    if (listenRes.code === 0) {
      source = 'netstat';
      listeningRaw = listenRes.stdout;
      tcpRaw = tcpRes.code === 0 ? tcpRes.stdout : '';
    }
  }

  if (source === 'unavailable' && !hasSs && (opts.autoInstall || opts.confirm)) {
    const platform = opts.platform ?? (await detectPlatform({ runner, commandExists: existsFn }));
    const dep = await ensureCommand('ss', {
      platform,
      global: opts,
      confirm: opts.confirm,
      runner,
      commandExistsFn: existsFn,
    });
    if (dep.status === 'installed' || dep.status === 'mirror-switched-and-installed') {
      const [listenRes, tcpRes] = await Promise.all([
        runner('ss', ['-tulnp'], { timeoutMs: 4000, env: cEnv }),
        runner('ss', ['-tan'], { timeoutMs: 4000, env: cEnv }),
      ]);
      if (listenRes.code === 0) {
        source = 'ss';
        listeningRaw = listenRes.stdout;
        tcpRaw = tcpRes.code === 0 ? tcpRes.stdout : '';
      }
    }
  }

  const listening = listeningRaw ? parseSsListening(listeningRaw) : [];
  const tcp = tcpRaw ? parseSsTcpStates(tcpRaw) : { total: 0, states: {}, topRemoteIps: [] };

  const data: NetPortsData = {
    source,
    listening,
    tcp,
  };

  const { findings, nextSteps } = evaluateNetPortsFindings(data);
  const warnCount = findings.filter((f) => f.severity !== 'ok').length;

  return {
    title: '端口监听与 TCP 状态统计 (net ports)',
    summary:
      source === 'unavailable'
        ? '缺少 ss / netstat 工具，无法读取端口监听列表'
        : warnCount > 0
          ? `共 ${listening.length} 个监听端口，TCP 连接 ${tcp.total}，存在 ${warnCount} 项告警 (${source})`
          : `共 ${listening.length} 个监听端口，TCP 连接 ${tcp.total}，未发现异常 (${source})`,
    data,
    findings,
    nextSteps,
  };
}
