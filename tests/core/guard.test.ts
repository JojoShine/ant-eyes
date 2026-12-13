import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  validateIpOrCidr,
  validatePortSpec,
  validateImageTag,
  validateRegistryPrefix,
  validateCronExpr,
  validateSafePath,
  extractSshClientIp,
  assertSshNotLockedOut,
  backupFile,
} from '../../src/core/guard.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ant-eyes-guard-test-'));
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

describe('validateIpOrCidr', () => {
  it('accepts valid IPv4, IPv4 CIDR, IPv6, and IPv6 CIDR values', () => {
    expect(validateIpOrCidr('10.0.0.1')).toBe(true);
    expect(validateIpOrCidr('10.0.0.1/24')).toBe(true);
    expect(validateIpOrCidr('0.0.0.0/0')).toBe(true);
    expect(validateIpOrCidr('192.168.1.1/32')).toBe(true);
    expect(validateIpOrCidr('::1')).toBe(true);
    expect(validateIpOrCidr('2001:db8::/32')).toBe(true);
    expect(validateIpOrCidr('::1/128')).toBe(true);
    expect(validateIpOrCidr('::ffff:10.0.0.5')).toBe(true);
  });

  it('rejects malformed IPs, out-of-range CIDRs, whitespace, and shell metacharacters', () => {
    expect(validateIpOrCidr('')).toBe(false);
    expect(validateIpOrCidr('10.0.0.1; rm -rf /')).toBe(false);
    expect(validateIpOrCidr('10.0.0.1|id')).toBe(false);
    expect(validateIpOrCidr(' 10.0.0.1')).toBe(false);
    expect(validateIpOrCidr('10.0.0.1\n')).toBe(false);
    expect(validateIpOrCidr('256.0.0.1')).toBe(false);
    expect(validateIpOrCidr('01.0.0.1')).toBe(false);
    expect(validateIpOrCidr('10.0.0.1/33')).toBe(false);
    expect(validateIpOrCidr('10.0.0.1/-1')).toBe(false);
    expect(validateIpOrCidr('10.0.0.1/')).toBe(false);
    expect(validateIpOrCidr('10.0.0.1/08')).toBe(false);
    expect(validateIpOrCidr('10.0.0.1/24/8')).toBe(false);
    expect(validateIpOrCidr('::1/129')).toBe(false);
    expect(validateIpOrCidr('fe80::1%eth0;id')).toBe(false);
  });
});

describe('validatePortSpec', () => {
  it('accepts valid single ports and port ranges', () => {
    expect(validatePortSpec('1')).toBe(true);
    expect(validatePortSpec('22')).toBe(true);
    expect(validatePortSpec('65535')).toBe(true);
    expect(validatePortSpec('8000-8010')).toBe(true);
    expect(validatePortSpec('443-443')).toBe(true);
  });

  it('rejects out-of-range, reversed, zero-padded, and injected port specs', () => {
    expect(validatePortSpec('')).toBe(false);
    expect(validatePortSpec('0')).toBe(false);
    expect(validatePortSpec('080')).toBe(false);
    expect(validatePortSpec('65536')).toBe(false);
    expect(validatePortSpec('70000')).toBe(false);
    expect(validatePortSpec('8010-8000')).toBe(false);
    expect(validatePortSpec('8000-70000')).toBe(false);
    expect(validatePortSpec('0-80')).toBe(false);
    expect(validatePortSpec('80-')).toBe(false);
    expect(validatePortSpec('-80')).toBe(false);
    expect(validatePortSpec('80/tcp')).toBe(false);
    expect(validatePortSpec('80;id')).toBe(false);
  });
});

describe('validateImageTag', () => {
  it('accepts valid OCI/Docker tags', () => {
    expect(validateImageTag('7.4-alpine')).toBe(true);
    expect(validateImageTag('latest')).toBe(true);
    expect(validateImageTag('RELEASE.2025-02-28T09-55-16Z')).toBe(true);
    expect(validateImageTag('_custom_1.2')).toBe(true);
    expect(validateImageTag('a'.repeat(128))).toBe(true);
  });

  it('rejects invalid tags and shell metacharacters', () => {
    expect(validateImageTag('')).toBe(false);
    expect(validateImageTag('7.4;id')).toBe(false);
    expect(validateImageTag('7.4 alpine')).toBe(false);
    expect(validateImageTag('7.4$(whoami)')).toBe(false);
    expect(validateImageTag('.hidden')).toBe(false);
    expect(validateImageTag('-flag')).toBe(false);
    expect(validateImageTag('repo/tag')).toBe(false);
    expect(validateImageTag('a'.repeat(129))).toBe(false);
  });
});

