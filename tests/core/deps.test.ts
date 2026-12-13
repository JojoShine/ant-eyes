import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PlatformInfo } from '../../src/core/platform.js';
import type { ExecOptions, ExecResult } from '../../src/core/types.js';
import { resolvePackageName, checkRepoHealth, ensureCommand } from '../../src/core/deps.js';
import {
  generateMirrorConfigs,
  generateOfflineRepoConfig,
  runSysRepo,
  type RepoPaths,
} from '../../src/modules/sys/repo.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ant-eyes-deps-test-'));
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

const centos7Platform: PlatformInfo = {
  osId: 'centos',
  osName: 'CentOS Linux',
  versionId: '7',
  distroFamily: 'rhel',
  pkgManager: 'yum',
  firewall: 'firewalld',
  authLogPath: '/var/log/secure',
  isRoot: true,
};

const ubuntuPlatform: PlatformInfo = {
  osId: 'ubuntu',
  osName: 'Ubuntu',
  versionId: '22.04',
  distroFamily: 'debian',
  pkgManager: 'apt',
  firewall: 'ufw',
  authLogPath: '/var/log/auth.log',
  isRoot: true,
};

const kylinPlatform: PlatformInfo = {
  osId: 'kylin',
  osName: 'Kylin Linux Advanced Server',
  versionId: 'V10',
  distroFamily: 'kylin',
  pkgManager: 'dnf',
  firewall: 'firewalld',
  authLogPath: '/var/log/secure',
  isRoot: true,
};

const uosPlatform: PlatformInfo = {
  osId: 'uos',
  osName: 'UnionTech OS Server 20',
  versionId: '20',
  distroFamily: 'uos',
  pkgManager: 'apt',
  firewall: 'ufw',
  authLogPath: '/var/log/auth.log',
  isRoot: true,
};

describe('resolvePackageName', () => {
  it('maps standard troubleshooting binaries to distro-appropriate package names', () => {
    expect(resolvePackageName('iostat', centos7Platform)).toBe('sysstat');
    expect(resolvePackageName('traceroute', centos7Platform)).toBe('traceroute');
    expect(resolvePackageName('dig', centos7Platform)).toBe('bind-utils');
    expect(resolvePackageName('dig', ubuntuPlatform)).toBe('dnsutils');
    expect(resolvePackageName('netstat', centos7Platform)).toBe('net-tools');
    expect(resolvePackageName('ss', centos7Platform)).toBe('iproute');
    expect(resolvePackageName('ss', ubuntuPlatform)).toBe('iproute2');
    expect(resolvePackageName('getfacl', ubuntuPlatform)).toBe('acl');
    expect(resolvePackageName('setfacl', centos7Platform)).toBe('acl');
    expect(resolvePackageName('smartctl', ubuntuPlatform)).toBe('smartmontools');
    expect(resolvePackageName('fio', centos7Platform)).toBe('fio');
    expect(resolvePackageName('lsof', centos7Platform)).toBe('lsof');
    expect(resolvePackageName('chronyc', centos7Platform)).toBe('chrony');
    expect(resolvePackageName('openssl', centos7Platform)).toBe('openssl');
    expect(resolvePackageName('curl', centos7Platform)).toBe('curl');
    expect(resolvePackageName('tar', centos7Platform)).toBe('tar');
  });
});

