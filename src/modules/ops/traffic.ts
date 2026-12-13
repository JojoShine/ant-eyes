import fs from 'node:fs/promises';
import { commandExists, runCommand } from '../../core/exec.js';
import type {
  CommandRunner,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../core/types.js';
import { renderTable } from '../../core/ui.js';

export interface ProcNetDevEntry {
  dev: string;
  rxBytes: number;
  rxPackets: number;
  rxErrs: number;
  rxDrop: number;
  txBytes: number;
  txPackets: number;
  txErrs: number;
  txDrop: number;
}

export interface NetInterfaceRate {
  dev: string;
  rxBps: number;
  txBps: number;
  rxPps: number;
  txPps: number;
  rxErrDelta: number;
  txErrDelta: number;
  rxDropDelta: number;
  txDropDelta: number;
}

export interface EstablishedPeerSummary {
  ip: string;
  count: number;
  localPort: number | null;
  process: string;
  localPorts: number[];
  processes: string[];
}

export interface OpsTrafficData {
  source: 'proc-net-dev' | 'unavailable';
  peerSource: 'ss' | 'unavailable';
  intervalSec: number;
  interfaces: NetInterfaceRate[];
  establishedPeers: EstablishedPeerSummary[];
}

export interface OpsTrafficOptions extends GlobalOptions {
  once?: boolean;
  intervalSec?: number;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  readFileFn?: (filePath: string) => Promise<string>;
  sleepFn?: (ms: number) => Promise<void>;
  isTTY?: boolean;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  writeOut?: (text: string) => void;
}

const C_ENV = { LC_ALL: 'C', LANG: 'C' };
const IPV4_MAPPED_RE = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;
const LOCALHOST_IPS = new Set(['127.0.0.1', '::1']);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cancellableDefaultSleep(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveFn: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
    timer = setTimeout(() => {
      timer = undefined;
      resolve();
    }, ms);
    timer.unref?.();
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      resolveFn?.();
    },
  };
}

/**
 * Format byte-per-second throughput into human-readable `B/s`, `KB/s`, `MB/s`, or `GB/s`.
 */
export function formatByteRate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) {
    return '0 B/s';
  }
  if (bps < 1024) {
    return `${Math.round(bps)} B/s`;
  }
  const kib = bps / 1024;
  if (kib < 1024) {
    return `${kib.toFixed(1)} KB/s`;
  }
  const mib = kib / 1024;
  if (mib < 1024) {
    return `${mib.toFixed(2)} MB/s`;
  }
  const gib = mib / 1024;
  return `${gib.toFixed(2)} GB/s`;
}

/**
 * Parse `/proc/net/dev` contents into per-interface cumulative byte, packet, error, and drop counters.
 */
export function parseProcNetDev(raw: string): ProcNetDevEntry[] {
  const entries: ProcNetDevEntry[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) {
      continue;
    }

    const dev = line.slice(0, colonIdx).trim();
    if (!dev) {
      continue;
    }

    const cols = line.slice(colonIdx + 1).trim().split(/\s+/);
    if (cols.length < 12) {
      continue;
    }

    const nums = cols.map(Number);
    const rxBytes = nums[0];
    const rxPackets = nums[1];
    const rxErrs = nums[2];
    const rxDrop = nums[3];
    const txBytes = nums[8];
    const txPackets = nums[9];
    const txErrs = nums[10];
    const txDrop = nums[11];

    const used = [rxBytes, rxPackets, rxErrs, rxDrop, txBytes, txPackets, txErrs, txDrop];
    if (used.some((v) => !Number.isFinite(v) || v < 0)) {
      continue;
    }

    entries.push({
      dev,
      rxBytes,
      rxPackets,
      rxErrs,
      rxDrop,
      txBytes,
      txPackets,
      txErrs,
      txDrop,
    });
  }

  return entries;
}

/**
 * Compute per-interface RX/TX byte and packet rates plus error/drop deltas between two `/proc/net/dev` snapshots.
 * Clamps counter resets/wraps to 0 and guards against non-positive `elapsedSec`.
 */
