import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlatformInfo } from '../../../src/core/platform.js';
import type { CommandRunner, ExecResult } from '../../../src/core/types.js';
import {
  buildDockerDaemonJson,
  runInstallDocker,
} from '../../../src/modules/install/native/docker.js';
import { runInstallNginx } from '../../../src/modules/install/native/nginx.js';
import {
  NVM_NODEJS_ORG_MIRROR,
  NPM_CHINA_REGISTRY,
  runInstallNvm,
  runInstallPython,
} from '../../../src/modules/install/native/runtime.js';
import {
  GUIDE_SCENARIOS,
  runGuide,
} from '../../../src/guide/scenarios.js';
import {
  COMMANDS,
  TOP_GROUPS,
  findCommandById,
} from '../../../src/registry.js';
import { runCli } from '../../../src/cli.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'ant-eyes-native-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePlatform(overrides: Partial<PlatformInfo> = {}): PlatformInfo {
  return {
    osId: 'ubuntu',
    osName: 'Ubuntu',
    versionId: '22.04',
    distroFamily: 'debian',
    pkgManager: 'apt',
    firewall: 'ufw',
    authLogPath: '/var/log/auth.log',
    isRoot: true,
    ...overrides,
  };
}

function okExec(bin: string, args: string[], stdout = '', stderr = ''): ExecResult {
  return {
    code: 0,
    stdout,
    stderr,
    command: `${bin} ${args.join(' ')}`,
    dryRun: false,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Docker native installer (buildDockerDaemonJson & runInstallDocker)', () => {
  it('generates daemon.json with log rotation cap, optional mirrors, and live-restore', () => {
    const cfg = JSON.parse(
      buildDockerDaemonJson({ mirrors: ['https://mirror.example.com'], liveRestore: true }),
    );
    expect(cfg['log-driver']).toBe('json-file');
    expect(cfg['log-opts']['max-size']).toBe('20m');
    expect(cfg['log-opts']['max-file']).toBe('3');
    expect(cfg['live-restore']).toBe(true);
    expect(cfg['registry-mirrors']).toEqual(['https://mirror.example.com']);

    const noMirrorCfg = JSON.parse(buildDockerDaemonJson({ mirrors: [], liveRestore: false }));
    expect(noMirrorCfg['live-restore']).toBe(false);
    expect(noMirrorCfg['registry-mirrors']).toBeUndefined();
  });

  it('strictly rejects unsafe or non-http(s) registry mirror URLs and bad version strings', async () => {
    expect(() => buildDockerDaemonJson({ mirrors: ['ftp://mirror.example.com'] })).toThrow();
    expect(() => buildDockerDaemonJson({ mirrors: ['https://mirror.example.com; rm -rf /'] })).toThrow();
    expect(() => buildDockerDaemonJson({ mirrors: ['https://mirror.example.com $(whoami)'] })).toThrow();
    expect(() => buildDockerDaemonJson({ mirrors: ['javascript:alert(1)'] })).toThrow();
    expect(() => buildDockerDaemonJson({ mirrors: [''] })).toThrow();

    const runner = vi.fn<CommandRunner>();
    await expect(
      runInstallDocker({
        version: '26.1.4;id',
        platform: makePlatform(),
        runner,
        dryRun: true,
      }),
    ).rejects.toThrow(/version/i);

    await expect(
      runInstallDocker({
        mirror: 'http://bad.mirror/a|cat',
        platform: makePlatform(),
        runner,
        dryRun: true,
      }),
    ).rejects.toThrow(/mirror/i);
    expect(runner).not.toHaveBeenCalled();
  });

  it('previews China Docker CE repo, daemon.json, and execFile commands in dry-run without writing files', async () => {
    const tmp = await makeTempDir();
    const daemonJsonPath = path.join(tmp, 'etc/docker/daemon.json');
    const yumReposDir = path.join(tmp, 'etc/yum.repos.d');
    const runner = vi.fn<CommandRunner>();

    const res = await runInstallDocker({
      version: '26.1.4',
      mirror: 'https://docker.m.daocloud.io',
      platform: makePlatform({
        osId: 'rocky',
        osName: 'Rocky Linux',
        versionId: '8',
        distroFamily: 'rhel',
        pkgManager: 'dnf',
      }),
      daemonJsonPath,
      yumReposDir,
      runner,
      dryRun: true,
    });

    expect(res.summary).toContain('DRY-RUN');
    expect(runner).not.toHaveBeenCalled();
    const detailText = res.findings.map((f) => f.detail).join('\n');
    expect(detailText).toContain('mirrors.aliyun.com/docker-ce');
    expect(detailText).toContain('docker-ce-26.1.4');
    expect(detailText).toContain('"max-size": "20m"');
    expect(detailText).toContain('https://docker.m.daocloud.io');
    expect(detailText).toContain('systemctl');
    await expect(fs.access(daemonJsonPath)).rejects.toThrow();
  });

  it('requires confirmation when !dryRun and backs up existing daemon.json before merging on live run', async () => {
    const tmp = await makeTempDir();
    const dockerDir = path.join(tmp, 'etc/docker');
    const yumReposDir = path.join(tmp, 'etc/yum.repos.d');
    await fs.mkdir(dockerDir, { recursive: true });
    await fs.mkdir(yumReposDir, { recursive: true });

    const daemonJsonPath = path.join(dockerDir, 'daemon.json');
    await fs.writeFile(
      daemonJsonPath,
      JSON.stringify({ 'storage-driver': 'overlay2', debug: false }, null, 2),
      'utf8',
    );

    const runner = vi.fn<CommandRunner>(async (bin, args) => {
      if (bin === 'docker' && args[0] === '--version') {
        return okExec(bin, args, 'Docker version 26.1.4, build 5650f9b');
      }
      if (bin === 'docker' && args[0] === 'compose') {
        return okExec(bin, args, 'Docker Compose version v2.27.1');
      }
      return okExec(bin, args);
    });

    // Declined without yes/confirm
    const declined = await runInstallDocker({
      platform: makePlatform({
        osId: 'centos',
        osName: 'CentOS Linux',
        versionId: '7',
        distroFamily: 'rhel',
        pkgManager: 'yum',
      }),
      daemonJsonPath,
      yumReposDir,
      runner,
      confirm: async () => false,
    });
    expect((declined.data as { cancelled?: boolean }).cancelled).toBe(true);
    expect(runner).not.toHaveBeenCalled();

    // Approved via confirm
    let sawDaemonPreviewInConfirm = false;
    const res = await runInstallDocker({
      mirror: 'https://mirror.example.com',
      platform: makePlatform({
        osId: 'centos',
        osName: 'CentOS Linux',
        versionId: '7',
        distroFamily: 'rhel',
        pkgManager: 'yum',
      }),
      daemonJsonPath,
      yumReposDir,
      runner,
      confirm: async (msg) => {
        sawDaemonPreviewInConfirm = msg.includes('daemon.json') && msg.includes('docker-ce');
        return true;
      },
    });

    expect(sawDaemonPreviewInConfirm).toBe(true);
    const data = res.data as { backups: string[]; repoConfigPath: string };
    expect(data.backups.some((b) => b.includes('daemon.json.ant-eyes.bak.'))).toBe(true);

    const writtenDaemon = JSON.parse(await fs.readFile(daemonJsonPath, 'utf8'));
    expect(writtenDaemon['storage-driver']).toBe('overlay2');
    expect(writtenDaemon['log-driver']).toBe('json-file');
    expect(writtenDaemon['live-restore']).toBe(true);
    expect(writtenDaemon['registry-mirrors']).toEqual(['https://mirror.example.com']);

    const repoContent = await fs.readFile(path.join(yumReposDir, 'docker-ce.repo'), 'utf8');
    expect(repoContent).toContain('mirrors.aliyun.com/docker-ce/linux/centos');

    const calledBins = runner.mock.calls.map(([bin, args]) => [bin, ...args].join(' '));
    expect(calledBins.some((c) => c.includes('yum install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin'))).toBe(true);
    expect(calledBins.some((c) => c.includes('systemctl enable docker'))).toBe(true);
    expect(calledBins.some((c) => c.includes('systemctl restart docker'))).toBe(true);
  });
});

