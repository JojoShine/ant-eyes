import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { commandExists, runCommand } from '../../core/exec.js';
import { validateIpOrCidr, validateSafePath } from '../../core/guard.js';
import type {
  CommandRunner,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
  Severity,
} from '../../core/types.js';
import { stripAnsi } from '../../core/ui.js';

export type NginxRiskRuleId =
  | 'high-burst'
  | '404-scan'
  | 'sqli'
  | 'xss'
  | 'traversal-sensitive'
  | 'scanner-ua'
  | '5xx-spike';

export interface ParsedAccessLog {
  format: 'combined' | 'minimal';
  ip: string;
  timestamp: string;
  method: string;
  uri: string;
  protocol?: string;
  status: number;
  bytes?: number;
  referer?: string;
  userAgent: string;
  requestTimeSec?: number;
  upstream?: string;
  rawSample: string;
}

export interface NginxRiskHit {
  rule: NginxRiskRuleId;
  severity: Severity;
  count: number;
  ips: string[];
  description: string;
  samples: string[];
}

export interface TopCountEntry {
  key: string;
  count: number;
}

export interface SlowRequestEntry {
  timestamp: string;
  ip: string;
  method: string;
  uri: string;
  status: number;
  requestTimeSec: number;
  upstream?: string;
}

export interface StatusBuckets {
  '2xx': number;
  '3xx': number;
  '4xx': number;
  '5xx': number;
  other: number;
}

export interface NginxAnalysisResult {
  logPath?: string;
  discoveredPaths?: string[];
  totalLines: number;
  validLines: number;
  malformedLines: number;
  statusDistribution: StatusBuckets;
  topIps: TopCountEntry[];
  topUris: TopCountEntry[];
  slowRequests: SlowRequestEntry[];
  riskHits: NginxRiskHit[];
  offendingIps: string[];
}

export interface AnalyzeNginxOptions {
  scan404Threshold?: number;
  burstIpShare?: number;
  burstMinRequests?: number;
  spike5xxThreshold?: number;
  spike5xxRatio?: number;
  maxSamplesPerRule?: number;
}

export interface DiscoverNginxLogOptions {
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  procDir?: string;
  scanDirs?: string[];
}

export interface OpsNginxLogOptions extends GlobalOptions, AnalyzeNginxOptions, DiscoverNginxLogOptions {
  file?: string;
  lines?: number;
  readTrailingLinesFn?: (filePath: string, maxLines?: number) => Promise<string[]>;
}

const C_ENV = { LC_ALL: 'C', LANG: 'C' };
const DEFAULT_MAX_LINES = 50_000;
const DEFAULT_CHUNK_SIZE = 64 * 1024;
const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;
const IPV4_MAPPED_RE = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

const COMBINED_LINE_RE =
  /^(\S+)\s+\S+\s+(\S+)\s+\[([^\]]+)\]\s+"([^"]*)"\s+(\d{3})\s+(\d+|-)(?:\s+"([^"]*)"\s+"([^"]*)")?(.*)$/;
