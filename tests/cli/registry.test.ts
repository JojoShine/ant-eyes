import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  TOP_GROUPS,
  COMMANDS,
  LEGACY_HINTS,
  getLegacyMigrationHint,
  getCommandsByGroup,
  findCommandById,
  findCommandByCliString,
  parseCliCommandString,
  formatCommandOutput,
} from '../../src/registry.js';
import {
  buildProgram,
  extractGlobalOptions,
  runCli,
  isMainModule,
} from '../../src/cli.js';
import {
  renderLiveStatusHeader,
  parseEntryArgsToOpts,
  type HeaderSnapshot,
} from '../../src/interactive.js';

const origNoColor = process.env.NO_COLOR;
const origIsTTY = process.stdout.isTTY;

afterEach(() => {
  if (origNoColor === undefined) {
    delete process.env.NO_COLOR;
  } else {
    process.env.NO_COLOR = origNoColor;
  }
  Object.defineProperty(process.stdout, 'isTTY', {
    value: origIsTTY,
    configurable: true,
    writable: true,
  });
});

describe('command registry (TOP_GROUPS, COMMANDS, helpers)', () => {
  it('registers exactly 5 top-level groups in spec order with Chinese titles and descriptions', () => {
    expect(TOP_GROUPS.map((g) => g.id)).toEqual(['sys', 'net', 'sec', 'install', 'ops']);
    for (const group of TOP_GROUPS) {
      expect(group.title.trim().length).toBeGreaterThan(0);
      expect(group.description.trim().length).toBeGreaterThan(0);
    }
  });

  it('wires stub-free sys commands with valid metadata and lookup helpers', () => {
    const sysCmds = getCommandsByGroup('sys');
    expect(sysCmds.map((c) => c.id)).toEqual([
      'sys.status',
      'sys.cron',
      'sys.time',
      'sys.disk',
      'sys.repo',
    ]);

    for (const entry of COMMANDS) {
      expect(entry.id).toBeTruthy();
      expect(entry.title.trim().length).toBeGreaterThan(0);
      expect(entry.description.trim().length).toBeGreaterThan(0);
      expect(['read', 'write']).toContain(entry.mode);
      expect(entry.command.startsWith('ant-eyes ')).toBe(true);
      expect(typeof entry.run).toBe('function');
    }

    expect(findCommandById('sys.status')?.mode).toBe('read');
    expect(findCommandById('sys.repo')?.mode).toBe('write');
    expect(findCommandByCliString('ant-eyes sys status')?.id).toBe('sys.status');
    expect(findCommandByCliString('ant-eyes sys repo --action check')?.id).toBe('sys.repo');
    expect(findCommandByCliString('sys disk --device /dev/sdb --mount /data')?.id).toBe('sys.disk');
    expect(findCommandByCliString('systemctl status nginx.service')).toBeUndefined();

    const parsed = parseCliCommandString('ant-eyes sys time --sync-now');
    expect(parsed?.entry.id).toBe('sys.time');
    expect(parsed?.args).toEqual(['--sync-now']);

    const cronQuoted = parseCliCommandString(
      'ant-eyes sys cron --action add --preset daily-2am --command "certbot renew -q"',
    );
    expect(cronQuoted?.entry.id).toBe('sys.cron');
    expect(cronQuoted?.args).toEqual([
      '--action',
      'add',
      '--preset',
      'daily-2am',
      '--command',
      'certbot renew -q',
    ]);
    const cronJumpOpts = parseEntryArgsToOpts(cronQuoted!.entry, cronQuoted!.args);
    expect(cronJumpOpts.positional).toEqual([]);
    expect(cronJumpOpts.opts).toEqual({
      action: 'add',
      preset: 'daily-2am',
      command: 'certbot renew -q',
    });

    const singleQuoted = parseCliCommandString(
      "ant-eyes sec rich --action add --kind custom --rule 'rule family=\"ipv4\" service name=\"https\" accept'",
    );
    expect(singleQuoted?.entry.id).toBe('sec.rich');
    expect(singleQuoted?.args).toEqual([
      '--action',
      'add',
      '--kind',
      'custom',
      '--rule',
      'rule family="ipv4" service name="https" accept',
    ]);
    const richJumpOpts = parseEntryArgsToOpts(singleQuoted!.entry, singleQuoted!.args);
    expect(richJumpOpts.opts).toEqual({
      action: 'add',
      kind: 'custom',
      rule: 'rule family="ipv4" service name="https" accept',
    });

    const netCmds = getCommandsByGroup('net');
    expect(netCmds.map((c) => c.id)).toEqual([
      'net.info',
      'net.arp',
      'net.ports',
      'net.probe',
    ]);
    expect(findCommandByCliString('ant-eyes net probe 127.0.0.1:80 --dns 8.8.8.8')?.id).toBe('net.probe');

    const secCmds = getCommandsByGroup('sec');
    expect(secCmds.map((c) => c.id)).toEqual([
      'sec.fw',
      'sec.rich',
      'sec.whitelist',
      'sec.acl',
      'sec.cert',
    ]);
    expect(findCommandByCliString('ant-eyes sec whitelist ban 1.2.3.4')?.id).toBe('sec.whitelist');
    expect(findCommandByCliString('ant-eyes sec fw --action open --port 80')?.id).toBe('sec.fw');
  });
});

