import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import type { CommandRunner, ExecResult } from '../../../src/core/types.js';
import type { PlatformInfo } from '../../../src/core/platform.js';
import { renderModuleResult } from '../../../src/core/ui.js';
import { findCommandById, formatCommandOutput } from '../../../src/registry.js';
import {
  parseIpAddrJson,
  parseIpAddrText,
  parseIpRoute,
  parseResolvConf,
  runNetInfo,
} from '../../../src/modules/net/info.js';
import {
  parseIpNeigh,
  detectArpAnomalies,
  runNetArp,
} from '../../../src/modules/net/arp.js';
import {
  parseSsListening,
  parseSsTcpStates,
  runNetPorts,
} from '../../../src/modules/net/ports.js';
import {
  parseProbeTarget,
  parsePingOutput,
  extractTlsCertInfo,
  probeTcp,
  probeHttp,
  runNetProbe,
} from '../../../src/modules/net/probe.js';

function makeExecResult(partial: Partial<ExecResult> & { command?: string }): ExecResult {
  return {
    code: partial.code ?? 0,
    stdout: partial.stdout ?? '',
    stderr: partial.stderr ?? '',
    command: partial.command ?? '',
    dryRun: partial.dryRun ?? false,
  };
}

const samplePlatform: PlatformInfo = {
  osId: 'centos',
  osName: 'CentOS Linux',
  versionId: '7',
  distroFamily: 'rhel',
  pkgManager: 'yum',
  firewall: 'firewalld',
  authLogPath: '/var/log/secure',
  isRoot: true,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('net info', () => {
  it('parses modern ip -j addr and ip -j -s link JSON cleanly and never throws on malformed JSON', () => {
    const addrJson = JSON.stringify([
      {
        ifindex: 1,
        ifname: 'lo',
        flags: ['LOOPBACK', 'UP', 'LOWER_UP'],
        mtu: 65536,
        operstate: 'UNKNOWN',
        address: '00:00:00:00:00:00',
        addr_info: [
          { family: 'inet', local: '127.0.0.1', prefixlen: 8 },
          { family: 'inet6', local: '::1', prefixlen: 128 },
        ],
      },
      {
        ifindex: 2,
        ifname: 'eth0',
        flags: ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'],
        mtu: 1500,
        operstate: 'UP',
        address: '52:54:00:12:34:56',
        addr_info: [
          { family: 'inet', local: '10.0.0.12', prefixlen: 24 },
          { family: 'inet6', local: 'fe80::5054:ff:fe12:3456', prefixlen: 64 },
        ],
        stats64: {
          rx: { bytes: 102400, packets: 500, errors: 0, dropped: 3 },
          tx: { bytes: 204800, packets: 400, errors: 1, dropped: 0 },
        },
      },
    ]);

    const parsed = parseIpAddrJson(addrJson);
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toMatchObject({
      name: 'eth0',
      state: 'UP',
      ipv4: ['10.0.0.12/24'],
      ipv6: ['fe80::5054:ff:fe12:3456/64'],
      mac: '52:54:00:12:34:56',
      mtu: 1500,
      rxDropped: 3,
      txErrors: 1,
    });

    expect(() => parseIpAddrJson('Option "-j" is unknown, try "ip -help".')).not.toThrow();
    expect(parseIpAddrJson('Option "-j" is unknown, try "ip -help".')).toEqual([]);
    expect(() => parseIpAddrJson('{broken json')).not.toThrow();
    expect(parseIpAddrJson('{broken json')).toEqual([]);
  });

  it('parses legacy text ip addr output without -j and flags dropped packets', () => {
    const raw = [
      '1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN group default qlen 1000',
      '    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00',
      '    inet 127.0.0.1/8 scope host lo',
      '2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 state UP',
      '    link/ether 52:54:00:12:34:56',
      '    inet 10.0.0.12/24 scope global eth0',
      '    inet6 fe80::5054:ff:fe12:3456/64 scope link',
      '    RX: bytes  packets  errors  dropped overrun mcast',
      '    1048576    1200     0       5       0       0',
      '    TX: bytes  packets  errors  dropped carrier collsns',
      '    524288     800      2       0       0       0',
    ].join('\n');

    const ifaces = parseIpAddrText(raw);
    expect(ifaces).toHaveLength(2);
    expect(ifaces[1]).toMatchObject({
      name: 'eth0',
      state: 'UP',
      ipv4: ['10.0.0.12/24'],
      ipv6: ['fe80::5054:ff:fe12:3456/64'],
      mac: '52:54:00:12:34:56',
      mtu: 1500,
      rxDropped: 5,
      txErrors: 2,
    });
  });

  it('parses ip route show and /etc/resolv.conf accurately', () => {
    const routes = parseIpRoute(
      [
        'default via 10.0.0.1 dev eth0 proto dhcp metric 100',
        '10.0.0.0/24 dev eth0 proto kernel scope link src 10.0.0.12 metric 100',
        '172.17.0.0/16 dev docker0 proto kernel scope link src 172.17.0.1 linkdown',
      ].join('\n'),
    );
    expect(routes).toHaveLength(3);
    expect(routes[0]).toMatchObject({
      destination: 'default',
      gateway: '10.0.0.1',
      dev: 'eth0',
      proto: 'dhcp',
      metric: 100,
    });
    expect(routes[1]).toMatchObject({
      destination: '10.0.0.0/24',
      gateway: null,
      dev: 'eth0',
      proto: 'kernel',
      src: '10.0.0.12',
    });

    const resolv = parseResolvConf(
      [
        '# Generated by NetworkManager',
        'search prod.internal corp.local',
        'nameserver 223.5.5.5',
        'nameserver 114.114.114.114',
        'options timeout:2',
      ].join('\n'),
    );
    expect(resolv.nameservers).toEqual(['223.5.5.5', '114.114.114.114']);
    expect(resolv.search).toEqual(['prod.internal', 'corp.local']);
  });

  it('falls back to legacy text ip addr when ip -j fails (CentOS 7), enriches sysfs speed, and warns on packet drops', async () => {
    const runner: CommandRunner = vi.fn(async (bin, args) => {
      if (bin === 'ip' && args.includes('-j')) {
        return makeExecResult({
          code: 255,
          stderr: 'Option "-j" is unknown, try "ip -help".',
          command: `${bin} ${args.join(' ')}`,
        });
      }
      if (bin === 'ip' && args[0] === 'addr') {
        return makeExecResult({
          code: 0,
          stdout: [
            '2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 state UP',
            '    link/ether 52:54:00:12:34:56 brd ff:ff:ff:ff:ff:ff',
            '    inet 10.0.0.12/24 scope global eth0',
          ].join('\n'),
          command: 'ip addr',
        });
      }
      if (bin === 'ip' && args[0] === '-s' && args[1] === 'link') {
        return makeExecResult({
          code: 0,
          stdout: [
            '2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 state UP',
            '    link/ether 52:54:00:12:34:56 brd ff:ff:ff:ff:ff:ff',
            '    RX: bytes  packets  errors  dropped overrun mcast',
            '    20480      100      0       4       0       0',
            '    TX: bytes  packets  errors  dropped carrier collsns',
            '    10240      80       0       0       0       0',
          ].join('\n'),
          command: 'ip -s link',
        });
      }
      if (bin === 'ip' && args[0] === 'route') {
        return makeExecResult({
          code: 0,
          stdout: 'default via 10.0.0.1 dev eth0 proto static',
          command: 'ip route show',
        });
      }
      return makeExecResult({ code: 1, command: `${bin} ${args.join(' ')}` });
    });

    const readFile = vi.fn(async (filePath: string) => {
      if (filePath === '/etc/resolv.conf') {
        return 'nameserver 223.5.5.5\nsearch example.local\n';
      }
      if (filePath === '/sys/class/net/eth0/speed') {
        return '1000\n';
      }
      if (filePath === '/sys/class/net/eth0/operstate') {
        return 'up\n';
      }
      throw new Error(`ENOENT: ${filePath}`);
    });

    const res = await runNetInfo({
      json: true,
      runner,
      readFile,
      commandExistsFn: async (bin) => bin === 'ip',
    });

    expect(res.data.interfaces[0]).toMatchObject({
      name: 'eth0',
      state: 'UP',
      ipv4: ['10.0.0.12/24'],
      speed: '1000Mb/s',
      rxDropped: 4,
    });
    expect(res.findings.some((f) => f.severity === 'warn' && f.detail.includes('丢包=4'))).toBe(true);
    expect(() => JSON.parse(renderModuleResult(res, { json: true }))).not.toThrow();
  });

  it('falls back to /proc/net/dev + os.networkInterfaces when ip command is missing', async () => {
    const readFile = vi.fn(async (filePath: string) => {
      if (filePath === '/proc/net/dev') {
        return [
          'Inter-|   Receive                                                |  Transmit',
          ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
          '  eth0: 50000 100 1 0 0 0 0 0 40000 90 0 0 0 0 0 0',
        ].join('\n');
      }
      if (filePath === '/etc/resolv.conf') {
        return 'nameserver 1.1.1.1\n';
      }
      throw new Error('ENOENT');
    });

    const res = await runNetInfo({
      runner: vi.fn(async () => makeExecResult({ code: 127, stderr: 'not found' })),
      readFile,
      commandExistsFn: async () => false,
      networkInterfacesFn: () => ({
        eth0: [
          {
            address: '192.168.1.50',
            netmask: '255.255.255.0',
            family: 'IPv4',
            mac: '52:54:00:aa:bb:cc',
            internal: false,
            cidr: '192.168.1.50/24',
          },
        ],
      }),
    });

    expect(res.data.interfaces[0]).toMatchObject({
      name: 'eth0',
      ipv4: ['192.168.1.50/24'],
      rxErrors: 1,
    });
    expect(res.findings.some((f) => f.severity === 'warn')).toBe(true);
  });
});

describe('net arp', () => {
  it('parses ip neigh show and /proc/net/arp formats', () => {
    const neighEntries = parseIpNeigh(
      [
        '10.0.0.1 dev eth0 lladdr 52:54:00:aa:bb:cc router REACHABLE',
        '10.0.0.2 dev eth0  FAILED',
        '10.0.0.3 dev eth0 lladdr 00:00:00:00:00:00 INCOMPLETE',
      ].join('\n'),
    );
    expect(neighEntries).toEqual([
      { ip: '10.0.0.1', mac: '52:54:00:aa:bb:cc', dev: 'eth0', state: 'REACHABLE' },
      { ip: '10.0.0.2', mac: '', dev: 'eth0', state: 'FAILED' },
      { ip: '10.0.0.3', mac: '00:00:00:00:00:00', dev: 'eth0', state: 'INCOMPLETE' },
    ]);

    const procArp = parseIpNeigh(
      [
        'IP address       HW type     Flags       HW address            Mask     Device',
        '10.0.0.1         0x1         0x2         52:54:00:aa:bb:cc     *        eth0',
        '10.0.0.4         0x1         0x0         00:00:00:00:00:00     *        eth0',
      ].join('\n'),
    );
    expect(procArp[0]).toMatchObject({ ip: '10.0.0.1', state: 'REACHABLE', dev: 'eth0' });
    expect(procArp[1]).toMatchObject({ ip: '10.0.0.4', state: 'INCOMPLETE', dev: 'eth0' });
  });

  it('flags FAILED/INCOMPLETE ARP entries and anomalous shared MAC across different IPs on the same interface', () => {
    const arpFindings = detectArpAnomalies([{ ip: '10.0.0.2', mac: '', dev: 'eth0', state: 'FAILED' }]);
    expect(arpFindings[0].severity).toBe('warn');

    const sharedMacFindings = detectArpAnomalies([
      { ip: '10.0.0.10', mac: '52:54:00:de:ad:be', dev: 'eth0', state: 'REACHABLE' },
      { ip: '10.0.0.11', mac: '52:54:00:de:ad:be', dev: 'eth0', state: 'STALE' },
      // Dual-stack IPv6 for same router MAC on eth0 must NOT false-positive
      { ip: 'fe80::1', mac: '52:54:00:aa:bb:cc', dev: 'eth0', state: 'REACHABLE' },
      { ip: '10.0.0.1', mac: '52:54:00:aa:bb:cc', dev: 'eth0', state: 'REACHABLE' },
      // Zero / broadcast MACs must be ignored
      { ip: '10.0.0.20', mac: '00:00:00:00:00:00', dev: 'eth0', state: 'REACHABLE' },
      { ip: '10.0.0.21', mac: '00:00:00:00:00:00', dev: 'eth0', state: 'REACHABLE' },
      { ip: '10.0.0.255', mac: 'ff:ff:ff:ff:ff:ff', dev: 'eth0', state: 'PERMANENT' },
      { ip: '10.0.0.254', mac: 'ff:ff:ff:ff:ff:ff', dev: 'eth0', state: 'PERMANENT' },
    ]);
    expect(sharedMacFindings).toHaveLength(1);
    expect(sharedMacFindings[0].severity).toBe('warn');
    expect(sharedMacFindings[0].detail).toContain('10.0.0.10');
    expect(sharedMacFindings[0].detail).toContain('10.0.0.11');
  });

  it('runs net arp with /proc/net/arp fallback when ip is unavailable', async () => {
    const res = await runNetArp({
      runner: vi.fn(async () => makeExecResult({ code: 127, stderr: 'ip not found' })),
      commandExistsFn: async () => false,
      readFile: async (p) => {
        if (p === '/proc/net/arp') {
          return [
            'IP address       HW type     Flags       HW address            Mask     Device',
            '10.0.0.5         0x1         0x0         00:00:00:00:00:00     *        eth0',
          ].join('\n');
        }
        throw new Error('ENOENT');
      },
    });
    expect(res.data).toHaveLength(1);
    expect(res.findings.some((f) => f.severity === 'warn')).toBe(true);
  });
});

describe('net ports', () => {
  it('flags sensitive DB ports bound to 0.0.0.0, ::, *, or [::] and supports netstat fallback', () => {
    const ports = parseSsListening(
      [
        'Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
        'tcp LISTEN 0 128 0.0.0.0:6379 0.0.0.0:* users:(("redis-server",pid=101,fd=6))',
        'tcp LISTEN 0 128 [::]:3306 [::]:* users:(("mysqld",pid=202,fd=12))',
        'tcp LISTEN 0 128 *:5432 *:* users:(("postgres",pid=303,fd=8))',
        'tcp LISTEN 0 128 127.0.0.1:27017 0.0.0.0:* users:(("mongod",pid=404,fd=9))',
        'tcp LISTEN 0 128 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=505,fd=6))',
      ].join('\n'),
    );

    expect(ports[0]).toMatchObject({
      proto: 'tcp',
      port: 6379,
      bind: '0.0.0.0',
      pid: 101,
      process: 'redis-server',
      exposedSensitive: true,
    });
    expect(ports[1]).toMatchObject({ port: 3306, exposedSensitive: true });
    expect(ports[2]).toMatchObject({ port: 5432, bind: '*', exposedSensitive: true });
    expect(ports[3]).toMatchObject({ port: 27017, bind: '127.0.0.1', exposedSensitive: false });
    expect(ports[4]).toMatchObject({ port: 80, bind: '0.0.0.0', exposedSensitive: false });

    const netstatPorts = parseSsListening(
      [
        'Active Internet connections (only servers)',
        'Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name',
        'tcp        0      0 0.0.0.0:9092            0.0.0.0:*               LISTEN      777/java',
        'tcp6       0      0 :::15672                :::*                    LISTEN      888/beam.smp',
        'udp        0      0 0.0.0.0:68              0.0.0.0:*                           999/dhclient',
      ].join('\n'),
    );
    expect(netstatPorts[0]).toMatchObject({
      proto: 'tcp',
      port: 9092,
      bind: '0.0.0.0',
      pid: 777,
      process: 'java',
      exposedSensitive: true,
    });
    expect(netstatPorts[1]).toMatchObject({
      proto: 'tcp',
      port: 15672,
      bind: '::',
      exposedSensitive: true,
    });
    expect(netstatPorts[2]).toMatchObject({
      proto: 'udp',
      port: 68,
      process: 'dhclient',
      exposedSensitive: false,
    });
  });

  it('parses TCP states and top remote IPs, and triggers WARN on CLOSE_WAIT > 100 or SYN_RECV > 200', async () => {
    const ssTanLines = ['State Recv-Q Send-Q Local Address:Port Peer Address:Port'];
    for (let i = 0; i < 105; i++) {
      ssTanLines.push(`CLOSE-WAIT 0 0 10.0.0.12:8080 203.0.113.10:${40000 + i}`);
    }
    for (let i = 0; i < 205; i++) {
      ssTanLines.push(`SYN-RECV 0 0 10.0.0.12:80 198.51.100.${(i % 20) + 1}:${30000 + i}`);
    }
    ssTanLines.push('ESTAB 0 0 10.0.0.12:22 192.0.2.50:55555');
    ssTanLines.push('LISTEN 0 128 0.0.0.0:80 0.0.0.0:*');

    const tcpSummary = parseSsTcpStates(ssTanLines.join('\n'));
    expect(tcpSummary.states.CLOSE_WAIT).toBe(105);
    expect(tcpSummary.states.SYN_RECV).toBe(205);
    expect(tcpSummary.states.ESTABLISHED).toBe(1);
    expect(tcpSummary.topRemoteIps[0]).toEqual({ ip: '203.0.113.10', count: 105 });
    expect(tcpSummary.topRemoteIps.length).toBeLessThanOrEqual(10);

    const runner: CommandRunner = vi.fn(async (bin, args) => {
      if (bin === 'ss') {
        return makeExecResult({ code: 127, stderr: 'ss missing' });
      }
      if (bin === 'netstat' && args.includes('-tulnp')) {
        return makeExecResult({
          code: 0,
          stdout: 'tcp 0 0 0.0.0.0:6379 0.0.0.0:* LISTEN 101/redis-server\n',
        });
      }
      if (bin === 'netstat' && args.includes('-tan')) {
        return makeExecResult({
          code: 0,
          stdout: ssTanLines
            .slice(1)
            .map((l) => {
              const p = l.split(/\s+/);
              return `tcp 0 0 ${p[3]} ${p[4]} ${p[0].replace('-', '_')}`;
            })
            .join('\n'),
        });
      }
      return makeExecResult({ code: 1 });
    });

    const res = await runNetPorts({
      runner,
      commandExistsFn: async (bin) => bin === 'netstat',
    });

    expect(res.findings.some((f) => f.severity === 'warn' && f.title.includes('6379'))).toBe(true);
    expect(res.findings.some((f) => f.severity === 'warn' && f.title.includes('CLOSE_WAIT'))).toBe(true);
    expect(res.findings.some((f) => f.severity === 'warn' && f.title.includes('SYN_RECV'))).toBe(true);
    expect(res.nextSteps.some((s) => s.command.includes('ant-eyes sec whitelist'))).toBe(true);
  });
});

describe('net probe', () => {
  it('validates probe targets and rejects shell metacharacters and control characters', () => {
    expect(parseProbeTarget('example.com')).toMatchObject({ host: 'example.com', kind: 'host' });
    expect(parseProbeTarget('10.0.0.1:6379')).toMatchObject({ host: '10.0.0.1', port: 6379, kind: 'host-port' });
    expect(parseProbeTarget('[::1]:8080')).toMatchObject({ host: '::1', port: 8080, kind: 'host-port' });
    expect(parseProbeTarget('https://example.com:8443/health')).toMatchObject({
      host: 'example.com',
      port: 8443,
      kind: 'url',
      url: 'https://example.com:8443/health',
    });
    expect(parseProbeTarget('https://example.com/health?a=1&b=2')).toMatchObject({
      host: 'example.com',
      port: 443,
      kind: 'url',
      url: 'https://example.com/health?a=1&b=2',
    });

    expect(() => parseProbeTarget('https://example.com/health?a=1;id')).toThrow();
    expect(() => parseProbeTarget('8.8.8.8; rm -rf /')).toThrow();
    expect(() => parseProbeTarget('$(whoami)')).toThrow();
    expect(() => parseProbeTarget('example.com\nping')).toThrow();
    expect(() => parseProbeTarget('-c 1 8.8.8.8')).toThrow();
  });

  it('probes TCP port cleanly distinguishing connected, ECONNREFUSED, and timeout', async () => {
    const server = net.createServer((socket) => {
      socket.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as net.AddressInfo;

    try {
      const okRes = await probeTcp('127.0.0.1', addr.port, 1000);
      expect(okRes.ok).toBe(true);
      expect(okRes.status).toBe('connected');
      expect(okRes.latencyMs).toBeGreaterThanOrEqual(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Port is now closed -> should return ECONNREFUSED
    const refusedRes = await probeTcp('127.0.0.1', addr.port, 1000);
    expect(refusedRes.ok).toBe(false);
    expect(refusedRes.status).toBe('refused');
    expect(refusedRes.code).toBe('ECONNREFUSED');

    // Simulated timeout via net.createConnection spy
    vi.spyOn(net, 'createConnection').mockImplementation(() => {
      const sock = new EventEmitter() as net.Socket;
      sock.setTimeout = () => sock;
      sock.destroy = () => sock;
      queueMicrotask(() => sock.emit('timeout'));
      return sock;
    });
    const timeoutRes = await probeTcp('192.0.2.1', 443, 50);
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.status).toBe('timeout');
    expect(timeoutRes.code).toBe('ETIMEDOUT');
  });

  it('probes local HTTP server and parses TLS certificate metadata cleanly', async () => {
    const httpServer = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'https://example.com/login' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address() as net.AddressInfo;

    try {
      const okHttp = await probeHttp(`http://127.0.0.1:${addr.port}/health`, 2000);
      expect(okHttp.ok).toBe(true);
      expect(okHttp.statusCode).toBe(200);
      expect(okHttp.ttfbMs).toBeGreaterThanOrEqual(0);
      expect(okHttp.tls).toBeNull();

      const redirHttp = await probeHttp(`http://127.0.0.1:${addr.port}/redirect`, 2000);
      expect(redirHttp.ok).toBe(true);
      expect(redirHttp.statusCode).toBe(302);
      expect(redirHttp.redirectLocation).toBe('https://example.com/login');
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }

    const tlsMeta = extractTlsCertInfo(
      {
        subject: { CN: 'api.example.com' },
        issuer: { CN: "Let's Encrypt R3", O: "Let's Encrypt" },
        valid_from: 'Dec  1 00:00:00 2026 GMT',
        valid_to: 'Dec 23 00:00:00 2026 GMT',
      },
      true,
      undefined,
      new Date('2026-12-13T00:00:00Z'),
    );
    expect(tlsMeta).toMatchObject({
      issuer: "Let's Encrypt R3",
      subject: 'api.example.com',
      daysRemaining: 10,
      authorized: true,
    });
  });

  it('parses ping output, handles missing traceroute via ensureCommand without failing probe, and rejects unsafe targets in runNetProbe', async () => {
    const pingStats = parsePingOutput(
      [
        'PING 1.1.1.1 (1.1.1.1) 56(84) bytes of data.',
        '4 packets transmitted, 4 received, 0% packet loss, time 3004ms',
        'rtt min/avg/max/mdev = 1.100/1.500/2.200/0.400 ms',
      ].join('\n'),
    );
    expect(pingStats).toMatchObject({
      transmitted: 4,
      received: 4,
      lossPercent: 0,
      minMs: 1.1,
      avgMs: 1.5,
      maxMs: 2.2,
    });

    const runner: CommandRunner = vi.fn(async (bin, args) => {
      if (bin === 'ping') {
        return makeExecResult({
          code: 0,
          stdout: [
            '4 packets transmitted, 4 received, 0% packet loss, time 3000ms',
            'rtt min/avg/max/mdev = 0.5/0.8/1.2/0.2 ms',
          ].join('\n'),
          command: `${bin} ${args.join(' ')}`,
        });
      }
      return makeExecResult({ code: 127, command: `${bin} ${args.join(' ')}` });
    });

    // Rejects injection before invoking runner
    const unsafeRes = await runNetProbe('1.1.1.1; cat /etc/passwd', {
      json: true,
      runner,
    });
    expect(unsafeRes.findings[0].severity).toBe('crit');
    expect(runner).not.toHaveBeenCalled();

    // Missing traceroute & tracepath triggers ensureCommand and does NOT fail the probe
    const ensureSpy = vi.fn(async () => ({
      status: 'offline-needed' as const,
      packageName: 'traceroute',
      actions: ['offline'],
      hint: 'ant-eyes sys repo --load-offline /opt/ant-eyes/offline-repo',
    }));

    const res = await runNetProbe('example.com', {
      json: true,
      dns: '223.5.5.5',
      platform: samplePlatform,
      runner,
      commandExistsFn: async () => false,
      ensureCommandFn: ensureSpy,
      dnsResolveFn: async (_host, server) => ({
        addresses: server ? ['93.184.216.34'] : ['93.184.216.34'],
        durationMs: 4,
      }),
    });

    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(res.data.dns.status).toBe('ok');
    expect(res.data.ping.lossPercent).toBe(0);
    expect(res.data.trace.status).toBe('unavailable');
    expect(res.findings.some((f) => f.severity === 'warn' && f.detail.includes('load-offline'))).toBe(true);
    expect(() => JSON.parse(renderModuleResult(res, { json: true }))).not.toThrow();
  });

  it('falls back to tracepath when traceroute is missing and handles invalid --dns or missing target cleanly', async () => {
    const missingTargetRes = await runNetProbe(undefined, { json: true });
    expect(missingTargetRes.findings[0].severity).toBe('warn');
    expect(() => JSON.parse(renderModuleResult(missingTargetRes, { json: true }))).not.toThrow();

    const badDnsRes = await runNetProbe('1.1.1.1', { dns: '10.0.0.0/24', json: true });
    expect(badDnsRes.findings[0].severity).toBe('crit');

    const runner: CommandRunner = vi.fn(async (bin, args) => {
      if (bin === 'ping') {
        return makeExecResult({
          code: 1,
          stderr: 'ping: socket: Operation not permitted',
          command: `${bin} ${args.join(' ')}`,
        });
      }
      if (bin === 'tracepath') {
        return makeExecResult({
          code: 0,
          stdout: [
            ' 1?: [LOCALHOST]                      pmtu 1500',
            ' 1:  10.0.0.1                                              0.420ms',
            ' 2:  1.1.1.1                                               5.120ms reached',
          ].join('\n'),
          command: `${bin} ${args.join(' ')}`,
        });
      }
      return makeExecResult({ code: 127 });
    });

    const traceRes = await runNetProbe('1.1.1.1', {
      runner,
      commandExistsFn: async (bin) => bin === 'tracepath',
    });

    expect(traceRes.data.ping.status).toBe('failed');
    expect(traceRes.data.trace.status).toBe('ok');
    expect(traceRes.data.trace.tool).toBe('tracepath');
    expect(traceRes.data.trace.hops).toHaveLength(2);
    expect(traceRes.data.trace.hops[1]).toMatchObject({ hop: 2, host: '1.1.1.1', rttMs: 5.12 });

    const renderedProbe = formatCommandOutput(findCommandById('net.probe'), traceRes, { noColor: true });
    expect(renderedProbe).toContain('1.1.1.1');
    expect(renderedProbe).toContain('tracepath');
  });

  it('flags all 8 sensitive ports on wildcard binds and renders clean net tables', () => {
    const sensitiveList = [3306, 5432, 6379, 27017, 9000, 9092, 5672, 15672];
    const lines = sensitiveList.map(
      (port, i) => `tcp LISTEN 0 128 0.0.0.0:${port} 0.0.0.0:* users:(("svc${i}",pid=${1000 + i},fd=5))`,
    );
    const parsed = parseSsListening(lines.join('\n'));
    expect(parsed).toHaveLength(8);
    expect(parsed.every((p) => p.exposedSensitive)).toBe(true);

    const portsTable = formatCommandOutput(
      findCommandById('net.ports'),
      {
        title: 't',
        summary: 's',
        data: {
          source: 'ss',
          listening: parsed,
          tcp: { total: 1, states: { ESTABLISHED: 1 }, topRemoteIps: [{ ip: '10.0.0.9', count: 1 }] },
        },
        findings: [],
        nextSteps: [],
      },
      { noColor: true },
    );
    expect(portsTable).toContain('15672');
    expect(portsTable).toContain('WARN(公网暴露)');
  });
});
