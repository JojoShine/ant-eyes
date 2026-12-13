import { describe, it, expect } from 'vitest';
import { parseOsRelease, detectPlatform } from '../../src/core/platform.js';
import type { ExecResult } from '../../src/core/types.js';

describe('parseOsRelease', () => {
  it('identifies CentOS 7, RHEL, Rocky, AlmaLinux, and Oracle Linux as rhel', () => {
    expect(parseOsRelease('ID="centos"\nNAME="CentOS Linux"\nVERSION_ID="7"')).toEqual({
      osId: 'centos',
      osName: 'CentOS Linux',
      versionId: '7',
      distroFamily: 'rhel',
    });
    expect(parseOsRelease('ID=rhel\nNAME="Red Hat Enterprise Linux"\nVERSION_ID="8.9"').distroFamily).toBe('rhel');
    expect(parseOsRelease("ID='rocky'\nVERSION_ID='9.3'").distroFamily).toBe('rhel');
    expect(parseOsRelease('ID="almalinux"\nVERSION_ID="9.4"').distroFamily).toBe('rhel');
    expect(parseOsRelease('ID=ol\nVERSION_ID=8').distroFamily).toBe('rhel');
  });

  it('identifies Ubuntu and Debian as debian and handles comments and unquoted values', () => {
    const content = [
      '# OS Release file',
      '',
      'PRETTY_NAME="Ubuntu 22.04.4 LTS"',
      'NAME="Ubuntu"',
      'ID=ubuntu',
      'VERSION_ID="22.04"',
    ].join('\n');
    expect(parseOsRelease(content)).toEqual({
      osId: 'ubuntu',
      osName: 'Ubuntu',
      versionId: '22.04',
      distroFamily: 'debian',
    });
    expect(parseOsRelease('ID=debian\nNAME="Debian GNU/Linux"\nVERSION_ID="12"').distroFamily).toBe('debian');
  });

  it('identifies Kylin V10 and UOS (uos / uniontech) accurately even when ID_LIKE is rhel or debian', () => {
    expect(
      parseOsRelease('ID="kylin"\nID_LIKE="centos"\nNAME="Kylin Linux Advanced Server"\nVERSION_ID="V10"'),
    ).toEqual({
      osId: 'kylin',
      osName: 'Kylin Linux Advanced Server',
      versionId: 'V10',
      distroFamily: 'kylin',
    });

    expect(parseOsRelease('ID=uos\nID_LIKE=debian\nNAME="UnionTech OS Server 20"\nVERSION_ID="20"')).toEqual({
      osId: 'uos',
      osName: 'UnionTech OS Server 20',
      versionId: '20',
      distroFamily: 'uos',
    });

    expect(parseOsRelease('ID="UnionTech"\nVERSION_ID="20"').distroFamily).toBe('uos');
  });

  it('returns unknown for unrecognized or empty os-release content', () => {
    expect(parseOsRelease('ID="alpine"\nNAME="Alpine Linux"\nVERSION_ID="3.19"')).toEqual({
      osId: 'alpine',
      osName: 'Alpine Linux',
      versionId: '3.19',
      distroFamily: 'unknown',
    });
    expect(parseOsRelease('')).toEqual({
      osId: '',
      osName: '',
      versionId: '',
      distroFamily: 'unknown',
    });
  });
});

describe('detectPlatform', () => {
  const okResult = (stdout = ''): ExecResult => ({
    code: 0,
    stdout,
    stderr: '',
    command: '',
    dryRun: false,
  });
  const failResult = (code = 1): ExecResult => ({
    code,
    stdout: '',
    stderr: 'inactive',
    command: '',
    dryRun: false,
  });

  it('detects RHEL/CentOS 7 with yum, active firewalld, /var/log/secure, and root status', async () => {
    const info = await detectPlatform({
      readFile: async (p) => {
        if (p === '/etc/os-release') {
          return 'ID="centos"\nNAME="CentOS Linux"\nVERSION_ID="7"\n';
        }
        throw new Error('ENOENT');
      },
      fileExists: async (p) => p === '/var/log/secure',
      commandExists: async (bin) => bin === 'yum' || bin === 'firewall-cmd' || bin === 'iptables',
      runner: async (bin) => (bin === 'firewall-cmd' ? okResult('running\n') : failResult()),
      geteuid: () => 0,
    });

    expect(info).toEqual({
      osId: 'centos',
      osName: 'CentOS Linux',
      versionId: '7',
      distroFamily: 'rhel',
      pkgManager: 'yum',
      firewall: 'firewalld',
      authLogPath: '/var/log/secure',
      isRoot: true,
    });
  });

  it('prioritizes dnf over yum and apt-get, and detects ufw active and /var/log/auth.log on Ubuntu', async () => {
    const ubuntuInfo = await detectPlatform({
      readFile: async () => 'ID=ubuntu\nNAME="Ubuntu"\nVERSION_ID="22.04"\n',
      fileExists: async (p) => p === '/var/log/auth.log',
      commandExists: async (bin) => bin === 'apt-get' || bin === 'ufw' || bin === 'iptables',
      runner: async (bin) => (bin === 'ufw' ? okResult('Status: active\n') : failResult()),
      geteuid: () => 1000,
    });

    expect(ubuntuInfo).toEqual({
      osId: 'ubuntu',
      osName: 'Ubuntu',
      versionId: '22.04',
      distroFamily: 'debian',
      pkgManager: 'apt',
      firewall: 'ufw',
      authLogPath: '/var/log/auth.log',
      isRoot: false,
    });

    const dnfInfo = await detectPlatform({
      readFile: async () => 'ID="kylin"\nNAME="Kylin"\nVERSION_ID="V10"\n',
      fileExists: async () => false,
      commandExists: async (bin) => bin === 'dnf' || bin === 'yum' || bin === 'nft',
      runner: async () => failResult(),
      geteuid: () => 0,
    });

    expect(dnfInfo.pkgManager).toBe('dnf');
    expect(dnfInfo.firewall).toBe('iptables');
    expect(dnfInfo.authLogPath).toBeNull();
  });

  it('falls back to iptables when firewalld/ufw are inactive, and returns none on minimal/missing os-release', async () => {
    const info = await detectPlatform({
      readFile: async () => {
        throw new Error('ENOENT');
      },
      fileExists: async () => false,
      commandExists: async (bin) => bin === 'firewall-cmd' || bin === 'iptables',
      runner: async () => failResult(3),
      geteuid: () => 1000,
    });

    expect(info.distroFamily).toBe('unknown');
    expect(info.pkgManager).toBe('none');
    expect(info.firewall).toBe('iptables');
    expect(info.authLogPath).toBeNull();
    expect(info.isRoot).toBe(false);
  });
});