export function computeNetRates(
  prev: ProcNetDevEntry[],
  curr: ProcNetDevEntry[],
  elapsedSec: number,
): NetInterfaceRate[] {
  const prevMap = new Map<string, ProcNetDevEntry>();
  for (const entry of prev) {
    prevMap.set(entry.dev, entry);
  }

  const validElapsed = Number.isFinite(elapsedSec) && elapsedSec > 0 ? elapsedSec : 0;
  const toRate = (delta: number): number =>
    validElapsed > 0 ? Math.round((delta / validElapsed) * 100) / 100 : 0;

  const rates: NetInterfaceRate[] = [];
  for (const c of curr) {
    const p = prevMap.get(c.dev);
    if (!p) {
      continue;
    }

    const rxBytesDelta = Math.max(0, c.rxBytes - p.rxBytes);
    const txBytesDelta = Math.max(0, c.txBytes - p.txBytes);
    const rxPacketsDelta = Math.max(0, c.rxPackets - p.rxPackets);
    const txPacketsDelta = Math.max(0, c.txPackets - p.txPackets);

    rates.push({
      dev: c.dev,
      rxBps: toRate(rxBytesDelta),
      txBps: toRate(txBytesDelta),
      rxPps: toRate(rxPacketsDelta),
      txPps: toRate(txPacketsDelta),
      rxErrDelta: Math.max(0, c.rxErrs - p.rxErrs),
      txErrDelta: Math.max(0, c.txErrs - p.txErrs),
      rxDropDelta: Math.max(0, c.rxDrop - p.rxDrop),
      txDropDelta: Math.max(0, c.txDrop - p.txDrop),
    });
  }

  return rates;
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

  host = host.split('%')[0];
  const port = /^\d+$/.test(portStr) ? Number.parseInt(portStr, 10) : null;
  return {
    host,
    port: port !== null && port >= 0 && port <= 65535 ? port : null,
  };
}

function parseSsProcessName(rest: string): string {
  const match = /"([^"]+)"/.exec(rest);
  return match ? match[1] : '';
}

function topFrequentKey<K>(counts: Map<K, number>): K | null {
  let bestKey: K | null = null;
  let bestCount = -1;
  for (const [key, count] of counts.entries()) {
    if (count > bestCount) {
      bestKey = key;
      bestCount = count;
    }
  }
  return bestKey;
}

/**
 * Parse `ss -tunp state established` output into the Top 8 active remote peer IPs
 * with associated local port and process metadata.
 */
export function parseSsEstablished(raw: string): EstablishedPeerSummary[] {
  const agg = new Map<
    string,
    {
      count: number;
      ports: Map<number, number>;
      procs: Map<string, number>;
    }
  >();

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (/^(?:Netid|State|Recv-Q|Proto)\s+/i.test(trimmed)) {
      continue;
    }

    const cols = trimmed.split(/\s+/);
    if (cols.length < 4) {
      continue;
    }

    const col0Lower = cols[0].toLowerCase();
    let localAddrPort = '';
    let peerAddrPort = '';
    let procRest = '';

    if (col0Lower.startsWith('tcp') || col0Lower.startsWith('udp')) {
      if (/^\d+$/.test(cols[1])) {
        // Netid Recv-Q Send-Q Local Peer [Process...]
        if (cols.length < 5) {
          continue;
        }
        localAddrPort = cols[3];
        peerAddrPort = cols[4];
        procRest = cols.slice(5).join(' ');
      } else {
        // Netid State Recv-Q Send-Q Local Peer [Process...]
        if (cols.length < 6) {
          continue;
        }
        localAddrPort = cols[4];
        peerAddrPort = cols[5];
        procRest = cols.slice(6).join(' ');
      }
    } else if (/^\d+$/.test(cols[0])) {
      // Recv-Q Send-Q Local Peer [Process...]
      localAddrPort = cols[2];
      peerAddrPort = cols[3];
      procRest = cols.slice(4).join(' ');
    } else {
      // State Recv-Q Send-Q Local Peer [Process...]
      if (cols.length < 5) {
        continue;
      }
      localAddrPort = cols[3];
      peerAddrPort = cols[4];
      procRest = cols.slice(5).join(' ');
    }

    const { port: localPort } = splitHostPort(localAddrPort);
    const { host: remoteIp } = splitHostPort(peerAddrPort);

    if (!remoteIp || remoteIp === '*' || remoteIp === '0.0.0.0' || remoteIp === '::') {
      continue;
    }

    const proc = parseSsProcessName(procRest);
    let entry = agg.get(remoteIp);
    if (!entry) {
      entry = { count: 0, ports: new Map(), procs: new Map() };
      agg.set(remoteIp, entry);
    }
    entry.count += 1;
    if (localPort !== null && localPort > 0) {
      entry.ports.set(localPort, (entry.ports.get(localPort) ?? 0) + 1);
    }
    if (proc) {
      entry.procs.set(proc, (entry.procs.get(proc) ?? 0) + 1);
    }
  }

  return Array.from(agg.entries())
    .map(([ip, info]) => {
      const localPorts = Array.from(info.ports.entries())
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .map(([p]) => p);
      const processes = Array.from(info.procs.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([p]) => p);
      return {
        ip,
        count: info.count,
        localPort: topFrequentKey(info.ports),
        process: topFrequentKey(info.procs) ?? '',
        localPorts,
        processes,
      };
    })
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.ip.localeCompare(b.ip)))
    .slice(0, 8);
}

