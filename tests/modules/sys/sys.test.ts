import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CommandRunner, ExecResult } from '../../../src/core/types.js';
import type { PlatformInfo } from '../../../src/core/platform.js';
import { renderModuleResult } from '../../../src/core/ui.js';
import {
  parseMeminfo,
  parseDfOutput,
  parseDfInodeOutput,
  evaluateSystemFindings,
  runSysStatus,
} from '../../../src/modules/sys/status.js';
import {
  CRON_PRESETS,
  parseCrontab,
  describeCron,
  runSysCron,
} from '../../../src/modules/sys/cron.js';
import { parseTimeStatus, runSysTime } from '../../../src/modules/sys/time.js';
import {
  parseLsblk,
  filterSafeMountableDevices,
  buildFstabLine,
  runSysDisk,
} from '../../../src/modules/sys/disk.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ant-eyes-sys-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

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
  osId: 'ubuntu',
  osName: 'Ubuntu',
  versionId: '22.04',
  distroFamily: 'debian',
  pkgManager: 'apt',
  firewall: 'ufw',
  authLogPath: '/var/log/auth.log',
  isRoot: true,
};

describe('sys status', () => {
  it('parses /proc/meminfo using MemAvailable and falls back to MemFree+Buffers+Cached', () => {
    const withAvailable = [
      'MemTotal:       16384000 kB',
      'MemFree:         2048000 kB',
      'MemAvailable:    8192000 kB',
      'Buffers:          512000 kB',
      'Cached:          4096000 kB',
      'SwapTotal:       2097152 kB',
      'SwapFree:        1048576 kB',
    ].join('\n');

    const parsed1 = parseMeminfo(withAvailable);
    expect(parsed1.memTotalBytes).toBe(16384000 * 1024);
    expect(parsed1.memAvailableBytes).toBe(8192000 * 1024);
    expect(parsed1.usedPercent).toBe(50);
    expect(parsed1.swapTotalBytes).toBe(2097152 * 1024);
    expect(parsed1.swapFreeBytes).toBe(1048576 * 1024);
    expect(parsed1.swapUsedPercent).toBe(50);

    const withoutAvailable = [
      'MemTotal:       10000000 kB',
      'MemFree:         1000000 kB',
      'Buffers:          500000 kB',
      'Cached:          2500000 kB',
      'SwapTotal:             0 kB',
      'SwapFree:              0 kB',
    ].join('\n');

    const parsed2 = parseMeminfo(withoutAvailable);
    expect(parsed2.memAvailableBytes).toBe(4000000 * 1024);
    expect(parsed2.usedPercent).toBe(60);
    expect(parsed2.swapUsedPercent).toBe(0);
  });

  it('parses df -P -B1 and df -P -i filtering pseudo filesystems and handling dash inodes', () => {
    const dfRaw = [
      'Filesystem     1-blocks        Used   Available Capacity Mounted on',
      '/dev/sda1   50000000000 42000000000  8000000000      84% /',
      'tmpfs        4000000000           0  4000000000       0% /dev/shm',
      'devtmpfs     4000000000           0  4000000000       0% /dev',
      '/dev/sdb1  100000000000 20000000000 80000000000      20% /data',
      'overlay     50000000000 10000000000 40000000000      20% /var/lib/docker/overlay2/abc/merged',
    ].join('\n');

    const disks = parseDfOutput(dfRaw);
    expect(disks.map((d) => d.mount)).toEqual(['/', '/data']);
    expect(disks[0].usedPercent).toBe(84);
    expect(disks[0].totalBytes).toBe(50000000000);

    const dfInodeRaw = [
      'Filesystem      Inodes   IUsed   IFree IUse% Mounted on',
      '/dev/sda1      3276800 3047424  229376   93% /',
      '/dev/sda2            0       0       0    - /boot/efi',
      'tmpfs          1000000       1  999999    1% /run',
    ].join('\n');

    const inodes = parseDfInodeOutput(dfInodeRaw);
    expect(inodes.map((i) => i.mount)).toEqual(['/', '/boot/efi']);
    expect(inodes[0].inodePercent).toBe(93);
    expect(inodes[1].inodePercent).toBe(0);
    expect(Number.isNaN(inodes[1].inodePercent)).toBe(false);

    // BusyBox `df -P -k` emits `1K-blocks` header
    const busyboxDfRaw = [
      'Filesystem           1K-blocks      Used Available Use% Mounted on',
      '/dev/vda1             41152812  10485760  28562000  27% /',
    ].join('\n');
    const busyboxDisks = parseDfOutput(busyboxDfRaw);
    expect(busyboxDisks).toHaveLength(1);
    expect(busyboxDisks[0].totalBytes).toBe(41152812 * 1024);
    expect(busyboxDisks[0].usedBytes).toBe(10485760 * 1024);
    expect(busyboxDisks[0].availableBytes).toBe(28562000 * 1024);
    expect(busyboxDisks[0].usedPercent).toBe(27);
  });

  it('flags disk >= 80% WARN and inode >= 90% CRIT with nextSteps', () => {
    const { findings, nextSteps } = evaluateSystemFindings({
      cpuPercent: 40,
      memPercent: 55,
      load1: 1.0,
      cpuCores: 4,
      disks: [{ mount: '/', usedPercent: 84, inodePercent: 93 }],
      failedServices: ['nginx.service'],
    });
    expect(findings.some((f) => f.severity === 'warn' && f.title.includes('磁盘'))).toBe(true);
    expect(findings.some((f) => f.severity === 'crit' && f.title.includes('inode'))).toBe(true);
    expect(findings.some((f) => f.severity === 'warn' && f.detail.includes('nginx.service'))).toBe(true);
    expect(nextSteps.some((s) => s.command.includes('ant-eyes ops io'))).toBe(true);
    expect(nextSteps.some((s) => s.command.includes('systemctl status nginx.service'))).toBe(true);
  });

  it('flags CPU/Memory >= 80%/90% and load1 > 1.5x/2.5x cores with ops threat nextStep', () => {
    const warnEval = evaluateSystemFindings({
      cpuPercent: 82,
      memPercent: 85,
      load1: 7.0,
      cpuCores: 4,
      disks: [{ mount: '/', usedPercent: 30, inodePercent: 10 }],
      failedServices: [],
    });
    expect(warnEval.findings.some((f) => f.severity === 'warn' && f.title.includes('CPU'))).toBe(true);
    expect(warnEval.findings.some((f) => f.severity === 'warn' && f.title.includes('内存'))).toBe(true);
    expect(warnEval.findings.some((f) => f.severity === 'warn' && f.title.includes('负载'))).toBe(true);
    expect(warnEval.nextSteps.some((s) => s.command.includes('ant-eyes ops threat'))).toBe(true);

    const critEval = evaluateSystemFindings({
      cpuPercent: 95,
      memPercent: 92,
      load1: 11.0,
      cpuCores: 4,
      disks: [],
      failedServices: [],
    });
    expect(critEval.findings.some((f) => f.severity === 'crit' && f.title.includes('CPU'))).toBe(true);
    expect(critEval.findings.some((f) => f.severity === 'crit' && f.title.includes('内存'))).toBe(true);
    expect(critEval.findings.some((f) => f.severity === 'crit' && f.title.includes('负载'))).toBe(true);
  });

  it('runs sys status gracefully inside containers without systemd or GNU ps --sort', async () => {
    let statCalls = 0;
    const readFile = async (filePath: string): Promise<string> => {
      if (filePath === '/proc/stat') {
        statCalls++;
        if (statCalls === 1) {
          return 'cpu  1000 0 500 8000 500 0 0 0 0 0\n';
        }
        return 'cpu  1200 0 600 8600 600 0 0 0 0 0\n';
      }
      if (filePath === '/proc/meminfo') {
        return [
          'MemTotal:        8000000 kB',
          'MemAvailable:    4000000 kB',
          'SwapTotal:       1000000 kB',
          'SwapFree:        1000000 kB',
        ].join('\n');
      }
      if (filePath === '/proc/loadavg') {
        return '0.45 0.30 0.25 1/120 500\n';
      }
      if (filePath === '/etc/os-release') {
        return 'ID=ubuntu\nNAME="Ubuntu"\nVERSION_ID="22.04"\n';
      }
      throw new Error(`ENOENT: ${filePath}`);
    };

    const runner: CommandRunner = async (bin, args) => {
      if (bin === 'df' && args.includes('-B1')) {
        return makeExecResult({
          stdout: [
            'Filesystem 1-blocks Used Available Capacity Mounted on',
            'overlay 1000000000 200000000 800000000 20% /',
          ].join('\n'),
        });
      }
      if (bin === 'df' && args.includes('-i')) {
        return makeExecResult({
          stdout: [
            'Filesystem Inodes IUsed IFree IUse% Mounted on',
            'overlay 100000 10000 90000 10% /',
          ].join('\n'),
        });
      }
      if (bin === 'ps' && args.includes('--sort=-%cpu')) {
        return makeExecResult({ code: 1, stderr: 'ps: unrecognized option' });
      }
      if (bin === 'ps') {
        return makeExecResult({
          stdout: [
            '  PID USER     %CPU %MEM STAT COMMAND',
            '  101 root      5.2  1.1 S    node',
            '  202 www      25.0  4.2 R    nginx',
          ].join('\n'),
        });
      }
      if (bin === 'systemctl') {
        return makeExecResult({
          code: 1,
          stderr: 'System has not been booted with systemd as init system (PID 1).',
        });
      }
      return makeExecResult({ code: 1 });
    };

    const res = await runSysStatus({
      readFile,
      runner,
      sampleIntervalMs: 1,
      cpuCoresOverride: 4,
      platform: samplePlatform,
    });

    expect(res.data.cpuPercent).toBe(30);
    expect(res.data.memPercent).toBe(50);
    expect(res.data.load1).toBe(0.45);
    expect(res.data.disks).toHaveLength(1);
    expect(res.data.topProcesses[0].command).toBe('nginx');
    expect(res.data.failedServices).toEqual([]);
    expect(res.findings[0].severity).toBe('ok');

    // BusyBox fallback when `df -P -B1` fails and `df -P -k` returns `1K-blocks`
    const busyboxRes = await runSysStatus({
      readFile,
      sampleIntervalMs: 1,
      cpuCoresOverride: 4,
      platform: samplePlatform,
      runner: async (bin, args) => {
        if (bin === 'df' && args.includes('-B1')) {
          return makeExecResult({ code: 1, stderr: 'df: unrecognized option: B1' });
        }
        if (bin === 'df' && args.includes('-k')) {
          return makeExecResult({
            stdout: [
              'Filesystem           1K-blocks      Used Available Use% Mounted on',
              '/dev/vda1             20971520   5242880  15728640  25% /',
            ].join('\n'),
          });
        }
        if (bin === 'df' && args.includes('-i')) {
          return makeExecResult({
            stdout: 'Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/vda1 100000 10000 90000 10% /\n',
          });
        }
        return makeExecResult({ code: 1 });
      },
    });
    expect(busyboxRes.data.disks[0].totalBytes).toBe(20971520 * 1024);
    expect(busyboxRes.data.disks[0].usedBytes).toBe(5242880 * 1024);
    expect(busyboxRes.data.disks[0].availableBytes).toBe(15728640 * 1024);
  });
});