describe('Nginx native installer (runInstallNginx)', () => {
  it('previews official source install, detects port 80/443 conflict warning, and preserves existing configs on dry-run', async () => {
    const tmp = await makeTempDir();
    const aptSourcesListDir = path.join(tmp, 'etc/apt/sources.list.d');
    const aptKeyringsDir = path.join(tmp, 'etc/apt/keyrings');
    const nginxConfDir = path.join(tmp, 'etc/nginx');
    await fs.mkdir(path.join(nginxConfDir, 'conf.d'), { recursive: true });
    await fs.writeFile(path.join(nginxConfDir, 'conf.d/app.conf'), 'server { listen 80; }\n', 'utf8');

    const runner = vi.fn<CommandRunner>();
    const res = await runInstallNginx({
      source: 'official',
      version: '1.26',
      platform: makePlatform(),
      aptSourcesListDir,
      aptKeyringsDir,
      nginxConfDir,
      isPortAvailableFn: async (port) => port !== 80,
      runner,
      dryRun: true,
    });

    expect(res.summary).toContain('DRY-RUN');
    expect(runner).not.toHaveBeenCalled();
    expect(res.findings.some((f) => f.severity === 'warn' && f.detail.includes('80'))).toBe(true);
    expect(res.findings.map((f) => f.detail).join('\n')).toContain('nginx.org/packages');
    await expect(fs.access(path.join(aptSourcesListDir, 'nginx.list'))).rejects.toThrow();
  });

  it('never overwrites existing /etc/nginx/conf.d/* or sites-enabled/* or nginx.conf and runs nginx -t on live run', async () => {
    const tmp = await makeTempDir();
    const yumReposDir = path.join(tmp, 'etc/yum.repos.d');
    const nginxConfDir = path.join(tmp, 'etc/nginx');
    const confD = path.join(nginxConfDir, 'conf.d');
    const sitesEnabled = path.join(nginxConfDir, 'sites-enabled');
    const sitesAvailable = path.join(nginxConfDir, 'sites-available');
    await fs.mkdir(yumReposDir, { recursive: true });
    await fs.mkdir(confD, { recursive: true });
    await fs.mkdir(sitesEnabled, { recursive: true });
    await fs.mkdir(sitesAvailable, { recursive: true });

    const origNginxConf = 'user nginx;\nhttp { include /etc/nginx/conf.d/*.conf; }\n';
    const origAppConf = 'server {\n  listen 80;\n  server_name biz.example.com;\n}\n';
    const origSiteConf = 'server { listen 443 ssl; server_name site.example.com; }\n';
    await fs.writeFile(path.join(nginxConfDir, 'nginx.conf'), origNginxConf, 'utf8');
    await fs.writeFile(path.join(confD, 'app.conf'), origAppConf, 'utf8');
    await fs.writeFile(path.join(sitesEnabled, 'default'), origSiteConf, 'utf8');
    await fs.writeFile(path.join(sitesAvailable, 'default'), origSiteConf, 'utf8');

    const runner = vi.fn<CommandRunner>(async (bin, args) => {
      if (bin === 'nginx' && args[0] === '-t') {
        return okExec(bin, args, '', 'nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\nnginx: configuration file /etc/nginx/nginx.conf test is successful');
      }
      if (bin === 'nginx' && args[0] === '-v') {
        return okExec(bin, args, '', 'nginx version: nginx/1.26.2');
      }
      return okExec(bin, args);
    });

    const res = await runInstallNginx({
      source: 'official',
      version: '1.26',
      platform: makePlatform({
        osId: 'rocky',
        osName: 'Rocky Linux',
        versionId: '8',
        distroFamily: 'rhel',
        pkgManager: 'dnf',
      }),
      yumReposDir,
      nginxConfDir,
      isPortAvailableFn: async () => true,
      runner,
      yes: true,
    });

    // Existing Nginx business configs must remain byte-for-byte untouched
    expect(await fs.readFile(path.join(nginxConfDir, 'nginx.conf'), 'utf8')).toBe(origNginxConf);
    expect(await fs.readFile(path.join(confD, 'app.conf'), 'utf8')).toBe(origAppConf);
    expect(await fs.readFile(path.join(sitesEnabled, 'default'), 'utf8')).toBe(origSiteConf);
    expect(await fs.readFile(path.join(sitesAvailable, 'default'), 'utf8')).toBe(origSiteConf);

    const calledCmds = runner.mock.calls.map(([bin, args]) => `${bin} ${args.join(' ')}`);
    expect(calledCmds).toContain('nginx -t');
    expect(calledCmds).toContain('nginx -v');
    const data = res.data as { nginxVersion: string; mainConfigPath: string; nginxTestPassed: boolean };
    expect(data.nginxVersion).toContain('1.26.2');
    expect(data.mainConfigPath).toBe('/etc/nginx/nginx.conf');
    expect(data.nginxTestPassed).toBe(true);
  });
});

