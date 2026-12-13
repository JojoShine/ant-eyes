import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandRunner, ExecResult } from '../../../src/core/types.js';
import { runCli } from '../../../src/cli.js';
import { findCommandById, formatCommandOutput, getCommandsByGroup } from '../../../src/registry.js';
import {
  computeNetRates,
  formatByteRate,
  parseProcNetDev,
  parseSsEstablished,
  runOpsTraffic,
} from '../../../src/modules/ops/traffic.js';
import {
  analyzeNginxLogs,
  discoverNginxLogPaths,
  parseNginxLogLine,
  readTrailingLines,
  runOpsNginxLog,
} from '../../../src/modules/ops/nginx-log.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'ant-eyes-ops-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecResult(partial: Partial<ExecResult> & { command?: string }): ExecResult {
  return {
    code: partial.code ?? 0,
    stdout: partial.stdout ?? '',
    stderr: partial.stderr ?? '',
    command: partial.command ?? '',
    dryRun: partial.dryRun ?? false,
  };
}

class MockTtyStdin extends EventEmitter {
  isTTY = true;
  isRaw = false;
  paused = false;
  resumed = false;
  rawHistory: boolean[] = [];

  setRawMode = vi.fn((mode: boolean) => {
    this.isRaw = mode;
    this.rawHistory.push(mode);
    return this;
  });

  resume = vi.fn(() => {
    this.resumed = true;
    this.paused = false;
    return this;
  });