describe('sys cron', () => {
  it('exports all 5 expected presets and parses/describes crontab entries', () => {
    expect(CRON_PRESETS).toHaveLength(5);
    expect(CRON_PRESETS.map((p) => p.label)).toEqual([
      '每小时',
      '每天凌晨2点',
      '每周日',
      '每月1日',
      '自定义',
    ]);

    expect(describeCron('0 * * * *')).toContain('每小时');
    expect(describeCron('0 2 * * *')).toContain('02:00');
    expect(describeCron('0 0 * * 0')).toContain('每周日');
    expect(describeCron('0 0 1 * *')).toContain('每月 1 日');

    const raw = [
      '# Existing backup comment',
      'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin',
      '',
      '0 2 * * * /usr/local/bin/backup.sh --full',
      '@reboot /usr/local/bin/init-agent.sh',
    ].join('\n');

    const entries = parseCrontab(raw);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      index: 1,
      expr: '0 2 * * *',
      command: '/usr/local/bin/backup.sh --full',
    });
    expect(entries[0].description).toContain('02:00');
    expect(entries[1]).toMatchObject({
      index: 2,
      expr: '@reboot',
      command: '/usr/local/bin/init-agent.sh',
    });
  });

  it('rejects invalid cron expressions and shell/newline injection in commands', async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (bin, args) => {
      calls.push(`${bin} ${args.join(' ')}`);
      return makeExecResult({ stdout: '' });
    };

    const badExpr = await runSysCron({
      action: 'add',
      expr: '99 * * * *',
      command: '/usr/local/bin/job.sh',
      yes: true,
      runner,
    });
    expect(badExpr.findings.some((f) => f.severity === 'crit')).toBe(true);
    expect(calls).toHaveLength(0);

    const newlineInject = await runSysCron({
      action: 'add',
      expr: '0 2 * * *',
      command: '/bin/true\n* * * * * /tmp/evil.sh',
      yes: true,
      runner,
    });
    expect(newlineInject.findings.some((f) => f.severity === 'crit')).toBe(true);
    expect(calls).toHaveLength(0);

    const shellInject = await runSysCron({
      action: 'add',
      expr: '0 2 * * *',
      command: '/bin/true; rm -rf /',
      yes: true,
      runner,
    });
    expect(shellInject.findings.some((f) => f.severity === 'crit')).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('supports dryRun, consent guard, and safe temp-file add/delete preserving comments', async () => {
    const dir = await makeTempDir();
    let currentCrontab = '# header comment\nSHELL=/bin/bash\n0 * * * * /opt/hourly.sh\n0 2 * * * /opt/daily.sh\n';
    const writes: string[] = [];

    const runner: CommandRunner = async (bin, args, opts) => {
      if (bin === 'crontab' && args.includes('-l')) {
        return makeExecResult({ stdout: currentCrontab });
      }
      if (bin === 'crontab' && args.length === 1 && !args[0].startsWith('-')) {
        if (opts?.dryRun) {
          return makeExecResult({ dryRun: true, command: `${bin} ${args.join(' ')}` });
        }
        const content = await fs.readFile(args[0], 'utf8');
        writes.push(content);
        currentCrontab = content;
        return makeExecResult({ command: `${bin} ${args.join(' ')}` });
      }
      return makeExecResult({ code: 1 });
    };

    // Dry-run add does not modify crontab
    const dryAdd = await runSysCron({
      action: 'add',
      expr: '0 3 * * *',
      command: '/opt/cleanup.sh',
      dryRun: true,
      runner,
      tempDirRoot: dir,
    });
    expect(dryAdd.summary).toContain('DRY-RUN');
    expect(writes).toHaveLength(0);

    // Declined consent cancels without write
    const declinedAdd = await runSysCron({
      action: 'add',
      expr: '0 3 * * *',
      command: '/opt/cleanup.sh',
      confirm: async () => false,
      runner,
      tempDirRoot: dir,
    });
    expect(declinedAdd.findings.some((f) => f.severity === 'warn')).toBe(true);
    expect(writes).toHaveLength(0);

    // Approved add writes via temp file and preserves existing lines
    const approvedAdd = await runSysCron({
      action: 'add',
      expr: '0 3 * * *',
      command: '/opt/cleanup.sh',
      yes: true,
      runner,
      tempDirRoot: dir,
    });
    expect(approvedAdd.findings.some((f) => f.severity === 'ok')).toBe(true);
    expect(writes).toHaveLength(1);
    expect(currentCrontab).toContain('# header comment');
    expect(currentCrontab).toContain('SHELL=/bin/bash');
    expect(currentCrontab).toContain('0 3 * * * /opt/cleanup.sh');

    // Delete by index 2 (0 2 * * * /opt/daily.sh)
    const deleted = await runSysCron({
      action: 'delete',
      deleteIndex: 2,
      yes: true,
      runner,
      tempDirRoot: dir,
    });
    expect(deleted.findings.some((f) => f.severity === 'ok')).toBe(true);
    expect(currentCrontab).not.toContain('/opt/daily.sh');
    expect(currentCrontab).toContain('/opt/hourly.sh');
    expect(currentCrontab).toContain('/opt/cleanup.sh');
  });
});