async function readProcNetDevSafe(
  readFileFn: (filePath: string) => Promise<string>,
): Promise<{ ok: boolean; entries: ProcNetDevEntry[] }> {
  try {
    const raw = await readFileFn('/proc/net/dev');
    return { ok: true, entries: parseProcNetDev(raw) };
  } catch {
    return { ok: false, entries: [] };
  }
}

async function collectEstablishedPeers(
  runner: CommandRunner,
  existsFn: (bin: string) => Promise<boolean>,
): Promise<{ source: 'ss' | 'unavailable'; peers: EstablishedPeerSummary[] }> {
  try {
    if (!(await existsFn('ss'))) {
      return { source: 'unavailable', peers: [] };
    }
    const res = await runner('ss', ['-tunp', 'state', 'established'], {
      timeoutMs: 3000,
      env: C_ENV,
    });
    if (res.code !== 0) {
      return { source: 'unavailable', peers: [] };
    }
    return { source: 'ss', peers: parseSsEstablished(res.stdout) };
  } catch {
    return { source: 'unavailable', peers: [] };
  }
}

function buildTrafficModuleResult(data: OpsTrafficData): ModuleResult<OpsTrafficData> {
  const findings: Finding[] = [];
  const nextSteps: NextStep[] = [];

  if (data.source === 'unavailable') {
    findings.push({
      severity: 'warn',
      title: '/proc/net/dev 不可用，无法采集实时网卡速率',
      detail: '当前环境可能非 Linux 或无 /proc/net/dev 权限；仅展示可用的外连信息。',
    });
  } else {
    for (const iface of data.interfaces) {
      const errOrDrop =
        iface.rxErrDelta + iface.txErrDelta + iface.rxDropDelta + iface.txDropDelta;
      if (errOrDrop > 0) {
        findings.push({
          severity: 'warn',
          title: `网卡 ${iface.dev} 出现错包或丢包增量`,
          detail: `网卡 ${iface.dev} RX 错包 +${iface.rxErrDelta} / 丢包 +${iface.rxDropDelta}，TX 错包 +${iface.txErrDelta} / 丢包 +${iface.txDropDelta} (RX=${formatByteRate(iface.rxBps)}, TX=${formatByteRate(iface.txBps)})`,
          nextCommand: 'ant-eyes net info',
        });
      }
    }

    for (const peer of data.establishedPeers) {
      if (!LOCALHOST_IPS.has(peer.ip) && peer.count >= 100) {
        findings.push({
          severity: 'warn',
          title: `外连对端 IP ${peer.ip} 并发连接数较高 (${peer.count})`,
          detail: `本地端口 ${peer.localPort ?? '-'} (${peer.process || 'unknown'}) 当前存在 ${peer.count} 条 ESTABLISHED 连接`,
          nextCommand: `ant-eyes sec whitelist ban ${peer.ip}`,
        });
      }
    }

    if (findings.length === 0) {
      const topIface = [...data.interfaces].sort(
        (a, b) => b.rxBps + b.txBps - (a.rxBps + a.txBps),
      )[0];
      const topDesc = topIface
        ? `最高速率网卡 ${topIface.dev}: RX ${formatByteRate(topIface.rxBps)}, TX ${formatByteRate(topIface.txBps)}`
        : '未检测到活动网卡速率变化';
      findings.push({
        severity: 'ok',
        title: '实时网卡流量与错包/丢包状态正常',
        detail: `${topDesc}；活跃 ESTABLISHED 对端 IP Top ${data.establishedPeers.length}`,
      });
    }
  }

  nextSteps.push(
    { label: '查看网卡配置、路由与累计错包统计', command: 'ant-eyes net info' },
    { label: '查看全部端口监听与 TCP 状态分布', command: 'ant-eyes net ports' },
    { label: '分析 Nginx 访问日志识别高频请求来源', command: 'ant-eyes ops nginx-log' },
  );

  const summary =
    data.source === 'unavailable'
      ? '无法读取 /proc/net/dev（降级展示连接状态）'
      : `采样间隔 ${data.intervalSec}s，监控 ${data.interfaces.length} 张网卡，Top ${data.establishedPeers.length} 活跃对端 IP`;

  return {
    title: '实时网络流量与活跃连接监控 (ops traffic)',
    summary,
    data,
    findings,
    nextSteps,
  };
}

