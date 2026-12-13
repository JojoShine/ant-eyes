import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { buildPortRuleCommands, runSecFw } from '../../../src/modules/sec/firewall.js';
import { buildRichRule, buildRichCommands, runSecRich } from '../../../src/modules/sec/rich.js';
import {
  detectCurrentSshPort,
  planWhitelistChange,
  runSecWhitelist,
} from '../../../src/modules/sec/whitelist.js';
import {
  parseGetfacl,
  buildSetfaclArgs,
  runSecAcl,
} from '../../../src/modules/sec/acl.js';
import { parseCertNotAfter, runSecCert } from '../../../src/modules/sec/cert.js';
import type { PlatformInfo } from '../../../src/core/platform.js';
import type { CommandRunner, ExecResult } from '../../../src/core/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ant-eyes-sec-test-'));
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

function makeOkExec(bin: string, args: string[], stdout = ''): ExecResult {
  return {
    code: 0,
    stdout,
    stderr: '',
    command: [bin, ...args].join(' '),
    dryRun: false,
  };
}

const RHEL_FIREWALLD_PLATFORM: PlatformInfo = {
  osId: 'rocky',
  osName: 'Rocky Linux',
  versionId: '8.9',
  distroFamily: 'rhel',
  pkgManager: 'dnf',
  firewall: 'firewalld',
  authLogPath: '/var/log/secure',
  isRoot: true,
};

const DEBIAN_UFW_PLATFORM: PlatformInfo = {
  osId: 'ubuntu',
  osName: 'Ubuntu',
  versionId: '22.04',
  distroFamily: 'debian',
  pkgManager: 'apt',
  firewall: 'ufw',
  authLogPath: '/var/log/auth.log',
  isRoot: true,
};

const IPTABLES_ONLY_PLATFORM: PlatformInfo = {
  osId: 'centos',
  osName: 'CentOS Linux',
  versionId: '7',
  distroFamily: 'rhel',
  pkgManager: 'yum',
  firewall: 'iptables',
  authLogPath: '/var/log/secure',
  isRoot: true,
};