describe('sys time', () => {
  it('parses timedatectl, chronyc tracking, and ntpq -p outputs', () => {
    const timedatectlOut = [
      '               Local time: Sun 2026-12-13 14:30:00 CST',
      '           Universal time: Sun 2026-12-13 06:30:00 UTC',
      '                 Time zone: Asia/Shanghai (CST, +0800)',
      'System clock synchronized: yes',
      '              NTP service: active',
    ].join('\n');

    const chronyOut = [
      'Reference ID    : CBA25814 (ntp.aliyun.com)',
      'Stratum         : 3',
      'System time     : 0.000123456 seconds fast of NTP time',
      'Last offset     : +0.000045678 seconds',
    ].join('\n');

    const parsed = parseTimeStatus(`${timedatectlOut}\n${chronyOut}`);
    expect(parsed.timezone).toBe('Asia/Shanghai');
    expect(parsed.ntpActive).toBe(true);
    expect(parsed.ntpSynced).toBe(true);
    expect(parsed.source).toBe('ntp.aliyun.com');
    expect(parsed.stratum).toBe(3);
    expect(parsed.offset).toContain('0.000045678');

    const ntpqOut = [
      '     remote           refid      st t when poll reach   delay   offset  jitter',
      '==============================================================================',
      '*ntp1.aliyun.com 10.137.38.86     2 u   45   64  377   12.345   -0.456   0.123',
    ].join('\n');
    const parsedNtpq = parseTimeStatus(ntpqOut);
    expect(parsedNtpq.source).toBe('ntp1.aliyun.com');
    expect(parsedNtpq.stratum).toBe(2);
    expect(parsedNtpq.offset).toContain('-0.456');
    expect(parsedNtpq.ntpSynced).toBe(true);
  });

  it('validates timezone, enforces dryRun/consent, and resolves missing sync tool via ensureCommand', async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (bin, args, opts) => {
      calls.push(`${bin} ${args.join(' ')} (dryRun=${Boolean(opts?.dryRun)})`);
      return makeExecResult({ command: `${bin} ${args.join(' ')}`, dryRun: Boolean(opts?.dryRun) });
    };

    const invalidTz = await runSysTime({
      setTimezone: 'Asia/Shanghai; rm -rf /',
      yes: true,
      runner,
      platform: samplePlatform,
    });
    expect(invalidTz.findings.some((f) => f.severity === 'crit')).toBe(true);
    expect(calls).toHaveLength(0);

    const dryTz = await runSysTime({
      setTimezone: 'Asia/Shanghai',
      dryRun: true,
      runner,
      platform: samplePlatform,
    });
    expect(dryTz.summary).toContain('DRY-RUN');
    expect(calls[0]).toContain('timedatectl set-timezone Asia/Shanghai (dryRun=true)');

    // Missing chronyc & ntpdate offline -> surfaces offline-needed hint without throwing
    const offlineSync = await runSysTime({
      syncNow: true,
      yes: true,
      commandExistsFn: async () => false,
      runner: async () => makeExecResult({ code: 1, stderr: 'repo unreachable' }),
      platform: { ...samplePlatform, pkgManager: 'none' },
    });
    expect(offlineSync.findings.some((f) => f.severity === 'warn')).toBe(true);
    expect(offlineSync.nextSteps.some((s) => s.command.includes('load-offline'))).toBe(true);
  });
});

