import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandRunner, ExecResult } from '../../../src/core/types.js';
import {
  DEFAULT_SERVICES_ROOT,
  generateStrongPassword,
  isPortAvailable,
  parseDotEnv,
  quoteEnvValue,
  validateInstanceName,
} from '../../../src/modules/install/common.js';
import {
  COMPOSE_SERVICES,
  renderComposeBundle,
  type ComposeServiceName,
} from '../../../src/modules/install/compose/templates.js';
import {
  runInstallCompose,
  runInstallLs,
  runInstallManage,
} from '../../../src/modules/install/compose/engine.js';
import { runCli } from '../../../src/cli.js';
import { findCommandById } from '../../../src/registry.js';

const tempDirs: string[] = [];
const openServers: net.Server[] = [];

async function makeTempDir(prefix = 'ant-eyes-install-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function bindEphemeralPort(host = '127.0.0.1'): Promise<{ port: number; server: net.Server }> {
  const server = net.createServer();
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port');
  }
  return { port: addr.port, server };
}

async function findFreeEphemeralPort(host = '127.0.0.1'): Promise<number> {
  const { port, server } = await bindEphemeralPort(host);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function findTwoFreeConsecutivePorts(host = '127.0.0.1'): Promise<[number, number]> {
  const startPort = 20000 + Math.floor(Math.random() * 25000);
  for (let offset = 0; offset < 500; offset += 2) {
    const base = startPort + offset;
    if (base < 65000 && (await isPortAvailable(base, host)) && (await isPortAvailable(base + 1, host))) {
      return [base, base + 1];
    }
  }
  throw new Error('Unable to find two free consecutive ephemeral ports');
}

function okResult(bin: string, args: string[], stdout = ''): ExecResult {
  return {
    code: 0,
    stdout,
    stderr: '',
    command: `${bin} ${args.join(' ')}`,
    dryRun: false,
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => {
      if (!srv.listening) {
        resolve();
        return;
      }
      srv.close(() => resolve());
    });
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('install common helpers', () => {
  it('exposes DEFAULT_SERVICES_ROOT, safe password generation, .env quoting, and strict instance name validation', () => {
    expect(DEFAULT_SERVICES_ROOT).toBe('/opt/ant-eyes/services');

    const pwDefault = generateStrongPassword();
    expect(pwDefault).toHaveLength(20);
    expect(pwDefault).not.toMatch(/[\s'"`\\$\0]/);

    const pw32 = generateStrongPassword(32);
    expect(pw32).toHaveLength(32);
    expect(pw32).not.toBe(pwDefault);
    expect(() => generateStrongPassword(0)).toThrow();
    expect(() => generateStrongPassword(-5)).toThrow();

    expect(quoteEnvValue('Ab$#12!xyz')).toBe("'Ab$#12!xyz'");
    expect(quoteEnvValue("a'b")).toBe('"a\'b"');
    expect(quoteEnvValue('p@ss\'w"o$r\\d')).toBe('"p@ss\'w\\"o\\$r\\\\d"');
    expect(parseDotEnv(`SECRET=${quoteEnvValue('p@ss\'w"o$r\\d')}`).SECRET).toBe('p@ss\'w"o$r\\d');
    expect(() => quoteEnvValue('bad\nline')).toThrow();
    expect(() => quoteEnvValue('bad\0null')).toThrow();

    const apostropheBundle = renderComposeBundle('redis', {
      password: "p@ss'w$1\"x",
    });
    expect(apostropheBundle.envContent).not.toContain("'\\''");
    expect(parseDotEnv(apostropheBundle.envContent).REDIS_PASSWORD).toBe("p@ss'w$1\"x");

    expect(validateInstanceName('redis-6379')).toBe(true);
    expect(validateInstanceName('my_pg.1')).toBe(true);
    expect(validateInstanceName('../etc')).toBe(false);
    expect(validateInstanceName('foo/bar')).toBe(false);
    expect(validateInstanceName('foo..bar')).toBe(false);
    expect(validateInstanceName('..')).toBe(false);
    expect(validateInstanceName('')).toBe(false);
    expect(validateInstanceName('a'.repeat(65))).toBe(false);
  });

  it('detects available and occupied ports across 127.0.0.1 and 0.0.0.0', async () => {
    const bound = await bindEphemeralPort('127.0.0.1');
    expect(await isPortAvailable(bound.port, '127.0.0.1')).toBe(false);
    expect(await isPortAvailable(bound.port, '0.0.0.0')).toBe(false);

    await new Promise<void>((resolve) => bound.server.close(() => resolve()));
    expect(await isPortAvailable(bound.port, '127.0.0.1')).toBe(true);
  });
});

describe('compose templates (8 versioned middlewares)', () => {
  const ALL_SERVICES: readonly ComposeServiceName[] = [
    'redis',
    'postgresql',
    'mysql',
    'mongodb',
    'minio',
    'rustfs',
    'kafka',
    'rabbitmq',
  ];

  it('renders valid Compose v2 bundles with version, mem_limit, log cap, and normalized registry prefix for all 8 middlewares', () => {
    for (const svc of ALL_SERVICES) {
      const out = renderComposeBundle(svc, {
        version: 'custom-1.2.3',
        port: 19000,
        bindHost: '127.0.0.1',
        memLimit: '512m',
        password: 'Ab$#12!xyz',
        registryPrefix: 'registry.cn-hangzhou.aliyuncs.com/ns/',
      });
      expect(out.composeYaml).toContain('registry.cn-hangzhou.aliyuncs.com/ns/');
      expect(out.composeYaml).not.toContain('ns//');
      expect(out.composeYaml).toContain(':custom-1.2.3');
      expect(out.composeYaml).toContain('max-size: "20m"');
      expect(out.composeYaml).toContain('max-file: "3"');
      expect(out.composeYaml).toContain('mem_limit: 512m');
      expect(out.composeYaml).toContain('restart: unless-stopped');
      expect(out.composeYaml).toContain('healthcheck:');
      expect(out.composeYaml).toContain('./data:');
      expect(out.composeYaml).not.toContain('Ab$#12!xyz');
      expect(out.envContent).toContain("'Ab$#12!xyz'");
      expect(out.readmeContent).toContain('docker compose');
      expect(out.readmeContent).toContain('.env');
      expect(out.readmeContent).not.toContain('Ab$#12!xyz');
    }
  });

  it('includes service-specific defaults, Kafka KRaft CLUSTER_ID, dual ports for MinIO/RustFS/RabbitMQ, and MySQL my.cnf', () => {
    expect(Object.keys(COMPOSE_SERVICES)).toHaveLength(8);
    expect(COMPOSE_SERVICES.redis.recommendedVersions).toEqual(['7.4-alpine', '7.2-alpine', '6.2-alpine']);
    expect(COMPOSE_SERVICES.postgresql.defaultPort).toBe(5432);
    expect(COMPOSE_SERVICES.mysql.defaultPort).toBe(3306);
    expect(COMPOSE_SERVICES.mongodb.defaultPort).toBe(27017);

    const redis = renderComposeBundle('redis', {});
    expect(redis.composeYaml).toContain('--appendonly yes');
    expect(redis.composeYaml).toContain('--requirepass');
    expect(redis.composeYaml).toContain('redis-cli');

    const pg = renderComposeBundle('postgresql', {});
    expect(pg.composeYaml).toContain('pg_isready');
    expect(pg.composeYaml).toContain('UTF8');

    const mysql = renderComposeBundle('mysql', {});
    expect(mysql.extraFiles?.['conf/my.cnf']).toContain('utf8mb4');
    expect(mysql.composeYaml).toContain('./conf/my.cnf:/etc/mysql/conf.d/my.cnf');
    expect(mysql.composeYaml).toContain('mysqladmin ping');

    const mongo = renderComposeBundle('mongodb', {});
    expect(mongo.composeYaml).toContain('MONGO_INITDB_ROOT_USERNAME');
    expect(mongo.composeYaml).toContain('MONGO_INITDB_ROOT_PASSWORD');

    const minio = renderComposeBundle('minio', {});
    expect(minio.secondaryPort).toBe(9001);
    expect(minio.composeYaml).toContain('127.0.0.1:9000:9000');
    expect(minio.composeYaml).toContain('127.0.0.1:9001:9001');

    const rustfs = renderComposeBundle('rustfs', { port: 19100 });
    expect(rustfs.secondaryPort).toBe(19101);
    expect(rustfs.composeYaml).toContain('127.0.0.1:19100:9000');
    expect(rustfs.composeYaml).toContain('127.0.0.1:19101:9001');

    const kafka = renderComposeBundle('kafka', { advertisedHost: '10.0.0.5' });
    expect(kafka.composeYaml).not.toContain('zookeeper');
    expect(kafka.composeYaml).toContain('KAFKA_PROCESS_ROLES');
    expect(kafka.composeYaml).toContain('CLUSTER_ID');
    expect(kafka.envContent).toContain("'10.0.0.5'");
    const clusterMatch = /KAFKA_CLUSTER_ID='([A-Za-z0-9_-]{22})'/.exec(kafka.envContent);
    expect(clusterMatch).not.toBeNull();

    const rabbitDefault = renderComposeBundle('rabbitmq', {});
    expect(rabbitDefault.secondaryPort).toBe(15672);
    expect(rabbitDefault.composeYaml).toContain('127.0.0.1:5672:5672');
    expect(rabbitDefault.composeYaml).toContain('127.0.0.1:15672:15672');

    const rabbitHighPort = renderComposeBundle('rabbitmq', { port: 60000 });
    expect(rabbitHighPort.secondaryPort).toBeGreaterThanOrEqual(1);
    expect(rabbitHighPort.secondaryPort).toBeLessThanOrEqual(65535);
    expect(rabbitHighPort.secondaryPort).not.toBe(60000);
  });

  it('rejects invalid tags, ports, bindHost, memLimit, and registryPrefix', () => {
    expect(() => renderComposeBundle('redis', { version: '7.2;rm -rf /' })).toThrow();
    expect(() => renderComposeBundle('redis', { port: 0 })).toThrow();
    expect(() => renderComposeBundle('redis', { port: 70000 })).toThrow();
    expect(() => renderComposeBundle('redis', { bindHost: '127.0.0.1/24' })).toThrow();
    expect(() => renderComposeBundle('redis', { bindHost: 'bad host' })).toThrow();
    expect(() => renderComposeBundle('redis', { memLimit: '0m' })).toThrow();
    expect(() => renderComposeBundle('redis', { memLimit: '512mb' })).toThrow();
    expect(() => renderComposeBundle('redis', { registryPrefix: 'https://hub.docker.com/ns' })).toThrow();
    expect(() => renderComposeBundle('redis', { registryPrefix: 'registry.example.com/a//b' })).toThrow();
  });
});

describe('compose deployment engine, ls, and manage', () => {
  it('aborts compose deployment before writing files if target port is already bound', async () => {
    const tmpRoot = await makeTempDir();
    const targetDir = path.join(tmpRoot, 'redis-occupied');
    const bound = await bindEphemeralPort('127.0.0.1');

    await expect(
      runInstallCompose('redis', {
        port: bound.port,
        dir: targetDir,
        dryRun: false,
        yes: true,
        commandExistsFn: async () => true,
        runner: vi.fn(async (bin, args) => okResult(bin, args)),
      }),
    ).rejects.toThrow(/port|端口|conflict|占用/i);

    await expect(fs.access(targetDir)).rejects.toThrow();
  });

  it('aborts deployment before writing files if secondary console port is already bound', async () => {
    const tmpRoot = await makeTempDir();
    const targetDir = path.join(tmpRoot, 'minio-occupied');
    const [primaryPort, secondaryPort] = await findTwoFreeConsecutivePorts('127.0.0.1');
    const occupiedSecondary = net.createServer();
    openServers.push(occupiedSecondary);
    await new Promise<void>((resolve, reject) => {
      occupiedSecondary.once('error', reject);
      occupiedSecondary.listen(secondaryPort, '127.0.0.1', () => resolve());
    });

    await expect(
      runInstallCompose('minio', {
        port: primaryPort,
        dir: targetDir,
        dryRun: false,
        yes: true,
        commandExistsFn: async () => true,
        runner: vi.fn(async (bin, args) => okResult(bin, args)),
      }),
    ).rejects.toThrow(/port|端口|conflict|占用/i);

    await expect(fs.access(targetDir)).rejects.toThrow();
  });

  it('writes docker-compose.yml, .env (0600), extraFiles, README.txt, runs compose up -d, and polls healthcheck without leaking password', async () => {
    const tmpRoot = await makeTempDir();
    const targetDir = path.join(tmpRoot, 'mysql-custom');
    const port = await findFreeEphemeralPort('127.0.0.1');
    const secret = 'MySecret$#2026!';

    let psCount = 0;
    const executed: string[] = [];
    const runner: CommandRunner = async (bin, args) => {
      executed.push(`${bin} ${args.join(' ')}`);
      if (args.includes('version')) {
        return okResult(bin, args, 'Docker Compose version v2.29.1');
      }
      if (args.includes('up')) {
        return okResult(bin, args, 'Container started');
      }
      if (args.includes('ps')) {
        psCount++;
        const health = psCount >= 2 ? 'healthy' : 'starting';
        return okResult(
          bin,
          args,
          JSON.stringify([{ Service: 'mysql', State: 'running', Health: health }]),
        );
      }
      return okResult(bin, args);
    };

    const confirmPrompts: string[] = [];
    const res = await runInstallCompose('mysql', {
      version: '8.4',
      port,
      dir: targetDir,
      password: secret,
      registryPrefix: 'mirror.ccs.tencentyun.com/library/',
      dryRun: false,
      confirm: async (msg) => {
        confirmPrompts.push(msg);
        return true;
      },
      commandExistsFn: async (bin) => bin === 'docker',
      runner,
      pollIntervalMs: 1,
      maxWaitMs: 500,
    });

    expect(confirmPrompts).toHaveLength(1);
    expect(confirmPrompts[0]).toContain('docker compose');
    expect(confirmPrompts[0]).not.toContain(secret);

    const envStat = await fs.stat(path.join(targetDir, '.env'));
    expect(envStat.mode & 0o777).toBe(0o600);

    const envRaw = await fs.readFile(path.join(targetDir, '.env'), 'utf8');
    expect(envRaw).toContain(`'${secret}'`);

    const composeRaw = await fs.readFile(path.join(targetDir, 'docker-compose.yml'), 'utf8');
    expect(composeRaw).toContain('mirror.ccs.tencentyun.com/library/mysql:8.4');
    expect(composeRaw).not.toContain('library//');
    expect(composeRaw).not.toContain(secret);

    const myCnfRaw = await fs.readFile(path.join(targetDir, 'conf', 'my.cnf'), 'utf8');
    expect(myCnfRaw).toContain('utf8mb4');

    const dataDirStat = await fs.stat(path.join(targetDir, 'data'));
    expect(dataDirStat.isDirectory()).toBe(true);

    expect(executed.some((c) => c.includes('up -d'))).toBe(true);
    expect(psCount).toBeGreaterThanOrEqual(2);

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(secret);
    expect(res.findings.some((f) => f.severity === 'ok')).toBe(true);
  });

  it('aborts cleanly with ant-eyes install docker hint when docker is missing under !dryRun, and previews under dryRun', async () => {
    const tmpRoot = await makeTempDir();
    const targetDir = path.join(tmpRoot, 'redis-nodocker');
    const port = await findFreeEphemeralPort('127.0.0.1');

    const abortRes = await runInstallCompose('redis', {
      port,
      dir: targetDir,
      dryRun: false,
      yes: true,
      commandExistsFn: async () => false,
    });
    expect(abortRes.findings.some((f) => f.severity === 'crit')).toBe(true);
    expect(abortRes.nextSteps.some((s) => s.command === 'ant-eyes install docker')).toBe(true);
    await expect(fs.access(targetDir)).rejects.toThrow();

    const dryRes = await runInstallCompose('redis', {
      version: '7.2-alpine',
      port,
      dir: targetDir,
      password: 'DrySecret$99',
      dryRun: true,
      commandExistsFn: async () => false,
    });
    expect(JSON.stringify(dryRes)).not.toContain('DrySecret$99');
    expect(dryRes.findings.some((f) => f.detail.includes('redis:7.2-alpine'))).toBe(true);
    expect(dryRes.findings.some((f) => f.detail.includes('.env'))).toBe(true);
    expect(dryRes.findings.some((f) => f.detail.includes('docker compose'))).toBe(true);
    await expect(fs.access(targetDir)).rejects.toThrow();

    // Consent declined under !dryRun leaves targetDir untouched
    const declinedRes = await runInstallCompose('redis', {
      port,
      dir: targetDir,
      dryRun: false,
      confirm: async () => false,
      commandExistsFn: async () => true,
      runner: async (bin, args) => okResult(bin, args),
    });
    expect((declinedRes.data as { cancelled?: boolean }).cancelled).toBe(true);
    await expect(fs.access(targetDir)).rejects.toThrow();

    // Unsafe target directory rejected before doing anything
    await expect(
      runInstallCompose('redis', { port, dir: '/opt/../escape', dryRun: true }),
    ).rejects.toThrow();
    await expect(
      runInstallCompose('redis', { port, dir: '/', dryRun: true }),
    ).rejects.toThrow();
  });

  it('aborts deployment without overwriting pre-existing .env or docker-compose.yml in a stopped instance directory', async () => {
    const tmpRoot = await makeTempDir();
    const instDir = path.join(tmpRoot, 'mysql-3306');
    await fs.mkdir(instDir, { recursive: true });
    const port = await findFreeEphemeralPort('127.0.0.1');

    const originalSecret = 'Original$ecret!123';
    const existingBundle = renderComposeBundle('mysql', {
      version: '8.4',
      port,
      password: originalSecret,
      instanceName: 'mysql-3306',
      serviceDir: instDir,
    });
    const envPath = path.join(instDir, '.env');
    await fs.writeFile(path.join(instDir, 'docker-compose.yml'), existingBundle.composeYaml, 'utf8');
    await fs.writeFile(envPath, existingBundle.envContent, { encoding: 'utf8', mode: 0o600 });

    const runnerCalls: string[] = [];
    const runner: CommandRunner = async (bin, args) => {
      runnerCalls.push(`${bin} ${args.join(' ')}`);
      return okResult(bin, args);
    };

    const dryWarnRes = await runInstallCompose('mysql', {
      version: '8.4',
      port,
      dir: instDir,
      dryRun: true,
      commandExistsFn: async () => true,
      runner,
    });
    expect(dryWarnRes.findings.some((f) => f.severity === 'warn' && f.detail.includes('.env'))).toBe(true);

    const abortRes = await runInstallCompose('mysql', {
      version: '8.4',
      port,
      dir: instDir,
      dryRun: false,
      yes: true,
      commandExistsFn: async () => true,
      runner,
    });
    expect(abortRes.findings.some((f) => f.severity === 'crit')).toBe(true);
    expect(abortRes.nextSteps.some((s) => s.command.includes('ant-eyes install manage mysql-3306 --action up'))).toBe(true);
    expect(runnerCalls.some((c) => c.includes('up -d'))).toBe(false);

    const envAfter = await fs.readFile(envPath, 'utf8');
    expect(envAfter).toContain(`'${originalSecret}'`);
  });

  it('preserves --bind-host, --mem-limit, and --advertised-host in dry-run nextSteps command', async () => {
    const tmpRoot = await makeTempDir();
    const targetDir = path.join(tmpRoot, 'kafka-custom');
    const port = await findFreeEphemeralPort('127.0.0.1');

    const dryRes = await runInstallCompose('kafka', {
      version: '3.9.0',
      port,
      dir: targetDir,
      bindHost: '0.0.0.0',
      memLimit: '2g',
      advertisedHost: '10.0.0.8',
      registryPrefix: 'registry.example.com/ns/',
      dryRun: true,
      commandExistsFn: async () => false,
    });

    const nextCmd = dryRes.nextSteps[0]?.command ?? '';
    expect(nextCmd).toContain(`ant-eyes install kafka --version 3.9.0 --port ${port} --dir ${targetDir}`);
    expect(nextCmd).toContain('--bind-host 0.0.0.0');
    expect(nextCmd).toContain('--mem-limit 2g');
    expect(nextCmd).toContain('--advertised-host 10.0.0.8');
    expect(nextCmd).toContain('--registry-prefix registry.example.com/ns');
  });

  it('lists deployed instances via runInstallLs and validates/runs runInstallManage cleanly', async () => {
    const tmpRoot = await makeTempDir();
    const instDir = path.join(tmpRoot, 'redis-6379');
    await fs.mkdir(instDir, { recursive: true });
    await fs.mkdir(path.join(tmpRoot, 'not-a-compose-dir'), { recursive: true });

    const bundle = renderComposeBundle('redis', {
      version: '7.2-alpine',
      port: 6379,
      password: 'SuperSecret!Value',
    });
    await fs.writeFile(path.join(instDir, 'docker-compose.yml'), bundle.composeYaml, 'utf8');
    await fs.writeFile(path.join(instDir, '.env'), bundle.envContent, { encoding: 'utf8', mode: 0o600 });

    const lsRunner: CommandRunner = async (bin, args) => {
      if (args.includes('ps')) {
        return okResult(
          bin,
          args,
          JSON.stringify([{ Service: 'redis', State: 'running', Health: 'healthy' }]),
        );
      }
      return okResult(bin, args);
    };

    const lsRes = await runInstallLs({
      servicesRoot: tmpRoot,
      commandExistsFn: async () => true,
      runner: lsRunner,
    });
    expect(JSON.stringify(lsRes)).not.toContain('SuperSecret!Value');
    const lsData = lsRes.data as {
      instances: { instance: string; image: string; ports: string[]; status: string; health: string }[];
    };
    expect(lsData.instances).toHaveLength(1);
    expect(lsData.instances[0]).toMatchObject({
      instance: 'redis-6379',
      image: 'redis:7.2-alpine',
      ports: ['127.0.0.1:6379:6379'],
      status: 'running',
      health: 'healthy',
    });

    // Reject path traversal in runInstallManage
    await expect(
      runInstallManage('../etc', { action: 'logs', servicesRoot: tmpRoot, dryRun: true }),
    ).rejects.toThrow();
    await expect(
      runInstallManage('foo/bar', { action: 'restart', servicesRoot: tmpRoot, dryRun: true }),
    ).rejects.toThrow();

    // Dry-run manage works without mutating
    const dryManage = await runInstallManage('redis-6379', {
      action: 'restart',
      servicesRoot: tmpRoot,
      dryRun: true,
    });
    expect(dryManage.data).toMatchObject({
      instance: 'redis-6379',
      action: 'restart',
      dryRun: true,
    });

    // Cancelled mutating action without yes/confirm
    const cancelled = await runInstallManage('redis-6379', {
      action: 'down',
      servicesRoot: tmpRoot,
      commandExistsFn: async () => true,
      runner: async (bin, args) => okResult(bin, args),
      confirm: async () => false,
    });
    expect((cancelled.data as { cancelled?: boolean }).cancelled).toBe(true);

    // Read-only logs succeeds without confirm
    const logsRes = await runInstallManage('redis-6379', {
      action: 'logs',
      servicesRoot: tmpRoot,
      commandExistsFn: async () => true,
      runner: async (bin, args) => okResult(bin, args, 'Ready to accept connections'),
    });
    expect(logsRes.findings.some((f) => f.detail.includes('Ready to accept connections'))).toBe(true);
  });

  it('registers all 10 install commands in registry and runs CLI install redis --version 7.2-alpine --dry-run cleanly', async () => {
    for (const id of [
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
    ]) {
      expect(findCommandById(id)).toBeDefined();
    }

    const out: string[] = [];
    const exitCode = await runCli(
      ['node', 'ant-eyes', 'install', 'redis', '--version', '7.2-alpine', '--dry-run', '--no-color'],
      {
        writeOut: (t) => out.push(t),
        writeErr: (t) => out.push(t),
      },
    );
    expect(exitCode).toBe(0);
    const joined = out.join('\n');
    expect(joined).toContain('redis:7.2-alpine');
    expect(joined).toContain('docker-compose.yml');
    expect(joined).toContain('.env');
    expect(joined).toContain('docker compose');

    // Root --version still prints CLI version 4.0.0
    const verOut: string[] = [];
    const verCode = await runCli(['node', 'ant-eyes', '--version'], {
      writeOut: (t) => verOut.push(t),
      writeErr: () => {},
    });
    expect(verCode).toBe(0);
    expect(verOut.join('\n')).toContain('4.0.0');
  });

  it('redacts auto-generated passwords from docker compose up -d failure stdout/stderr', async () => {
    const tmpRoot = await makeTempDir();
    const targetDir = path.join(tmpRoot, 'redis-fail');
    const port = await findFreeEphemeralPort('127.0.0.1');
    let leakedSecretFromEnv = '';

    const runner: CommandRunner = async (bin, args) => {
      if (args.includes('version')) {
        return okResult(bin, args, 'Docker Compose version v2.29.1');
      }
      if (args.includes('up')) {
        const envRaw = await fs.readFile(path.join(targetDir, '.env'), 'utf8');
        leakedSecretFromEnv = parseDotEnv(envRaw).REDIS_PASSWORD ?? '';
        return {
          code: 1,
          stdout: `starting with password ${leakedSecretFromEnv}`,
          stderr: `Error response: invalid auth ${leakedSecretFromEnv}`,
          command: `${bin} ${args.join(' ')}`,
          dryRun: false,
        };
      }
      return okResult(bin, args);
    };

    const failRes = await runInstallCompose('redis', {
      port,
      dir: targetDir,
      yes: true,
      commandExistsFn: async (b) => b === 'docker',
      runner,
    });

    expect(leakedSecretFromEnv.length).toBeGreaterThanOrEqual(20);
    expect(failRes.data).toMatchObject({ exitCode: 1 });
    expect((failRes.data as { stderr?: string }).stderr).toContain('<REDACTED>');
    expect(JSON.stringify(failRes)).not.toContain(leakedSecretFromEnv);
  });
});