describe('sec/firewall: buildPortRuleCommands and runSecFw', () => {
  it('builds firewalld permanent + reload and temporary runtime-only commands, and ufw colon ranges', () => {
    const fwdPerm = buildPortRuleCommands('firewalld', 'open', '8000-8010', 'tcp', true);
    expect(fwdPerm).toEqual([
      { bin: 'firewall-cmd', args: ['--permanent', '--add-port=8000-8010/tcp'] },
      { bin: 'firewall-cmd', args: ['--reload'] },
    ]);

    const fwdTemp = buildPortRuleCommands('firewalld', 'close', '8080', 'udp', false);
    expect(fwdTemp).toEqual([
      { bin: 'firewall-cmd', args: ['--remove-port=8080/udp'] },
    ]);

    const ufwOpen = buildPortRuleCommands('ufw', 'open', '8000-8010', 'tcp', true);
    expect(ufwOpen).toEqual([
      { bin: 'ufw', args: ['allow', '8000:8010/tcp'] },
    ]);

    const ufwClose = buildPortRuleCommands('ufw', 'close', '80', 'tcp', true);
    expect(ufwClose).toEqual([
      { bin: 'ufw', args: ['delete', 'allow', '80/tcp'] },
    ]);

    expect(() => buildPortRuleCommands('firewalld', 'open', '0', 'tcp', true)).toThrow();
    expect(() => buildPortRuleCommands('firewalld', 'open', '8010-8000', 'tcp', true)).toThrow();
    expect(() => buildPortRuleCommands('ufw', 'open', '80;id', 'tcp', true)).toThrow();
  });

  it('inspects firewalld status and enforces SSH anti-lockout & confirmation on port close', async () => {
    const calls: { bin: string; args: string[]; dryRun?: boolean }[] = [];
    const runner: CommandRunner = async (bin, args, opts) => {
      calls.push({ bin, args, dryRun: opts?.dryRun });
      if (bin === 'firewall-cmd' && args.includes('--list-all')) {
        return makeOkExec(
          bin,
          args,
          [
            'public (active)',
            '  target: default',
            '  services: ssh dhcpv6-client',
            '  ports: 80/tcp 443/tcp',
            '  rich rules:',
            '        rule family="ipv4" source address="1.2.3.4" reject',
          ].join('\n'),
        );
      }
      if (bin === 'getenforce') {
        return makeOkExec(bin, args, 'Enforcing\n');
      }
      return makeOkExec(bin, args, 'running\n');
    };

    const statusRes = await runSecFw({
      platform: RHEL_FIREWALLD_PLATFORM,
      runner,
      commandExistsFn: async (b) => b === 'firewall-cmd' || b === 'getenforce',
    });
    expect(statusRes.data).toMatchObject({
      engine: 'firewalld',
      active: true,
      zone: 'public',
      ports: ['80/tcp', '443/tcp'],
      services: ['ssh', 'dhcpv6-client'],
      richRuleCount: 1,
      selinux: 'Enforcing',
    });

    // Closing active SSH port MUST throw even with yes: true
    await expect(
      runSecFw({
        platform: RHEL_FIREWALLD_PLATFORM,
        action: 'close',
        port: '22',
        proto: 'tcp',
        yes: true,
        sshPort: 22,
        sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 22',
        runner,
      }),
    ).rejects.toThrow(/SSH/);

    // Without consent and without --yes/--dry-run, write is cancelled cleanly
    const prevCount = calls.length;
    const cancelled = await runSecFw({
      platform: RHEL_FIREWALLD_PLATFORM,
      action: 'open',
      port: '8080',
      proto: 'tcp',
      runner,
      confirm: async () => false,
    });
    expect(cancelled.data).toMatchObject({ cancelled: true });
    expect(calls.length).toBe(prevCount);

    // Read-only iptables fallback refuses port modification
    const iptRunner: CommandRunner = async (bin, args) => {
      if (bin === 'iptables') {
        return makeOkExec(bin, args, '-P INPUT ACCEPT\n-A INPUT -p tcp --dport 22 -j ACCEPT\n');
      }
      return makeOkExec(bin, args, '');
    };
    const iptRead = await runSecFw({
      platform: IPTABLES_ONLY_PLATFORM,
      runner: iptRunner,
      commandExistsFn: async (b) => b === 'iptables',
    });
    expect(iptRead.data).toMatchObject({ engine: 'iptables' });

    const iptWrite = await runSecFw({
      platform: IPTABLES_ONLY_PLATFORM,
      action: 'open',
      port: '8080',
      yes: true,
      runner: iptRunner,
    });
    expect(iptWrite.findings.some((f) => f.severity === 'warn' || f.severity === 'crit')).toBe(true);

    // UFW status parsing + dryRun open preview
    const ufwRunner: CommandRunner = async (bin, args) => {
      if (bin === 'ufw' && args[0] === 'status') {
        return makeOkExec(
          bin,
          args,
          [
            'Status: active',
            'Default: deny (incoming), allow (outgoing), disabled (routed)',
            'To                         Action      From',
            '--                         ------      ----',
            '22/tcp                     ALLOW IN    Anywhere',
            '8000:8010/tcp              ALLOW IN    Anywhere',
          ].join('\n'),
        );
      }
      return makeOkExec(bin, args, '');
    };
    const ufwStatus = await runSecFw({
      platform: DEBIAN_UFW_PLATFORM,
      runner: ufwRunner,
      commandExistsFn: async (b) => b === 'ufw',
    });
    expect(ufwStatus.data).toMatchObject({
      engine: 'ufw',
      active: true,
      ports: ['22/tcp', '8000:8010/tcp'],
    });
    const ufwDryOpen = await runSecFw({
      platform: DEBIAN_UFW_PLATFORM,
      action: 'open',
      port: '8000-8010',
      proto: 'tcp',
      temporary: true,
      dryRun: true,
      runner: ufwRunner,
    });
    expect(ufwDryOpen.findings.some((f) => f.detail.includes('ufw allow 8000:8010/tcp'))).toBe(true);
    expect(ufwDryOpen.findings.some((f) => f.severity === 'warn' && f.detail.includes('temporary'))).toBe(true);
  });

  it('allows closing SSH port 22 only when an active rich-rule or UFW allow-from whitelist covers SSH_CONNECTION IP', async () => {
    // (a) Closing port 22 STILL blocks when rich rules do not cover client IP (e.g. different CIDR, reject, or other port)
    const nonMatchingFwdRunner: CommandRunner = async (bin, args) => {
      if (bin === 'firewall-cmd' && args.includes('--list-rich-rules')) {
        return makeOkExec(
          bin,
          args,
          [
            'rule family="ipv4" source address="10.88.1.0/24" port port="80" protocol="tcp" accept',
            'rule family="ipv4" source address="192.168.50.0/24" port port="22" protocol="tcp" accept',
            'rule family="ipv4" source address="10.88.1.9" port port="22" protocol="tcp" reject',
          ].join('\n'),
        );
      }
      return makeOkExec(bin, args, '');
    };
    await expect(
      runSecFw({
        platform: RHEL_FIREWALLD_PLATFORM,
        action: 'close',
        port: '22',
        proto: 'tcp',
        yes: true,
        sshPort: 22,
        sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 22',
        runner: nonMatchingFwdRunner,
      }),
    ).rejects.toThrow(/SSH/);

    // (b1) Closing port 22 SUCCEEDS when active firewalld rich-rule whitelist covers normalized client IP
    const fwdExecuted: string[] = [];
    const matchingFwdRunner: CommandRunner = async (bin, args) => {
      fwdExecuted.push(`${bin} ${args.join(' ')}`);
      if (bin === 'firewall-cmd' && args.includes('--list-rich-rules')) {
        return makeOkExec(
          bin,
          args,
          'rule family="ipv4" source address="10.88.1.0/24" port port="22" protocol="tcp" accept\n',
        );
      }
      return makeOkExec(bin, args, '');
    };
    const fwdCloseOk = await runSecFw({
      platform: RHEL_FIREWALLD_PLATFORM,
      action: 'close',
      port: '22',
      proto: 'tcp',
      yes: true,
      sshPort: 22,
      sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 22',
      runner: matchingFwdRunner,
    });
    expect(fwdCloseOk.findings.some((f) => f.severity === 'ok')).toBe(true);
    expect(fwdExecuted).toContain('firewall-cmd --permanent --remove-port=22/tcp');

    // (b2) UFW: Anywhere does NOT satisfy whitelist, but explicit allow-from CIDR covering client IP DOES
    const ufwOnlyAnywhereRunner: CommandRunner = async (bin, args) => {
      if (bin === 'ufw' && args[0] === 'status') {
        return makeOkExec(
          bin,
          args,
          [
            'Status: active',
            'To                         Action      From',
            '--                         ------      ----',
            '22/tcp                     ALLOW IN    Anywhere',
          ].join('\n'),
        );
      }
      return makeOkExec(bin, args, '');
    };
    await expect(
      runSecFw({
        platform: DEBIAN_UFW_PLATFORM,
        action: 'close',
        port: '22',
        proto: 'tcp',
        yes: true,
        sshPort: 22,
        sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 22',
        runner: ufwOnlyAnywhereRunner,
      }),
    ).rejects.toThrow(/SSH/);

    const ufwAllowedRunner: CommandRunner = async (bin, args) => {
      if (bin === 'ufw' && args[0] === 'status') {
        return makeOkExec(
          bin,
          args,
          [
            'Status: active',
            'To                         Action      From',
            '--                         ------      ----',
            '22/tcp                     ALLOW IN    10.88.1.0/24',
            '22/tcp                     ALLOW IN    Anywhere',
          ].join('\n'),
        );
      }
      return makeOkExec(bin, args, '');
    };
    const ufwCloseOk = await runSecFw({
      platform: DEBIAN_UFW_PLATFORM,
      action: 'close',
      port: '22',
      proto: 'tcp',
      yes: true,
      sshPort: 22,
      sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 22',
      runner: ufwAllowedRunner,
    });
    expect(ufwCloseOk.findings.some((f) => f.severity === 'ok')).toBe(true);
    expect(ufwCloseOk.data).toMatchObject({
      executedCommands: ['ufw delete allow 22/tcp'],
    });
  });
});