  pause = vi.fn(() => {
    this.paused = true;
    return this;
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('ops/traffic: /proc/net/dev parsing, rate diffing, ss peers, and live/once modes', () => {
  it('parses /proc/net/dev snapshots (including no-space colon lines) and computes RX/TX rates and deltas', () => {
    const rawPrev = [
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '    lo: 500 5 0 0 0 0 0 0 500 5 0 0 0 0 0 0',
      '  eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0',
    ].join('\n');
    const rawCurr = [
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '    lo: 500 5 0 0 0 0 0 0 500 5 0 0 0 0 0 0',
      '  eth0:11240 20 1 0 0 0 0 0 12240 30 0 2 0 0 0 0',
    ].join('\n');

    const prev = parseProcNetDev(rawPrev);
    const curr = parseProcNetDev(rawCurr);
    expect(prev).toHaveLength(2);
    expect(curr[1]).toMatchObject({ dev: 'eth0', rxBytes: 11240, txBytes: 12240, rxErrs: 1, txDrop: 2 });

    const r = computeNetRates(
      parseProcNetDev('eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0'),
      parseProcNetDev('eth0: 11240 20 1 0 0 0 0 0 12240 30 0 0 0 0 0 0'),
      1,
    );
    expect(r[0]).toMatchObject({
      dev: 'eth0',
      rxBps: 10240,
      txBps: 10240,
      rxPps: 10,
      txPps: 10,
      rxErrDelta: 1,
      txErrDelta: 0,
      rxDropDelta: 0,
      txDropDelta: 0,
    });

    // Clamps counter resets/wraps to 0 and guards elapsedSec <= 0
    const wrapped = computeNetRates(
      parseProcNetDev('eth0: 50000 100 5 2 0 0 0 0 60000 120 1 1 0 0 0 0'),
      parseProcNetDev('eth0: 100 1 0 0 0 0 0 0 200 2 0 0 0 0 0 0'),
      2,
    );
    expect(wrapped[0]).toMatchObject({
      dev: 'eth0',
      rxBps: 0,
      txBps: 0,
      rxErrDelta: 0,
      txDropDelta: 0,
    });

    const zeroElapsed = computeNetRates(prev, curr, 0);
    expect(zeroElapsed[1].rxBps).toBe(0);
    expect(zeroElapsed[1].txBps).toBe(0);

    expect(formatByteRate(512)).toBe('512 B/s');
    expect(formatByteRate(10240)).toBe('10.0 KB/s');
    expect(formatByteRate(5 * 1024 * 1024)).toBe('5.00 MB/s');
  });

  it('parses ss -tunp state established output and returns top 8 remote peer IPs with local port/process', () => {
    const lines: string[] = [
      'Netid  Recv-Q Send-Q Local Address:Port         Peer Address:Port          Process',
    ];
    // 9 distinct IPs: 203.0.113.10 has 4 connections, .11 has 3, .12..17 have 2, .18 has 1
    for (let i = 0; i < 4; i++) {
      lines.push(`tcp 0 0 10.0.1.5:443 203.0.113.10:${40000 + i} users:(("nginx",pid=101,fd=${i}))`);
    }
    for (let i = 0; i < 3; i++) {
      lines.push(`tcp 0 0 [::ffff:10.0.1.5]:22 [::ffff:203.0.113.11]:${41000 + i} users:(("sshd",pid=202,fd=4))`);
    }
    for (let ipTail = 12; ipTail <= 17; ipTail++) {
      lines.push(`tcp 0 0 10.0.1.5:80 203.0.113.${ipTail}:50001 users:(("nginx",pid=101,fd=8))`);
      lines.push(`tcp 0 0 10.0.1.5:80 203.0.113.${ipTail}:50002 users:(("nginx",pid=101,fd=9))`);
    }
    lines.push('tcp 0 0 10.0.1.5:3306 203.0.113.18:55555 users:(("mysqld",pid=303,fd=7))');

    const top8 = parseSsEstablished(lines.join('\n'));
    expect(top8).toHaveLength(8);
    expect(top8[0]).toMatchObject({
      ip: '203.0.113.10',
      count: 4,
      localPort: 443,
      process: 'nginx',
    });
    expect(top8[1]).toMatchObject({
      ip: '203.0.113.11',
      count: 3,
      localPort: 22,
      process: 'sshd',
    });
    expect(top8.some((p) => p.ip === '203.0.113.18')).toBe(false);
  });

  it('runs non-blocking in --once/--json/non-TTY mode, flags error/drop deltas as warn, and falls back gracefully if ss is unavailable', async () => {
    let sampleCall = 0;
    const readFileFn = vi.fn(async (filePath: string) => {
      if (filePath === '/proc/net/dev') {
        sampleCall++;
        if (sampleCall === 1) {
          return 'eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0\n';
        }
        return 'eth0: 103400 110 2 1 0 0 0 0 53200 70 0 0 0 0 0 0\n';
      }
      throw new Error(`Unexpected file read: ${filePath}`);
    });
    const sleepFn = vi.fn(async () => {});
    const runner: CommandRunner = vi.fn(async () =>
      makeExecResult({ code: 127, stderr: 'ss not found', command: 'ss -tunp state established' }),
    );

    const res = await runOpsTraffic({
      once: true,
      intervalSec: 1,
      readFileFn,
      sleepFn,
      runner,
      commandExistsFn: async () => false,
    });

    expect(sleepFn).toHaveBeenCalledWith(1000);
    expect(res.data.interfaces[0]).toMatchObject({
      dev: 'eth0',
      rxBps: 102400,
      txBps: 51200,
      rxErrDelta: 2,
      rxDropDelta: 1,
    });
    expect(res.data.establishedPeers).toEqual([]);
    expect(res.findings.some((f) => f.severity === 'warn' && f.detail.includes('eth0'))).toBe(true);
  });

  it('refreshes in interactive TTY mode, exits cleanly on q or Ctrl+C, and restores raw mode in finally', async () => {
    const stdin = new MockTtyStdin();
    const outChunks: string[] = [];
    let readCount = 0;
    const readFileFn = vi.fn(async () => {
      readCount++;
      const bytes = readCount * 2048;
      return `eth0: ${bytes} ${readCount * 10} 0 0 0 0 0 0 ${bytes} ${readCount * 10} 0 0 0 0 0 0\n`;
    });

    let sleepStep = 0;
    const sleepFn = vi.fn(async () => {
      sleepStep++;
      if (sleepStep === 2) {
        stdin.emit('data', Buffer.from('q'));
      }
    });

    const result = await runOpsTraffic({
      intervalSec: 0.5,
      isTTY: true,
      stdin: stdin as unknown as NodeJS.ReadableStream,
      writeOut: (s) => outChunks.push(s),
      readFileFn,
      sleepFn,
      commandExistsFn: async () => true,
      runner: async () =>
        makeExecResult({
          code: 0,
          stdout: 'tcp 0 0 10.0.1.5:443 198.51.100.7:51000 users:(("nginx",pid=11,fd=5))\n',
        }),
    });

    expect(stdin.setRawMode).toHaveBeenCalledWith(true);
    expect(stdin.rawHistory[stdin.rawHistory.length - 1]).toBe(false);
    expect(stdin.paused).toBe(true);
    expect(outChunks.join('\n')).toContain('eth0');
    expect(result.data.interfaces[0].dev).toBe('eth0');

    // Also verify Ctrl+C (\u0003) and raw mode restoration even on error
    const stdinCtrlC = new MockTtyStdin();
    const errRead = vi.fn(async () => {
      throw new Error('proc read boom');
    });
    await expect(
      runOpsTraffic({
        isTTY: true,
        stdin: stdinCtrlC as unknown as NodeJS.ReadableStream,
        writeOut: () => {},
        readFileFn: errRead,
        sleepFn: async () => {
          stdinCtrlC.emit('data', Buffer.from('\u0003'));
        },
        commandExistsFn: async () => false,
      }),
    ).resolves.toBeDefined();
    expect(stdinCtrlC.rawHistory[stdinCtrlC.rawHistory.length - 1]).toBe(false);
  });
});

describe('ops/nginx-log: discovery, bounded tail read, parsers, and all 6 risk rules (Review Focus #3)', () => {
  it('reads only trailing --lines from oversized multi-line logs via reverse chunks without corrupting UTF-8', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'big-access.log');

    const totalLines = 3000;
    const lines: string[] = [];
    for (let i = 1; i <= totalLines; i++) {
      lines.push(
        `10.0.0.1 - - [13/Dec/2026:10:00:00 +0800] "GET /item/${i}?note=测试中文_${i} HTTP/1.1" 200 128 "-" "Mozilla/5.0"`,
      );
    }
    await fs.writeFile(logPath, `${lines.join('\n')}\n`, 'utf8');

    // Force small chunk size (53 bytes) to verify multi-chunk boundary & UTF-8 integrity
    const trailing = await readTrailingLines(logPath, 50, { chunkSize: 53 });
    expect(trailing).toHaveLength(50);
    expect(trailing[0]).toContain('/item/2951?note=测试中文_2951');
    expect(trailing[49]).toContain('/item/3000?note=测试中文_3000');
    expect(trailing.join('\n')).not.toContain('\uFFFD');

    const emptyPath = path.join(dir, 'empty.log');
    await fs.writeFile(emptyPath, '', 'utf8');
    expect(await readTrailingLines(emptyPath, 50)).toEqual([]);
  });

  it('discovers Nginx access logs from nginx -T, /proc/<pid>/fd, and standard dirs without modifying files', async () => {
    const dir = await makeTempDir();
    const confLog = path.join(dir, 'site-a.access.log');
    const procLog = path.join(dir, 'proc-worker.access.log');
    const stdDir = path.join(dir, 'std-nginx');
    const stdLog = path.join(stdDir, 'access.log');
    const stdErrLog = path.join(stdDir, 'error.log');
    const procRoot = path.join(dir, 'proc');
    const pidFdDir = path.join(procRoot, '4321', 'fd');

    await fs.mkdir(stdDir, { recursive: true });
    await fs.mkdir(pidFdDir, { recursive: true });
    await fs.writeFile(confLog, '', 'utf8');
    await fs.writeFile(procLog, '', 'utf8');
    await fs.writeFile(stdLog, '', 'utf8');
    await fs.writeFile(stdErrLog, '', 'utf8');
    await fs.writeFile(path.join(procRoot, '4321', 'comm'), 'nginx\n', 'utf8');
    await fs.symlink(procLog, path.join(pidFdDir, '7'));

    const runner: CommandRunner = vi.fn(async (bin, args) => {
      if (bin === 'nginx' && args[0] === '-T') {
        return makeExecResult({
          code: 0,
          stdout: [
            '# /etc/nginx/nginx.conf',
            'access_log off;',
            'access_log /dev/null;',
            'access_log syslog:server=unix:/dev/log;',
            'access_log /var/log/nginx/$host.access.log;',
            `access_log ${confLog} combined;`,
            `access_log ${confLog} main;`,
          ].join('\n'),
        });
      }
      return makeExecResult({ code: 1 });
    });

    const discovered = await discoverNginxLogPaths({
      runner,
      commandExistsFn: async (b) => b === 'nginx',
      procDir: procRoot,
      scanDirs: [stdDir],
    });

    expect(discovered).toEqual([confLog, procLog, stdLog]);
    expect(discovered).not.toContain(stdErrLog);
  });

  it('parses combined and minimal 6-col logs, skips malformed lines safely, and triggers SQLi/XSS/traversal/scanner/404-burst/5xx rules', () => {
    const sample = [
      '1.2.3.4 - - [13/Dec/2026:10:00:01 +0800] "GET /api?id=1%20union%20select%201 HTTP/1.1" 200 12 "-" "sqlmap/1.8"',
      '5.6.7.8 - - [13/Dec/2026:10:00:02 +0800] "GET /../../.env HTTP/1.1" 404 0 "-" "Mozilla/5.0"',
      '2026-12-13T10:00:03+08:00 GET /haian/api 502 upstream=127.0.0.1:8080 rt=0.512',
      'corrupted\x1b[31m line without format',
    ];

    const minimal = parseNginxLogLine(sample[2]);
    expect(minimal).toMatchObject({
      format: 'minimal',
      ip: 'unknown',
      method: 'GET',
      uri: '/haian/api',
      status: 502,
      upstream: '127.0.0.1:8080',
      requestTimeSec: 0.512,
    });
    expect(parseNginxLogLine(sample[3])).toBeNull();

    const res = analyzeNginxLogs(sample, { scan404Threshold: 1 });
    expect(res.totalLines).toBe(4);
    expect(res.validLines).toBe(3);
    expect(res.malformedLines).toBe(1);
    expect(res.riskHits.map((h) => h.rule)).toEqual(
      expect.arrayContaining(['sqli', 'traversal-sensitive', 'scanner-ua', '404-scan', '5xx-spike']),
    );
    expect(res.slowRequests[0]).toMatchObject({ uri: '/haian/api', requestTimeSec: 0.512 });
  });

  it('detects XSS, high-burst, malformed %ZZ percent-encoding without throwing, strips ANSI from samples, and returns 0 hits on clean benign logs', () => {
    const attackLines: string[] = [
      // Malformed %ZZ alongside valid %20 SQLi + ANSI injection in URI/UA
      '192.0.2.50 - - [13/Dec/2026:10:01:00 +0800] "GET /search?q=1%20union%20select%201&bad=%ZZ&\x1b[31mred=1 HTTP/1.1" 200 100 "-" "curl/8.0\x1b[2J"',
      // XSS encoded
      '192.0.2.51 - - [13/Dec/2026:10:01:01 +0800] "GET /comment?body=%3Cscript%3Ealert(1)%3C/script%3E HTTP/1.1" 200 50 "-" "Mozilla/5.0"',
      // Traversal / sensitive file
      '192.0.2.52 - - [13/Dec/2026:10:01:02 +0800] "GET /.git/config HTTP/1.1" 403 0 "-" "nikto/2.1.6"',
    ];
    // 60 burst requests from 198.51.100.77 -> >= 50 and > 60% share
    for (let i = 0; i < 60; i++) {
      attackLines.push(
        `198.51.100.77 - - [13/Dec/2026:10:02:${String(i % 60).padStart(2, '0')} +0800] "GET /api/ping HTTP/1.1" 200 16 "-" "Go-http-client/1.1"`,
      );
    }

    const attackRes = analyzeNginxLogs(attackLines);
    const rules = attackRes.riskHits.map((h) => h.rule);
    expect(rules).toEqual(
      expect.arrayContaining(['sqli', 'xss', 'traversal-sensitive', 'scanner-ua', 'high-burst']),
    );
    expect(attackRes.malformedLines).toBe(0);
    // Ensure ANSI escape sequences were stripped from stored samples and URIs
    for (const hit of attackRes.riskHits) {
      for (const s of hit.samples) {
        expect(s).not.toContain('\x1b');
      }
    }
    for (const u of attackRes.topUris) {
      expect(u.key).not.toContain('\x1b');
    }

    // Healthy benign log: 100 normal requests including 1 occasional 502 (1% < 20% and 1 < 10) -> 0 hits
    const cleanLines: string[] = [];
    for (let i = 0; i < 99; i++) {
      const ip = `10.10.${Math.floor(i / 25)}.${(i % 10) + 1}`;
      cleanLines.push(
        `${ip} - - [13/Dec/2026:10:05:00 +0800] "GET /products/union-station?page=${i % 5} HTTP/1.1" 200 1024 "-" "Mozilla/5.0" rt=0.012`,
      );
    }
    cleanLines.push(
      '10.10.0.99 - - [13/Dec/2026:10:05:59 +0800] "GET /api/checkout HTTP/1.1" 502 0 "-" "Mozilla/5.0" rt=0.810',
    );
    const cleanRes = analyzeNginxLogs(cleanLines);
    expect(cleanRes.riskHits).toEqual([]);
    expect(cleanRes.offendingIps).toEqual([]);
  });

  it('runs ops nginx-log strictly read-only on --file with --lines cap, validates safe path, and emits ban nextSteps only for real IPs', async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, 'access.log');
    const initialContent = [
      '10.0.0.2 - - [13/Dec/2026:09:00:00 +0800] "GET /older-line HTTP/1.1" 200 10 "-" "Mozilla/5.0"',
      '203.0.113.88 - - [13/Dec/2026:10:00:01 +0800] "GET /?x=<script>alert(1)</script> HTTP/1.1" 200 10 "-" "sqlmap/1.7"',
      '2026-12-13T10:00:03+08:00 GET /haian/api 502 upstream=127.0.0.1:8080 rt=0.512',
    ].join('\n');
    await fs.writeFile(logPath, `${initialContent}\n`, 'utf8');

    const res = await runOpsNginxLog({ file: logPath, lines: 2 });
    expect(res.data.totalLines).toBe(2);
    expect(res.data.topUris.some((u) => u.key === '/older-line')).toBe(false);
    expect(res.nextSteps.some((s) => s.command === 'ant-eyes sec whitelist ban 203.0.113.88')).toBe(true);
    expect(res.nextSteps.some((s) => s.command.includes('unknown'))).toBe(false);
    // File was never modified
    expect(await fs.readFile(logPath, 'utf8')).toBe(`${initialContent}\n`);

    await expect(runOpsNginxLog({ file: 'relative/access.log' })).rejects.toThrow();
    await expect(runOpsNginxLog({ file: '/var/log/../etc/passwd' })).rejects.toThrow();

    // Auto-discovery fallback when no Nginx logs exist returns a clean warning without throwing
    const emptyDir = await makeTempDir();
    const noLogRes = await runOpsNginxLog({
      commandExistsFn: async () => false,
      procDir: emptyDir,
      scanDirs: [emptyDir],
    });
    expect(noLogRes.data.totalLines).toBe(0);
    expect(noLogRes.findings[0].severity).toBe('warn');
  });
});