describe('legacy v2/v3 command migration hints', () => {
  it('maps every legacy v2/v3 command to v4 equivalents', () => {
    expect(Object.keys(LEGACY_HINTS)).toEqual(
      expect.arrayContaining([
        'check --system',
        'check --network',
        'check --security',
        'check --firewall',
        'check',
        'manage firewall',
        'manage cron',
        'manage time',
        'manage disk',
        'manage performance',
        'certbot',
        'renew-cert',
        'manage-cert',
      ]),
    );

    expect(getLegacyMigrationHint(['check', '--system'])).toContain('ant-eyes sys status');
    const netHint = getLegacyMigrationHint(['check', '--network']);
    expect(netHint).toContain('ant-eyes net info');
    expect(netHint).toContain('ant-eyes net ports');

    const secHint = getLegacyMigrationHint(['check', '--security']);
    expect(secHint).toContain('ant-eyes ops audit');
    expect(secHint).toContain('ant-eyes ops threat');

    expect(getLegacyMigrationHint(['check', '--firewall'])).toContain('ant-eyes sec fw');

    const genericCheck = getLegacyMigrationHint(['check']);
    expect(genericCheck).toContain('sys status');
    expect(genericCheck).toContain('net info');
    expect(genericCheck).toContain('sec fw');
    expect(genericCheck).toContain('ops audit');

    expect(getLegacyMigrationHint(['manage', 'firewall'])).toContain('ant-eyes sec fw');
    expect(getLegacyMigrationHint(['manage', 'cron'])).toContain('ant-eyes sys cron');
    expect(getLegacyMigrationHint(['manage', 'time'])).toContain('ant-eyes sys time');
    expect(getLegacyMigrationHint(['manage', 'disk'])).toContain('ant-eyes sys disk');
    expect(getLegacyMigrationHint(['manage', 'performance'])).toContain('ant-eyes ops io');

    expect(getLegacyMigrationHint(['certbot'])).toContain('ant-eyes sec cert');
    expect(getLegacyMigrationHint(['renew-cert'])).toContain('ant-eyes sec cert');
    expect(getLegacyMigrationHint(['manage-cert'])).toContain('ant-eyes sec cert');
  });

  it('handles global flags alongside legacy commands and ignores modern v4 commands', () => {
    expect(getLegacyMigrationHint(['--no-color', 'check', '--system'])).toContain('ant-eyes sys status');
    expect(getLegacyMigrationHint(['sys', 'status'])).toBeNull();
    expect(getLegacyMigrationHint(['--help'])).toBeNull();
    expect(getLegacyMigrationHint([])).toBeNull();
  });
});