describe('sys disk (Review Focus #1)', () => {
  it('parses both lsblk JSON and legacy lsblk -P key=value output and excludes root/boot/swap disks', () => {
    const parsed = parseLsblk(
      'NAME="sda" SIZE="50G" TYPE="disk" FSTYPE="" MOUNTPOINT="" UUID=""\n' +
        'NAME="sda1" SIZE="50G" TYPE="part" FSTYPE="ext4" MOUNTPOINT="/" UUID="u1"\n' +
        'NAME="sdb" SIZE="100G" TYPE="disk" FSTYPE="" MOUNTPOINT="" UUID=""',
    );
    const safe = filterSafeMountableDevices(parsed);
    expect(safe.map((d) => d.name)).toEqual(['sdb']);
  });

  it('handles lsblk -J nested children, mountpoints arrays, nvme/boot/efi/swap protection, and malformed JSON', () => {
    const jsonOutput = JSON.stringify({
      blockdevices: [
        {
          name: 'nvme0n1',
          size: '500G',
          type: 'disk',
          fstype: null,
          mountpoint: null,
          uuid: null,
          children: [
            {
              name: 'nvme0n1p1',
              size: '512M',
              type: 'part',
              fstype: 'vfat',
              mountpoints: ['/boot/efi'],
              uuid: 'EFI-1',
            },
            {
              name: 'nvme0n1p2',
              size: '8G',
              type: 'part',
              fstype: 'swap',
              mountpoints: ['[SWAP]'],
              uuid: 'SWP-1',
            },
            {
              name: 'nvme0n1p3',
              size: '100G',
              type: 'part',
              fstype: null,
              mountpoints: [null],
              uuid: null,
            },
          ],
        },
        {
          name: 'nvme1n1',
          size: '2T',
          type: 'disk',
          fstype: null,
          mountpoints: [null],
          uuid: null,
        },
      ],
    });

    const parsedJson = parseLsblk(jsonOutput);
    const safeJson = filterSafeMountableDevices(parsedJson);
    expect(safeJson.map((d) => d.name)).toEqual(['nvme1n1']);

    // Malformed JSON never throws
    expect(() => parseLsblk('{broken json')).not.toThrow();
    expect(parseLsblk('{broken json')).toEqual([]);
  });

  it('validates and builds UUID-based /etc/fstab entries', () => {
    expect(buildFstabLine('123e4567-e89b-12d3-a456-426614174000', '/data', 'ext4')).toBe(
      'UUID=123e4567-e89b-12d3-a456-426614174000 /data ext4 defaults,nofail 0 2',
    );
    expect(() => buildFstabLine('bad uuid', '/data', 'ext4')).toThrow();
    expect(() => buildFstabLine('u1', '../etc', 'ext4')).toThrow();
    expect(() => buildFstabLine('u1', '/data', 'ntfs')).toThrow();
  });

  it('falls back from lsblk -J to lsblk -P, blocks unsafe disks even with --yes, and backs up fstab before appending UUID', async () => {
    const dir = await makeTempDir();
    const fstabPath = path.join(dir, 'fstab');
    await fs.writeFile(fstabPath, 'UUID=root-uuid / ext4 defaults 0 1\n', 'utf8');

    const lsblkP = [
      'NAME="sda" SIZE="50G" TYPE="disk" FSTYPE="" MOUNTPOINT="" UUID="" MODEL="ROOT DISK"',
      'NAME="sda1" SIZE="50G" TYPE="part" FSTYPE="ext4" MOUNTPOINT="/" UUID="root-uuid" MODEL=""',
      'NAME="sdb" SIZE="200G" TYPE="disk" FSTYPE="" MOUNTPOINT="" UUID="" MODEL="DATA DISK"',
    ].join('\n');

    const ranCommands: string[] = [];
    const runner: CommandRunner = async (bin, args, opts) => {
      ranCommands.push(`${bin} ${args.join(' ')}`);
      if (bin === 'lsblk' && args.includes('-J')) {
        return makeExecResult({ code: 1, stderr: 'lsblk: invalid option -- J' });
      }
      if (bin === 'lsblk' && args.includes('-P')) {
        return makeExecResult({ stdout: lsblkP });
      }
      if (bin === 'df') {
        return makeExecResult({ stdout: 'Filesystem Type Size Used Avail Use% Mounted on\n/dev/sda1 ext4 50G 10G 40G 20% /\n' });
      }
      if (bin === 'blkid') {
        return makeExecResult({ stdout: 'new-sdb-uuid-1234\n' });
      }
      return makeExecResult({ command: `${bin} ${args.join(' ')}`, dryRun: Boolean(opts?.dryRun) });
    };

    // Read-only list falls back cleanly
    const listRes = await runSysDisk({ runner });
    expect(listRes.data.safeMountable.map((d) => d.name)).toEqual(['sdb']);

    // Unsafe system disk is blocked EVEN with yes: true
    const blocked = await runSysDisk({
      action: 'mount',
      device: '/dev/sda',
      mountPoint: '/data',
      fsType: 'ext4',
      fstabPath,
      yes: true,
      runner,
    });
    expect(blocked.findings.some((f) => f.severity === 'crit')).toBe(true);
    expect(ranCommands.some((c) => c.startsWith('mkfs.'))).toBe(false);

    // Dry-run does not modify fstab or create backup file
    const dryMount = await runSysDisk({
      action: 'mount',
      device: '/dev/sdb',
      mountPoint: '/data',
      fsType: 'ext4',
      fstabPath,
      dryRun: true,
      runner,
    });
    expect(dryMount.summary).toContain('DRY-RUN');
    expect(await fs.readFile(fstabPath, 'utf8')).toBe('UUID=root-uuid / ext4 defaults 0 1\n');

    // Approved real mount backs up fstab, runs mkfs + mkdir + blkid + mount -a, and writes UUID line
    const realMount = await runSysDisk({
      action: 'mount',
      device: '/dev/sdb',
      mountPoint: '/data',
      fsType: 'ext4',
      fstabPath,
      yes: true,
      runner,
    });
    expect(realMount.findings.some((f) => f.severity === 'ok')).toBe(true);
    expect(ranCommands.some((c) => c.includes('mkfs.ext4') && c.includes('/dev/sdb'))).toBe(true);
    expect(ranCommands.some((c) => c.includes('mkdir -p /data'))).toBe(true);
    expect(ranCommands.some((c) => c.includes('mount -a'))).toBe(true);

    const files = await fs.readdir(dir);
    expect(files.some((f) => f.startsWith('fstab.ant-eyes.bak.'))).toBe(true);
    const updatedFstab = await fs.readFile(fstabPath, 'utf8');
    expect(updatedFstab).toContain('UUID=new-sdb-uuid-1234 /data ext4 defaults,nofail 0 2');
  });

  it('protects LVM/LUKS ancestor disks and cancels without backup when consent is declined', async () => {
    const dir = await makeTempDir();
    const fstabPath = path.join(dir, 'fstab');
    await fs.writeFile(fstabPath, 'UUID=root-uuid / ext4 defaults 0 1\n', 'utf8');

    const lvmJson = JSON.stringify({
      blockdevices: [
        {
          name: 'vda',
          size: '80G',
          type: 'disk',
          fstype: null,
          mountpoint: null,
          children: [
            { name: 'vda1', size: '1G', type: 'part', fstype: 'ext4', mountpoint: '/boot' },
            {
              name: 'vda2',
              size: '79G',
              type: 'part',
              fstype: 'LVM2_member',
              mountpoint: null,
              children: [
                { name: 'vg-root', size: '75G', type: 'lvm', fstype: 'xfs', mountpoint: '/' },
              ],
            },
            { name: 'vda3', size: '512M', type: 'part', fstype: null, mountpoint: null },
          ],
        },
        { name: 'vdb', size: '500G', type: 'disk', fstype: null, mountpoint: null },
        { name: 'sr0', size: '1G', type: 'rom', fstype: null, mountpoint: null },
      ],
    });
    expect(filterSafeMountableDevices(parseLsblk(lvmJson)).map((d) => d.name)).toEqual(['vdb']);

    const declined = await runSysDisk({
      action: 'mount',
      device: '/dev/vdb',
      mountPoint: '/data',
      fsType: 'xfs',
      fstabPath,
      confirm: async () => false,
      runner: async (bin, args) => {
        if (bin === 'lsblk' && args.includes('-J')) {
          return makeExecResult({ stdout: lvmJson });
        }
        return makeExecResult({ stdout: '' });
      },
    });
    expect(declined.findings.some((f) => f.severity === 'warn')).toBe(true);
    const files = await fs.readdir(dir);
    expect(files).toEqual(['fstab']);
  });
});

