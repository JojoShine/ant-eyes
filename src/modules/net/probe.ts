import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type tls from 'node:tls';
import { ensureCommand, type DependencyResolution, type EnsureCommandOptions } from '../../core/deps.js';
import { commandExists, runCommand } from '../../core/exec.js';
import { validateIpOrCidr } from '../../core/guard.js';
import { detectPlatform, type PlatformInfo } from '../../core/platform.js';
import type {
  CommandRunner,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../core/types.js';

export interface ParsedProbeTarget {
  raw: string;
  kind: 'host' | 'host-port' | 'url';
  host: string;
  port?: number;
  url?: string;
}

export interface DnsProbeResult {
  status: 'ok' | 'failed' | 'skipped';
  server: string;
  addresses: string[];
  systemAddresses?: string[];
  durationMs: number;
  note?: string;
  error?: string;
}

export interface PingParseResult {
  transmitted: number | null;
  received: number | null;
  lossPercent: number | null;
  minMs: number | null;
  avgMs: number | null;
  maxMs: number | null;
}

export interface PingProbeResult extends PingParseResult {
  status: 'ok' | 'failed' | 'unavailable';
  error?: string;
}

export interface TcpProbeResult {
  ok: boolean;
  status: 'connected' | 'refused' | 'timeout' | 'error' | 'skipped';
  host: string;
  port: number | null;
  latencyMs: number | null;
  code?: string;
  message: string;
}

export interface TlsCertInfo {
  subject: string | null;
  issuer: string | null;
  validFrom: string | null;
  validTo: string | null;
  daysRemaining: number | null;
  authorized: boolean;
  authorizationError?: string;
}

export interface HttpProbeResult {
  ok: boolean;
  status: 'ok' | 'error' | 'skipped';
  url: string | null;
  statusCode: number | null;
  redirectLocation: string | null;
  ttfbMs: number | null;
  tls: TlsCertInfo | null;
  error?: string;
}

export interface TraceHop {
  hop: number;
  host: string;
  rttMs: number | null;
  raw: string;
}

export interface TraceProbeResult {
  status: 'ok' | 'failed' | 'unavailable';
  tool: 'traceroute' | 'tracepath' | null;
  hops: TraceHop[];
  suggestion?: string;
  error?: string;
}

export interface ProbeData {
  target: string;
  parsed?: ParsedProbeTarget;
  dns: DnsProbeResult;
  ping: PingProbeResult;
  tcp: TcpProbeResult;
  http: HttpProbeResult;
  trace: TraceProbeResult;
}

export interface NetProbeOptions extends GlobalOptions {
  dns?: string;
  timeoutMs?: number;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  platform?: PlatformInfo;
  confirm?: (msg: string) => Promise<boolean>;
  ensureCommandFn?: (bin: string, opts: EnsureCommandOptions) => Promise<DependencyResolution>;
  dnsResolveFn?: (host: string, server?: string) => Promise<{ addresses: string[]; durationMs: number }>;
  tcpProbeFn?: (host: string, port: number, timeoutMs?: number) => Promise<TcpProbeResult>;
  httpProbeFn?: (urlStr: string, timeoutMs?: number) => Promise<HttpProbeResult>;
}

const CONTROL_OR_WS_RE = /[\x00-\x1f\x7f\s]/;
const HOST_SHELL_META_RE = /[;|&$`<>(){}\[\]!*?\\'"]/;
const URL_SHELL_META_RE = /[;|&$`<>\\'"()]/;
const STRICT_IPV6_CHARS_RE = /^[0-9a-fA-F:]+$/;
const HOSTNAME_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/;

function isValidHostOrIp(host: string): boolean {
  if (!host || host.length > 253 || host.startsWith('-')) {
    return false;
  }
  if (CONTROL_OR_WS_RE.test(host) || HOST_SHELL_META_RE.test(host)) {
    return false;
  }
  if (net.isIPv4(host)) {
    return true;
  }
  if (STRICT_IPV6_CHARS_RE.test(host) && net.isIPv6(host)) {
    return true;
  }
  if (host.includes('..')) {
    return false;
  }
  return HOSTNAME_RE.test(host);
}

function parsePortNumber(portStr: string): number | null {
  if (!/^[1-9]\d{0,4}$/.test(portStr)) {
    return null;
  }
  const port = Number.parseInt(portStr, 10);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * Parse and strictly validate a probe target (`domain`, `IP`, `host:port`, or `http(s)://...`).
 * Rejects control characters, whitespace, shell metacharacters, and leading-dash flags.
 */
export function parseProbeTarget(rawTarget: string): ParsedProbeTarget {
  if (typeof rawTarget !== 'string') {
    throw new Error('探测目标必须为非空字符串');
  }
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error('探测目标不能为空且长度不能超过 2048 字符');
  }
  if (CONTROL_OR_WS_RE.test(trimmed)) {
    throw new Error(`探测目标包含非法空白或控制字符: ${trimmed}`);
  }
  if (trimmed.startsWith('-')) {
    throw new Error(`探测目标不能以 "-" 开头: ${trimmed}`);
  }

  if (/^https?:\/\//i.test(trimmed)) {
    if (URL_SHELL_META_RE.test(trimmed)) {
      throw new Error(`URL 探测目标包含非法特殊字符: ${trimmed}`);
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw new Error(`无效的 HTTP/HTTPS URL: ${trimmed}`);
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`仅支持 http/https 协议 URL: ${trimmed}`);
    }
    const rawHost = parsedUrl.hostname;
    const host =
      rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (!isValidHostOrIp(host)) {
      throw new Error(`URL 中的主机名或 IP 非法: ${host}`);
    }
    const defaultPort = parsedUrl.protocol === 'https:' ? 443 : 80;
    const port = parsedUrl.port ? parsePortNumber(parsedUrl.port) : defaultPort;
    if (port === null) {
      throw new Error(`URL 中的端口非法: ${parsedUrl.port}`);
    }
    return {
      raw: trimmed,
      kind: 'url',
      host,
      port,
      url: parsedUrl.toString(),
    };
  }

  if (trimmed.includes('://')) {
    throw new Error(`不支持的协议格式 (仅支持 http:// 或 https://): ${trimmed}`);
  }

  // `[ipv6]:port`
  const bracketPortMatch = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
  if (bracketPortMatch) {
    const host = bracketPortMatch[1];
    const port = parsePortNumber(bracketPortMatch[2]);
    if (!STRICT_IPV6_CHARS_RE.test(host) || !net.isIPv6(host)) {
      throw new Error(`无效的 IPv6 地址: ${host}`);
    }
    if (port === null) {
      throw new Error(`无效的端口号: ${bracketPortMatch[2]}`);
    }
    return { raw: trimmed, kind: 'host-port', host, port };
  }

  // `[ipv6]` without port
  const bracketOnlyMatch = /^\[([^\]]+)\]$/.exec(trimmed);
  if (bracketOnlyMatch) {
    const host = bracketOnlyMatch[1];
    if (!STRICT_IPV6_CHARS_RE.test(host) || !net.isIPv6(host)) {
      throw new Error(`无效的 IPv6 地址: ${host}`);
    }
    return { raw: trimmed, kind: 'host', host };
  }

  if (HOST_SHELL_META_RE.test(trimmed)) {
    throw new Error(`探测目标包含非法字符: ${trimmed}`);
  }

  // Bare IPv4 or IPv6 literal
  if (net.isIPv4(trimmed) || (STRICT_IPV6_CHARS_RE.test(trimmed) && net.isIPv6(trimmed))) {
    return { raw: trimmed, kind: 'host', host: trimmed };
  }

  // `host:port`
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx !== -1) {
    if (trimmed.indexOf(':', colonIdx + 1) !== -1) {
      throw new Error(`无效的 IPv6 或 host:port 格式: ${trimmed}`);
    }
    const host = trimmed.slice(0, colonIdx);
    const portStr = trimmed.slice(colonIdx + 1);
    const port = parsePortNumber(portStr);
    if (!isValidHostOrIp(host)) {
      throw new Error(`无效的主机名或 IP: ${host}`);
    }
    if (port === null) {
      throw new Error(`无效的端口号: ${portStr}`);
    }
    return { raw: trimmed, kind: 'host-port', host, port };
  }

  if (!isValidHostOrIp(trimmed)) {
    throw new Error(`无效的探测目标格式: ${trimmed}`);
  }

  return { raw: trimmed, kind: 'host', host: trimmed };
}