/**
 * Render structured interface rate and Top 8 ESTABLISHED peer tables for `ops traffic`.
 */
export function renderTrafficTables(
  data: Partial<OpsTrafficData>,
  noColor?: boolean,
): string[] {
  const sections: string[] = [];

  if (Array.isArray(data.interfaces) && data.interfaces.length > 0) {
    sections.push(
      renderTable(
        ['网卡', 'RX 速率', 'TX 速率', 'RX PPS', 'TX PPS', '错包Δ(RX/TX)', '丢包Δ(RX/TX)'],
        data.interfaces.map((r) => [
          r.dev,
          formatByteRate(r.rxBps),
          formatByteRate(r.txBps),
          `${r.rxPps}/s`,
          `${r.txPps}/s`,
          `${r.rxErrDelta}/${r.txErrDelta}`,
          `${r.rxDropDelta}/${r.txDropDelta}`,
        ]),
        { noColor },
      ),
    );
  }

  if (Array.isArray(data.establishedPeers) && data.establishedPeers.length > 0) {
    sections.push(
      renderTable(
        ['Top 对端 IP (ESTABLISHED)', '连接数', '本地端口', '进程'],
        data.establishedPeers.map((p) => [
          p.ip,
          String(p.count),
          p.localPort !== null ? String(p.localPort) : '-',
          p.process || '-',
        ]),
        { noColor },
      ),
    );
  }

  return sections;
}

function renderLiveTrafficScreen(data: OpsTrafficData, noColor?: boolean): string {
  const tables = renderTrafficTables(data, noColor);
  const sections: string[] = [
    `[ant-eyes ops traffic] 实时网卡速率与活跃外连 (采样周期 ${data.intervalSec}s)`,
  ];

  if (Array.isArray(data.interfaces) && data.interfaces.length > 0) {
    sections.push(...tables);
  } else {
    sections.push('(未获取到 /proc/net/dev 网卡计数)', ...tables);
  }

  sections.push('提示: 按 q 或 Ctrl+C 退出实时监控。');
  return sections.join('\n\n');
}

/**
 * Sample `/proc/net/dev` RX/TX rates and `ss -tunp state established` Top 8 remote peers.
 * Runs non-blocking two-point sampling in `--once`, `--json`, or non-TTY mode,
 * and refreshes live in interactive TTY mode until `q` or `Ctrl+C` (restoring raw mode in `finally`).
 */