describe('sys cross-platform & edge cases', () => {
  it('handles BSD df -P -i format, /proc-less os fallback, and systemd bullet output', async () => {
    const bsdInode = [
      'Filesystem 512-blocks Used Available Capacity iused ifree %iused Mounted on',
      '/dev/disk3s1 1000 100 900 10% 50 950 5% /',
      'map auto_home 0 0 0 100% 0 0 100% /home',
    ].join('\n');
    const parsed = parseDfInodeOutput(bsdInode);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ mount: '/', inodePercent: 5, inodeUsed: 50, inodeFree: 950 });

    const res = await runSysStatus({
      readFile: async () => {
        throw new Error('ENOENT');
      },
      runner: async (bin, args) => {
        if (bin === 'systemctl') {
          return makeExecResult({ stdout: '● nginx.service loaded failed failed A high performance web server\n' });
        }
        if (bin === 'df' && args.includes('-B1')) {
          return makeExecResult({ code: 1 });
        }
        if (bin === 'df' && args.includes('-k')) {
          return makeExecResult({
            stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 1000 200 800 20% /\n',
          });
        }
        if (bin === 'df' && args.includes('-i')) {
          return makeExecResult({ stdout: 'Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/sda1 100 10 90 10% /\n' });
        }
        return makeExecResult({ code: 1 });
      },
      sampleIntervalMs: 1,
      platform: samplePlatform,
    });
    expect(res.data.failedServices).toEqual(['nginx.service']);
    expect(res.data.disks[0].totalBytes).toBe(1000 * 1024);
    expect(res.findings.some((f) => f.nextCommand === 'systemctl status nginx.service')).toBe(true);
  });

  it('supports cron preset resolution, empty crontab message, and time unsynced/declined states', async () => {
    const dir = await makeTempDir();
    let written = '';
    const cronListEmpty = await runSysCron({
      runner: async () => makeExecResult({ code: 1, stderr: 'no crontab for root' }),
    });
    expect(cronListEmpty.findings[0].severity).toBe('ok');

    const cronPresetAdd = await runSysCron({
      action: 'add',
      preset: 'daily-2am',
      command: '/opt/nightly.sh',
      yes: true,
      tempDirRoot: dir,
      runner: async (bin, args) => {
        if (bin === 'crontab' && args.includes('-l')) {
          return makeExecResult({ code: 1, stderr: 'no crontab for root' });
        }
        if (bin === 'crontab') {
          written = await fs.readFile(args[0], 'utf8');
          return makeExecResult({ command: `crontab ${args[0]}` });
        }
        return makeExecResult({ code: 1 });
      },
    });
    expect(cronPresetAdd.findings[0].severity).toBe('ok');
    expect(written.trim()).toBe('0 2 * * * /opt/nightly.sh');

    const unsyncedTime = await runSysTime({
      commandExistsFn: async (bin) => bin === 'timedatectl',
      runner: async () =>
        makeExecResult({
          stdout: 'Time zone: UTC (UTC, +0000)\nSystem clock synchronized: no\nNTP service: inactive\n',
        }),
    });
    expect(unsyncedTime.findings.some((f) => f.severity === 'warn')).toBe(true);
    expect(unsyncedTime.nextSteps.some((s) => s.command.includes('ant-eyes sys time --sync-now'))).toBe(true);

    const declinedTz = await runSysTime({
      setTimezone: 'UTC',
      confirm: async () => false,
    });
    expect(declinedTz.findings.some((f) => f.severity === 'warn')).toBe(true);
  });
});