/**
 * Parse Linux/macOS `ping` output into packet loss and min/avg/max RTT metrics.
 */
export function parsePingOutput(raw: string): PingParseResult {
  let transmitted: number | null = null;
  let received: number | null = null;
  let lossPercent: number | null = null;
  let minMs: number | null = null;
  let avgMs: number | null = null;
  let maxMs: number | null = null;

  const pktMatch = /(\d+)\s+packets\s+transmitted,\s+(\d+)\s+(?:packets\s+)?received/i.exec(raw);
  if (pktMatch) {
    transmitted = Number.parseInt(pktMatch[1], 10);
    received = Number.parseInt(pktMatch[2], 10);
  }

  const lossMatch = /(\d+(?:\.\d+)?)%\s+packet\s+loss/i.exec(raw);
  if (lossMatch) {
    const val = Number.parseFloat(lossMatch[1]);
    if (Number.isFinite(val)) {
      lossPercent = val;
    }
  }

  const rttMatch =
    /(?:rtt|round-trip)\s+min\/avg\/max(?:\/[a-z]+)?\s*=\s*([\d.]+)\/([\d.]+)\/([\d.]+)(?:\/([\d.]+))?\s*ms/i.exec(
      raw,
    );
  if (rttMatch) {
    const min = Number.parseFloat(rttMatch[1]);
    const avg = Number.parseFloat(rttMatch[2]);
    const max = Number.parseFloat(rttMatch[3]);
    minMs = Number.isFinite(min) ? min : null;
    avgMs = Number.isFinite(avg) ? avg : null;
    maxMs = Number.isFinite(max) ? max : null;
  }

  return {
    transmitted,
    received,
    lossPercent,
    minMs,
    avgMs,
    maxMs,
  };
}