describe('sec/rich: buildRichRule, buildRichCommands, and runSecRich', () => {
  it('maps rich rules cleanly for firewalld and emits explicit warning for ufw port-forward', () => {
    const fw = buildRichCommands('firewalld', {
      kind: 'allow-src',
      cidr: '10.0.0.0/24',
      port: '5432',
      proto: 'tcp',
    });
    expect(fw.commands[0].bin).toBe('firewall-cmd');
    expect(fw.commands[0].args).toContain('--permanent');
    expect(fw.commands[0].args.some((a) => a.includes('source address="10.0.0.0/24"') && a.includes('port="5432"'))).toBe(true);
    expect(fw.commands[1]).toEqual({ bin: 'firewall-cmd', args: ['--reload'] });

    const ufwFwd = buildRichCommands('ufw', {
      kind: 'forward-port',
      port: '8080',
      toPort: '80',
      proto: 'tcp',
    });
    expect(ufwFwd.warning).toBeTruthy();
    expect(ufwFwd.commands).toEqual([]);
  });

  it('builds all 4 rich rule kinds + custom, maps ufw allow/deny/limit, and rejects injection', () => {
    expect(
      buildRichRule({ kind: 'deny-src', cidr: '2001:db8::/32', port: '22', proto: 'tcp' }),
    ).toContain('family="ipv6"');
    expect(
      buildRichRule({ kind: 'forward-port', port: '8080', toPort: '80', toAddr: '10.0.0.5', proto: 'tcp' }),
    ).toContain('to-addr="10.0.0.5"');
    expect(
      buildRichRule({ kind: 'rate-limit', port: '22', proto: 'tcp', limit: '10/m' }),
    ).toContain('limit value="10/m"');
    expect(
      buildRichRule({ kind: 'custom', rule: 'rule family="ipv4" service name="https" accept' }),
    ).toBe('rule family="ipv4" service name="https" accept');

    const ufwAllow = buildRichCommands('ufw', {
      kind: 'allow-src',
      cidr: '10.0.0.0/24',
      port: '8000-8010',
      proto: 'tcp',
    });
    expect(ufwAllow.commands).toEqual([
      { bin: 'ufw', args: ['allow', 'from', '10.0.0.0/24', 'to', 'any', 'port', '8000:8010', 'proto', 'tcp'] },
    ]);

    const ufwLimit = buildRichCommands('ufw', {
      kind: 'rate-limit',
      port: '22',
      proto: 'tcp',
      limit: '10/m',
    });
    expect(ufwLimit.commands).toEqual([{ bin: 'ufw', args: ['limit', '22/tcp'] }]);

    const ufwCustom = buildRichCommands('ufw', {
      kind: 'custom',
      rule: 'rule family="ipv4" service name="http" accept',
    });
    expect(ufwCustom.warning).toBeTruthy();
    expect(ufwCustom.commands).toEqual([]);

    // Injection & validation rejections
    expect(() =>
      buildRichRule({ kind: 'custom', rule: 'rule family="ipv4" accept; rm -rf /' }),
    ).toThrow();
    expect(() =>
      buildRichRule({ kind: 'custom', rule: 'rule $(whoami) accept' }),
    ).toThrow();
    expect(() =>
      buildRichRule({ kind: 'custom', rule: 'rule family="ipv4"\naccept' }),
    ).toThrow();
    expect(() =>
      buildRichRule({ kind: 'rate-limit', port: '22', proto: 'tcp', limit: '10/w' }),
    ).toThrow();
    expect(() =>
      buildRichRule({ kind: 'allow-src', cidr: 'not-an-ip', port: '22', proto: 'tcp' }),
    ).toThrow();
  });

  it('lists and deletes rich rules by index with consent and dryRun', async () => {
    const executed: string[] = [];
    const runner: CommandRunner = async (bin, args, opts) => {
      executed.push(`${opts?.dryRun ? '[dry]' : ''}${bin} ${args.join(' ')}`);
      if (bin === 'firewall-cmd' && args.includes('--list-rich-rules')) {
        return makeOkExec(
          bin,
          args,
          [
            'rule family="ipv4" source address="10.0.0.0/24" port port="5432" protocol="tcp" accept',
            'rule family="ipv4" source address="9.9.9.9" reject',
          ].join('\n'),
        );
      }
      return makeOkExec(bin, args, '');
    };

    const listed = await runSecRich({
      platform: RHEL_FIREWALLD_PLATFORM,
      action: 'list',
      runner,
    });
    expect((listed.data as { rules: unknown[] }).rules).toHaveLength(2);

    const delDry = await runSecRich({
      platform: RHEL_FIREWALLD_PLATFORM,
      action: 'delete',
      index: 2,
      dryRun: true,
      runner,
    });
    expect(delDry.summary).toContain('DRY-RUN');
    expect(executed.some((c) => c.includes('[dry]firewall-cmd --permanent --remove-rich-rule='))).toBe(true);
  });

  it('blocks deny-src rich rules matching active SSH_CONNECTION IP unconditionally (even with --yes)', async () => {
    const runner = vi.fn(async (bin: string, args: string[]) => makeOkExec(bin, args, ''));

    // No --port (blocks all ports) matching mapped IPv4-in-IPv6 SSH client
    await expect(
      runSecRich({
        platform: RHEL_FIREWALLD_PLATFORM,
        action: 'add',
        kind: 'deny-src',
        cidr: '10.88.1.0/24',
        yes: true,
        sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 22',
        runner,
      }),
    ).rejects.toThrow(/SSH/);

    // Port range covering SSH port (20-25 covers 22)
    await expect(
      runSecRich({
        platform: DEBIAN_UFW_PLATFORM,
        action: 'add',
        kind: 'deny-src',
        cidr: '::ffff:10.88.1.9',
        port: '20-25',
        proto: 'tcp',
        yes: true,
        sshConnEnv: '10.88.1.9 50000 10.88.1.1 22',
        runner,
      }),
    ).rejects.toThrow(/SSH/);

    // Live SSH_CONNECTION port 2222 overrides differing sshd_config Port 22
    await expect(
      runSecRich({
        platform: RHEL_FIREWALLD_PLATFORM,
        action: 'add',
        kind: 'deny-src',
        cidr: '10.88.1.9',
        port: '2222',
        proto: 'tcp',
        yes: true,
        sshdConfigRaw: 'Port 22\n',
        sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 2222',
        runner,
      }),
    ).rejects.toThrow(/SSH/);
    expect(runner).not.toHaveBeenCalled();

    // Non-SSH port (e.g. 80) is allowed
    const allowOtherPort = await runSecRich({
      platform: RHEL_FIREWALLD_PLATFORM,
      action: 'add',
      kind: 'deny-src',
      cidr: '10.88.1.9',
      port: '80',
      proto: 'tcp',
      dryRun: true,
      sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 22',
      runner,
    });
    expect(allowOtherPort.summary).toContain('DRY-RUN');
  });
});