export async function runOpsTraffic(
  opts: OpsTrafficOptions = {},
): Promise<ModuleResult<OpsTrafficData>> {
  const intervalSec = opts.intervalSec ?? 1;
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
    throw new Error(`Invalid --interval value: "${String(opts.intervalSec)}" (must be > 0)`);
  }

  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const readFileFn = opts.readFileFn ?? ((p: string) => fs.readFile(p, 'utf8'));
  const sleepFn = opts.sleepFn ?? defaultSleep;
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const writeOut = opts.writeOut ?? ((text: string) => stdout.write(text));

  const stdinIsTTY =
    opts.isTTY !== undefined ? opts.isTTY : Boolean((stdin as { isTTY?: boolean }).isTTY);
  const stdoutIsTTY =
    opts.isTTY !== undefined ? opts.isTTY : Boolean((stdout as { isTTY?: boolean }).isTTY);
  const interactiveLive = !opts.once && !opts.json && stdinIsTTY && stdoutIsTTY;

  const intervalMs = Math.max(1, Math.round(intervalSec * 1000));

  if (!interactiveLive) {
    const first = await readProcNetDevSafe(readFileFn);
    if (first.ok) {
      await sleepFn(intervalMs);
    }
    const [second, peerInfo] = await Promise.all([
      first.ok ? readProcNetDevSafe(readFileFn) : Promise.resolve(first),
      collectEstablishedPeers(runner, existsFn),
    ]);

    const interfaces =
      first.ok && second.ok ? computeNetRates(first.entries, second.entries, intervalSec) : [];

    return buildTrafficModuleResult({
      source: first.ok && second.ok ? 'proc-net-dev' : 'unavailable',
      peerSource: peerInfo.source,
      intervalSec,
      interfaces,
      establishedPeers: peerInfo.peers,
    });
  }

  const rawStdin = stdin as NodeJS.ReadableStream & {
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => unknown;
    resume?: () => unknown;
    pause?: () => unknown;
  };
  const wasRaw = Boolean(rawStdin.isRaw);
  let stopped = false;
  let wakeWaiter: (() => void) | null = null;

  const triggerStop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (wakeWaiter) {
      const fn = wakeWaiter;
      wakeWaiter = null;
      fn();
    }
  };

  const onData = (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (text.includes('q') || text.includes('Q') || text.includes('\u0003')) {
      triggerStop();
    }
  };

  const onSigint = () => {
    triggerStop();
  };

  let latestData: OpsTrafficData = {
    source: 'unavailable',
    peerSource: 'unavailable',
    intervalSec,
    interfaces: [],
    establishedPeers: [],
  };

  try {
    if (typeof rawStdin.setRawMode === 'function') {
      rawStdin.setRawMode(true);
    }
    rawStdin.resume?.();
    rawStdin.on('data', onData);
    process.on('SIGINT', onSigint);

    let prev = await readProcNetDevSafe(readFileFn);
    let prevTimeMs = Date.now();
    if (prev.ok) {
      latestData = {
        source: 'proc-net-dev',
        peerSource: 'unavailable',
        intervalSec,
        interfaces: prev.entries.map((e) => ({
          dev: e.dev,
          rxBps: 0,
          txBps: 0,
          rxPps: 0,
          txPps: 0,
          rxErrDelta: 0,
          txErrDelta: 0,
          rxDropDelta: 0,
          txDropDelta: 0,
        })),
        establishedPeers: [],
      };
    }

    writeOut(`\x1b[2J\x1b[H[ant-eyes ops traffic] 正在采样实时流量 (间隔 ${intervalSec}s，按 q 或 Ctrl+C 退出)...\n`);

    while (!stopped) {
      if (opts.sleepFn) {
        await new Promise<void>((resolve) => {
          if (stopped) {
            resolve();
            return;
          }
          wakeWaiter = resolve;
          void sleepFn(intervalMs).then(() => {
            if (wakeWaiter === resolve) {
              wakeWaiter = null;
            }
            resolve();
          });
        });
      } else {
        const wait = cancellableDefaultSleep(intervalMs);
        if (stopped) {
          wait.cancel();
        } else {
          wakeWaiter = wait.cancel;
          await wait.promise;
          if (wakeWaiter === wait.cancel) {
            wakeWaiter = null;
          }
        }
      }

      if (stopped) {
        break;
      }

      const [curr, peerInfo] = await Promise.all([
        readProcNetDevSafe(readFileFn),
        collectEstablishedPeers(runner, existsFn),
      ]);
      const nowMs = Date.now();
      const measuredElapsed = (nowMs - prevTimeMs) / 1000;
      const elapsedForRate =
        opts.sleepFn !== undefined
          ? intervalSec
          : measuredElapsed > 0.001
            ? measuredElapsed
            : intervalSec;

      const interfaces =
        prev.ok && curr.ok ? computeNetRates(prev.entries, curr.entries, elapsedForRate) : [];

      latestData = {
        source: prev.ok && curr.ok ? 'proc-net-dev' : 'unavailable',
        peerSource: peerInfo.source,
        intervalSec,
        interfaces,
        establishedPeers: peerInfo.peers,
      };

      const frame = renderLiveTrafficScreen(latestData, opts.noColor);
      writeOut(`\x1b[2J\x1b[H${frame}\n`);

      prev = curr;
      prevTimeMs = nowMs;
    }
  } finally {
    rawStdin.removeListener('data', onData);
    process.removeListener('SIGINT', onSigint);
    if (typeof rawStdin.setRawMode === 'function') {
      rawStdin.setRawMode(wasRaw);
    }
    rawStdin.pause?.();
  }

  return buildTrafficModuleResult(latestData);
}