describe('Runtime installers (runInstallNvm & runInstallPython)', () => {
  it('validates nodeVersion strictly and configures China nvm/npm mirrors in dry-run and live mode without clobbering profile', async () => {
    const tmp = await makeTempDir();
    const bashrc = path.join(tmp, '.bashrc');
    const origBashrc = '# custom user aliases\nalias ll="ls -la"\n';
    await fs.writeFile(bashrc, origBashrc, 'utf8');

    const runner = vi.fn<CommandRunner>();
    await expect(
      runInstallNvm({ nodeVersion: '20;id', homeDir: tmp, profilePath: bashrc, runner, dryRun: true }),
    ).rejects.toThrow(/node/i);

    const dryRes = await runInstallNvm({
      nodeVersion: '20',
      homeDir: tmp,
      profilePath: bashrc,
      runner,
      dryRun: true,
    });
    expect(dryRes.summary).toContain('DRY-RUN');
    expect(runner).not.toHaveBeenCalled();
    const dryDetail = dryRes.findings.map((f) => f.detail).join('\n');
    expect(dryDetail).toContain(NVM_NODEJS_ORG_MIRROR);
    expect(dryDetail).toContain(NPM_CHINA_REGISTRY);
    expect(await fs.readFile(bashrc, 'utf8')).toBe(origBashrc);

    const liveRunner = vi.fn<CommandRunner>(async (bin, args) => okExec(bin, args, 'v20.18.0'));
    await runInstallNvm({
      nodeVersion: '20',
      homeDir: tmp,
      profilePath: bashrc,
      nvmDir: path.join(tmp, '.nvm'),
      runner: liveRunner,
      yes: true,
    });

    const updatedBashrc = await fs.readFile(bashrc, 'utf8');
    expect(updatedBashrc).toContain('alias ll="ls -la"');
    expect(updatedBashrc).toContain(`export NVM_NODEJS_ORG_MIRROR="${NVM_NODEJS_ORG_MIRROR}"`);
    const dirFiles = await fs.readdir(tmp);
    expect(dirFiles.some((f) => f.startsWith('.bashrc.ant-eyes.bak.'))).toBe(true);
  });

  it('previews and writes pip.conf China mirror with backup in runInstallPython and validates pipMirror URL', async () => {
    const tmp = await makeTempDir();
    const pipConfPath = path.join(tmp, '.config/pip/pip.conf');
    await fs.mkdir(path.dirname(pipConfPath), { recursive: true });
    await fs.writeFile(pipConfPath, '[global]\ntimeout = 30\n', 'utf8');

    const runner = vi.fn<CommandRunner>();
    await expect(
      runInstallPython({
        pipMirror: 'https://bad.mirror/simple;id',
        pipConfPath,
        platform: makePlatform({ isRoot: false }),
        runner,
        dryRun: true,
      }),
    ).rejects.toThrow(/mirror/i);

    const dryRes = await runInstallPython({
      version: '3.11',
      pipMirror: 'tuna',
      pipConfPath,
      platform: makePlatform({ isRoot: false }),
      commandExistsFn: async () => false,
      runner,
      dryRun: true,
    });
    expect(dryRes.summary).toContain('DRY-RUN');
    expect(dryRes.findings.map((f) => f.detail).join('\n')).toContain('pypi.tuna.tsinghua.edu.cn');

    const liveRunner = vi.fn<CommandRunner>(async (bin, args) => {
      if (bin === 'python3') return okExec(bin, args, 'Python 3.11.9');
      if (bin === 'pip3') return okExec(bin, args, 'pip 24.0 from /usr/lib/python3');
      return okExec(bin, args);
    });

    await runInstallPython({
      pipMirror: 'aliyun',
      pipConfPath,
      platform: makePlatform({ isRoot: false }),
      commandExistsFn: async () => true,
      runner: liveRunner,
      yes: true,
    });

    const writtenPip = await fs.readFile(pipConfPath, 'utf8');
    expect(writtenPip).toContain('https://mirrors.aliyun.com/pypi/simple/');
    expect(writtenPip).toContain('trusted-host = mirrors.aliyun.com');
    const pipDirFiles = await fs.readdir(path.dirname(pipConfPath));
    expect(pipDirFiles.some((f) => f.startsWith('pip.conf.ant-eyes.bak.'))).toBe(true);
  });
});