describe('sec/whitelist: SSH anti-lockout (Review Focus #2) & ban/unban', () => {
  it('blocks SSH port whitelist that omits current SSH_CONNECTION IP even with --yes', () => {
    expect(() =>
      planWhitelistChange({
        engine: 'firewalld',
        port: 22,
        proto: 'tcp',
        cidrs: ['192.168.10.0/24'],
        sshPort: 22,
        sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 22',
      }),
    ).toThrow(/SSH/);
  });

  it('enforces SSH anti-lockout in runSecWhitelist even when yes: true (both whitelist and ban)', async () => {
    const runner = vi.fn(async (bin: string, args: string[]) => makeOkExec(bin, args, ''));

    // Port whitelist with --yes omitting mapped SSH IP
    await expect(
      runSecWhitelist({
        platform: RHEL_FIREWALLD_PLATFORM,
        port: 2222,
        proto: 'tcp',
        cidrs: ['192.168.10.0/24'],
        yes: true,
        sshdConfigRaw: 'Port 2222\nPermitRootLogin no\n',
        sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 2222',
        runner,
      }),
    ).rejects.toThrow(/SSH/);
    expect(runner).not.toHaveBeenCalled();

    // Ban with --yes targeting active SSH client IP (or enclosing CIDR)
    await expect(
      runSecWhitelist({
        platform: DEBIAN_UFW_PLATFORM,
        action: 'ban',
        ip: '10.88.1.0/24',
        yes: true,
        sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 22',
        runner,
      }),
    ).rejects.toThrow(/SSH/);

    await expect(
      runSecWhitelist({
        platform: RHEL_FIREWALLD_PLATFORM,
        action: 'ban',
        ip: '::ffff:10.88.1.9',
        yes: true,
        sshConnEnv: '10.88.1.9 50000 10.88.1.1 22',
        runner,
      }),
    ).rejects.toThrow(/SSH/);
    expect(runner).not.toHaveBeenCalled();
  });

  it('detects SSH port from sshd_config / SSH_CONNECTION, plans safe whitelist, and handles ban/unban', async () => {
    expect(detectCurrentSshPort('# Port 22\nPort 2222\n', '')).toBe(2222);
    expect(detectCurrentSshPort('', '10.0.0.5 40000 10.0.0.1 2200')).toBe(2200);
    expect(detectCurrentSshPort('Port 22\n', '::ffff:10.88.1.9 50000 10.88.1.1 2222')).toBe(2222);
    expect(detectCurrentSshPort('', '')).toBe(22);

    const cmds = planWhitelistChange({
      engine: 'ufw',
      port: 22,
      proto: 'tcp',
      cidrs: ['10.88.1.0/24'],
      sshPort: 22,
      sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 22',
    });
    expect(cmds).toEqual([
      { bin: 'ufw', args: ['allow', 'from', '10.88.1.0/24', 'to', 'any', 'port', '22', 'proto', 'tcp'] },
    ]);

    const executed: { bin: string; args: string[] }[] = [];
    const runner: CommandRunner = async (bin, args) => {
      executed.push({ bin, args });
      if (bin === 'firewall-cmd' && args.includes('--list-ports')) {
        return makeOkExec(bin, args, '22/tcp 80/tcp\n');
      }
      return makeOkExec(bin, args, '');
    };

    const wlRes = await runSecWhitelist({
      platform: RHEL_FIREWALLD_PLATFORM,
      port: 22,
      proto: 'tcp',
      cidrs: ['10.88.1.0/24'],
      yes: true,
      sshdConfigRaw: 'Port 22\n',
      sshConnEnv: '::ffff:10.88.1.9 50000 10.88.1.1 22',
      runner,
    });
    expect(wlRes.findings.some((f) => f.nextCommand?.includes('sec fw') || f.detail.includes('移除'))).toBe(true);

    executed.length = 0;
    await runSecWhitelist({
      platform: DEBIAN_UFW_PLATFORM,
      action: 'ban',
      ip: '9.9.9.9',
      yes: true,
      sshConnEnv: '10.88.1.9 50000 10.88.1.1 22',
      runner,
    });
    expect(executed[0]).toEqual({ bin: 'ufw', args: ['insert', '1', 'deny', 'from', '9.9.9.9'] });

    executed.length = 0;
    await runSecWhitelist({
      platform: RHEL_FIREWALLD_PLATFORM,
      action: 'unban',
      ip: '9.9.9.9',
      yes: true,
      runner,
    });
    expect(
      executed.some(
        (c) =>
          c.bin === 'firewall-cmd' &&
          c.args.some((a) => a.includes('--remove-rich-rule=') && a.includes('9.9.9.9')),
      ),
    ).toBe(true);
  });
});