/**
 * Pure Node TCP port probe distinguishing connected, ECONNREFUSED, and timeout (suspected firewall drop).
 */
export async function probeTcp(
  host: string,
  port: number,
  timeoutMs = 3000,
): Promise<TcpProbeResult> {
  if (!isValidHostOrIp(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      status: 'error',
      host,
      port: Number.isInteger(port) ? port : null,
      latencyMs: null,
      code: 'EINVAL',
      message: `无效的 TCP 探测参数: ${host}:${port}`,
    };
  }

  const startedAt = performance.now();

  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port });

    const elapsed = () => Math.round((performance.now() - startedAt) * 10) / 10;

    const finish = (result: TcpProbeResult) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);

    socket.on('connect', () => {
      const latencyMs = elapsed();
      finish({
        ok: true,
        status: 'connected',
        host,
        port,
        latencyMs,
        message: `TCP ${host}:${port} 连通 (${latencyMs} ms)`,
      });
    });

    socket.on('timeout', () => {
      const latencyMs = elapsed();
      finish({
        ok: false,
        status: 'timeout',
        host,
        port,
        latencyMs,
        code: 'ETIMEDOUT',
        message: `TCP ${host}:${port} 连接超时 (${timeoutMs} ms，疑似防火墙丢包)`,
      });
    });

    socket.on('error', (err: NodeJS.ErrnoException) => {
      const latencyMs = elapsed();
      const errCode = err.code ?? 'ERROR';
      if (errCode === 'ECONNREFUSED') {
        finish({
          ok: false,
          status: 'refused',
          host,
          port,
          latencyMs,
          code: 'ECONNREFUSED',
          message: `TCP ${host}:${port} 连接被拒绝 (ECONNREFUSED，端口未监听)`,
        });
        return;
      }
      if (errCode === 'ETIMEDOUT') {
        finish({
          ok: false,
          status: 'timeout',
          host,
          port,
          latencyMs,
          code: 'ETIMEDOUT',
          message: `TCP ${host}:${port} 连接超时 (ETIMEDOUT，疑似防火墙丢包)`,
        });
        return;
      }
      finish({
        ok: false,
        status: 'error',
        host,
        port,
        latencyMs,
        code: errCode,
        message: `TCP ${host}:${port} 连接失败 (${errCode}): ${err.message}`,
      });
    });
  });
}

function formatX509DistinguishedName(nameObj: Record<string, string | string[]> | undefined): string | null {
  if (!nameObj || typeof nameObj !== 'object') {
    return null;
  }
  const pick = (key: string): string | null => {
    const val = nameObj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
    if (Array.isArray(val) && typeof val[0] === 'string' && val[0].trim()) {
      return val[0].trim();
    }
    return null;
  };
  return pick('CN') ?? pick('O') ?? pick('OU');
}

/**
 * Extract issuer, subject, validity dates, and remaining days from a Node TLS peer certificate.
 */