describe('Troubleshooting guide (GUIDE_SCENARIOS & runGuide) and CLI registration', () => {
  it('verifies all 5 guide scenarios reference registered command IDs', () => {
    const ids = new Set(COMMANDS.map((c) => c.id));
    expect(GUIDE_SCENARIOS).toHaveLength(5);
    expect(GUIDE_SCENARIOS.map((s) => s.id)).toEqual([
      'port-unreachable',
      'high-cpu-load',
      'disk-io-full',
      'security-incident',
      'middleware-unreachable',
    ]);
    for (const s of GUIDE_SCENARIOS) {
      expect(s.steps.length).toBeGreaterThanOrEqual(2);
      for (const step of s.steps) {
        expect(ids.has(step.commandId)).toBe(true);
      }
    }
    expect(GUIDE_SCENARIOS[0].steps.map((st) => st.commandId)).toEqual(['net.ports', 'sec.fw', 'net.probe']);
    expect(GUIDE_SCENARIOS[1].steps.map((st) => st.commandId)).toEqual(['sys.status', 'ops.threat', 'ops.traffic']);
    expect(GUIDE_SCENARIOS[2].steps.map((st) => st.commandId)).toEqual(['sys.status', 'ops.io']);
    expect(GUIDE_SCENARIOS[3].steps.map((st) => st.commandId)).toEqual(['ops.threat', 'ops.audit', 'ops.nginx-log']);
    expect(GUIDE_SCENARIOS[4].steps.map((st) => st.commandId)).toEqual(['install.ls', 'net.ports', 'sec.fw']);
  });

  it('outputs JSON for all 5 scenarios or a selected scenario without prompting, and prints non-TTY playbooks cleanly', async () => {
    const allOut: string[] = [];
    await runGuide(undefined, {
      json: true,
      isTTY: () => false,
      writeOut: (t) => allOut.push(t),
    });
    const parsedAll = JSON.parse(allOut.join('\n')) as { id: string }[];
    expect(parsedAll).toHaveLength(5);

    const singleOut: string[] = [];
    await runGuide('port-unreachable', {
      json: true,
      isTTY: () => false,
      writeOut: (t) => singleOut.push(t),
    });
    const parsedOne = JSON.parse(singleOut.join('\n')) as { id: string; steps: unknown[] };
    expect(parsedOne.id).toBe('port-unreachable');
    expect(parsedOne.steps).toHaveLength(3);

    const playbookOut: string[] = [];
    await runGuide('disk-io-full', {
      noColor: true,
      isTTY: () => false,
      writeOut: (t) => playbookOut.push(t),
    });
    const playbookText = playbookOut.join('\n');
    expect(playbookText).toContain('磁盘满或 IO 卡顿');
    expect(playbookText).toContain('ant-eyes sys status');
    expect(playbookText).toContain('ant-eyes ops io');

    await expect(
      runGuide('nonexistent-scene', { isTTY: () => false, writeOut: () => {} }),
    ).rejects.toThrow();
  });

  it('registers install.docker, install.nginx, install.nvm, install.python, and guide while keeping exact 5 TOP_GROUPS', async () => {
    expect(TOP_GROUPS.map((g) => g.id)).toEqual(['sys', 'net', 'sec', 'install', 'ops']);
    for (const id of ['install.docker', 'install.nginx', 'install.nvm', 'install.python', 'guide']) {
      expect(findCommandById(id)).toBeDefined();
    }

    const guideOut: string[] = [];
    const guideCode = await runCli(['node', 'ant-eyes', 'guide', 'middleware-unreachable', '--json'], {
      isTTY: () => false,
      writeOut: (t) => guideOut.push(t),
      writeErr: () => {},
    });
    expect(guideCode).toBe(0);
    expect(JSON.parse(guideOut.join('\n')).id).toBe('middleware-unreachable');

    const dockerOut: string[] = [];
    const dockerCode = await runCli(['node', 'ant-eyes', 'install', 'docker', '--dry-run', '--json'], {
      writeOut: (t) => dockerOut.push(t),
      writeErr: () => {},
    });
    expect(dockerCode).toBe(0);
  });

  it('executes guide steps sequentially in TTY mode, supports skip/Esc, and bypasses spinner for ops.traffic', async () => {
    const opsTrafficEntry = findCommandById('ops.traffic')!;
    const sysStatusEntry = findCommandById('sys.status')!;
    const opsThreatEntry = findCommandById('ops.threat')!;

    const sysSpy = vi.spyOn(sysStatusEntry, 'run').mockResolvedValue({
      title: 'sys status',
      summary: 'ok',
      data: {},
      findings: [],
      nextSteps: [],
    });
    const threatSpy = vi.spyOn(opsThreatEntry, 'run').mockResolvedValue({
      title: 'ops threat',
      summary: 'ok',
      data: {},
      findings: [],
      nextSteps: [],
    });

    const spinnerEvents: string[] = [];
    let trafficSpinnerActive = false;
    const trafficSpy = vi.spyOn(opsTrafficEntry, 'run').mockImplementation(async () => {
      trafficSpinnerActive = spinnerEvents.filter((e) => e.startsWith('start:')).length !==
        spinnerEvents.filter((e) => e.startsWith('stop:')).length;
      return {
        title: 'ops traffic',
        summary: 'ok',
        data: {},
        findings: [],
        nextSteps: [],
      };
    });

    const confirmQueue = [true, false, true]; // run sys.status, skip ops.threat, run ops.traffic
    const outLines: string[] = [];
    await runGuide(undefined, {
      noColor: true,
      isTTY: () => true,
      writeOut: (t) => outLines.push(t),
      selectFn: (async () => 'high-cpu-load') as never,
      confirmFn: (async () => confirmQueue.shift() ?? false) as never,
      spinnerFn: () => ({
        start: (m = '') => spinnerEvents.push(`start:${m}`),
        stop: (m = '') => spinnerEvents.push(`stop:${m}`),
      }),
      noteFn: () => {},
      outroFn: () => {},
      isCancelFn: () => false,
    });

    expect(sysSpy).toHaveBeenCalledTimes(1);
    const sysCallOpts = sysSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(sysCallOpts.noColor).toBe(true);
    expect(sysCallOpts).not.toHaveProperty('isTTY');
    expect(sysCallOpts).not.toHaveProperty('writeOut');
    expect(sysCallOpts).not.toHaveProperty('selectFn');
    expect(sysCallOpts).not.toHaveProperty('confirmFn');

    expect(threatSpy).not.toHaveBeenCalled();
    expect(trafficSpy).toHaveBeenCalledTimes(1);
    const trafficCallOpts = trafficSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(trafficCallOpts.noColor).toBe(true);
    expect(trafficCallOpts).not.toHaveProperty('isTTY');
    expect(trafficCallOpts).not.toHaveProperty('writeOut');
    expect(trafficCallOpts).not.toHaveProperty('spinnerFn');
    expect(trafficSpinnerActive).toBe(false);
    expect(spinnerEvents.some((e) => e.includes('ops traffic'))).toBe(false);
    expect(spinnerEvents.some((e) => e.includes('sys status'))).toBe(true);

    // Esc/cancel during step confirmation exits cleanly
    const CANCEL = Symbol('cancel');
    await runGuide('disk-io-full', {
      noColor: true,
      isTTY: () => true,
      writeOut: () => {},
      confirmFn: (async () => CANCEL) as never,
      noteFn: () => {},
      outroFn: () => {},
      isCancelFn: (v) => v === CANCEL,
    });

    sysSpy.mockRestore();
    threatSpy.mockRestore();
    trafficSpy.mockRestore();
  });

  it('installs Docker on Ubuntu/Debian via execFile arrays and validates APT docker.list + keyring commands', async () => {
    const tmp = await makeTempDir();
    const daemonJsonPath = path.join(tmp, 'etc/docker/daemon.json');
    const aptSourcesListDir = path.join(tmp, 'etc/apt/sources.list.d');
    const aptKeyringsDir = path.join(tmp, 'etc/apt/keyrings');

    const runner = vi.fn<CommandRunner>(async (bin, args) => {
      if (bin === 'docker' && args[0] === '--version') {
        return okExec(bin, args, 'Docker version 27.3.1, build ce12230');
      }
      if (bin === 'docker' && args[0] === 'compose') {
        return okExec(bin, args, 'Docker Compose version v2.29.7');
      }
      return okExec(bin, args);
    });

    const res = await runInstallDocker({
      platform: makePlatform(),
      repoMirror: 'tuna',
      daemonJsonPath,
      aptSourcesListDir,
      aptKeyringsDir,
      arch: 'x64',
      runner,
      yes: true,
    });

    expect(res.summary).toContain('27.3.1');
    const listContent = await fs.readFile(path.join(aptSourcesListDir, 'docker.list'), 'utf8');
    expect(listContent).toContain('mirrors.tuna.tsinghua.edu.cn/docker-ce/linux/ubuntu jammy stable');
    expect(listContent).toContain(`signed-by=${path.join(aptKeyringsDir, 'docker.asc')}`);
  });

  it('handles distro source & cancellation in nginx, lts/* & cancellation in nvm, package install in python, and guide promptTarget', async () => {
    const tmp = await makeTempDir();

    // Nginx distro cancellation
    const nginxRunner = vi.fn<CommandRunner>();
    const nginxCancel = await runInstallNginx({
      source: 'distro',
      platform: makePlatform(),
      isPortAvailableFn: async () => true,
      runner: nginxRunner,
      confirm: async () => false,
    });
    expect((nginxCancel.data as { cancelled?: boolean }).cancelled).toBe(true);
    expect(nginxRunner).not.toHaveBeenCalled();

    // NVM lts/* dry-run and cancellation
    const nvmRunner = vi.fn<CommandRunner>();
    const nvmDry = await runInstallNvm({
      nodeVersion: 'lts/*',
      homeDir: tmp,
      profilePath: path.join(tmp, '.bashrc'),
      runner: nvmRunner,
      dryRun: true,
    });
    expect((nvmDry.data as { plannedCommands: string[] }).plannedCommands.join(' ')).toContain('lts/*');
    const nvmCancel = await runInstallNvm({
      nodeVersion: 'lts',
      homeDir: tmp,
      profilePath: path.join(tmp, '.bashrc'),
      runner: nvmRunner,
      confirm: async () => false,
    });
    expect((nvmCancel.data as { cancelled?: boolean }).cancelled).toBe(true);
    expect(nvmRunner).not.toHaveBeenCalled();

    // Python missing python3 live install via dnf
    const pipConfPath = path.join(tmp, 'etc/pip.conf');
    const pyRunner = vi.fn<CommandRunner>(async (bin, args) => {
      if (bin === 'python3') return okExec(bin, args, 'Python 3.11.8');
      if (bin === 'pip3') return okExec(bin, args, 'pip 23.3');
      return okExec(bin, args);
    });
    const pyRes = await runInstallPython({
      version: '3.11',
      pipMirror: 'tuna',
      pipConfPath,
      platform: makePlatform({ osId: 'rocky', distroFamily: 'rhel', pkgManager: 'dnf', isRoot: true }),
      commandExistsFn: async () => false,
      runner: pyRunner,
      yes: true,
    });
    expect(pyRes.summary).toContain('3.11.8');
    expect(pyRunner.mock.calls.some(([b, a]) => b === 'dnf' && a.includes('python3.11'))).toBe(true);

    // Guide port-unreachable interactive flow with promptTarget for net.probe
    const portsSpy = vi.spyOn(findCommandById('net.ports')!, 'run').mockResolvedValue({
      title: 'ports',
      summary: 'ok',
      data: {},
      findings: [],
      nextSteps: [],
    });
    const fwSpy = vi.spyOn(findCommandById('sec.fw')!, 'run').mockResolvedValue({
      title: 'fw',
      summary: 'ok',
      data: {},
      findings: [],
      nextSteps: [],
    });
    const probeSpy = vi.spyOn(findCommandById('net.probe')!, 'run').mockResolvedValue({
      title: 'probe',
      summary: 'ok',
      data: {},
      findings: [],
      nextSteps: [],
    });

    await runGuide('port-unreachable', {
      noColor: true,
      isTTY: () => true,
      writeOut: () => {},
      confirmFn: (async () => true) as never,
      textFn: (async () => '10.0.0.2:6379') as never,
      spinnerFn: () => ({ start: () => {}, stop: () => {} }),
      noteFn: () => {},
      outroFn: () => {},
      isCancelFn: () => false,
    });

    expect(portsSpy).toHaveBeenCalledTimes(1);
    expect(fwSpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'status' }));
    expect(probeSpy).toHaveBeenCalledWith(expect.anything(), '10.0.0.2:6379');

    portsSpy.mockRestore();
    fwSpy.mockRestore();
    probeSpy.mockRestore();
  });

  it('sets NVM_SOURCE in install.sh env and dry-run metadata, and rejects unsafe nvmSource overrides', async () => {
    const tmp = await makeTempDir();
    const runner = vi.fn<CommandRunner>(async (bin, args) => okExec(bin, args, 'v20.18.0'));

    await expect(
      runInstallNvm({
        nodeVersion: '20',
        nvmSource: 'https://bad.mirror/nvm.git;rm -rf /',
        homeDir: tmp,
        profilePath: path.join(tmp, '.bashrc'),
        runner,
        dryRun: true,
      }),
    ).rejects.toThrow(/NVM_SOURCE/i);

    const dryRes = await runInstallNvm({
      nodeVersion: '20',
      homeDir: tmp,
      profilePath: path.join(tmp, '.bashrc'),
      runner,
      dryRun: true,
    });
    const dryData = dryRes.data as { nvmSource?: string };
    expect(dryData.nvmSource).toBe('https://gitee.com/mirrors/nvm.git');
    expect(dryRes.findings.map((f) => f.detail).join('\n')).toContain('https://gitee.com/mirrors/nvm.git');

    await runInstallNvm({
      nodeVersion: '20',
      homeDir: tmp,
      profilePath: path.join(tmp, '.bashrc'),
      nvmDir: path.join(tmp, '.nvm'),
      runner,
      yes: true,
    });

    const installScriptCall = runner.mock.calls.find(
      ([bin, args]) => bin === 'bash' && args.length === 1 && args[0].endsWith('install.sh'),
    );
    expect(installScriptCall).toBeDefined();
    expect(installScriptCall![2]?.env?.NVM_SOURCE).toBe('https://gitee.com/mirrors/nvm.git');
    expect(installScriptCall![2]?.env?.NVM_NODEJS_ORG_MIRROR).toBe(NVM_NODEJS_ORG_MIRROR);

    const customRunner = vi.fn<CommandRunner>(async (bin, args) => okExec(bin, args, 'v20.18.0'));
    await runInstallNvm({
      nodeVersion: '20',
      nvmSource: 'https://mirror.example.com/nvm.git',
      homeDir: tmp,
      profilePath: path.join(tmp, '.bashrc'),
      nvmDir: path.join(tmp, '.nvm-custom'),
      runner: customRunner,
      yes: true,
    });
    const customCall = customRunner.mock.calls.find(
      ([bin, args]) => bin === 'bash' && args.length === 1 && args[0].endsWith('install.sh'),
    );
    expect(customCall?.[2]?.env?.NVM_SOURCE).toBe('https://mirror.example.com/nvm.git');
  });
});