describe('sec/acl: POSIX ACL, ipset, and TCP Wrappers', () => {
  it('parses getfacl output including default entries and effective masks', () => {
    const basic = parseGetfacl('# file: /var/log/nginx\nuser:app:r-x\ngroup::r-x');
    expect(basic.entries[0]).toMatchObject({ type: 'user', name: 'app', perms: 'r-x' });

    const detailed = parseGetfacl([
      '# file: /srv/data',
      '# owner: root',
      '# group: ops',
      'user::rwx',
      'user:deploy:rwx\t\t#effective:r-x',
      'group:ops:rw-',
      'mask::r-x',
      'other::---',
      'default:user:deploy:r-x',
    ].join('\n'));
    expect(detailed.file).toBe('/srv/data');
    expect(detailed.owner).toBe('root');
    expect(detailed.group).toBe('ops');
    expect(detailed.entries[1]).toMatchObject({ type: 'user', name: 'deploy', perms: 'rwx' });
    expect(detailed.entries[5]).toMatchObject({
      type: 'user',
      name: 'deploy',
      perms: 'r-x',
      isDefault: true,
    });
  });

  it('builds safe setfacl args and rejects path traversal or injected ACL entries', () => {
    expect(buildSetfaclArgs('/var/log/nginx', 'u:app:r-x', 'grant', false)).toEqual([
      '-m',
      'u:app:r-x',
      '/var/log/nginx',
    ]);
    expect(buildSetfaclArgs('/var/log/nginx', 'g:ops:rw-', 'grant', true)).toEqual([
      '-R',
      '-m',
      'g:ops:rw-',
      '/var/log/nginx',
    ]);
    expect(buildSetfaclArgs('/var/log/nginx', 'u:app:r-x', 'revoke', false)).toEqual([
      '-x',
      'u:app',
      '/var/log/nginx',
    ]);
    expect(() => buildSetfaclArgs('/etc/../passwd', 'u:app:r-x', 'grant')).toThrow();
    expect(() => buildSetfaclArgs('/var/log/nginx', 'u:app:r-x;id', 'grant')).toThrow();
  });

  it('calls ensureCommand for missing getfacl and backs up hosts.allow before writing', async () => {
    const dir = await makeTempDir();
    const hostsAllow = path.join(dir, 'hosts.allow');
    const hostsDeny = path.join(dir, 'hosts.deny');
    await fs.writeFile(hostsAllow, 'sshd : 10.0.0.0/24\n', 'utf8');
    await fs.writeFile(hostsDeny, 'ALL : ALL\n', 'utf8');

    // Missing getfacl triggers offline/declined guidance cleanly without crashing
    const missingRes = await runSecAcl({
      kind: 'posix',
      action: 'list',
      targetPath: '/var/log/nginx',
      platform: { ...DEBIAN_UFW_PLATFORM, pkgManager: 'none' },
      commandExistsFn: async () => false,
      runner: async (bin, args) => makeOkExec(bin, args, ''),
    });
    expect(missingRes.findings.some((f) => f.detail.includes('acl') || f.detail.includes('离线'))).toBe(true);

    // TCP Wrappers dryRun does NOT write files
    const dryRes = await runSecAcl({
      kind: 'hosts',
      action: 'add',
      wrapper: 'allow',
      service: 'sshd',
      hosts: '192.168.10.0/24',
      hostsAllowPath: hostsAllow,
      hostsDenyPath: hostsDeny,
      dryRun: true,
    });
    expect(dryRes.summary).toContain('DRY-RUN');
    expect(await fs.readFile(hostsAllow, 'utf8')).toBe('sshd : 10.0.0.0/24\n');

    // TCP Wrappers real write creates .ant-eyes.bak.* backup before modifying
    await runSecAcl({
      kind: 'hosts',
      action: 'add',
      wrapper: 'allow',
      service: 'sshd',
      hosts: '192.168.10.0/24',
      hostsAllowPath: hostsAllow,
      hostsDenyPath: hostsDeny,
      yes: true,
    });
    const dirFiles = await fs.readdir(dir);
    expect(dirFiles.some((f) => f.startsWith('hosts.allow.ant-eyes.bak.'))).toBe(true);
    const updated = await fs.readFile(hostsAllow, 'utf8');
    expect(updated).toContain('sshd : 192.168.10.0/24');

    // Reject newline/injection in hosts.allow entry
    await expect(
      runSecAcl({
        kind: 'hosts',
        action: 'add',
        wrapper: 'allow',
        service: 'sshd',
        hosts: '10.0.0.1\nALL : ALL',
        hostsAllowPath: hostsAllow,
        hostsDenyPath: hostsDeny,
        yes: true,
      }),
    ).rejects.toThrow();

    // Recursive setfacl confirm prompt explicitly warns about -R
    let seenPrompt = '';
    const cancelledRecursive = await runSecAcl({
      kind: 'posix',
      action: 'grant',
      targetPath: '/var/log/nginx',
      entry: 'u:app:r-x',
      recursive: true,
      commandExistsFn: async () => true,
      confirm: async (msg) => {
        seenPrompt = msg;
        return false;
      },
      runner: async (bin, args) => makeOkExec(bin, args, ''),
    });
    expect(seenPrompt).toContain('-R');
    expect(cancelledRecursive.data).toMatchObject({ cancelled: true });

    // firewalld ipset create / add / bind dry-run & list
    const ipsetRunner: CommandRunner = async (bin, args) => {
      if (bin === 'firewall-cmd' && args.includes('--get-ipsets')) {
        return makeOkExec(bin, args, 'trusted-ops\n');
      }
      if (bin === 'firewall-cmd' && args.includes('--info-ipset=trusted-ops')) {
        return makeOkExec(bin, args, 'trusted-ops\n  type: hash:net\n  entries:\n    10.0.0.0/24\n');
      }
      return makeOkExec(bin, args, '');
    };
    const ipsetList = await runSecAcl({
      kind: 'ipset',
      action: 'list',
      platform: RHEL_FIREWALLD_PLATFORM,
      runner: ipsetRunner,
    });
    expect((ipsetList.data as { ipsets: { name: string; entries: string[] }[] }).ipsets[0]).toMatchObject({
      name: 'trusted-ops',
      entries: ['10.0.0.0/24'],
    });

    const ipsetBind = await runSecAcl({
      kind: 'ipset',
      action: 'bind',
      name: 'trusted-ops',
      policy: 'accept',
      platform: RHEL_FIREWALLD_PLATFORM,
      dryRun: true,
      runner: ipsetRunner,
    });
    expect(ipsetBind.data).toMatchObject({
      plannedCommands: [
        'firewall-cmd --permanent --add-rich-rule=rule family="ipv4" source ipset="trusted-ops" accept',
        'firewall-cmd --reload',
      ],
    });
  });

  it('supports ipset hash:mac validation/bind, IPv6 ipset bind family, and skips ensureCommand on POSIX ACL --dry-run', async () => {
    const macRunner: CommandRunner = async (bin, args) => {
      if (bin === 'firewall-cmd' && args.includes('--info-ipset=mac-allow')) {
        return makeOkExec(bin, args, 'mac-allow\n  type: hash:mac\n  entries:\n    aa:bb:cc:dd:ee:ff\n');
      }
      if (bin === 'firewall-cmd' && args.includes('--info-ipset=trusted-v6')) {
        return makeOkExec(
          bin,
          args,
          'trusted-v6\n  type: hash:net\n  options: family=inet6\n  entries:\n    2001:db8::/32\n',
        );
      }
      return makeOkExec(bin, args, '');
    };

    // hash:mac accepts valid MACs via explicit --type or --info-ipset inference and rejects invalid inputs
    const macAdd = await runSecAcl({
      kind: 'ipset',
      action: 'add',
      name: 'mac-allow',
      ipsetType: 'hash:mac',
      entry: 'AA:BB:CC:DD:EE:FF',
      platform: RHEL_FIREWALLD_PLATFORM,
      dryRun: true,
      runner: macRunner,
    });
    expect(macAdd.data).toMatchObject({
      plannedCommands: [
        'firewall-cmd --permanent --ipset=mac-allow --add-entry=AA:BB:CC:DD:EE:FF',
        'firewall-cmd --reload',
      ],
    });

    const macRemoveInferred = await runSecAcl({
      kind: 'ipset',
      action: 'remove',
      name: 'mac-allow',
      entry: 'aa:bb:cc:dd:ee:ff',
      platform: RHEL_FIREWALLD_PLATFORM,
      dryRun: true,
      runner: macRunner,
    });
    expect(macRemoveInferred.data).toMatchObject({
      plannedCommands: [
        'firewall-cmd --permanent --ipset=mac-allow --remove-entry=aa:bb:cc:dd:ee:ff',
        'firewall-cmd --reload',
      ],
    });

    await expect(
      runSecAcl({
        kind: 'ipset',
        action: 'add',
        name: 'mac-allow',
        ipsetType: 'hash:mac',
        entry: 'not-a-mac',
        platform: RHEL_FIREWALLD_PLATFORM,
        dryRun: true,
        runner: macRunner,
      }),
    ).rejects.toThrow(/MAC/);

    await expect(
      runSecAcl({
        kind: 'ipset',
        action: 'add',
        name: 'mac-allow',
        ipsetType: 'hash:mac',
        entry: '10.0.0.1',
        platform: RHEL_FIREWALLD_PLATFORM,
        dryRun: true,
        runner: macRunner,
      }),
    ).rejects.toThrow(/MAC/);

    // hash:mac bind omits family="..." so rule applies across IPv4/IPv6
    const macBind = await runSecAcl({
      kind: 'ipset',
      action: 'bind',
      name: 'mac-allow',
      policy: 'accept',
      platform: RHEL_FIREWALLD_PLATFORM,
      dryRun: true,
      runner: macRunner,
    });
    expect(macBind.data).toMatchObject({
      plannedCommands: [
        'firewall-cmd --permanent --add-rich-rule=rule source ipset="mac-allow" accept',
        'firewall-cmd --reload',
      ],
    });

    // IPv6 ipset bind emits family="ipv6"
    const v6Bind = await runSecAcl({
      kind: 'ipset',
      action: 'bind',
      name: 'trusted-v6',
      policy: 'drop',
      platform: RHEL_FIREWALLD_PLATFORM,
      dryRun: true,
      runner: macRunner,
    });
    expect(v6Bind.data).toMatchObject({
      plannedCommands: [
        'firewall-cmd --permanent --add-rich-rule=rule family="ipv6" source ipset="trusted-v6" drop',
        'firewall-cmd --reload',
      ],
    });

    // POSIX ACL --dry-run skips ensureCommand repo probing even when getfacl/setfacl are missing
    const dryAclCalls: { bin: string; args: string[]; dryRun?: boolean }[] = [];
    const dryAclRunner: CommandRunner = async (bin, args, opts) => {
      dryAclCalls.push({ bin, args, dryRun: opts?.dryRun });
      return makeOkExec(bin, args, '');
    };
    const posixListDry = await runSecAcl({
      kind: 'posix',
      action: 'list',
      targetPath: '/var/log/nginx',
      platform: DEBIAN_UFW_PLATFORM,
      dryRun: true,
      commandExistsFn: async () => false,
      runner: dryAclRunner,
    });
    expect(posixListDry.summary).toContain('DRY-RUN');
    expect(posixListDry.data).toMatchObject({
      plannedCommands: ['getfacl -p /var/log/nginx'],
      dryRun: true,
    });

    const posixGrantDry = await runSecAcl({
      kind: 'posix',
      action: 'grant',
      targetPath: '/var/log/nginx',
      entry: 'u:app:r-x',
      platform: DEBIAN_UFW_PLATFORM,
      dryRun: true,
      commandExistsFn: async () => false,
      runner: dryAclRunner,
    });
    expect(posixGrantDry.summary).toContain('DRY-RUN');
    expect(posixGrantDry.data).toMatchObject({
      plannedCommands: ['setfacl -m u:app:r-x /var/log/nginx'],
      dryRun: true,
    });
    expect(dryAclCalls.some((c) => c.bin === 'apt-get' || c.bin === 'dnf')).toBe(false);
  });
});