describe('checkRepoHealth', () => {
  it('enforces 8000ms short timeout on repo probe and detects offline repo status', async () => {
    const recordedCalls: { bin: string; args: string[]; opts?: ExecOptions }[] = [];
    const runner = async (bin: string, args: string[], opts?: ExecOptions): Promise<ExecResult> => {
      recordedCalls.push({ bin, args, opts });
      return { code: 0, stdout: 'ok', stderr: '', command: `${bin} ${args.join(' ')}`, dryRun: false };
    };

    const res = await checkRepoHealth(centos7Platform, runner);
    expect(res.healthy).toBe(true);
    expect(res.hasOfflineRepo).toBe(false);
    expect(recordedCalls[0].bin).toBe('yum');
    expect(recordedCalls[0].opts?.timeoutMs).toBe(8000);
  });

  it('detects configured offline repo and reports unhealthy when repo probe times out', async () => {
    const dir = await makeTempDir();
    const yumDir = path.join(dir, 'yum.repos.d');
    await fs.mkdir(yumDir, { recursive: true });
    await fs.writeFile(path.join(yumDir, 'ant-eyes-offline.repo'), '[ant-eyes-offline]\nbaseurl=file:///opt/ant-eyes/offline-repo\n');

    const runner = async (_bin: string, args: string[]): Promise<ExecResult> => {
      if (args.some((a) => a.includes('ant-eyes-offline'))) {
        return { code: 0, stdout: 'offline ok', stderr: '', command: 'yum', dryRun: false };
      }
      return { code: 124, stdout: '', stderr: 'Command timed out after 8000ms', command: 'yum', dryRun: false };
    };

    const res = await checkRepoHealth(centos7Platform, runner, {
      paths: { yumReposDir: yumDir },
    });
    expect(res.hasOfflineRepo).toBe(true);
    expect(res.healthy).toBe(true);

    const brokenRes = await checkRepoHealth(
      centos7Platform,
      async () => ({ code: 124, stdout: '', stderr: 'timed out', command: 'yum', dryRun: false }),
    );
    expect(brokenRes.healthy).toBe(false);
  });
});