export function extractTlsCertInfo(
  cert: {
    subject?: Record<string, string | string[]>;
    issuer?: Record<string, string | string[]>;
    valid_from?: string;
    valid_to?: string;
  },
  authorized: boolean,
  authorizationError?: Error | string,
  now: Date = new Date(),
): TlsCertInfo {
  const validFrom = cert.valid_from ?? null;
  const validTo = cert.valid_to ?? null;
  let daysRemaining: number | null = null;
  if (validTo) {
    const expMs = Date.parse(validTo);
    if (Number.isFinite(expMs)) {
      daysRemaining = Math.floor((expMs - now.getTime()) / (1000 * 60 * 60 * 24));
    }
  }

  const authErrMsg =
    authorizationError instanceof Error
      ? authorizationError.message
      : typeof authorizationError === 'string' && authorizationError.length > 0
        ? authorizationError
        : undefined;

  return {
    subject: formatX509DistinguishedName(cert.subject),
    issuer: formatX509DistinguishedName(cert.issuer),
    validFrom,
    validTo,
    daysRemaining,
    authorized,
    ...(authErrMsg ? { authorizationError: authErrMsg } : {}),
  };
}

/**
 * Pure Node HTTP/HTTPS probe recording status code, redirect Location, TTFB ms, and TLS certificate info.
 */
export async function probeHttp(urlStr: string, timeoutMs = 5000): Promise<HttpProbeResult> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlStr);
  } catch {
    return {
      ok: false,
      status: 'error',
      url: urlStr,
      statusCode: null,
      redirectLocation: null,
      ttfbMs: null,
      tls: null,
      error: `无效的 HTTP/HTTPS URL: ${urlStr}`,
    };
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return {
      ok: false,
      status: 'error',
      url: urlStr,
      statusCode: null,
      redirectLocation: null,
      ttfbMs: null,
      tls: null,
      error: `仅支持 http:// 或 https:// URL: ${urlStr}`,
    };
  }

  const isHttps = parsedUrl.protocol === 'https:';
  const rawHost = parsedUrl.hostname;
  const cleanHost = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const startedAt = performance.now();

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;

    const finish = (result: HttpProbeResult) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    const requestFn = isHttps ? https.request : http.request;
    const req = requestFn(
      parsedUrl,
      {
        method: 'GET',
        timeout: timeoutMs,
        agent: false,
        headers: {
          'User-Agent': 'ant-eyes/4.0.0',
          Connection: 'close',
        },
        ...(isHttps
          ? {
              rejectUnauthorized: false,
              servername: net.isIP(cleanHost) === 0 ? cleanHost : undefined,
            }
          : {}),
      },
      (res) => {
        const ttfbMs = Math.round((performance.now() - startedAt) * 10) / 10;
        const statusCode = res.statusCode ?? null;
        const loc = res.headers.location;
        const redirectLocation =
          typeof loc === 'string' ? loc : Array.isArray(loc) && loc[0] ? loc[0] : null;

        let tlsInfo: TlsCertInfo | null = null;
        if (isHttps) {
          const tlsSocket = res.socket as tls.TLSSocket | undefined;
          if (tlsSocket && typeof tlsSocket.getPeerCertificate === 'function') {
            const cert = tlsSocket.getPeerCertificate();
            if (cert && (cert.valid_to || cert.issuer || cert.subject)) {
              tlsInfo = extractTlsCertInfo(
                cert as unknown as {
                  subject?: Record<string, string | string[]>;
                  issuer?: Record<string, string | string[]>;
                  valid_from?: string;
                  valid_to?: string;
                },
                Boolean(tlsSocket.authorized),
                tlsSocket.authorizationError,
              );
            }
          }
        }

        res.destroy();
        finish({
          ok: true,
          status: 'ok',
          url: parsedUrl.toString(),
          statusCode,
          redirectLocation,
          ttfbMs,
          tls: tlsInfo,
        });
      },
    );

    req.on('timeout', () => {
      timedOut = true;
      req.destroy(new Error(`HTTP 请求超时 (${timeoutMs} ms)`));
    });

    req.on('error', (err) => {
      finish({
        ok: false,
        status: 'error',
        url: parsedUrl.toString(),
        statusCode: null,
        redirectLocation: null,
        ttfbMs: null,
        tls: null,
        error: timedOut ? `HTTP 请求超时 (${timeoutMs} ms)` : err.message,
      });
    });

    req.end();
  });
}