describe('registry & CLI integration for ops.traffic and ops.nginx-log', () => {
  it('registers ops.traffic and ops.nginx-log in COMMANDS, formats tables cleanly, and executes CLI --json commands', async () => {
    const opsCmds = getCommandsByGroup('ops');
    expect(opsCmds.map((c) => c.id)).toEqual(expect.arrayContaining(['ops.traffic', 'ops.nginx-log']));
    expect(findCommandById('ops.traffic')?.mode).toBe('read');
    expect(findCommandById('ops.nginx-log')?.mode).toBe('read');

    const dir = await makeTempDir();
    const logPath = path.join(dir, 'cli.access.log');
    await fs.writeFile(
      logPath,
      '1.2.3.4 - - [13/Dec/2026:10:00:01 +0800] "GET /wp-login.php HTTP/1.1" 404 0 "-" "Mozilla/5.0"\n',
      'utf8',
    );

    const out: string[] = [];
    const code = await runCli(
      ['node', 'ant-eyes', 'ops', 'nginx-log', '--file', logPath, '--lines', '5', '--json'],
      { writeOut: (t) => out.push(t), writeErr: () => {} },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed.data.totalLines).toBe(1);
    expect(parsed.data.riskHits.some((h: { rule: string }) => h.rule === 'traversal-sensitive')).toBe(true);

    const nginxEntry = findCommandById('ops.nginx-log');
    const formatted = formatCommandOutput(nginxEntry, parsed, { noColor: true });
    expect(formatted).toContain('traversal-sensitive');
    expect(formatted).not.toContain('\x1b[');

    const trafficOut: string[] = [];
    const trafficCode = await runCli(
      ['node', 'ant-eyes', 'ops', 'traffic', '--once', '--interval', '0.01', '--json'],
      { writeOut: (t) => trafficOut.push(t), writeErr: () => {} },
    );
    expect(trafficCode).toBe(0);
    const trafficParsed = JSON.parse(trafficOut.join('\n'));
    expect(trafficParsed.data.intervalSec).toBe(0.01);

    const trafficEntry = findCommandById('ops.traffic');
    const trafficTable = formatCommandOutput(
      trafficEntry,
      {
        ...trafficParsed,
        data: {
          source: 'proc-net-dev',
          peerSource: 'ss',
          intervalSec: 1,
          interfaces: [
            {
              dev: 'eth0',
              rxBps: 2048,
              txBps: 1024,
              rxPps: 5,
              txPps: 4,
              rxErrDelta: 0,
              txErrDelta: 0,
              rxDropDelta: 0,
              txDropDelta: 0,
            },
          ],
          establishedPeers: [
            { ip: '198.51.100.2', count: 3, localPort: 443, process: 'nginx', localPorts: [443], processes: ['nginx'] },
          ],
        },
      },
      { noColor: true },
    );
    expect(trafficTable).toContain('eth0');
    expect(trafficTable).toContain('2.0 KB/s');
    expect(trafficTable).toContain('198.51.100.2');
    expect(trafficTable).not.toContain('\x1b[');
  });
});