describe('ensureCommand 4-level dependency engine (Review Focus #4)', () => {
  it('returns present immediately when command already exists', async () => {
    let runnerCalled = false;
    const res = await ensureCommand('iostat', {
      platform: centos7Platform,
      global: {},
      commandExistsFn: async () => true,
      runner: async () => {
        runnerCalled = true;
        return { code: 0, stdout: '', stderr: '', command: '', dryRun: false };
      },
    });

    expect(res).toEqual({
      status: 'present',
      packageName: 'sysstat',
      actions: [],
    });
    expect(runnerCalled).toBe(false);
  });

  it('walks L2 healthy repo -> install when autoInstall/confirmed, and returns declined when user declines', async () => {
    const commands: string[] = [];
    const healthyRunner = async (bin: string, args: string[], opts?: ExecOptions): Promise<ExecResult> => {
      const cmd = `${bin} ${args.join(' ')}`;
      commands.push(cmd);
      return { code: 0, stdout: 'ok', stderr: '', command: cmd, dryRun: Boolean(opts?.dryRun) };
    };

    const declined = await ensureCommand('iostat', {
      platform: centos7Platform,
      global: {},
      commandExistsFn: async () => false,
      confirm: async () => false,
      runner: healthyRunner,
    });
    expect(declined.status).toBe('declined');
    expect(commands.some((c) => c.includes('install'))).toBe(false);

    const installed = await ensureCommand('iostat', {
      platform: centos7Platform,
      global: { autoInstall: true },
      commandExistsFn: async () => false,
      runner: healthyRunner,
    });
    expect(installed.status).toBe('installed');
    expect(installed.packageName).toBe('sysstat');
    expect(commands.some((c) => c === 'yum install -y sysstat')).toBe(true);
  });

  it('walks L3 broken repo + online mirror -> backs up repo dir, writes CentOS 7 vault+EPEL, refreshes & installs', async () => {
    const dir = await makeTempDir();
    const yumDir = path.join(dir, 'yum.repos.d');
    await fs.mkdir(yumDir, { recursive: true });
    await fs.writeFile(path.join(yumDir, 'CentOS-Base.repo'), '[base]\nmirrorlist=http://mirrorlist.centos.org/\n');

    const executed: string[] = [];
    const runner = async (bin: string, args: string[]): Promise<ExecResult> => {
      const cmd = `${bin} ${args.join(' ')}`;
      executed.push(cmd);
      if (bin === 'yum' && args.includes('makecache')) {
        // Fails before CentOS-Base.repo is replaced, succeeds once vault repo is written
        const repoContent = await fs.readFile(path.join(yumDir, 'CentOS-Base.repo'), 'utf8');
        if (repoContent.includes('centos-vault')) {
          return { code: 0, stdout: 'Metadata cache created', stderr: '', command: cmd, dryRun: false };
        }
        return { code: 1, stdout: '', stderr: 'Cannot find a valid baseurl for repo: base/7/x86_64', command: cmd, dryRun: false };
      }
      if (bin === 'yum' && args.includes('install')) {
        return { code: 0, stdout: 'Installed sysstat', stderr: '', command: cmd, dryRun: false };
      }
      return { code: 0, stdout: '', stderr: '', command: cmd, dryRun: false };
    };

    const res = await ensureCommand('iostat', {
      platform: centos7Platform,
      global: { autoInstall: true },
      commandExistsFn: async () => false,
      probeNetworkFn: async () => true,
      paths: { yumReposDir: yumDir },
      runner,
    });

    expect(res.status).toBe('mirror-switched-and-installed');
    expect(res.packageName).toBe('sysstat');

    const files = await fs.readdir(yumDir);
    expect(files.some((f) => f.startsWith('CentOS-Base.repo.ant-eyes.bak.'))).toBe(true);
    const updatedBase = await fs.readFile(path.join(yumDir, 'CentOS-Base.repo'), 'utf8');
    expect(updatedBase).toContain('centos-vault');
    expect(files).toContain('epel.repo');
    expect(executed.some((c) => c.includes('yum install -y sysstat'))).toBe(true);
  });

  it('walks L4 repo timeout + network unreachable -> returns offline-needed with sys repo --load-offline hint without throwing', async () => {
    const res = await ensureCommand('iostat', {
      platform: centos7Platform,
      global: { autoInstall: true },
      commandExistsFn: async () => false,
      probeNetworkFn: async () => false,
      runner: async (bin, args) => ({
        code: 124,
        stdout: '',
        stderr: 'Command timed out after 8000ms',
        command: `${bin} ${args.join(' ')}`,
        dryRun: false,
      }),
    });

    expect(res.status).toBe('offline-needed');
    expect(res.packageName).toBe('sysstat');
    expect(res.hint).toContain('sys repo --load-offline');
  });
});