async function defaultDnsResolve(
  host: string,
  server?: string,
): Promise<{ addresses: string[]; durationMs: number }> {
  const startedAt = performance.now();
  if (server) {
    const resolver = new dns.Resolver();
    resolver.setServers([server]);
    const [v4Res, v6Res] = await Promise.allSettled([
      resolver.resolve4(host),
      resolver.resolve6(host),
    ]);
    const addrs: string[] = [];
    if (v4Res.status === 'fulfilled') {
      addrs.push(...v4Res.value);
    }
    if (v6Res.status === 'fulfilled') {
      addrs.push(...v6Res.value);
    }
    if (addrs.length === 0) {
      const reason =
        v4Res.status === 'rejected'
          ? v4Res.reason
          : v6Res.status === 'rejected'
            ? v6Res.reason
            : new Error('No DNS records returned');
      throw reason instanceof Error ? reason : new Error(String(reason));
    }
    return {
      addresses: Array.from(new Set(addrs)),
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
    };
  }

  const entries = await dns.lookup(host, { all: true });
  return {
    addresses: Array.from(new Set(entries.map((e) => e.address))),
    durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
  };
}

/**
 * Parse `traceroute -n -m 20` or `tracepath -n` output into structured hops.
 */
export function parseTracerouteOutput(raw: string): TraceHop[] {
  const hops: TraceHop[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (/^traceroute\s+to\s+/i.test(trimmed)) {
      continue;
    }
    // traceroute: `1  10.0.0.1  0.450 ms  0.420 ms` or `2  * * *`
    // tracepath: ` 1?: [LOCALHOST]   pmtu 1500` or ` 1:  10.0.0.1   0.512ms`
    const hopMatch = /^(\d+)\??:?\s+(.+)$/.exec(trimmed);
    if (!hopMatch) {
      continue;
    }
    const hop = Number.parseInt(hopMatch[1], 10);
    const rest = hopMatch[2].trim();
    if (rest.startsWith('[LOCALHOST]')) {
      continue;
    }
    const hostToken = rest.split(/\s+/)[0] ?? '*';
    const rttMatch = /([\d.]+)\s*ms/i.exec(rest);
    const rttVal = rttMatch ? Number.parseFloat(rttMatch[1]) : null;
    hops.push({
      hop,
      host: hostToken === 'no' ? '*' : hostToken,
      rttMs: rttVal !== null && Number.isFinite(rttVal) ? rttVal : null,
      raw: trimmed,
    });
  }

  return hops;
}