const MINIMAL_LINE_RE =
  /^(\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(.*)$/;
const HTTP_METHOD_RE = /^(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|CONNECT|TRACE)$/i;

const SQLI_RE =
  /(?:union(?:\s+|\/\*.*?\*\/)+(?:all\s+)?select\b|\bsleep\s*\(|\bbenchmark\s*\(|(?:\b|\W)or\s+1\s*=\s*1\b|'\s*or(?:\s+|(?='))'?1'?\s*=\s*'?1|'\s*--|';--|\bwaitfor\s+delay\b|\bxp_cmdshell\b|\binformation_schema\b|\bload_file\s*\(|\binto\s+outfile\b)/i;

const XSS_RE =
  /(?:<script\b|<\/script>|onerror\s*=|onload\s*=|onmouseover\s*=|onfocus\s*=|javascript:|alert\s*\(|<svg\b[^>]*onload)/i;

const TRAVERSAL_SENSITIVE_RE =
  /(?:\.\.\/|\.\.\\|%2e%2e|\/etc\/passwd\b|\/etc\/shadow\b|(?:^|[\\/])\.env(?=$|[/?#.]|\b)|\/\.git(?:\/|$|[?#])|\/wp-login\.php\b|\/xmlrpc\.php\b|\/actuator(?:\/|$|[?#])|\/phpmyadmin(?:\/|$|[?#]))/i;

const SCANNER_UA_RE =
  /\b(?:sqlmap|nikto|nmap|masscan|dirbuster|zgrab|gobuster|acunetix)\b/i;

function sanitizeSample(val: string): string {
  return stripAnsi(val).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
}

function normalizeIp(raw: string): string {
  const cleaned = sanitizeSample(raw);
  const mapped = IPV4_MAPPED_RE.exec(cleaned);
  return mapped ? mapped[1] : cleaned;
}

function isRealIp(ip: string): boolean {
  if (!ip || ip === '-' || ip === 'unknown') {
    return false;
  }
  return validateIpOrCidr(ip) && !ip.includes('/');
}

function decodePass(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

function safeDecodeUri(raw: string): string {
  const plusFixed = raw.replace(/\+/g, ' ');
  return decodePass(decodePass(plusFixed));
}

function extractKvToken(text: string, keys: string[]): string | undefined {
  for (const key of keys) {
    const re = new RegExp(`(?:^|\\s)${key}=(?:"([^"]*)"|'([^']*)'|([^\\s]+))`, 'i');
    const m = re.exec(text);
    if (m) {
      const val = m[1] ?? m[2] ?? m[3];
      if (val !== undefined && val !== '' && val !== '-') {
        return val;
      }
    }
  }
  return undefined;
}

function parseOptionalNumber(raw: string | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * Parse one Nginx access log line supporting:
 * - Standard `combined`/`common` format (with optional trailing `rt=` / `request_time=` / `upstream=` kv tokens)
 * - Minimal 6-column custom formats without IP/Host/UA (e.g. `<iso_ts> GET /path 502 upstream=... rt=...`)
 * Returns `null` on empty or malformed lines without throwing.
 */
export function parseNginxLogLine(line: string): ParsedAccessLog | null {
  if (typeof line !== 'string') {
    return null;
  }
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }

  const rawSample = sanitizeSample(trimmed);

  try {
    const combinedMatch = COMBINED_LINE_RE.exec(trimmed);
    if (combinedMatch) {
      const status = Number.parseInt(combinedMatch[5], 10);
      if (!Number.isInteger(status) || status < 100 || status > 599) {
        return null;
      }

      const rawReq = combinedMatch[4].trim();
      const reqParts = rawReq ? rawReq.split(/\s+/) : [];
      let method = '-';
      let uri = '-';
      let protocol: string | undefined;

      if (reqParts.length >= 2) {
        method = sanitizeSample(reqParts[0]).toUpperCase();
        if (reqParts.length >= 3 && /^HTTP\/\d/i.test(reqParts[reqParts.length - 1])) {
          protocol = sanitizeSample(reqParts[reqParts.length - 1]);
          uri = sanitizeSample(reqParts.slice(1, -1).join(' '));
        } else {
          uri = sanitizeSample(reqParts.slice(1).join(' '));
        }
      } else if (reqParts.length === 1) {
        method = sanitizeSample(reqParts[0]);
      }

      const bytesNum =
        combinedMatch[6] !== '-' ? Number.parseInt(combinedMatch[6], 10) : undefined;
      const tail = combinedMatch[9] ?? '';
      const rtStr = extractKvToken(tail, ['rt', 'request_time']);
      const upstreamStr = extractKvToken(tail, ['upstream', 'upstream_addr']);

      return {
        format: 'combined',
        ip: normalizeIp(combinedMatch[1]),
        timestamp: sanitizeSample(combinedMatch[3]),
        method,
        uri,
        ...(protocol ? { protocol } : {}),
        status,
        ...(bytesNum !== undefined && Number.isFinite(bytesNum) ? { bytes: bytesNum } : {}),
        ...(combinedMatch[7] !== undefined ? { referer: sanitizeSample(combinedMatch[7]) } : {}),
        userAgent: sanitizeSample(combinedMatch[8] ?? '-'),
        ...(parseOptionalNumber(rtStr) !== undefined
          ? { requestTimeSec: parseOptionalNumber(rtStr) }
          : {}),
        ...(upstreamStr ? { upstream: sanitizeSample(upstreamStr) } : {}),
        rawSample,
      };
    }

    const minimalMatch = MINIMAL_LINE_RE.exec(trimmed);
    if (minimalMatch) {
      const timestamp = sanitizeSample(minimalMatch[1]);
      const tokens = minimalMatch[2].trim().split(/\s+/);
      if (tokens.length < 3) {
        return null;
      }

      let ip = 'unknown';
      let methodIdx = 0;

      if (!HTTP_METHOD_RE.test(tokens[0]) && tokens.length >= 4 && HTTP_METHOD_RE.test(tokens[1])) {
        ip = normalizeIp(tokens[0]);
        methodIdx = 1;
      }

      const methodToken = tokens[methodIdx];
      const uriToken = tokens[methodIdx + 1];
      const statusToken = tokens[methodIdx + 2];
      if (!methodToken || !HTTP_METHOD_RE.test(methodToken) || !uriToken || !statusToken) {
        return null;
      }
      if (!/^\d{3}$/.test(statusToken)) {
        return null;
      }

      const status = Number.parseInt(statusToken, 10);
      if (status < 100 || status > 599) {
        return null;
      }

      const kvText = tokens.slice(methodIdx + 3).join(' ');
      const rtStr = extractKvToken(kvText, ['rt', 'request_time']);
      const upstreamStr = extractKvToken(kvText, ['upstream', 'upstream_addr']);
      const kvIp = extractKvToken(kvText, ['ip', 'client_ip', 'remote_addr']);
      const kvUa = extractKvToken(kvText, ['ua', 'user_agent']);

      if (kvIp) {
        ip = normalizeIp(kvIp);
      }

      return {
        format: 'minimal',
        ip,
        timestamp,
        method: methodToken.toUpperCase(),
        uri: sanitizeSample(uriToken),
        status,
        userAgent: sanitizeSample(kvUa ?? '-'),
        ...(parseOptionalNumber(rtStr) !== undefined
          ? { requestTimeSec: parseOptionalNumber(rtStr) }
          : {}),
        ...(upstreamStr ? { upstream: sanitizeSample(upstreamStr) } : {}),
        rawSample,
      };
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Bounded reverse-chunk tail reader: reads from EOF backwards in fixed-size chunks
 * until `maxLines` lines are found (or BOF / `maxBytes` reached), avoiding OOM on multi-GB logs.
 */
export async function readTrailingLines(
  filePath: string,
  maxLines = DEFAULT_MAX_LINES,
  opts: { chunkSize?: number; maxBytes?: number } = {},
): Promise<string[]> {
  if (!Number.isFinite(maxLines) || maxLines <= 0) {
    return [];
  }

  const chunkSize = Math.max(1, Math.floor(opts.chunkSize ?? DEFAULT_CHUNK_SIZE));
  const maxBytes = Math.max(chunkSize, opts.maxBytes ?? DEFAULT_MAX_BYTES);

  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    const fileSize = stat.size;
    if (fileSize === 0) {
      return [];
    }

    let pos = fileSize;
    let bytesConsumed = 0;
    let trailingNewlineChecked = false;
    let newlinesFound = 0;
    const chunks: Buffer[] = [];

    while (pos > 0 && bytesConsumed < maxBytes) {
      const readLen = Math.min(chunkSize, pos, maxBytes - bytesConsumed);
      pos -= readLen;
      bytesConsumed += readLen;

      const buf = Buffer.allocUnsafe(readLen);
      let offset = 0;
      while (offset < readLen) {
        const { bytesRead } = await handle.read(buf, offset, readLen - offset, pos + offset);
        if (bytesRead === 0) {
          break;
        }
        offset += bytesRead;
      }
      const view = offset === readLen ? buf : buf.subarray(0, offset);
      if (view.length === 0) {
        break;
      }

      let cutStart = -1;
      for (let i = view.length - 1; i >= 0; i--) {
        if (!trailingNewlineChecked) {
          trailingNewlineChecked = true;
          if (view[i] === 0x0a) {
            continue;
          }
        }
        if (view[i] === 0x0a) {
          newlinesFound++;
          if (newlinesFound >= maxLines) {
            cutStart = i + 1;
            break;
          }
        }
      }

      if (cutStart !== -1) {
        chunks.push(view.subarray(cutStart));
        break;
      }

      chunks.push(view);
    }

    chunks.reverse();
    let text = Buffer.concat(chunks).toString('utf8');
    if (text.endsWith('\n')) {
      text = text.slice(0, -1);
    }
    if (text.endsWith('\r')) {
      text = text.slice(0, -1);
    }
    if (text.length === 0) {
      return [];
    }

    const lines = text.split(/\r?\n/);
    return lines.length > maxLines ? lines.slice(-maxLines) : lines;
  } finally {
    await handle.close();
  }
}

async function isReadableRegularFile(filePath: string): Promise<boolean> {
  if (!validateSafePath(filePath)) {
    return false;
  }
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile()) {
      return false;
    }
    await fs.access(filePath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function extractAccessLogDirectives(nginxDump: string): string[] {
  const results: string[] = [];
  for (const line of nginxDump.split(/\r?\n/)) {
    const uncommented = line.replace(/#.*$/, '').trim();
    if (!uncommented) {
      continue;
    }
    const re = /\baccess_log\s+(?:"([^"]+)"|'([^']+)'|([^\s;]+))/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(uncommented)) !== null) {
      const target = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (!target) {
        continue;
      }
      const lower = target.toLowerCase();
      if (
        lower === 'off' ||
        lower === '/dev/null' ||
        lower.startsWith('syslog:') ||
        lower.startsWith('memory:') ||
        target.includes('$')
      ) {
        continue;
      }
      results.push(target);
    }
  }
  return results;
}

async function discoverFromProcFds(procDir: string): Promise<string[]> {
  const found: string[] = [];
  let pidEntries: import('node:fs').Dirent[];
  try {
    pidEntries = await fs.readdir(procDir, { withFileTypes: true });
  } catch {
    return found;
  }

  for (const entry of pidEntries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) {
      continue;
    }
    const pidBase = path.join(procDir, entry.name);
    let isNginx = false;
    try {
      const comm = (await fs.readFile(path.join(pidBase, 'comm'), 'utf8')).trim();
      if (comm === 'nginx' || comm.startsWith('nginx')) {
        isNginx = true;
      }
    } catch {
      try {
        const cmdline = await fs.readFile(path.join(pidBase, 'cmdline'), 'utf8');
        if (cmdline.toLowerCase().includes('nginx')) {
          isNginx = true;
        }
      } catch {
        continue;
      }
    }

    if (!isNginx) {
      continue;
    }

    const fdDir = path.join(pidBase, 'fd');
    let fdNames: string[];
    try {
      fdNames = await fs.readdir(fdDir);
    } catch {
      continue;
    }

    for (const fdName of fdNames) {
      try {
        const target = await fs.readlink(path.join(fdDir, fdName));
        if (!target || target.includes('(deleted)') || target === '/dev/null') {
          continue;
        }
        const base = path.posix.basename(target).toLowerCase();
        if (base.includes('access') && base.endsWith('.log') && validateSafePath(target)) {
          found.push(target);
        }
      } catch {
        // Ignore transient or unreadable fd
      }
    }
  }

  return found;
}

/**
 * Strictly read-only Nginx access log discovery:
 * 1) `nginx -T` extracting `access_log` directives
 * 2) `/proc/<pid>/fd` symlinks on running `nginx` processes pointing to `*access*.log`
 * 3) Standard Nginx log directories (`/var/log/nginx/`, `/usr/local/nginx/logs/`)
 * Deduplicates and returns readable file paths.
 */
export async function discoverNginxLogPaths(
  opts: DiscoverNginxLogOptions = {},
): Promise<string[]> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const procDir = opts.procDir ?? '/proc';
  const scanDirs = opts.scanDirs ?? ['/var/log/nginx', '/usr/local/nginx/logs'];

  const candidates = new Set<string>();

  if (await existsFn('nginx')) {
    const dump = await runner('nginx', ['-T'], { timeoutMs: 5000, env: C_ENV });
    if (dump.code === 0 && (dump.stdout || dump.stderr)) {
      const combinedDump = `${dump.stdout}\n${dump.stderr}`;
      for (const rawTarget of extractAccessLogDirectives(combinedDump)) {
        if (rawTarget.startsWith('/')) {
          const norm = path.posix.normalize(rawTarget);
          if (validateSafePath(norm)) {
            candidates.add(norm);
          }
        } else {
          for (const base of ['/etc/nginx', '/usr/local/nginx', '/var/log/nginx']) {
            const abs = path.posix.normalize(path.posix.join(base, rawTarget));
            if (validateSafePath(abs)) {
              candidates.add(abs);
            }
          }
        }
      }
    }
  }

  for (const procPath of await discoverFromProcFds(procDir)) {
    candidates.add(path.posix.normalize(procPath));
  }

  for (const dir of scanDirs) {
    try {
      const items = await fs.readdir(dir, { withFileTypes: true });
      const sorted = items
        .filter((i) => i.isFile() || i.isSymbolicLink())
        .map((i) => i.name)
        .sort((a, b) => {
          const aAcc = a.toLowerCase().includes('access') ? 0 : 1;
          const bAcc = b.toLowerCase().includes('access') ? 0 : 1;
          return aAcc !== bAcc ? aAcc - bAcc : a.localeCompare(b);
        });
      for (const name of sorted) {
        const lower = name.toLowerCase();
        if (lower.endsWith('.log') && !lower.includes('error')) {
          const full = path.posix.normalize(path.join(dir, name));
          if (validateSafePath(full)) {
            candidates.add(full);
          }
        }
      }
    } catch {
      // Directory missing or unreadable
    }
  }

  const readable: string[] = [];
  for (const candidate of candidates) {
    if (await isReadableRegularFile(candidate)) {
      readable.push(candidate);
    }
  }
  return readable;
}

function toTopList(counts: Map<string, number>, limit: number): TopCountEntry[] {
  return Array.from(counts.entries())
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.key.localeCompare(b.key)))
    .slice(0, limit);
}

interface RuleAccumulator {
  count: number;
  ips: Set<string>;
  samples: string[];
}

function recordRuleHit(
  acc: RuleAccumulator,
  ip: string,
  sample: string,
  maxSamples: number,
): void {
  acc.count += 1;
  if (isRealIp(ip)) {
    acc.ips.add(ip);
  }
  const clean = sanitizeSample(sample);
  if (clean && acc.samples.length < maxSamples && !acc.samples.includes(clean)) {
    acc.samples.push(clean);
  }
}

/**
 * Pure-function Nginx access log analyzer with 6 built-in risk rule categories
 * (`high-burst`, `404-scan`, `sqli`, `xss`, `traversal-sensitive`, `scanner-ua` + `5xx-spike`).
 * Tolerates corrupted/ANSI lines and malformed `%` encodings without throwing.
 */
export function analyzeNginxLogs(
  lines: Iterable<string>,
  opts: AnalyzeNginxOptions = {},
): NginxAnalysisResult {
  const scan404Threshold = opts.scan404Threshold ?? 30;
  const burstIpShare = opts.burstIpShare ?? 0.6;
  const burstMinRequests = opts.burstMinRequests ?? 50;
  const spike5xxThreshold = opts.spike5xxThreshold ?? 10;
  const spike5xxRatio = opts.spike5xxRatio ?? 0.2;
  const maxSamples = opts.maxSamplesPerRule ?? 5;

  let totalLines = 0;
  let validLines = 0;
  let malformedLines = 0;

  const statusDistribution: StatusBuckets = {
    '2xx': 0,
    '3xx': 0,
    '4xx': 0,
    '5xx': 0,
    other: 0,
  };

  const ipCounts = new Map<string, number>();
  const uriCounts = new Map<string, number>();
  const ip404Counts = new Map<string, { count: number; samples: string[] }>();
  const ipFirstSamples = new Map<string, string[]>();
  const slowRequests: SlowRequestEntry[] = [];

  const sqliAcc: RuleAccumulator = { count: 0, ips: new Set(), samples: [] };
  const xssAcc: RuleAccumulator = { count: 0, ips: new Set(), samples: [] };
  const traversalAcc: RuleAccumulator = { count: 0, ips: new Set(), samples: [] };
  const scannerAcc: RuleAccumulator = { count: 0, ips: new Set(), samples: [] };
  const spike5xxAcc: RuleAccumulator = { count: 0, ips: new Set(), samples: [] };
  const uri5xxCounts = new Map<string, number>();

  for (const rawLine of lines) {
    if (typeof rawLine !== 'string' || rawLine.trim().length === 0) {
      continue;
    }
    totalLines += 1;

    const entry = parseNginxLogLine(rawLine);
    if (!entry) {
      malformedLines += 1;
      continue;
    }

    validLines += 1;

    if (entry.status >= 200 && entry.status < 300) {
      statusDistribution['2xx'] += 1;
    } else if (entry.status >= 300 && entry.status < 400) {
      statusDistribution['3xx'] += 1;
    } else if (entry.status >= 400 && entry.status < 500) {
      statusDistribution['4xx'] += 1;
    } else if (entry.status >= 500 && entry.status < 600) {
      statusDistribution['5xx'] += 1;
    } else {
      statusDistribution.other += 1;
    }

    if (entry.uri && entry.uri !== '-') {
      uriCounts.set(entry.uri, (uriCounts.get(entry.uri) ?? 0) + 1);
    }

    if (isRealIp(entry.ip)) {
      ipCounts.set(entry.ip, (ipCounts.get(entry.ip) ?? 0) + 1);
      const list = ipFirstSamples.get(entry.ip) ?? [];
      if (list.length < maxSamples) {
        list.push(entry.rawSample);
        ipFirstSamples.set(entry.ip, list);
      }

      if (entry.status === 404 || entry.status === 403) {
        const stat404 = ip404Counts.get(entry.ip) ?? { count: 0, samples: [] };
        stat404.count += 1;
        if (stat404.samples.length < maxSamples) {
          stat404.samples.push(entry.rawSample);
        }
        ip404Counts.set(entry.ip, stat404);
      }
    }

    if (entry.requestTimeSec !== undefined) {
      slowRequests.push({
        timestamp: entry.timestamp,
        ip: entry.ip,
        method: entry.method,
        uri: entry.uri,
        status: entry.status,
        requestTimeSec: entry.requestTimeSec,
        ...(entry.upstream ? { upstream: entry.upstream } : {}),
      });
    }

    const decodedUri = sanitizeSample(safeDecodeUri(entry.uri));

    if (SQLI_RE.test(decodedUri) || SQLI_RE.test(entry.uri)) {
      recordRuleHit(sqliAcc, entry.ip, `${entry.ip} ${entry.method} ${entry.uri}`, maxSamples);
    }

    if (XSS_RE.test(decodedUri) || XSS_RE.test(entry.uri)) {
      recordRuleHit(xssAcc, entry.ip, `${entry.ip} ${entry.method} ${entry.uri}`, maxSamples);
    }

    if (TRAVERSAL_SENSITIVE_RE.test(entry.uri) || TRAVERSAL_SENSITIVE_RE.test(decodedUri)) {
      recordRuleHit(
        traversalAcc,
        entry.ip,
        `${entry.ip} ${entry.method} ${entry.uri} (${entry.status})`,
        maxSamples,
      );
    }

    if (entry.userAgent && entry.userAgent !== '-' && SCANNER_UA_RE.test(entry.userAgent)) {
      recordRuleHit(
        scannerAcc,
        entry.ip,
        `${entry.ip} UA="${entry.userAgent}" ${entry.uri}`,
        maxSamples,
      );
    }

    if (entry.status >= 500 && entry.status < 600) {
      recordRuleHit(
        spike5xxAcc,
        entry.ip,
        `${entry.timestamp} ${entry.method} ${entry.uri} ${entry.status}`,
        maxSamples,
      );
      uri5xxCounts.set(entry.uri, (uri5xxCounts.get(entry.uri) ?? 0) + 1);
    }
  }

  const riskHits: NginxRiskHit[] = [];

  if (validLines > 0) {
    const burstIps: string[] = [];
    const burstSamples: string[] = [];
    let burstTotal = 0;

    for (const [ip, count] of ipCounts.entries()) {
      const share = count / validLines;
      if (count >= burstMinRequests && share >= burstIpShare) {
        burstIps.push(ip);
        burstTotal += count;
        for (const s of ipFirstSamples.get(ip) ?? []) {
          if (burstSamples.length < maxSamples) {
            burstSamples.push(s);
          }
        }
      }
    }

    if (burstIps.length > 0) {
      const topBurstIp = burstIps[0];
      const topBurstCount = ipCounts.get(topBurstIp) ?? burstTotal;
      const pct = Math.round((topBurstCount / validLines) * 100);
      riskHits.push({
        rule: 'high-burst',
        severity: 'warn',
        count: burstTotal,
        ips: burstIps,
        description: `单 IP 高频突发访问: ${topBurstIp} 占窗口请求 ${pct}% (${topBurstCount}/${validLines})`,
        samples: burstSamples,
      });
    }
  }

  const scanIps: string[] = [];
  const scanSamples: string[] = [];
  let scanTotal = 0;
  for (const [ip, info] of ip404Counts.entries()) {
    if (info.count >= scan404Threshold) {
      scanIps.push(ip);
      scanTotal += info.count;
      for (const s of info.samples) {
        if (scanSamples.length < maxSamples) {
          scanSamples.push(s);
        }
      }
    }
  }
  if (scanIps.length > 0) {
    riskHits.push({
      rule: '404-scan',
      severity: 'warn',
      count: scanTotal,
      ips: scanIps,
      description: `单 IP 触发大量 404/403 路径爆破探测 (阈值 >= ${scan404Threshold})`,
      samples: scanSamples,
    });
  }

  if (sqliAcc.count > 0) {
    riskHits.push({
      rule: 'sqli',
      severity: 'crit',
      count: sqliAcc.count,
      ips: Array.from(sqliAcc.ips),
      description: `命中 SQL 注入特征 (${sqliAcc.count} 次)`,
      samples: sqliAcc.samples,
    });
  }

  if (xssAcc.count > 0) {
    riskHits.push({
      rule: 'xss',
      severity: 'crit',
      count: xssAcc.count,
      ips: Array.from(xssAcc.ips),
      description: `命中跨站脚本 XSS 特征 (${xssAcc.count} 次)`,
      samples: xssAcc.samples,
    });
  }

  if (traversalAcc.count > 0) {
    riskHits.push({
      rule: 'traversal-sensitive',
      severity: 'crit',
      count: traversalAcc.count,
      ips: Array.from(traversalAcc.ips),
      description: `命中路径穿越或敏感文件探测 (${traversalAcc.count} 次)`,
      samples: traversalAcc.samples,
    });
  }

  if (scannerAcc.count > 0) {
    riskHits.push({
      rule: 'scanner-ua',
      severity: 'warn',
      count: scannerAcc.count,
      ips: Array.from(scannerAcc.ips),
      description: `检测到已知漏洞扫描器 User-Agent (${scannerAcc.count} 次)`,
      samples: scannerAcc.samples,
    });
  }

  const count5xx = statusDistribution['5xx'];
  if (
    count5xx > 0 &&
    (count5xx >= spike5xxThreshold || (validLines > 0 && count5xx / validLines >= spike5xxRatio))
  ) {
    const top5xxUri = toTopList(uri5xxCounts, 1)[0];
    const ratioPct = validLines > 0 ? Math.round((count5xx / validLines) * 100) : 0;
    riskHits.push({
      rule: '5xx-spike',
      severity: 'crit',
      count: count5xx,
      ips: Array.from(spike5xxAcc.ips),
      description: `5xx 服务端异常响应突增: 共 ${count5xx} 次 (${ratioPct}%)${top5xxUri ? `，主要集中在 ${top5xxUri.key}` : ''}`,
      samples: spike5xxAcc.samples,
    });
  }

  const offendingScore = new Map<string, number>();
  for (const hit of riskHits) {
    if (hit.rule === '5xx-spike') {
      continue;
    }
    for (const ip of hit.ips) {
      if (isRealIp(ip)) {
        offendingScore.set(ip, (offendingScore.get(ip) ?? 0) + hit.count);
      }
    }
  }
  const offendingIps = Array.from(offendingScore.entries())
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .map(([ip]) => ip);

  slowRequests.sort((a, b) => b.requestTimeSec - a.requestTimeSec);

  return {
    totalLines,
    validLines,
    malformedLines,
    statusDistribution,
    topIps: toTopList(ipCounts, 10),
    topUris: toTopList(uriCounts, 10),
    slowRequests: slowRequests.slice(0, 10),
    riskHits,
    offendingIps,
  };
}

function selectPreferredLogPath(paths: string[]): string {
  const exactAccess = paths.find((p) => path.posix.basename(p).toLowerCase() === 'access.log');
  return exactAccess ?? paths[0];
}

/**
 * Strictly read-only Nginx access log analyzer supporting auto-discovery or explicit `--file <path>`
 * with bounded reverse-chunk tail reading (`--lines`, default 50,000).
 */
export async function runOpsNginxLog(
  opts: OpsNginxLogOptions = {},
): Promise<ModuleResult<NginxAnalysisResult>> {
  const maxLines = opts.lines ?? DEFAULT_MAX_LINES;
  if (!Number.isInteger(maxLines) || maxLines <= 0) {
    throw new Error(`Invalid --lines value: "${String(opts.lines)}" (must be a positive integer)`);
  }

  if (opts.file !== undefined && !validateSafePath(opts.file)) {
    throw new Error(`Unsafe --file log path: "${opts.file}" (must be an absolute path without "..")`);
  }

  let logPath = opts.file;
  let discoveredPaths: string[] = [];

  if (!logPath) {
    discoveredPaths = await discoverNginxLogPaths(opts);
    if (discoveredPaths.length === 0) {
      const emptyAnalysis = analyzeNginxLogs([], opts);
      return {
        title: 'Nginx 访问日志风控分析 (ops nginx-log)',
        summary: '未自动发现可读的 Nginx 访问日志',
        data: {
          ...emptyAnalysis,
          discoveredPaths: [],
        },
        findings: [
          {
            severity: 'warn',
            title: '未发现可读的 Nginx 访问日志文件',
            detail:
              '已依次检查 nginx -T、运行中 nginx 进程 /proc/<pid>/fd 与常见日志目录 (/var/log/nginx, /usr/local/nginx/logs)，均未发现可读访问日志。请使用 --file <path> 手动指定。',
            nextCommand: 'ant-eyes ops nginx-log --file /var/log/nginx/access.log',
          },
        ],
        nextSteps: [
          {
            label: '手动指定 Nginx 访问日志路径分析',
            command: 'ant-eyes ops nginx-log --file /var/log/nginx/access.log',
          },
          {
            label: '查看当前实时流量与活跃连接',
            command: 'ant-eyes ops traffic',
          },
        ],
      };
    }
    logPath = selectPreferredLogPath(discoveredPaths);
  }

  const tailReader = opts.readTrailingLinesFn ?? readTrailingLines;
  let lines: string[];
  try {
    lines = await tailReader(logPath, maxLines);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`无法读取 Nginx 日志文件 "${logPath}": ${msg}`);
  }
  const analysis = analyzeNginxLogs(lines, opts);
  const data: NginxAnalysisResult = {
    ...analysis,
    logPath,
    ...(discoveredPaths.length > 0 ? { discoveredPaths } : {}),
  };

  const findings: Finding[] = [];
  for (const hit of analysis.riskHits) {
    const firstRealIp = hit.ips.find((ip) => isRealIp(ip));
    const samplePreview = hit.samples[0] ? ` | 样本: ${hit.samples[0]}` : '';
    findings.push({
      severity: hit.severity,
      title: `[${hit.rule}] ${hit.description}`,
      detail: `命中 ${hit.count} 次${hit.ips.length > 0 ? `，涉及 IP: ${hit.ips.slice(0, 5).join(', ')}` : ''}${samplePreview}`,
      ...(firstRealIp ? { nextCommand: `ant-eyes sec whitelist ban ${firstRealIp}` } : {}),
    });
  }

  if (analysis.malformedLines > 0) {
    findings.push({
      severity: 'warn',
      title: `存在 ${analysis.malformedLines} 行无法解析的日志`,
      detail: `共扫描尾部 ${analysis.totalLines} 行，成功解析 ${analysis.validLines} 行，跳过 ${analysis.malformedLines} 行异常/非标准格式记录。`,
    });
  }

  if (findings.length === 0) {
    findings.push({
      severity: analysis.validLines === 0 ? 'warn' : 'ok',
      title:
        analysis.validLines === 0
          ? '日志文件暂无有效访问记录'
          : '未命中 Nginx 访问风控告警规则',
      detail:
        analysis.validLines === 0
          ? `${logPath} 当前有效记录为 0 行。`
          : `已分析 ${logPath} 尾部 ${analysis.validLines} 条有效日志（2xx=${analysis.statusDistribution['2xx']}, 4xx=${analysis.statusDistribution['4xx']}, 5xx=${analysis.statusDistribution['5xx']}），未发现异常攻击特征。`,
    });
  }

  const nextSteps: NextStep[] = [];
  for (const ip of analysis.offendingIps.slice(0, 5)) {
    nextSteps.push({
      label: `封禁可疑来源 IP ${ip}`,
      command: `ant-eyes sec whitelist ban ${ip}`,
    });
  }

  if (analysis.riskHits.some((h) => h.rule === '5xx-spike')) {
    nextSteps.push(
      { label: '排查本地端口监听与服务进程状态', command: 'ant-eyes net ports' },
      { label: '排查磁盘 IO 阻塞或进程异常', command: 'ant-eyes ops io' },
    );
  }

  nextSteps.push({
    label: '查看实时网络流量与活跃外连',
    command: 'ant-eyes ops traffic',
  });

  const summary =
    analysis.riskHits.length > 0
      ? `分析 ${logPath} (尾部 ${analysis.totalLines} 行 / 有效 ${analysis.validLines} 行)，命中 ${analysis.riskHits.length} 类风控告警`
      : `分析 ${logPath} (尾部 ${analysis.totalLines} 行 / 有效 ${analysis.validLines} 行)，未命中风险规则`;

  return {
    title: 'Nginx 访问日志风控分析 (ops nginx-log)',
    summary,
    data,
    findings,
    nextSteps,
  };
}