describe('sec/cert: parseCertNotAfter and runSecCert', () => {
  it('flags certs < 30 days WARN, < 7 days CRIT, and >= 30 days OK', () => {
    const now = new Date('2026-12-13T00:00:00Z');
    const crit = parseCertNotAfter('notAfter=Dec 18 00:00:00 2026 GMT', now);
    expect(crit.severity).toBe('crit');
    expect(crit.daysLeft).toBe(5);

    const expired = parseCertNotAfter('notAfter=Dec 10 00:00:00 2026 GMT', now);
    expect(expired.severity).toBe('crit');
    expect(expired.daysLeft).toBe(-3);

    const warn7 = parseCertNotAfter('notAfter=Dec 20 00:00:00 2026 GMT', now);
    expect(warn7.severity).toBe('warn');
    expect(warn7.daysLeft).toBe(7);

    const warn29 = parseCertNotAfter('notAfter=Jan 11 00:00:00 2027 GMT', now);
    expect(warn29.severity).toBe('warn');
    expect(warn29.daysLeft).toBe(29);

    const ok30 = parseCertNotAfter('notAfter=Jan 12 00:00:00 2027 GMT', now);
    expect(ok30.severity).toBe('ok');
    expect(ok30.daysLeft).toBe(30);
  });

  it('scans letsencrypt & Nginx ssl_certificate paths read-only and plans certbot actions', async () => {
    const dir = await makeTempDir();
    const leLive = path.join(dir, 'live', 'example.com');
    const nginxConfDir = path.join(dir, 'nginx');
    await fs.mkdir(leLive, { recursive: true });
    await fs.mkdir(nginxConfDir, { recursive: true });

    const lePem = path.join(leLive, 'fullchain.pem');
    const customPem = path.join(dir, 'api.pem');
    await fs.writeFile(lePem, 'CERT', 'utf8');
    await fs.writeFile(customPem, 'CERT', 'utf8');
    await fs.writeFile(
      path.join(nginxConfDir, 'site.conf'),
      `server {\n  listen 443 ssl;\n  ssl_certificate ${customPem};\n  ssl_certificate_key /etc/ssl/priv.key;\n}\n`,
      'utf8',
    );

    const runner: CommandRunner = async (bin, args) => {
      if (bin === 'openssl' && args.includes('x509')) {
        const file = args[args.indexOf('-in') + 1];
        if (file === lePem) {
          return makeOkExec(
            bin,
            args,
            'subject=CN = example.com\nissuer=C = US, O = Let\'s Encrypt, CN = R3\nnotAfter=Dec 18 00:00:00 2026 GMT\n',
          );
        }
        return makeOkExec(
          bin,
          args,
          'subject=CN = api.example.com\nissuer=O = ZeroSSL\nnotAfter=Jan 25 00:00:00 2027 GMT\n',
        );
      }
      if (bin === 'certbot') {
        return makeOkExec(bin, args, 'Certbot dry run OK');
      }
      return makeOkExec(bin, args, '');
    };

    const scanRes = await runSecCert({
      action: 'scan',
      letsencryptLiveDir: path.join(dir, 'live'),
      nginxConfDirs: [nginxConfDir],
      now: new Date('2026-12-13T00:00:00Z'),
      commandExistsFn: async (b) => b === 'openssl',
      runner,
    });

    const certs = (scanRes.data as { certs: { path: string; severity: string }[] }).certs;
    expect(certs).toHaveLength(2);
    expect(certs.find((c) => c.path === lePem)?.severity).toBe('crit');
    expect(certs.find((c) => c.path === customPem)?.severity).toBe('ok');
    expect(scanRes.nextSteps.some((s) => s.command.includes('ant-eyes sec cert'))).toBe(true);

    // Certbot issue validation & dryRun
    await expect(
      runSecCert({
        action: 'issue',
        domain: 'bad;domain.com',
        email: 'ops@example.com',
        method: 'nginx',
        dryRun: true,
        commandExistsFn: async () => true,
        runner,
      }),
    ).rejects.toThrow();

    const issueDry = await runSecCert({
      action: 'issue',
      domain: 'example.com,www.example.com',
      email: 'ops@example.com',
      method: 'webroot',
      webroot: '/var/www/html',
      dryRun: true,
      commandExistsFn: async () => true,
      runner,
    });
    expect(issueDry.summary).toContain('DRY-RUN');
    expect(issueDry.data).toMatchObject({
      plannedCommands: [expect.stringContaining('certbot certonly --webroot')],
    });

    // Certbot install, renew, check-timer
    const installDry = await runSecCert({
      action: 'install',
      platform: DEBIAN_UFW_PLATFORM,
      dryRun: true,
      commandExistsFn: async (b) => b === 'nginx',
      runner,
    });
    expect(installDry.data).toMatchObject({
      plannedCommands: ['apt-get install -y certbot python3-certbot-nginx'],
    });

    const renewDry = await runSecCert({
      action: 'renew',
      dryRun: true,
      runner,
    });
    expect(renewDry.data).toMatchObject({
      plannedCommands: ['certbot renew --dry-run'],
    });

    const timerOk = await runSecCert({
      action: 'check-timer',
      commandExistsFn: async (b) => b === 'systemctl',
      runner: async (bin, args) => {
        if (bin === 'systemctl') {
          return makeOkExec(bin, args, 'Sun 2026-12-13 03:00:00 UTC certbot.timer certbot.service\n');
        }
        return makeOkExec(bin, args, '');
      },
      readFileFn: async () => '',
    });
    expect(timerOk.data).toMatchObject({ configured: true, systemdTimerActive: true });
  });
});