describe('validateRegistryPrefix', () => {
  it('returns empty string for empty prefix and strips trailing slashes for valid prefixes', () => {
    expect(validateRegistryPrefix('')).toBe('');
    expect(validateRegistryPrefix('ghcr.io')).toBe('ghcr.io');
    expect(validateRegistryPrefix('localhost:5000/my-ns/')).toBe('localhost:5000/my-ns');
    expect(validateRegistryPrefix('registry.cn-hangzhou.aliyuncs.com/ns///')).toBe(
      'registry.cn-hangzhou.aliyuncs.com/ns',
    );
  });

  it('throws on protocols, whitespace, shell metacharacters, and invalid paths/ports', () => {
    expect(() => validateRegistryPrefix('   ')).toThrow();
    expect(() => validateRegistryPrefix('///')).toThrow();
    expect(() => validateRegistryPrefix('https://registry.example.com/ns')).toThrow();
    expect(() => validateRegistryPrefix('http://registry.example.com')).toThrow();
    expect(() => validateRegistryPrefix('registry.example.com;id')).toThrow();
    expect(() => validateRegistryPrefix('registry.example.com/ns space')).toThrow();
    expect(() => validateRegistryPrefix('registry.example.com/ns/../bad')).toThrow();
    expect(() => validateRegistryPrefix('registry.example.com//ns')).toThrow();
    expect(() => validateRegistryPrefix('registry.example.com:70000')).toThrow();
    expect(() => validateRegistryPrefix('/leading-slash')).toThrow();
  });
});

describe('validateCronExpr', () => {
  it('accepts valid 5-field cron expressions', () => {
    expect(validateCronExpr('0 2 * * *')).toBe(true);
    expect(validateCronExpr('00 02 * * *')).toBe(true);
    expect(validateCronExpr('*/5 * * * *')).toBe(true);
    expect(validateCronExpr('0 0 1,15 * 1-5')).toBe(true);
    expect(validateCronExpr('15 3 * 1-12/2 0-7')).toBe(true);
    expect(validateCronExpr('0 9 * * MON-FRI')).toBe(true);
    expect(validateCronExpr('0 0 1 JAN,JUL *')).toBe(true);
  });

  it('rejects wrong field count, out-of-bounds values, invalid steps, and shell injection', () => {
    expect(validateCronExpr('')).toBe(false);
    expect(validateCronExpr('* * *')).toBe(false);
    expect(validateCronExpr('* * * * * *')).toBe(false);
    expect(validateCronExpr('60 * * * *')).toBe(false);
    expect(validateCronExpr('* 24 * * *')).toBe(false);
    expect(validateCronExpr('* * 0 * *')).toBe(false);
    expect(validateCronExpr('* * 32 * *')).toBe(false);
    expect(validateCronExpr('* * * 0 *')).toBe(false);
    expect(validateCronExpr('* * * 13 *')).toBe(false);
    expect(validateCronExpr('* * * * 8')).toBe(false);
    expect(validateCronExpr('*/0 * * * *')).toBe(false);
    expect(validateCronExpr('10-5 * * * *')).toBe(false);
    expect(validateCronExpr('0 2 * * *; rm -rf /')).toBe(false);
    expect(validateCronExpr('0 2 * * *\n* * * * *')).toBe(false);
    expect(validateCronExpr('0 2 * * FOO')).toBe(false);
  });
});

describe('validateSafePath', () => {
  it('accepts safe absolute paths', () => {
    expect(validateSafePath('/etc/fstab')).toBe(true);
    expect(validateSafePath('/opt/ant-eyes/services/redis-6379')).toBe(true);
    expect(validateSafePath('/var/log/nginx/..not-traversal.log')).toBe(true);
  });

  it('rejects relative paths, traversal segments, control chars, and shell metacharacters', () => {
    expect(validateSafePath('')).toBe(false);
    expect(validateSafePath('relative/path')).toBe(false);
    expect(validateSafePath('/etc/../passwd')).toBe(false);
    expect(validateSafePath('/var/log/..')).toBe(false);
    expect(validateSafePath('/tmp/foo\0bar')).toBe(false);
    expect(validateSafePath('/tmp/foo\nbar')).toBe(false);
    expect(validateSafePath('/tmp/foo;rm -rf /')).toBe(false);
    expect(validateSafePath('/tmp/$(whoami)')).toBe(false);
  });
});