describe('sys/repo mirror, offline repo generation, dry-run, and restore', () => {
  it('generates valid mirror configs for CentOS 7 vault+EPEL, RHEL 8+, Ubuntu, Kylin V10, and UOS', () => {
    const c7Aliyun = generateMirrorConfigs(centos7Platform, 'aliyun');
    expect(c7Aliyun.some((f) => f.path.includes('CentOS-Base.repo') && f.content.includes('mirrors.aliyun.com/centos-vault'))).toBe(true);
    expect(c7Aliyun.some((f) => f.path.includes('epel.repo') && f.content.includes('mirrors.aliyun.com'))).toBe(true);

    const rhel8Tuna = generateMirrorConfigs({ ...centos7Platform, osId: 'rocky', versionId: '8.9', pkgManager: 'dnf' }, 'tuna');
    expect(rhel8Tuna.some((f) => f.content.includes('mirrors.tuna.tsinghua.edu.cn'))).toBe(true);

    const ubuntuTuna = generateMirrorConfigs(ubuntuPlatform, 'tuna');
    expect(ubuntuTuna[0].path).toBe('/etc/apt/sources.list');
    expect(ubuntuTuna[0].content).toContain('mirrors.tuna.tsinghua.edu.cn/ubuntu');
    expect(ubuntuTuna[0].content).toContain('jammy');

    const kylinAliyun = generateMirrorConfigs(kylinPlatform, 'aliyun');
    expect(kylinAliyun[0].path).toContain('/etc/yum.repos.d/');
    expect(kylinAliyun[0].content).toContain('mirrors.aliyun.com');

    const uosTuna = generateMirrorConfigs(uosPlatform, 'tuna');
    expect(uosTuna[0].path).toBe('/etc/apt/sources.list');
    expect(uosTuna[0].content).toContain('mirrors.tuna.tsinghua.edu.cn');
  });

  it('generates offline repo configs for RPM/APT and validates safe paths', () => {
    const rpmCfg = generateOfflineRepoConfig(centos7Platform, '/opt/ant-eyes/offline-repo');
    expect(rpmCfg.path).toBe('/etc/yum.repos.d/ant-eyes-offline.repo');
    expect(rpmCfg.content).toContain('baseurl=file:///opt/ant-eyes/offline-repo');

    const aptCfg = generateOfflineRepoConfig(ubuntuPlatform, '/opt/ant-eyes/offline-repo');
    expect(aptCfg.path).toBe('/etc/apt/sources.list.d/ant-eyes-offline.list');
    expect(aptCfg.content).toContain('deb [trusted=yes] file:/opt/ant-eyes/offline-repo ./');

    expect(() => generateOfflineRepoConfig(centos7Platform, 'relative/dir')).toThrow();
    expect(() => generateOfflineRepoConfig(centos7Platform, '/opt/bad;rm -rf /')).toThrow();
  });

  it('honors dryRun on switch without mutating disk, and supports backup + restore from latest .ant-eyes.bak.*', async () => {
    const dir = await makeTempDir();
    const yumDir = path.join(dir, 'yum.repos.d');
    await fs.mkdir(yumDir, { recursive: true });
    const originalRepo = '[base]\nname=Original\nbaseurl=http://old.example.com/\n';
    await fs.writeFile(path.join(yumDir, 'CentOS-Base.repo'), originalRepo);

    const paths: RepoPaths = { yumReposDir: yumDir };
    const noopRunner = async (bin: string, args: string[], opts?: ExecOptions): Promise<ExecResult> => ({
      code: 0,
      stdout: '',
      stderr: '',
      command: `${bin} ${args.join(' ')}`,
      dryRun: Boolean(opts?.dryRun),
    });

    // Dry-run must preview without changing files on disk
    const dryRes = await runSysRepo({
      action: 'switch',
      mirror: 'tuna',
      dryRun: true,
      platform: centos7Platform,
      paths,
      runner: noopRunner,
    });
    expect(dryRes.findings.some((f) => f.severity === 'ok')).toBe(true);
    expect(await fs.readdir(yumDir)).toEqual(['CentOS-Base.repo']);
    expect(await fs.readFile(path.join(yumDir, 'CentOS-Base.repo'), 'utf8')).toBe(originalRepo);

    // Real switch creates .ant-eyes.bak.* and writes mirror configs
    await runSysRepo({
      action: 'switch',
      mirror: 'tuna',
      dryRun: false,
      yes: true,
      platform: centos7Platform,
      paths,
      runner: noopRunner,
    });
    const afterSwitchFiles = await fs.readdir(yumDir);
    expect(afterSwitchFiles.some((f) => f.startsWith('CentOS-Base.repo.ant-eyes.bak.'))).toBe(true);
    expect(await fs.readFile(path.join(yumDir, 'CentOS-Base.repo'), 'utf8')).toContain('mirrors.tuna.tsinghua.edu.cn');

    // Restore brings original repo back and removes generated epel.repo
    await runSysRepo({
      action: 'restore',
      dryRun: false,
      yes: true,
      platform: centos7Platform,
      paths,
      runner: noopRunner,
    });
    expect(await fs.readFile(path.join(yumDir, 'CentOS-Base.repo'), 'utf8')).toBe(originalRepo);
    expect(await fs.readdir(yumDir)).not.toContain('epel.repo');
  });

  it('supports load-offline action with dryRun and real file creation', async () => {
    const dir = await makeTempDir();
    const aptListDir = path.join(dir, 'sources.list.d');
    const offlineDir = path.join(dir, 'offline-repo');
    await fs.mkdir(aptListDir, { recursive: true });
    await fs.mkdir(offlineDir, { recursive: true });
    await fs.writeFile(path.join(offlineDir, 'Packages.gz'), 'dummy');

    const paths: RepoPaths = {
      aptSourcesListDir: aptListDir,
      aptSourcesFile: path.join(dir, 'sources.list'),
      defaultOfflineDir: offlineDir,
    };
    const noopRunner = async (bin: string, args: string[], opts?: ExecOptions): Promise<ExecResult> => ({
      code: 0,
      stdout: '',
      stderr: '',
      command: `${bin} ${args.join(' ')}`,
      dryRun: Boolean(opts?.dryRun),
    });

    await runSysRepo({
      action: 'load-offline',
      offlineDir,
      dryRun: true,
      platform: ubuntuPlatform,
      paths,
      runner: noopRunner,
    });
    expect(await fs.readdir(aptListDir)).toEqual([]);

    await runSysRepo({
      action: 'load-offline',
      offlineDir,
      dryRun: false,
      yes: true,
      platform: ubuntuPlatform,
      paths,
      runner: noopRunner,
    });
    const listContent = await fs.readFile(path.join(aptListDir, 'ant-eyes-offline.list'), 'utf8');
    expect(listContent).toContain(`deb [trusted=yes] file:${offlineDir} ./`);
  });

  it('handles apt switch + backup + restore without touching unrelated files and supports check action', async () => {
    const dir = await makeTempDir();
    const aptDir = path.join(dir, 'apt');
    const aptListDir = path.join(aptDir, 'sources.list.d');
    const sourcesFile = path.join(aptDir, 'sources.list');
    await fs.mkdir(aptListDir, { recursive: true });
    const origSources = 'deb http://archive.ubuntu.com/ubuntu jammy main\n';
    await fs.writeFile(sourcesFile, origSources, 'utf8');
    await fs.writeFile(path.join(aptListDir, 'ubuntu.sources'), 'Types: deb\n', 'utf8');

    const paths: RepoPaths = {
      aptSourcesFile: sourcesFile,
      aptSourcesListDir: aptListDir,
    };
    const noopRunner = async (bin: string, args: string[], opts?: ExecOptions): Promise<ExecResult> => ({
      code: 0,
      stdout: '',
      stderr: '',
      command: `${bin} ${args.join(' ')}`,
      dryRun: Boolean(opts?.dryRun),
    });

    const checkOk = await runSysRepo({
      action: 'check',
      platform: ubuntuPlatform,
      paths,
      runner: noopRunner,
    });
    expect(checkOk.findings.some((f) => f.severity === 'ok')).toBe(true);

    await runSysRepo({
      action: 'switch',
      mirror: 'aliyun',
      dryRun: false,
      yes: true,
      platform: ubuntuPlatform,
      paths,
      runner: noopRunner,
    });
    expect(await fs.readFile(sourcesFile, 'utf8')).toContain('mirrors.aliyun.com/ubuntu');
    expect(await fs.readdir(aptListDir)).not.toContain('ubuntu.sources');

    await runSysRepo({
      action: 'restore',
      dryRun: false,
      yes: true,
      platform: ubuntuPlatform,
      paths,
      runner: noopRunner,
    });
    expect(await fs.readFile(sourcesFile, 'utf8')).toBe(origSources);
    expect(await fs.readdir(aptListDir)).toContain('ubuntu.sources');
  });

  it('matches Ubuntu codenames by major version prefix for point-release and major-only VERSION_IDs', () => {
    expect(generateMirrorConfigs({ ...ubuntuPlatform, versionId: '18.04.6' }, 'aliyun')[0].content).toContain('bionic');
    expect(generateMirrorConfigs({ ...ubuntuPlatform, versionId: '18' }, 'aliyun')[0].content).toContain('bionic');
    expect(generateMirrorConfigs({ ...ubuntuPlatform, versionId: '20.04.6' }, 'aliyun')[0].content).toContain('focal');
    expect(generateMirrorConfigs({ ...ubuntuPlatform, versionId: '20' }, 'aliyun')[0].content).toContain('focal');
    expect(generateMirrorConfigs({ ...ubuntuPlatform, versionId: '22.04.4' }, 'aliyun')[0].content).toContain('jammy');
    expect(generateMirrorConfigs({ ...ubuntuPlatform, versionId: '24.04.1' }, 'aliyun')[0].content).toContain('noble');
    expect(generateMirrorConfigs({ ...ubuntuPlatform, versionId: '24' }, 'aliyun')[0].content).toContain('noble');
  });

  it('surfaces warn findings when load-offline or restore metadata refresh fails or offline repo lacks index', async () => {
    const dir = await makeTempDir();
    const yumDir = path.join(dir, 'yum.repos.d');
    const offlineDir = path.join(dir, 'offline-repo');
    await fs.mkdir(yumDir, { recursive: true });
    await fs.mkdir(offlineDir, { recursive: true });
    await fs.writeFile(path.join(yumDir, 'CentOS-Base.repo.ant-eyes.bak.20261213000000'), '[base]\n', 'utf8');

    const paths: RepoPaths = { yumReposDir: yumDir, defaultOfflineDir: offlineDir };
    const failingRefreshRunner = async (bin: string, args: string[]): Promise<ExecResult> => ({
      code: 1,
      stdout: '',
      stderr: 'Cannot open repomd.xml',
      command: `${bin} ${args.join(' ')}`,
      dryRun: false,
    });

    const loadRes = await runSysRepo({
      action: 'load-offline',
      offlineDir,
      yes: true,
      platform: centos7Platform,
      paths,
      runner: failingRefreshRunner,
    });
    expect(loadRes.findings.some((f) => f.severity === 'warn')).toBe(true);
    expect(loadRes.findings.some((f) => f.severity === 'ok')).toBe(false);

    // Even if runner succeeds, missing repodata/Packages.gz index must surface warn
    const loadMissingIndexRes = await runSysRepo({
      action: 'load-offline',
      offlineDir,
      yes: true,
      platform: centos7Platform,
      paths,
      runner: async (bin, args) => ({
        code: 0,
        stdout: '',
        stderr: '',
        command: `${bin} ${args.join(' ')}`,
        dryRun: false,
      }),
    });
    expect(loadMissingIndexRes.findings.some((f) => f.severity === 'warn')).toBe(true);
    expect(loadMissingIndexRes.findings.some((f) => f.severity === 'ok')).toBe(false);

    const restoreRes = await runSysRepo({
      action: 'restore',
      yes: true,
      platform: centos7Platform,
      paths,
      runner: failingRefreshRunner,
    });
    expect(restoreRes.findings.some((f) => f.severity === 'warn')).toBe(true);
    expect(restoreRes.findings.some((f) => f.severity === 'ok')).toBe(false);
  });

  it('blocks switch, load-offline, and restore writes when neither yes nor confirm approval is provided', async () => {
    const dir = await makeTempDir();
    const yumDir = path.join(dir, 'yum.repos.d');
    const offlineDir = path.join(dir, 'offline-repo');
    await fs.mkdir(yumDir, { recursive: true });
    await fs.mkdir(offlineDir, { recursive: true });
    const origRepo = '[base]\nname=orig\n';
    await fs.writeFile(path.join(yumDir, 'CentOS-Base.repo'), origRepo, 'utf8');
    await fs.writeFile(path.join(yumDir, 'CentOS-Base.repo.ant-eyes.bak.20261213000000'), '[bak]\n', 'utf8');

    let runnerCalled = false;
    const runner = async (bin: string, args: string[]): Promise<ExecResult> => {
      runnerCalled = true;
      return { code: 0, stdout: '', stderr: '', command: `${bin} ${args.join(' ')}`, dryRun: false };
    };
    const paths: RepoPaths = { yumReposDir: yumDir, defaultOfflineDir: offlineDir };

    // Missing both yes and confirm
    const switchNoConsent = await runSysRepo({ action: 'switch', platform: centos7Platform, paths, runner });
    const loadNoConsent = await runSysRepo({ action: 'load-offline', offlineDir, platform: centos7Platform, paths, runner });
    const restoreNoConsent = await runSysRepo({ action: 'restore', platform: centos7Platform, paths, runner });

    // Explicit confirm -> false
    const switchDeclined = await runSysRepo({
      action: 'switch',
      confirm: async () => false,
      platform: centos7Platform,
      paths,
      runner,
    });
    const loadDeclined = await runSysRepo({
      action: 'load-offline',
      offlineDir,
      confirm: async () => false,
      platform: centos7Platform,
      paths,
      runner,
    });
    const restoreDeclined = await runSysRepo({
      action: 'restore',
      confirm: async () => false,
      platform: centos7Platform,
      paths,
      runner,
    });

    for (const res of [switchNoConsent, loadNoConsent, restoreNoConsent, switchDeclined, loadDeclined, restoreDeclined]) {
      expect(res.findings.some((f) => f.severity === 'warn')).toBe(true);
      expect((res.data as { cancelled?: boolean }).cancelled).toBe(true);
    }
    expect(runnerCalled).toBe(false);
    expect(await fs.readFile(path.join(yumDir, 'CentOS-Base.repo'), 'utf8')).toBe(origRepo);
    expect(await fs.readdir(yumDir)).not.toContain('ant-eyes-offline.repo');

    // Explicit confirm -> true allows write action
    const switchApproved = await runSysRepo({
      action: 'switch',
      mirror: 'aliyun',
      confirm: async () => true,
      platform: centos7Platform,
      paths,
      runner,
    });
    expect(switchApproved.findings.some((f) => f.severity === 'ok')).toBe(true);
    expect(runnerCalled).toBe(true);
  });

  it('targets ant-eyes-offline immediately in L2 install when primary yum/dnf repos failed', async () => {
    const dir = await makeTempDir();
    const yumDir = path.join(dir, 'yum.repos.d');
    await fs.mkdir(yumDir, { recursive: true });
    await fs.writeFile(path.join(yumDir, 'ant-eyes-offline.repo'), '[ant-eyes-offline]\nbaseurl=file:///opt/ant-eyes/offline-repo\n');

    const commands: string[] = [];
    const runner = async (bin: string, args: string[]): Promise<ExecResult> => {
      const cmd = `${bin} ${args.join(' ')}`;
      commands.push(cmd);
      if (args.includes('makecache')) {
        if (args.some((a) => a.includes('ant-eyes-offline'))) {
          return { code: 0, stdout: 'offline ok', stderr: '', command: cmd, dryRun: false };
        }
        return { code: 1, stdout: '', stderr: 'default repo unreachable', command: cmd, dryRun: false };
      }
      if (args.includes('install')) {
        // Must target ant-eyes-offline directly on the first install attempt
        expect(args).toContain('--disablerepo=*');
        expect(args).toContain('--enablerepo=ant-eyes-offline');
        return { code: 0, stdout: 'installed from offline', stderr: '', command: cmd, dryRun: false };
      }
      return { code: 1, stdout: '', stderr: 'unexpected', command: cmd, dryRun: false };
    };

    const res = await ensureCommand('iostat', {
      platform: centos7Platform,
      global: { autoInstall: true },
      commandExistsFn: async () => false,
      paths: { yumReposDir: yumDir },
      runner,
    });

    expect(res.status).toBe('installed');
    const installCmds = commands.filter((c) => c.includes('install'));
    expect(installCmds).toHaveLength(1);
    expect(installCmds[0]).toContain('--enablerepo=ant-eyes-offline');
  });

  it('removes newly created sources.list and CentOS-Base.repo during restore when absent before switch', async () => {
    const dir = await makeTempDir();
    const aptDir = path.join(dir, 'apt');
    const aptListDir = path.join(aptDir, 'sources.list.d');
    const sourcesFile = path.join(aptDir, 'sources.list');
    await fs.mkdir(aptListDir, { recursive: true });
    const origUbuntuSources = 'Types: deb\nURIs: http://archive.ubuntu.com/ubuntu/\nSuites: noble\n';
    await fs.writeFile(path.join(aptListDir, 'ubuntu.sources'), origUbuntuSources, 'utf8');

    const paths: RepoPaths = {
      aptSourcesFile: sourcesFile,
      aptSourcesListDir: aptListDir,
    };
    const noopRunner = async (bin: string, args: string[]): Promise<ExecResult> => ({
      code: 0,
      stdout: '',
      stderr: '',
      command: `${bin} ${args.join(' ')}`,
      dryRun: false,
    });

    const ubuntu24: PlatformInfo = { ...ubuntuPlatform, versionId: '24.04' };
    await runSysRepo({
      action: 'switch',
      mirror: 'tuna',
      yes: true,
      platform: ubuntu24,
      paths,
      runner: noopRunner,
    });
    expect(await fs.readFile(sourcesFile, 'utf8')).toContain('noble');
    expect(await fs.readdir(aptListDir)).not.toContain('ubuntu.sources');

    await runSysRepo({
      action: 'restore',
      yes: true,
      platform: ubuntu24,
      paths,
      runner: noopRunner,
    });
    await expect(fs.access(sourcesFile)).rejects.toThrow();
    expect(await fs.readFile(path.join(aptListDir, 'ubuntu.sources'), 'utf8')).toBe(origUbuntuSources);

    // Also verify CentOS-Base.repo is removed when absent prior to switch (only local.repo existed)
    const yumDir = path.join(dir, 'yum.repos.d');
    await fs.mkdir(yumDir, { recursive: true });
    await fs.writeFile(path.join(yumDir, 'local.repo'), '[local]\nbaseurl=file:///mnt\n', 'utf8');
    await runSysRepo({
      action: 'switch',
      mirror: 'aliyun',
      yes: true,
      platform: centos7Platform,
      paths: { yumReposDir: yumDir },
      runner: noopRunner,
    });
    expect(await fs.readdir(yumDir)).toContain('CentOS-Base.repo');
    await runSysRepo({
      action: 'restore',
      yes: true,
      platform: centos7Platform,
      paths: { yumReposDir: yumDir },
      runner: noopRunner,
    });
    expect(await fs.readdir(yumDir)).not.toContain('CentOS-Base.repo');
    expect(await fs.readFile(path.join(yumDir, 'local.repo'), 'utf8')).toBe('[local]\nbaseurl=file:///mnt\n');

    // Untouched user sources.list with no backups must NOT be removed by restore
    const untouchedSources = path.join(dir, 'untouched-sources.list');
    const untouchedListDir = path.join(dir, 'untouched-sources.list.d');
    await fs.mkdir(untouchedListDir, { recursive: true });
    await fs.writeFile(untouchedSources, 'deb http://archive.ubuntu.com/ubuntu jammy main\n', 'utf8');
    const noBakRestore = await runSysRepo({
      action: 'restore',
      yes: true,
      platform: ubuntu24,
      paths: { aptSourcesFile: untouchedSources, aptSourcesListDir: untouchedListDir },
      runner: noopRunner,
    });
    expect(noBakRestore.findings.some((f) => f.severity === 'warn')).toBe(true);
    expect(await fs.readFile(untouchedSources, 'utf8')).toContain('archive.ubuntu.com');
  });
});