describe('CLI program builder and dispatch', () => {
  it('parses all global flags (--json, --dry-run, -y, --auto-install, --no-color)', async () => {
    const program = buildProgram({
      isTTY: () => true,
      onInteractiveHome: vi.fn(async () => {}),
    });
    program.exitOverride();

    await program.parseAsync([
      'node',
      'ant-eyes',
      '--json',
      '--dry-run',
      '-y',
      '--auto-install',
      '--no-color',
    ]);

    const parsed = extractGlobalOptions(program.opts());
    expect(parsed).toEqual({
      json: true,
      dryRun: true,
      yes: true,
      autoInstall: true,
      noColor: true,
    });
  });

  it('registers all 5 top-level groups and executes sys repo --dry-run and sys time --dry-run cleanly', async () => {
    const repoLines: string[] = [];
    const repoExit = await runCli(
      ['node', 'ant-eyes', 'sys', 'repo', '--dry-run', '--json'],
      {
        writeOut: (t) => repoLines.push(t),
        writeErr: () => {},
      },
    );
    expect(repoExit).toBe(0);
    const repoPayload = JSON.parse(repoLines.join('\n'));
    expect(repoPayload.data.action).toBe('check');

    const timeLines: string[] = [];
    const timeExit = await runCli(
      ['node', 'ant-eyes', 'sys', 'time', '--set-timezone', 'Asia/Shanghai', '--dry-run', '--json'],
      {
        writeOut: (t) => timeLines.push(t),
        writeErr: () => {},
      },
    );
    expect(timeExit).toBe(0);
    const timePayload = JSON.parse(timeLines.join('\n'));
    expect(timePayload.data.setTimezone).toBe('Asia/Shanghai');
    expect(timePayload.data.dryRun).toBe(true);
  });

  it('forwards sys repo (--action/--mirror/--load-offline/--restore), sys disk (--mount/--fs), and sys cron (--delete) flags accurately', async () => {
    const repoEntry = findCommandById('sys.repo')!;
    const repoSpy = vi.spyOn(repoEntry, 'run').mockResolvedValue({
      title: 'mock',
      summary: 'mock',
      data: {},
      findings: [],
      nextSteps: [],
    });

    await runCli(
      ['node', 'ant-eyes', 'sys', 'repo', '--action', 'switch', '--mirror', 'tuna', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(repoSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'switch', mirror: 'tuna', dryRun: true }),
    );

    await runCli(
      ['node', 'ant-eyes', 'sys', 'repo', '--load-offline', '/tmp/off-repo', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(repoSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ loadOffline: '/tmp/off-repo', dryRun: true }),
    );

    await runCli(
      ['node', 'ant-eyes', 'sys', 'repo', '--restore', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(repoSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ restore: true, dryRun: true }),
    );
    repoSpy.mockRestore();

    const diskEntry = findCommandById('sys.disk')!;
    const diskSpy = vi.spyOn(diskEntry, 'run').mockResolvedValue({
      title: 'mock',
      summary: 'mock',
      data: {},
      findings: [],
      nextSteps: [],
    });
    await runCli(
      ['node', 'ant-eyes', 'sys', 'disk', '--device', '/dev/sdb', '--mount', '/data', '--fs', 'xfs', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(diskSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ device: '/dev/sdb', mount: '/data', fs: 'xfs', dryRun: true }),
    );
    diskSpy.mockRestore();

    const cronEntry = findCommandById('sys.cron')!;
    const cronSpy = vi.spyOn(cronEntry, 'run').mockResolvedValue({
      title: 'mock',
      summary: 'mock',
      data: {},
      findings: [],
      nextSteps: [],
    });
    await runCli(
      ['node', 'ant-eyes', 'sys', 'cron', '--delete', '2', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(cronSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ delete: '2', dryRun: true }),
    );
    cronSpy.mockRestore();
    const cronOut: string[] = [];
    const cronCode = await runCli(
      ['node', 'ant-eyes', 'sys', 'cron', '--delete', '0', '--json'],
      { writeOut: (t) => cronOut.push(t), writeErr: () => {} },
    );
    expect(cronCode).toBe(0);
    expect(JSON.parse(cronOut.join('\n')).data.deleteIndex).toBe(0);

    const diskOut: string[] = [];
    const diskCode = await runCli(
      ['node', 'ant-eyes', 'sys', 'disk', '--device', '/dev/sdb', '--mount', '/boot/', '--fs', 'xfs', '--json'],
      { writeOut: (t) => diskOut.push(t), writeErr: () => {} },
    );
    expect(diskCode).toBe(0);
    expect(JSON.parse(diskOut.join('\n')).data.mountPoint).toBe('/boot');

    const probeEntry = findCommandById('net.probe')!;
    const probeSpy = vi.spyOn(probeEntry, 'run').mockResolvedValue({
      title: 'mock',
      summary: 'mock',
      data: {},
      findings: [],
      nextSteps: [],
    });
    const probeCode = await runCli(
      ['node', 'ant-eyes', 'net', 'probe', '127.0.0.1:80', '--dns', '8.8.8.8', '--json'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(probeCode).toBe(0);
    expect(probeSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ dns: '8.8.8.8', json: true }),
      '127.0.0.1:80',
    );
    probeSpy.mockRestore();

    const wlEntry = findCommandById('sec.whitelist')!;
    const wlSpy = vi.spyOn(wlEntry, 'run').mockResolvedValue({
      title: 'mock',
      summary: 'mock',
      data: {},
      findings: [],
      nextSteps: [],
    });
    const wlCode = await runCli(
      ['node', 'ant-eyes', 'sec', 'whitelist', 'ban', '1.2.3.4', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(wlCode).toBe(0);
    expect(wlSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ dryRun: true }),
      'ban',
      '1.2.3.4',
    );
    wlSpy.mockRestore();

    const fwEntry = findCommandById('sec.fw')!;
    const fwSpy = vi.spyOn(fwEntry, 'run').mockResolvedValue({
      title: 'mock',
      summary: 'mock',
      data: {},
      findings: [],
      nextSteps: [],
    });
    const fwCode = await runCli(
      ['node', 'ant-eyes', 'sec', 'fw', '--action', 'open', '--port', '8000-8010', '--proto', 'tcp', '--temporary', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(fwCode).toBe(0);
    expect(fwSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'open',
        port: '8000-8010',
        proto: 'tcp',
        temporary: true,
        dryRun: true,
      }),
    );
    fwSpy.mockRestore();

    const installCmds = getCommandsByGroup('install');
    expect(installCmds.map((c) => c.id)).toEqual([
      'install.ls',
      'install.manage',
      'install.redis',
      'install.postgresql',
      'install.mysql',
      'install.mongodb',
      'install.minio',
      'install.rustfs',
      'install.kafka',
      'install.rabbitmq',
      'install.docker',
      'install.nginx',
      'install.nvm',
      'install.python',
    ]);
    expect(findCommandById('guide')?.group).toBe('guide');

    const dockerEntry = findCommandById('install.docker')!;
    const dockerSpy = vi.spyOn(dockerEntry, 'run').mockResolvedValue({
      title: 'mock',
      summary: 'mock',
      data: {},
      findings: [],
      nextSteps: [],
    });
    const dockerCode = await runCli(
      ['node', 'ant-eyes', 'install', 'docker', '--version', '26.1.4', '--mirror', 'https://mirror.example.com', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(dockerCode).toBe(0);
    expect(dockerSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        version: '26.1.4',
        mirror: 'https://mirror.example.com',
        dryRun: true,
      }),
    );
    dockerSpy.mockRestore();

    const nginxEntry = findCommandById('install.nginx')!;
    const nginxSpy = vi.spyOn(nginxEntry, 'run').mockResolvedValue({
      title: 'mock',
      summary: 'mock',
      data: {},
      findings: [],
      nextSteps: [],
    });
    const nginxCode = await runCli(
      ['node', 'ant-eyes', 'install', 'nginx', '--source', 'official', '--version', '1.26', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(nginxCode).toBe(0);
    expect(nginxSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: 'official',
        version: '1.26',
        dryRun: true,
      }),
    );
    nginxSpy.mockRestore();

    const nvmEntry = findCommandById('install.nvm')!;
    const nvmSpy = vi.spyOn(nvmEntry, 'run').mockResolvedValue({
      title: 'mock',
      summary: 'mock',
      data: {},
      findings: [],
      nextSteps: [],
    });
    const nvmCode = await runCli(
      ['node', 'ant-eyes', 'install', 'nvm', '--node-version', '20', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(nvmCode).toBe(0);
    expect(nvmSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        nodeVersion: '20',
        dryRun: true,
      }),
    );
    nvmSpy.mockRestore();

    const pyEntry = findCommandById('install.python')!;
    const pySpy = vi.spyOn(pyEntry, 'run').mockResolvedValue({
      title: 'mock',
      summary: 'mock',
      data: {},
      findings: [],
      nextSteps: [],
    });
    const pyCode = await runCli(
      ['node', 'ant-eyes', 'install', 'python', '--version', '3.11', '--pip-mirror', 'tuna', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(pyCode).toBe(0);
    expect(pySpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        version: '3.11',
        pipMirror: 'tuna',
        dryRun: true,
      }),
    );
    pySpy.mockRestore();

    const guideOut: string[] = [];
    const guideCode = await runCli(
      ['node', 'ant-eyes', 'guide', 'port-unreachable', '--json'],
      { isTTY: () => false, writeOut: (t) => guideOut.push(t), writeErr: () => {} },
    );
    expect(guideCode).toBe(0);
    expect(JSON.parse(guideOut.join('\n')).id).toBe('port-unreachable');
    const redisEntry = findCommandById('install.redis')!;
    const redisSpy = vi.spyOn(redisEntry, 'run').mockResolvedValue({
      title: 'mock',
      summary: 'mock',
      data: {},
      findings: [],
      nextSteps: [],
    });
    const redisCode = await runCli(
      ['node', 'ant-eyes', '--no-color', 'install', 'redis', '--version', '7.2-alpine', '--port', '16379', '--dry-run'],
      { writeOut: () => {}, writeErr: () => {} },
    );
    expect(redisCode).toBe(0);
    expect(redisSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        version: '7.2-alpine',
        port: '16379',
        dryRun: true,
        noColor: true,
      }),
    );
    redisSpy.mockRestore();

    // Verify formatSecFwTable does NOT emit bogus status table on write dry-run or cancellation
    const dryOut = formatCommandOutput(
      fwEntry,
      {
        title: '防火墙放行端口 80/tcp (sec fw)',
        summary: '[DRY-RUN] 预览放行端口 80/tcp (firewalld)',
        data: {
          engine: 'firewalld',
          action: 'open',
          port: '80',
          proto: 'tcp',
          permanent: true,
          dryRun: true,
          plannedCommands: ['firewall-cmd --permanent --add-port=80/tcp'],
          executedCommands: ['firewall-cmd --permanent --add-port=80/tcp'],
        },
        findings: [{ severity: 'ok', title: '演练就绪', detail: 'ok' }],
        nextSteps: [],
      },
      { noColor: true },
    );
    expect(dryOut).not.toContain('未激活');
    expect(dryOut).not.toContain('富规则数');

    const statusOut = formatCommandOutput(
      fwEntry,
      {
        title: '防火墙状态总览 (sec fw)',
        summary: 'firewalld (运行中)',
        data: {
          engine: 'firewalld',
          active: true,
          zone: 'public',
          policy: 'default',
          ports: ['80/tcp'],
          services: ['ssh'],
          richRuleCount: 1,
          richRules: [],
          selinux: null,
          apparmor: null,
          rawRules: [],
        },
        findings: [],
        nextSteps: [],
      },
      { noColor: true },
    );
    expect(statusOut).toContain('防火墙引擎');
    expect(statusOut).toContain('运行中');

    // Verify formatInstallComposeTable shows failed (exit N) rather than 'deployed' when docker compose up -d fails
    const failedComposeOut = formatCommandOutput(
      redisEntry,
      {
        title: '部署 Redis (redis-6379)',
        summary: 'Compose 启动失败 (exit=1)',
        data: {
          service: 'redis',
          instanceName: 'redis-6379',
          imageRef: 'redis:7.4-alpine',
          port: 6379,
          bindHost: '127.0.0.1',
          memLimit: '512m',
          dir: '/opt/ant-eyes/services/redis-6379',
          passwordLocation: '/opt/ant-eyes/services/redis-6379/.env',
          exitCode: 1,
          stderr: 'pull access denied',
        },
        findings: [{ severity: 'crit', title: 'docker compose up -d 执行失败', detail: 'pull access denied' }],
        nextSteps: [],
      },
      { noColor: true },
    );
    expect(failedComposeOut).toContain('failed (exit 1)');
    expect(failedComposeOut).not.toContain('deployed');
  });

  it('displays help cleanly with exit code 0 and rejects unknown subcommands with non-zero exit code', async () => {
    const helpOut: string[] = [];
    const helpCode = await runCli(['node', 'ant-eyes', '--help'], {
      writeOut: (t) => helpOut.push(t),
      writeErr: () => {},
    });
    expect(helpCode).toBe(0);
    const helpText = helpOut.join('\n');
    for (const group of TOP_GROUPS) {
      expect(helpText).toContain(group.id);
    }
    expect(helpText).toContain('--json');
    expect(helpText).toContain('--dry-run');
    expect(helpText).toContain('--auto-install');

    const errOut: string[] = [];
    const errCode = await runCli(['node', 'ant-eyes', 'nonexistent-cmd'], {
      writeOut: () => {},
      writeErr: (t) => errOut.push(t),
    });
    expect(errCode).not.toBe(0);
  });

  it('prints legacy migration hint and exits with code 0', async () => {
    const out: string[] = [];
    const exitCode = await runCli(['node', 'ant-eyes', 'check', '--system'], {
      writeOut: (t) => out.push(t),
      writeErr: () => {},
    });

    expect(exitCode).toBe(0);
    expect(out.join('\n')).toContain('ant-eyes sys status');
  });

  it('launches interactive home on TTY with no subcommand and prints help on non-TTY without hanging', async () => {
    const onHome = vi.fn(async () => {});
    const ttyExit = await runCli(['node', 'ant-eyes', '--no-color'], {
      isTTY: () => true,
      onInteractiveHome: onHome,
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(ttyExit).toBe(0);
    expect(onHome).toHaveBeenCalledTimes(1);
    expect(onHome).toHaveBeenCalledWith(expect.objectContaining({ noColor: true }));

    const nonTtyOut: string[] = [];
    const nonTtyHome = vi.fn(async () => {});
    const nonTtyExit = await runCli(['node', 'ant-eyes'], {
      isTTY: () => false,
      onInteractiveHome: nonTtyHome,
      writeOut: (t) => nonTtyOut.push(t),
      writeErr: () => {},
    });
    expect(nonTtyExit).toBe(0);
    expect(nonTtyHome).not.toHaveBeenCalled();
    expect(nonTtyOut.join('\n')).toContain('ant-eyes');
  });

  it('does not detect vitest runner as main module', () => {
    expect(isMainModule(import.meta.url, '/tmp/vitest-worker.js')).toBe(false);
  });
});