describe('SSH anti-lockout guards', () => {
  it('normalizes IPv4-mapped IPv6 SSH_CONNECTION and parses IPv4/IPv6 client IPs', () => {
    expect(extractSshClientIp('::ffff:10.0.0.5 51234 10.0.0.10 22')).toBe('10.0.0.5');
    expect(extractSshClientIp('::FFFF:192.168.1.20 51234 192.168.1.1 22')).toBe('192.168.1.20');
    expect(extractSshClientIp('203.0.113.9 44000 10.0.0.10 22')).toBe('203.0.113.9');
    expect(extractSshClientIp('2001:db8::42 44000 2001:db8::1 22')).toBe('2001:db8::42');
    expect(extractSshClientIp('')).toBeNull();
    expect(extractSshClientIp('bad-ip 51234 10.0.0.10 22')).toBeNull();

    const origSshConn = process.env.SSH_CONNECTION;
    try {
      process.env.SSH_CONNECTION = '::ffff:172.16.0.8 55555 172.16.0.1 22';
      expect(extractSshClientIp()).toBe('172.16.0.8');
      expect(extractSshClientIp('')).toBeNull();
    } finally {
      if (origSshConn === undefined) {
        delete process.env.SSH_CONNECTION;
      } else {
        process.env.SSH_CONNECTION = origSshConn;
      }
    }
  });

  it('blocks SSH lockout when operator IP is not covered by allowedCidrs', () => {
    expect(() =>
      assertSshNotLockedOut(22, 22, ['192.168.1.10'], '::ffff:10.0.0.5 51234 10.0.0.10 22'),
    ).toThrow(/SSH/);
    expect(() =>
      assertSshNotLockedOut(22, 22, [], '10.0.0.5 51234 10.0.0.10 22'),
    ).toThrow(/SSH/);
    expect(() =>
      assertSshNotLockedOut(22, 22, ['10.0.0.0/24'], '10.0.1.5 51234 10.0.0.10 22'),
    ).toThrow(/SSH/);
    expect(() =>
      assertSshNotLockedOut(22, 22, ['2001:db8::/32'], '2001:db9::1 51234 2001:db8::1 22'),
    ).toThrow(/SSH/);
  });

  it('allows SSH changes when client IP is covered or port is not SSH', () => {
    expect(() =>
      assertSshNotLockedOut(22, 22, ['10.0.0.0/24'], '::ffff:10.0.0.5 51234 10.0.0.10 22'),
    ).not.toThrow();
    expect(() =>
      assertSshNotLockedOut(22, 22, ['::ffff:10.0.0.5'], '10.0.0.5 51234 10.0.0.10 22'),
    ).not.toThrow();
    expect(() =>
      assertSshNotLockedOut(22, 22, ['::ffff:10.0.0.0/120'], '::ffff:10.0.0.5 51234 10.0.0.10 22'),
    ).not.toThrow();
    expect(() =>
      assertSshNotLockedOut(22, 22, ['0.0.0.0/0'], '10.0.0.5 51234 10.0.0.10 22'),
    ).not.toThrow();
    expect(() =>
      assertSshNotLockedOut(22, 22, ['2001:db8::/32'], '2001:db8::42 51234 2001:db8::1 22'),
    ).not.toThrow();
    expect(() =>
      assertSshNotLockedOut(80, 22, ['192.168.1.10'], '10.0.0.5 51234 10.0.0.10 22'),
    ).not.toThrow();
    expect(() => assertSshNotLockedOut(22, 22, ['192.168.1.10'], '')).not.toThrow();
  });
});

describe('backupFile', () => {
  it('returns planned timestamped backup path without touching filesystem when dryRun is true', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'fstab');
    const bak = await backupFile(target, true);

    expect(bak).toMatch(new RegExp(`^${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.ant-eyes\\.bak\\.\\d{14}$`));
    await expect(fs.access(bak)).rejects.toThrow();
  });

  it('copies file to timestamped backup path when dryRun is false', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'hosts.allow');
    await fs.writeFile(target, 'sshd: 10.0.0.0/24\n', 'utf8');

    const bak = await backupFile(target, false);
    expect(bak).toMatch(/\.ant-eyes\.bak\.\d{14}$/);
    const copied = await fs.readFile(bak, 'utf8');
    expect(copied).toBe('sshd: 10.0.0.0/24\n');
  });

  it('rejects unsafe paths', async () => {
    await expect(backupFile('relative/file', true)).rejects.toThrow();
    await expect(backupFile('/etc/../passwd', true)).rejects.toThrow();
  });
});