async function runDnsProbe(
  parsed: ParsedProbeTarget,
  opts: NetProbeOptions,
): Promise<DnsProbeResult> {
  if (net.isIP(parsed.host) !== 0) {
    return {
      status: 'skipped',
      server: opts.dns ?? 'system',
      addresses: [parsed.host],
      durationMs: 0,
      note: '目标为 IP 字面量，跳过 DNS 解析',
    };
  }

  const resolveFn = opts.dnsResolveFn ?? defaultDnsResolve;

  if (opts.dns) {
    try {
      const [customRes, sysRes] = await Promise.allSettled([
        resolveFn(parsed.host, opts.dns),
        resolveFn(parsed.host, undefined),
      ]);
      if (customRes.status === 'rejected') {
        const msg =
          customRes.reason instanceof Error ? customRes.reason.message : String(customRes.reason);
        return {
          status: 'failed',
          server: opts.dns,
          addresses: [],
          systemAddresses: sysRes.status === 'fulfilled' ? sysRes.value.addresses : undefined,
          durationMs: 0,
          error: msg,
        };
      }
      return {
        status: 'ok',
        server: opts.dns,
        addresses: customRes.value.addresses,
        systemAddresses: sysRes.status === 'fulfilled' ? sysRes.value.addresses : undefined,
        durationMs: customRes.value.durationMs,
      };
    } catch (err) {
      return {
        status: 'failed',
        server: opts.dns,
        addresses: [],
        durationMs: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  try {
    const sysRes = await resolveFn(parsed.host, undefined);
    return {
      status: 'ok',
      server: 'system',
      addresses: sysRes.addresses,
      durationMs: sysRes.durationMs,
    };
  } catch (err) {
    return {
      status: 'failed',
      server: 'system',
      addresses: [],
      durationMs: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runPingProbe(
  host: string,
  runner: CommandRunner,
  useLinuxWaitSec: boolean,
): Promise<PingProbeResult> {
  const waitArg = useLinuxWaitSec ? '2' : '2000';
  const res = await runner('ping', ['-c', '4', '-W', waitArg, host], {
    timeoutMs: 12000,
    env: { LC_ALL: 'C', LANG: 'C' },
  });

  if (res.code === 127) {
    return {
      status: 'unavailable',
      transmitted: null,
      received: null,
      lossPercent: null,
      minMs: null,
      avgMs: null,
      maxMs: null,
      error: res.stderr.trim() || 'ping 命令不可用',
    };
  }

  const parsed = parsePingOutput(res.stdout);
  if (res.code !== 0 && parsed.transmitted === null && parsed.lossPercent === null) {
    return {
      status: 'failed',
      ...parsed,
      error: res.stderr.trim() || res.stdout.trim() || `ping exited with code ${res.code}`,
    };
  }

  const allLost = parsed.lossPercent !== null && parsed.lossPercent >= 100;
  return {
    status: allLost ? 'failed' : 'ok',
    ...parsed,
    ...(allLost && res.stderr.trim() ? { error: res.stderr.trim() } : {}),
  };
}

async function runTraceProbe(
  host: string,
  opts: NetProbeOptions,
  runner: CommandRunner,
  existsFn: (bin: string) => Promise<boolean>,
): Promise<TraceProbeResult> {
  const cEnv = { LC_ALL: 'C', LANG: 'C' };

  if (await existsFn('traceroute')) {
    const res = await runner('traceroute', ['-n', '-m', '20', host], {
      timeoutMs: 15000,
      env: cEnv,
    });
    const hops = parseTracerouteOutput(res.stdout);
    if (res.code === 0 || hops.length > 0) {
      return { status: 'ok', tool: 'traceroute', hops };
    }
    return {
      status: 'failed',
      tool: 'traceroute',
      hops,
      error: res.stderr.trim() || res.stdout.trim() || `traceroute exited with code ${res.code}`,
    };
  }

  if (await existsFn('tracepath')) {
    const res = await runner('tracepath', ['-n', host], {
      timeoutMs: 15000,
      env: cEnv,
    });
    const hops = parseTracerouteOutput(res.stdout);
    if (res.code === 0 || hops.length > 0) {
      return { status: 'ok', tool: 'tracepath', hops };
    }
    return {
      status: 'failed',
      tool: 'tracepath',
      hops,
      error: res.stderr.trim() || res.stdout.trim() || `tracepath exited with code ${res.code}`,
    };
  }

  const platform = opts.platform ?? (await detectPlatform({ runner, commandExists: existsFn }));
  const ensureFn = opts.ensureCommandFn ?? ensureCommand;
  const dep = await ensureFn('traceroute', {
    platform,
    global: opts,
    confirm: opts.confirm,
    runner,
    commandExistsFn: existsFn,
  });

  if (dep.status === 'installed' || dep.status === 'mirror-switched-and-installed') {
    const res = await runner('traceroute', ['-n', '-m', '20', host], {
      timeoutMs: 15000,
      env: cEnv,
    });
    const hops = parseTracerouteOutput(res.stdout);
    return {
      status: res.code === 0 || hops.length > 0 ? 'ok' : 'failed',
      tool: 'traceroute',
      hops,
      ...(res.code !== 0 && hops.length === 0
        ? { error: res.stderr.trim() || `traceroute exited with code ${res.code}` }
        : {}),
    };
  }

  const installHint =
    dep.hint ??
    (platform.pkgManager === 'apt'
      ? '缺少 traceroute / tracepath，可运行: apt-get install -y traceroute'
      : platform.pkgManager === 'dnf' || platform.pkgManager === 'yum'
        ? `缺少 traceroute / tracepath，可运行: ${platform.pkgManager} install -y traceroute`
        : '缺少 traceroute / tracepath 工具，建议安装 traceroute 或 iputils-tracepath');

  return {
    status: 'unavailable',
    tool: null,
    hops: [],
    suggestion: installHint,
  };
}

function buildEmptyProbeData(target: string): ProbeData {
  return {
    target,
    dns: { status: 'skipped', server: 'system', addresses: [], durationMs: 0 },
    ping: {
      status: 'unavailable',
      transmitted: null,
      received: null,
      lossPercent: null,
      minMs: null,
      avgMs: null,
      maxMs: null,
    },
    tcp: { ok: false, status: 'skipped', host: '', port: null, latencyMs: null, message: '未执行' },
    http: {
      ok: false,
      status: 'skipped',
      url: null,
      statusCode: null,
      redirectLocation: null,
      ttfbMs: null,
      tls: null,
    },
    trace: { status: 'unavailable', tool: null, hops: [] },
  };
}

function evaluateProbeFindings(data: ProbeData): { findings: Finding[]; nextSteps: NextStep[] } {
  const findings: Finding[] = [];
  const nextSteps: NextStep[] = [
    { label: '查看本机端口监听与 TCP 状态', command: 'ant-eyes net ports' },
    { label: '查看本机网卡、路由与 DNS 配置', command: 'ant-eyes net info' },
  ];

  if (data.dns.status === 'failed') {
    findings.push({
      severity: 'crit',
      title: `DNS 解析失败 (${data.dns.server})`,
      detail: data.dns.error ?? '无法解析目标域名',
    });
  } else if (
    data.dns.status === 'ok' &&
    data.dns.systemAddresses &&
    data.dns.systemAddresses.length > 0 &&
    !data.dns.addresses.some((ip) => data.dns.systemAddresses!.includes(ip))
  ) {
    findings.push({
      severity: 'warn',
      title: `自定义 DNS (${data.dns.server}) 与系统 DNS 解析不一致`,
      detail: `${data.dns.server} 返回 [${data.dns.addresses.join(', ')}]，系统默认 DNS 返回 [${data.dns.systemAddresses.join(', ')}]`,
    });
  }

  if (data.ping.status === 'failed') {
    findings.push({
      severity: 'warn',
      title: 'ICMP Ping 探测失败或全部丢包',
      detail: data.ping.error ?? `丢包率 ${data.ping.lossPercent ?? 100}% (目标可能禁 ping 或网络不可达)`,
    });
  } else if (data.ping.lossPercent !== null && data.ping.lossPercent > 0) {
    findings.push({
      severity: 'warn',
      title: `ICMP Ping 存在丢包 (${data.ping.lossPercent}%)`,
      detail: `已发 ${data.ping.transmitted ?? '-'} / 已收 ${data.ping.received ?? '-'}，平均延迟 ${data.ping.avgMs ?? '-'} ms`,
    });
  }

  if (data.tcp.status === 'refused' || data.tcp.status === 'timeout' || data.tcp.status === 'error') {
    findings.push({
      severity: data.tcp.status === 'timeout' ? 'warn' : 'crit',
      title: `TCP 端口探测异常 (${data.tcp.host}:${data.tcp.port})`,
      detail: data.tcp.message,
      nextCommand: 'ant-eyes sec fw',
    });
  }

  if (data.http.status === 'error') {
    findings.push({
      severity: 'crit',
      title: 'HTTP/HTTPS 请求失败',
      detail: data.http.error ?? 'HTTP 请求异常',
    });
  } else if (data.http.status === 'ok') {
    if (data.http.statusCode !== null && data.http.statusCode >= 500) {
      findings.push({
        severity: 'crit',
        title: `HTTP 服务端返回 5xx 错误 (${data.http.statusCode})`,
        detail: `${data.http.url} 状态码 ${data.http.statusCode}，TTFB ${data.http.ttfbMs} ms`,
      });
    }
    const tlsInfo = data.http.tls;
    if (tlsInfo) {
      if (!tlsInfo.authorized) {
        findings.push({
          severity: 'warn',
          title: 'TLS 证书链未通过系统信任校验',
          detail: tlsInfo.authorizationError ?? '证书可能为自签名、域名不匹配或链不完整',
          nextCommand: 'ant-eyes sec cert',
        });
      }
      if (tlsInfo.daysRemaining !== null) {
        if (tlsInfo.daysRemaining < 7) {
          findings.push({
            severity: 'crit',
            title: `TLS 证书即将过期或已过期 (${tlsInfo.daysRemaining} 天)`,
            detail: `签发者 ${tlsInfo.issuer ?? '-'}，有效期至 ${tlsInfo.validTo ?? '-'}`,
            nextCommand: 'ant-eyes sec cert',
          });
        } else if (tlsInfo.daysRemaining < 30) {
          findings.push({
            severity: 'warn',
            title: `TLS 证书有效期不足 30 天 (${tlsInfo.daysRemaining} 天)`,
            detail: `签发者 ${tlsInfo.issuer ?? '-'}，有效期至 ${tlsInfo.validTo ?? '-'}`,
            nextCommand: 'ant-eyes sec cert',
          });
        }
      }
    }
  }

  if (data.trace.status === 'unavailable' && data.trace.suggestion) {
    findings.push({
      severity: 'warn',
      title: '路由追踪工具未就绪 (已跳过)',
      detail: data.trace.suggestion,
    });
  } else if (data.trace.status === 'failed' && data.trace.error) {
    findings.push({
      severity: 'warn',
      title: `路由追踪 (${data.trace.tool}) 执行异常`,
      detail: data.trace.error,
    });
  }

  if (findings.length === 0) {
    findings.push({
      severity: 'ok',
      title: '多协议连通性探测全部通过',
      detail: `目标 ${data.target} 各探测项正常`,
    });
  }

  return { findings, nextSteps };
}

/**
 * Run unified multi-protocol connectivity probe (DNS, ICMP Ping, TCP port, HTTP+TLS, traceroute/tracepath).
 */
export async function runNetProbe(
  target: string | undefined,
  opts: NetProbeOptions = {},
): Promise<ModuleResult<ProbeData>> {
  const rawTarget = (target ?? '').trim();
  if (!rawTarget) {
    return {
      title: '多协议连通性探测 (net probe)',
      summary: '未指定探测目标',
      data: buildEmptyProbeData(''),
      findings: [
        {
          severity: 'warn',
          title: '缺少探测目标参数',
          detail: '请指定域名、IP、host:port 或 http(s):// URL，例如: ant-eyes net probe 127.0.0.1:80',
        },
      ],
      nextSteps: [{ label: '查看本机监听端口', command: 'ant-eyes net ports' }],
    };
  }

  if (opts.dns !== undefined && (!validateIpOrCidr(opts.dns) || opts.dns.includes('/'))) {
    return {
      title: '多协议连通性探测 (net probe)',
      summary: `无效的 DNS 服务器 IP: "${opts.dns}"`,
      data: buildEmptyProbeData(rawTarget),
      findings: [
        {
          severity: 'crit',
          title: '无效的 --dns 服务器参数',
          detail: `DNS 服务器必须是合法的单播 IPv4/IPv6 地址 (收到: "${opts.dns}")`,
        },
      ],
      nextSteps: [],
    };
  }

  let parsed: ParsedProbeTarget;
  try {
    parsed = parseProbeTarget(rawTarget);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      title: '多协议连通性探测 (net probe)',
      summary: `非法的探测目标: "${rawTarget}"`,
      data: buildEmptyProbeData(rawTarget),
      findings: [
        {
          severity: 'crit',
          title: '探测目标未通过安全校验',
          detail: msg,
        },
      ],
      nextSteps: [],
    };
  }

  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const tcpFn = opts.tcpProbeFn ?? probeTcp;
  const httpFn = opts.httpProbeFn ?? probeHttp;
  const timeoutMs = opts.timeoutMs ?? 3000;
  const useLinuxWaitSec = Boolean(opts.runner) || process.platform !== 'darwin';

  const [dnsResult, pingResult, tcpResult, httpResult, traceResult] = await Promise.all([
    runDnsProbe(parsed, opts),
    runPingProbe(parsed.host, runner, useLinuxWaitSec),
    parsed.port !== undefined
      ? tcpFn(parsed.host, parsed.port, timeoutMs)
      : Promise.resolve<TcpProbeResult>({
          ok: false,
          status: 'skipped',
          host: parsed.host,
          port: null,
          latencyMs: null,
          message: '未指定端口，已跳过 TCP 探测 (可使用 host:port 指定)',
        }),
    parsed.url
      ? httpFn(parsed.url, Math.max(timeoutMs, 5000))
      : Promise.resolve<HttpProbeResult>({
          ok: false,
          status: 'skipped',
          url: null,
          statusCode: null,
          redirectLocation: null,
          ttfbMs: null,
          tls: null,
        }),
    runTraceProbe(parsed.host, opts, runner, existsFn),
  ]);

  const data: ProbeData = {
    target: parsed.raw,
    parsed,
    dns: dnsResult,
    ping: pingResult,
    tcp: tcpResult,
    http: httpResult,
    trace: traceResult,
  };

  const { findings, nextSteps } = evaluateProbeFindings(data);
  const issueCount = findings.filter((f) => f.severity !== 'ok').length;

  return {
    title: `多协议连通性探测 (net probe): ${parsed.raw}`,
    summary:
      issueCount > 0
        ? `探测完成 (${parsed.host})，发现 ${issueCount} 项告警/异常`
        : `探测完成 (${parsed.host})，所有已启用的探测项均正常`,
    data,
    findings,
    nextSteps,
  };
}