describe('sys fix round 1 review coverage', () => {
  it('canonicalizes mountPoint to block /boot/, //, and /etc/. against PROTECTED_MOUNTPOINTS and normalizes buildFstabLine', async () => {
    expect(buildFstabLine('u1', '/data/', 'ext4')).toBe('UUID=u1 /data ext4 defaults,nofail 0 2');

    const dir = await makeTempDir();
    const fstabPath = path.join(dir, 'fstab');
    await fs.writeFile(fstabPath, 'UUID=root-uuid / ext4 defaults 0 1\n', 'utf8');

    const lsblkJson = JSON.stringify({
      blockdevices: [
        {
          name: 'sda',
          size: '50G',
          type: 'disk',
          children: [{ name: 'sda1', size: '50G', type: 'part', fstype: 'ext4', mountpoint: '/' }],
        },
        { name: 'sdb', size: '100G', type: 'disk', fstype: null, mountpoint: null },
      ],
    });

    const ran: string[] = [];
    const runner: CommandRunner = async (bin, args) => {
      ran.push(`${bin} ${args.join(' ')}`);
      if (bin === 'lsblk' && args.includes('-J')) {
        return makeExecResult({ stdout: lsblkJson });
      }
      return makeExecResult({ stdout: '' });
    };

    for (const badMount of ['/boot/', '//', '/etc/.']) {
      const res = await runSysDisk({
        action: 'mount',
        device: '/dev/sdb',
        mountPoint: badMount,
        fsType: 'ext4',
        fstabPath,
        yes: true,
        runner,
      });
      expect(res.findings.some((f) => f.severity === 'crit')).toBe(true);
    }
    expect(ran.some((c) => c.startsWith('mkfs.'))).toBe(false);
  });

  it('blocks mountpoint/fstab collisions, handles invalid blkid UUID cleanly, and rolls back fstab when mount -a fails', async () => {
    const dir = await makeTempDir();
    const fstabPath = path.join(dir, 'fstab');
    const originalFstab = 'UUID=root-uuid / ext4 defaults 0 1\nUUID=data-uuid /existing ext4 defaults 0 2\n';
    await fs.writeFile(fstabPath, originalFstab, 'utf8');

    const lsblkJson = JSON.stringify({
      blockdevices: [
        {
          name: 'sda',
          size: '50G',
          type: 'disk',
          children: [{ name: 'sda1', size: '50G', type: 'part', fstype: 'ext4', mountpoint: '/' }],
        },
        {
          name: 'sdc',
          size: '50G',
          type: 'disk',
          children: [{ name: 'sdc1', size: '50G', type: 'part', fstype: 'ext4', mountpoint: '/mounted-dir' }],
        },
        { name: 'sdb', size: '100G', type: 'disk', fstype: null, mountpoint: null },
      ],
    });

    const mkfsCalls: string[] = [];
    const mountedConflict = await runSysDisk({
      action: 'mount',
      device: '/dev/sdb',
      mountPoint: '/mounted-dir/',
      fsType: 'ext4',
      fstabPath,
      yes: true,
      runner: async (bin, args) => {
        if (bin.startsWith('mkfs.')) mkfsCalls.push(bin);
        if (bin === 'lsblk' && args.includes('-J')) return makeExecResult({ stdout: lsblkJson });
        return makeExecResult({ stdout: '' });
      },
    });
    expect(mountedConflict.findings.some((f) => f.severity === 'crit')).toBe(true);
    expect(mkfsCalls).toHaveLength(0);

    const fstabConflict = await runSysDisk({
      action: 'mount',
      device: '/dev/sdb',
      mountPoint: '/existing',
      fsType: 'ext4',
      fstabPath,
      yes: true,
      runner: async (bin, args) => {
        if (bin.startsWith('mkfs.')) mkfsCalls.push(bin);
        if (bin === 'lsblk' && args.includes('-J')) return makeExecResult({ stdout: lsblkJson });
        return makeExecResult({ stdout: '' });
      },
    });
    expect(fstabConflict.findings.some((f) => f.severity === 'crit')).toBe(true);
    expect(mkfsCalls).toHaveLength(0);

    // Unexpected blkid output returns structured crit result without throwing
    const badBlkid = await runSysDisk({
      action: 'mount',
      device: '/dev/sdb',
      mountPoint: '/data',
      fsType: 'ext4',
      fstabPath,
      yes: true,
      runner: async (bin, args) => {
        if (bin === 'lsblk' && args.includes('-J')) return makeExecResult({ stdout: lsblkJson });
        if (bin === 'blkid') return makeExecResult({ stdout: 'bad uuid with spaces\n' });
        return makeExecResult({ stdout: '' });
      },
    });
    expect(badBlkid.findings.some((f) => f.severity === 'crit')).toBe(true);
    expect(await fs.readFile(fstabPath, 'utf8')).toBe(originalFstab);

    // mount -a failure rolls fstab back to original content using backupPath
    const mountFail = await runSysDisk({
      action: 'mount',
      device: '/dev/sdb',
      mountPoint: '/data',
      fsType: 'ext4',
      fstabPath,
      yes: true,
      runner: async (bin, args) => {
        if (bin === 'lsblk' && args.includes('-J')) return makeExecResult({ stdout: lsblkJson });
        if (bin === 'blkid') return makeExecResult({ stdout: 'good-uuid-999\n' });
        if (bin === 'mount' && args.includes('-a')) {
          return makeExecResult({ code: 32, stderr: 'mount: /data: wrong fs type' });
        }
        return makeExecResult({ stdout: '' });
      },
    });
    expect(mountFail.findings.some((f) => f.severity === 'crit')).toBe(true);
    expect(mountFail.data.rolledBack).toBe(true);
    expect(await fs.readFile(fstabPath, 'utf8')).toBe(originalFstab);
  });

  it('surfaces native command previews in confirm prompts, findings detail, and cancelled data for disk and cron', async () => {
    const dir = await makeTempDir();
    const fstabPath = path.join(dir, 'fstab');
    await fs.writeFile(fstabPath, 'UUID=root-uuid / ext4 defaults 0 1\n', 'utf8');

    const lsblkJson = JSON.stringify({
      blockdevices: [
        {
          name: 'sda',
          size: '50G',
          type: 'disk',
          children: [{ name: 'sda1', size: '50G', type: 'part', fstype: 'ext4', mountpoint: '/' }],
        },
        { name: 'sdb', size: '100G', type: 'disk', fstype: null, mountpoint: null },
      ],
    });

    const diskPrompts: string[] = [];
    const diskCancelled = await runSysDisk({
      action: 'mount',
      device: '/dev/sdb',
      mountPoint: '/data',
      fsType: 'ext4',
      fstabPath,
      confirm: async (msg) => {
        diskPrompts.push(msg);
        return false;
      },
      runner: async (bin, args) => {
        if (bin === 'lsblk' && args.includes('-J')) return makeExecResult({ stdout: lsblkJson });
        return makeExecResult({ stdout: '' });
      },
    });
    expect(diskPrompts[0]).toContain('mkfs.ext4 -F /dev/sdb');
    expect(diskPrompts[0]).toContain('mkdir -p /data');
    expect(diskPrompts[0]).toContain('blkid -s UUID -o value /dev/sdb');
    expect(diskPrompts[0]).toContain('cp ');
    expect(diskPrompts[0]).toContain('mount -a');
    expect(String(diskCancelled.data.plannedCommand)).toContain('mkfs.ext4 -F /dev/sdb');
    const renderedDiskCancelled = renderModuleResult(diskCancelled, { noColor: true });
    expect(renderedDiskCancelled).toContain('mkfs.ext4 -F /dev/sdb');
    expect(renderedDiskCancelled).toContain('mount -a');

    const diskDry = await runSysDisk({
      action: 'mount',
      device: '/dev/sdb',
      mountPoint: '/data',
      fsType: 'ext4',
      fstabPath,
      dryRun: true,
      runner: async (bin, args) => {
        if (bin === 'lsblk' && args.includes('-J')) return makeExecResult({ stdout: lsblkJson });
        return makeExecResult({ stdout: '' });
      },
    });
    const renderedDiskDry = renderModuleResult(diskDry, { noColor: true });
    expect(renderedDiskDry).toContain('mkfs.ext4 -F /dev/sdb');
    expect(renderedDiskDry).toContain('mount -a');

    const cronPrompts: string[] = [];
    const cronCancelled = await runSysCron({
      action: 'add',
      expr: '0 2 * * *',
      command: '/opt/backup.sh',
      confirm: async (msg) => {
        cronPrompts.push(msg);
        return false;
      },
      runner: async () => makeExecResult({ stdout: '' }),
    });
    expect(cronPrompts[0]).toContain('crontab <temp-crontab-file>');
    expect(cronCancelled.data).toMatchObject({ plannedCommand: 'crontab <temp-crontab-file>' });
    expect(renderModuleResult(cronCancelled, { noColor: true })).toContain('crontab <temp-crontab-file>');
  });

  it('tracks applied/planned timezone actions across all combined setTimezone + syncNow exit paths', async () => {
    const runner: CommandRunner = async (bin, args, opts) => {
      if (bin === 'timedatectl') {
        return makeExecResult({ command: `${bin} ${args.join(' ')}`, dryRun: Boolean(opts?.dryRun) });
      }
      if (bin === 'chronyc') {
        return makeExecResult({ code: 1, stderr: '506 Cannot talk to daemon', command: 'chronyc makestep' });
      }
      return makeExecResult({ code: 1, stderr: 'repo error' });
    };

    // 1. dryRun combined
    const dryCombined = await runSysTime({
      setTimezone: 'Asia/Shanghai',
      syncNow: true,
      dryRun: true,
      commandExistsFn: async (bin) => bin === 'chronyc',
      runner,
    });
    expect(dryCombined.summary).toContain('Asia/Shanghai');
    expect(dryCombined.data).toMatchObject({
      setTimezone: 'Asia/Shanghai',
      timezoneResult: { timezone: 'Asia/Shanghai', status: 'planned' },
      executedCommands: ['timedatectl set-timezone Asia/Shanghai', 'chronyc makestep'],
    });

    // 2. offline-needed after timezone applied
    const offlineCombined = await runSysTime({
      setTimezone: 'Asia/Shanghai',
      syncNow: true,
      yes: true,
      commandExistsFn: async () => false,
      platform: { ...samplePlatform, pkgManager: 'none' },
      runner,
    });
    expect(offlineCombined.summary).toContain('已设置时区为 Asia/Shanghai');
    expect(offlineCombined.data).toMatchObject({
      setTimezone: 'Asia/Shanghai',
      timezoneResult: { timezone: 'Asia/Shanghai', status: 'applied' },
    });
    expect(offlineCombined.findings.some((f) => f.severity === 'ok' && f.title.includes('时区切换成功'))).toBe(true);
    expect(offlineCombined.findings.some((f) => f.severity === 'warn')).toBe(true);

    // 3. declined ensureCommand install after timezone applied (first confirm for tz=true, second for chrony=false)
    let confirmStep = 0;
    const declinedEnsureCombined = await runSysTime({
      setTimezone: 'Asia/Shanghai',
      syncNow: true,
      commandExistsFn: async () => false,
      platform: samplePlatform,
      confirm: async () => {
        confirmStep++;
        return confirmStep === 1;
      },
      runner: async (bin, args) => {
        if (bin === 'timedatectl') return makeExecResult({ command: `${bin} ${args.join(' ')}` });
        if (bin === 'apt-get' && args.includes('update')) return makeExecResult({ code: 0 });
        return makeExecResult({ code: 1 });
      },
    });
    expect(declinedEnsureCombined.summary).toContain('已设置时区为 Asia/Shanghai');
    expect(declinedEnsureCombined.data).toMatchObject({
      timezoneResult: { timezone: 'Asia/Shanghai', status: 'applied' },
    });

    // 4. declined sync consent after timezone applied
    let syncConfirmStep = 0;
    const declinedSyncCombined = await runSysTime({
      setTimezone: 'UTC',
      syncNow: true,
      commandExistsFn: async (bin) => bin === 'chronyc',
      confirm: async () => {
        syncConfirmStep++;
        return syncConfirmStep === 1;
      },
      runner,
    });
    expect(declinedSyncCombined.summary).toContain('已设置时区为 UTC');
    expect(declinedSyncCombined.data).toMatchObject({
      cancelled: true,
      timezoneResult: { timezone: 'UTC', status: 'applied' },
    });

    // 5. sync execution failure after timezone applied
    const failSyncCombined = await runSysTime({
      setTimezone: 'Asia/Shanghai',
      syncNow: true,
      yes: true,
      commandExistsFn: async (bin) => bin === 'chronyc',
      runner,
    });
    expect(failSyncCombined.summary).toContain('已设置时区为 Asia/Shanghai');
    expect(failSyncCombined.data).toMatchObject({
      timezoneResult: { timezone: 'Asia/Shanghai', status: 'applied' },
    });
    expect(failSyncCombined.findings.some((f) => f.severity === 'ok' && f.title.includes('时区切换成功'))).toBe(true);
    expect(failSyncCombined.findings.some((f) => f.severity === 'warn' && f.title.includes('时间同步失败'))).toBe(true);
  });
});