describe('live status header rendering', () => {
  const baseSnapshot: HeaderSnapshot = {
    hostname: 'web-prod-01',
    osName: 'Ubuntu 22.04',
    kernel: '5.15.0-91-generic',
    primaryIp: '10.0.1.25',
    cpuPercent: 32,
    memPercent: 84,
    diskPercent: 93,
    isRoot: true,
  };

  it('formats hostname, OS/kernel, IP, CPU/Mem/Disk badges, and root/user badge on a single line without ANSI when noColor is true', () => {
    const header = renderLiveStatusHeader(baseSnapshot, { noColor: true });
    expect(header).not.toContain('\n');
    expect(header).not.toContain('\x1b[');
    expect(header).toContain('web-prod-01');
    expect(header).toContain('Ubuntu 22.04');
    expect(header).toContain('5.15.0-91-generic');
    expect(header).toContain('10.0.1.25');
    expect(header).toContain('32%');
    expect(header).toContain('OK');
    expect(header).toContain('84%');
    expect(header).toContain('WARN');
    expect(header).toContain('93%');
    expect(header).toContain('CRIT');
    expect(header).toContain('root');

    const nonRootHeader = renderLiveStatusHeader({ ...baseSnapshot, isRoot: false }, { noColor: true });
    expect(nonRootHeader).toContain('普通用户');
  });

  it('respects NO_COLOR env var and emits ANSI badges on TTY when colors are enabled', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true });
    delete process.env.NO_COLOR;

    const colored = renderLiveStatusHeader(baseSnapshot);
    expect(colored).toContain('\x1b[');

    process.env.NO_COLOR = '1';
    const uncolored = renderLiveStatusHeader(baseSnapshot);
    expect(uncolored).not.toContain('\x1b[');
  });
});
