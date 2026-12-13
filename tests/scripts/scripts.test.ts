import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from '../../src/core/exec.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BOOTSTRAP_PATH = path.join(REPO_ROOT, 'scripts/bootstrap.sh');
const BUNDLE_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/build-offline-bundle.sh');

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function createMockBinDir(
  bins: Record<string, string>,
): Promise<string> {
  const binDir = await makeTempDir('ant-eyes-mock-bin-');
  for (const [name, scriptBody] of Object.entries(bins)) {
    const filePath = path.join(binDir, name);
    await fs.writeFile(filePath, `#!/usr/bin/env bash\n${scriptBody}\n`, { mode: 0o755 });
  }
  return binDir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('scripts/bootstrap.sh and scripts/build-offline-bundle.sh', () => {
  it('passes bash -n syntax validation and has executable permissions', async () => {
    const [bootSyntax, bundleSyntax] = await Promise.all([
      runCommand('bash', ['-n', BOOTSTRAP_PATH], { cwd: REPO_ROOT }),
      runCommand('bash', ['-n', BUNDLE_SCRIPT_PATH], { cwd: REPO_ROOT }),
    ]);

    expect(bootSyntax.code).toBe(0);
    expect(bundleSyntax.code).toBe(0);

    await expect(fs.access(BOOTSTRAP_PATH, fsConstants.X_OK)).resolves.toBeUndefined();
    await expect(fs.access(BUNDLE_SCRIPT_PATH, fsConstants.X_OK)).resolves.toBeUndefined();

    const [bootHead, bundleHead] = await Promise.all([
      fs.readFile(BOOTSTRAP_PATH, 'utf8'),
      fs.readFile(BUNDLE_SCRIPT_PATH, 'utf8'),
    ]);
    expect(bootHead.startsWith('#!/usr/bin/env bash')).toBe(true);
    expect(bootHead).toContain('set -euo pipefail');
    expect(bundleHead.startsWith('#!/usr/bin/env bash')).toBe(true);
    expect(bundleHead).toContain('set -euo pipefail');
  });

  it('supports --help on both scripts and documents core flags', async () => {
    const [bootHelp, bundleHelp] = await Promise.all([
      runCommand('bash', [BOOTSTRAP_PATH, '--help'], { cwd: REPO_ROOT }),
      runCommand('bash', [BUNDLE_SCRIPT_PATH, '--help'], { cwd: REPO_ROOT }),
    ]);

    expect(bootHelp.code).toBe(0);
    expect(bootHelp.stdout).toContain('--online');
    expect(bootHelp.stdout).toContain('--offline');
    expect(bootHelp.stdout).toContain('--node-version');
    expect(bootHelp.stdout).toContain('--dry-run');

    expect(bundleHelp.code).toBe(0);
    expect(bundleHelp.stdout).toContain('--distro');
    expect(bundleHelp.stdout).toContain('--arch');
    expect(bundleHelp.stdout).toContain('--node-version');
    expect(bundleHelp.stdout).toContain('--output-dir');
    expect(bundleHelp.stdout).toContain('--dry-run');
  });

  it('bootstrap.sh --dry-run detects missing node and plans nvm + China mirrors + ant-eyes install', async () => {
    const mockBin = await createMockBinDir({
      uname: 'if [[ "${1:-}" == "-m" ]]; then echo "x86_64"; else echo "Linux"; fi',
      ldd: 'echo "ldd (Ubuntu GLIBC 2.35-0ubuntu3.8) 2.35"',
      curl: 'exit 0',
    });

    const res = await runCommand('bash', [BOOTSTRAP_PATH, '--dry-run'], {
      cwd: REPO_ROOT,
      env: {
        PATH: `${mockBin}:/usr/bin:/bin`,
        HOME: mockBin,
        NVM_DIR: path.join(mockBin, '.nvm'),
        ANT_EYES_BOOTSTRAP_SKIP_SYSTEM_NODE_FALLBACK: '1',
      },
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain('https://gitee.com/mirrors/nvm.git');
    expect(res.stdout).toContain('https://npmmirror.com/mirrors/node');
    expect(res.stdout).toContain('https://registry.npmmirror.com');
    expect(res.stdout).toContain('npm install -g ant-eyes');
    expect(res.stdout).toContain('ant-eyes --version');
  });

  it('bootstrap.sh --dry-run detects CentOS 7 glibc < 2.28 and warns with unofficial glibc-217 mirror', async () => {
    const mockBin = await createMockBinDir({
      uname: 'if [[ "${1:-}" == "-m" ]]; then echo "x86_64"; else echo "Linux"; fi',
      ldd: 'echo "ldd (GNU libc) 2.17"',
      node: 'echo "v16.20.2"',
    });

    const res = await runCommand('bash', [BOOTSTRAP_PATH, '--dry-run', '--node-version', '20'], {
      cwd: REPO_ROOT,
      env: {
        PATH: `${mockBin}:/usr/bin:/bin`,
        HOME: mockBin,
        NVM_DIR: path.join(mockBin, '.nvm'),
      },
    });

    expect(res.code).toBe(0);
    const combined = `${res.stdout}\n${res.stderr}`;
    expect(combined).toContain('2.17');
    expect(combined).toContain('2.28');
    expect(combined).toContain('https://unofficial-builds.nodejs.org/download/release');
  });

  it('bootstrap.sh --dry-run skips nvm install when Node >= 18 is already present', async () => {
    const mockBin = await createMockBinDir({
      uname: 'if [[ "${1:-}" == "-m" ]]; then echo "x86_64"; else echo "Linux"; fi',
      node: 'if [[ "${1:-}" == "-v" ]]; then echo "v20.18.1"; fi',
      npm: 'echo "10.8.2"',
    });

    const res = await runCommand('bash', [BOOTSTRAP_PATH, '--dry-run'], {
      cwd: REPO_ROOT,
      env: {
        PATH: `${mockBin}:/usr/bin:/bin`,
        HOME: mockBin,
        NVM_DIR: path.join(mockBin, '.nvm'),
      },
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain('v20.18.1');
    expect(res.stdout).toContain('https://registry.npmmirror.com');
    expect(res.stdout).toContain('npm install -g ant-eyes');
  });

  it('bootstrap.sh --offline fails clearly when bundle directory is missing', async () => {
    const missingDir = path.join(os.tmpdir(), `ant-eyes-does-not-exist-${Date.now()}`);
    const res = await runCommand('bash', [BOOTSTRAP_PATH, '--offline', missingDir], {
      cwd: REPO_ROOT,
    });

    expect(res.code).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toMatch(/not found|does not exist|不存在/i);
  });

  it('bootstrap.sh --offline --dry-run plans nvm/Node offline install, npm offline install, and repo registration', async () => {
    const bundleDir = await makeTempDir('ant-eyes-offline-bundle-');
    await fs.mkdir(path.join(bundleDir, 'runtime'), { recursive: true });
    await fs.mkdir(path.join(bundleDir, 'offline-repo/repodata'), { recursive: true });
    await fs.writeFile(path.join(bundleDir, 'runtime/nvm-0.40.1.tar.gz'), 'dummy');
    await fs.writeFile(path.join(bundleDir, 'runtime/node-v20.18.1-linux-x64.tar.xz'), 'dummy');
    await fs.writeFile(path.join(bundleDir, 'runtime/ant-eyes-4.0.0.tgz'), 'dummy');
    await fs.writeFile(path.join(bundleDir, 'offline-repo/repodata/repomd.xml'), '<repomd/>');

    const mockBin = await createMockBinDir({
      uname: 'if [[ "${1:-}" == "-m" ]]; then echo "x86_64"; else echo "Linux"; fi',
      ldd: 'echo "ldd (GNU libc) 2.34"',
      dnf: 'exit 0',
    });

    const res = await runCommand(
      'bash',
      [BOOTSTRAP_PATH, '--offline', bundleDir, '--dry-run'],
      {
        cwd: REPO_ROOT,
        env: {
          PATH: `${mockBin}:/usr/bin:/bin`,
          HOME: mockBin,
          NVM_DIR: path.join(mockBin, '.nvm'),
          ANT_EYES_BOOTSTRAP_SKIP_SYSTEM_NODE_FALLBACK: '1',
        },
      },
    );

    expect(res.code).toBe(0);
    expect(res.stdout).toContain('ant-eyes-4.0.0.tgz');
    expect(res.stdout).toContain('npm install -g --offline');
    expect(res.stdout).toContain('/opt/ant-eyes/offline-repo');
    expect(res.stdout).toContain('/etc/yum.repos.d/ant-eyes-offline.repo');
  });

  it('bootstrap.sh --offline --dry-run plans apt offline repo registration for DEB bundles', async () => {
    const bundleDir = await makeTempDir('ant-eyes-offline-deb-');
    await fs.mkdir(path.join(bundleDir, 'runtime'), { recursive: true });
    await fs.mkdir(path.join(bundleDir, 'offline-repo'), { recursive: true });
    await fs.writeFile(path.join(bundleDir, 'runtime/nvm-0.40.1.tar.gz'), 'dummy');
    await fs.writeFile(path.join(bundleDir, 'runtime/node-v20.18.1-linux-arm64.tar.gz'), 'dummy');
    await fs.writeFile(path.join(bundleDir, 'runtime/node-v20.18.1-linux-arm64.tar.xz'), 'dummy');
    await fs.writeFile(path.join(bundleDir, 'runtime/ant-eyes-4.0.0.tgz'), 'dummy');
    await fs.writeFile(path.join(bundleDir, 'offline-repo/Packages.gz'), 'dummy');

    const mockBin = await createMockBinDir({
      uname: 'if [[ "${1:-}" == "-m" ]]; then echo "aarch64"; else echo "Linux"; fi',
      ldd: 'echo "ldd (Ubuntu GLIBC 2.35) 2.35"',
      'apt-get': 'exit 0',
    });

    const res = await runCommand(
      'bash',
      [BOOTSTRAP_PATH, '--offline', bundleDir, '--dry-run'],
      {
        cwd: REPO_ROOT,
        env: {
          PATH: `${mockBin}:/usr/bin:/bin`,
          HOME: mockBin,
          NVM_DIR: path.join(mockBin, '.nvm'),
          ANT_EYES_BOOTSTRAP_SKIP_SYSTEM_NODE_FALLBACK: '1',
        },
      },
    );

    expect(res.code).toBe(0);
    expect(res.stdout).toContain('node-v20.18.1-linux-arm64.tar.gz');
    expect(res.stdout).not.toContain('node-v20.18.1-linux-arm64.tar.xz');
    expect(res.stdout).toContain('/opt/ant-eyes/offline-repo');
    expect(res.stdout).toContain('/etc/apt/sources.list.d/ant-eyes-offline.list');
  });

  it('bootstrap.sh rejects invalid arguments and missing --offline value cleanly', async () => {
    const [unknownFlag, missingOfflineArg, badNodeVer] = await Promise.all([
      runCommand('bash', [BOOTSTRAP_PATH, '--unknown-flag'], { cwd: REPO_ROOT }),
      runCommand('bash', [BOOTSTRAP_PATH, '--offline'], { cwd: REPO_ROOT }),
      runCommand('bash', [BOOTSTRAP_PATH, '--node-version', 'bad;ver', '--dry-run'], { cwd: REPO_ROOT }),
    ]);

    expect(unknownFlag.code).not.toBe(0);
    expect(`${unknownFlag.stdout}\n${unknownFlag.stderr}`).toMatch(/unknown|invalid|usage/i);
    expect(missingOfflineArg.code).not.toBe(0);
    expect(`${missingOfflineArg.stdout}\n${missingOfflineArg.stderr}`).toMatch(/requires|missing|offline/i);
    expect(badNodeVer.code).not.toBe(0);
    expect(`${badNodeVer.stdout}\n${badNodeVer.stderr}`).toMatch(/invalid|node-version/i);
  });

  it('build-offline-bundle.sh rejects missing/invalid --distro and invalid --arch', async () => {
    const [missingDistro, badDistro, badArch] = await Promise.all([
      runCommand('bash', [BUNDLE_SCRIPT_PATH, '--arch', 'x86_64', '--dry-run'], { cwd: REPO_ROOT }),
      runCommand(
        'bash',
        [BUNDLE_SCRIPT_PATH, '--distro', 'alpine', '--arch', 'x86_64', '--dry-run'],
        { cwd: REPO_ROOT },
      ),
      runCommand(
        'bash',
        [BUNDLE_SCRIPT_PATH, '--distro', 'ubuntu22', '--arch', 'armv7', '--dry-run'],
        { cwd: REPO_ROOT },
      ),
    ]);

    expect(missingDistro.code).not.toBe(0);
    expect(`${missingDistro.stdout}\n${missingDistro.stderr}`).toMatch(/distro|required|missing/i);
    expect(badDistro.code).not.toBe(0);
    expect(`${badDistro.stdout}\n${badDistro.stderr}`).toMatch(/unsupported|invalid|distro/i);
    expect(badArch.code).not.toBe(0);
    expect(`${badArch.stdout}\n${badArch.stderr}`).toMatch(/unsupported|invalid|arch/i);
  });

  it('build-offline-bundle.sh --dry-run plans DEB and RPM offline bundles with required packages', async () => {
    const [debPlan, rpmPlan] = await Promise.all([
      runCommand(
        'bash',
        [BUNDLE_SCRIPT_PATH, '--distro', 'ubuntu22', '--arch', 'x86_64', '--dry-run'],
        { cwd: REPO_ROOT },
      ),
      runCommand(
        'bash',
        [
          BUNDLE_SCRIPT_PATH,
          '--distro',
          'rocky8',
          '--arch',
          'aarch64',
          '--node-version',
          '20.18.1',
          '--output-dir',
          '/tmp/custom-offline',
          '--dry-run',
        ],
        { cwd: REPO_ROOT },
      ),
    ]);

    expect(debPlan.code).toBe(0);
    expect(debPlan.stdout).toContain('ant-eyes-offline-ubuntu22-x86_64.tar.gz');
    expect(debPlan.stdout).toContain('Packages.gz');
    for (const pkg of [
      'sysstat',
      'traceroute',
      'dnsutils',
      'net-tools',
      'iproute2',
      'lsof',
      'acl',
      'smartmontools',
      'fio',
      'chrony',
      'openssl',
      'curl',
      'tar',
    ]) {
      expect(debPlan.stdout).toContain(pkg);
    }

    expect(rpmPlan.code).toBe(0);
    expect(rpmPlan.stdout).toContain('/tmp/custom-offline/ant-eyes-offline-rocky8-aarch64.tar.gz');
    expect(rpmPlan.stdout).toContain('repodata');
    for (const pkg of [
      'sysstat',
      'traceroute',
      'bind-utils',
      'net-tools',
      'iproute',
      'lsof',
      'acl',
      'smartmontools',
      'fio',
      'chrony',
      'openssl',
      'curl',
      'tar',
    ]) {
      expect(rpmPlan.stdout).toContain(pkg);
    }
  });

  it('activates nvm PATH in parent shell for live online and offline runs when Node >= 18 is only installed via nvm', async () => {
    const sandbox = await makeTempDir('ant-eyes-nvm-parent-path-');
    const nvmDir = path.join(sandbox, '.nvm');
    const nvmBin = path.join(nvmDir, 'versions/node/v20.18.1/bin');
    const sysBin = await createMockBinDir({
      uname: 'if [[ "${1:-}" == "-m" ]]; then echo "x86_64"; else echo "Linux"; fi',
      ldd: 'echo "ldd (Ubuntu GLIBC 2.35) 2.35"',
    });
    const npmCallsLog = path.join(sandbox, 'npm-calls.log');

    await fs.mkdir(nvmBin, { recursive: true });
    await fs.writeFile(
      path.join(nvmDir, 'nvm.sh'),
      `export PATH="${nvmBin}:$PATH"\n`,
      { mode: 0o644 },
    );
    await fs.writeFile(
      path.join(nvmBin, 'node'),
      '#!/usr/bin/env bash\nif [[ "${1:-}" == "-v" ]]; then echo "v20.18.1"; fi\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(nvmBin, 'npm'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${npmCallsLog}"\n`,
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(nvmBin, 'ant-eyes'),
      '#!/usr/bin/env bash\necho "4.0.0"\n',
      { mode: 0o755 },
    );

    const onlineRes = await runCommand('bash', [BOOTSTRAP_PATH, '--online'], {
      cwd: REPO_ROOT,
      env: {
        PATH: `${sysBin}:/usr/bin:/bin`,
        HOME: sandbox,
        NVM_DIR: nvmDir,
      },
    });

    expect(onlineRes.code).toBe(0);
    expect(onlineRes.stdout).toContain('Detected Node.js v20.18.1 (>= 18)');

    const bundleDir = path.join(sandbox, 'bundle');
    await fs.mkdir(path.join(bundleDir, 'runtime'), { recursive: true });
    await fs.writeFile(path.join(bundleDir, 'runtime/ant-eyes-4.0.0.tgz'), 'dummy');

    const offlineRes = await runCommand('bash', [BOOTSTRAP_PATH, '--offline', bundleDir], {
      cwd: REPO_ROOT,
      env: {
        PATH: `${sysBin}:/usr/bin:/bin`,
        HOME: sandbox,
        NVM_DIR: nvmDir,
      },
    });

    expect(offlineRes.code).toBe(0);
    expect(offlineRes.stdout).toContain('Detected Node.js v20.18.1 (>= 18)');

    const recordedCalls = await fs.readFile(npmCallsLog, 'utf8');
    expect(recordedCalls).toContain('config set registry https://registry.npmmirror.com');
    expect(recordedCalls).toContain('install -g ant-eyes --registry=https://registry.npmmirror.com');
    expect(recordedCalls).toContain(`install -g --offline ${path.join(bundleDir, 'runtime/ant-eyes-4.0.0.tgz')}`);
  });

  it('uses explicit CentOS 7 Vault 7.9.2009 / epel-archive URLs and fails loudly on missing required DEB packages', async () => {
    const bundleScript = await fs.readFile(BUNDLE_SCRIPT_PATH, 'utf8');

    expect(bundleScript).toContain('https://mirrors.aliyun.com/centos-vault/7.9.2009');
    expect(bundleScript).toContain('https://mirrors.aliyun.com/centos-vault/altarch/7.9.2009');
    expect(bundleScript).toContain('https://mirrors.aliyun.com/epel-archive/7/\\$basearch/');
    expect(bundleScript).not.toContain('mirror.centos.org');

    const debSectionMatch = /if \[\[ "\$repo_type" == "deb" \]\]; then([\s\S]*?)elif \[\[ "\$DISTRO" == "centos7" \]\]/.exec(
      bundleScript,
    );
    expect(debSectionMatch).not.toBeNull();
    const debSection = debSectionMatch?.[1] ?? '';

    const depsLoopMatch = /for pkg in \$deps; do([\s\S]*?)done/.exec(debSection);
    const reqLoopMatch = /for pkg in \$PKG_LIST; do([\s\S]*?)done/.exec(debSection);
    expect(depsLoopMatch?.[1]).toContain('|| true');
    expect(reqLoopMatch?.[1]).toContain('apt-get download "$pkg"');
    expect(reqLoopMatch?.[1]).not.toContain('|| true');

    const [c7x64, c7arm64] = await Promise.all([
      runCommand('bash', [BUNDLE_SCRIPT_PATH, '--distro', 'centos7', '--arch', 'x86_64', '--dry-run'], {
        cwd: REPO_ROOT,
      }),
      runCommand('bash', [BUNDLE_SCRIPT_PATH, '--distro', 'centos7', '--arch', 'aarch64', '--dry-run'], {
        cwd: REPO_ROOT,
      }),
    ]);
    expect(c7x64.code).toBe(0);
    expect(c7x64.stdout).toContain('linux-x64-glibc-217.tar.gz');
    expect(c7arm64.code).toBe(0);
    expect(c7arm64.stdout).toContain('linux-arm64.tar.gz');
  });

  it('confirms zero legacy v3 files remain and documentation + npm pack allowlist are clean', async () => {
    const legacyPaths = [
      'bin/install.js',
      'scripts/check',
      'scripts/manage',
      'scripts/install',
      'scripts/tools',
      'scripts/compose',
      'scripts/utils',
    ];
    for (const rel of legacyPaths) {
      expect(await pathExists(path.join(REPO_ROOT, rel))).toBe(false);
    }

    for (const docFile of ['README.md', 'README.en.md', 'CHANGELOG.md']) {
      const fullPath = path.join(REPO_ROOT, docFile);
      expect(await pathExists(fullPath)).toBe(true);
      const content = await fs.readFile(fullPath, 'utf8');
      expect(content.length).toBeGreaterThan(200);
      expect(content).toContain('4.0.0');
    }

    const packRes = await runCommand('npm', ['pack', '--dry-run', '--json'], { cwd: REPO_ROOT });
    expect(packRes.code).toBe(0);

    const parsed = JSON.parse(packRes.stdout) as Array<{ files: Array<{ path: string }> }>;
    const packedFiles = parsed[0].files.map((f) => f.path).sort();

    expect(packedFiles).toEqual([
      'LICENSE',
      'README.en.md',
      'README.md',
      'dist/cli.js',
      'package.json',
      'scripts/bootstrap.sh',
      'scripts/build-offline-bundle.sh',
    ]);
  });

  it('does not abort under set -e when nvm.sh or nvm commands return non-zero warnings (e.g. .npmrc prefix), while still failing on real nvm install errors', async () => {
    const sandbox = await makeTempDir('ant-eyes-nvm-warn-');
    const nvmDir = path.join(sandbox, '.nvm');
    const nvmBin = path.join(nvmDir, 'versions/node/v20.18.1/bin');
    await fs.mkdir(nvmBin, { recursive: true });
    await fs.writeFile(
      path.join(nvmBin, 'node'),
      '#!/usr/bin/env bash\nif [[ "${1:-}" == "-v" ]]; then echo "v20.18.1"; fi\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(nvmBin, 'npm'),
      '#!/usr/bin/env bash\nexit 0\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(nvmBin, 'ant-eyes'),
      '#!/usr/bin/env bash\necho "4.0.0"\n',
      { mode: 0o755 },
    );

    // Mock nvm.sh that returns non-zero (11) when sourced (like ~/.npmrc prefix warning)
    // and returns non-zero on `nvm alias`, while `nvm install` activates Node v20.
    await fs.writeFile(
      path.join(nvmDir, 'nvm.sh'),
      [
        'nvm() {',
        '  case "${1:-}" in',
        '    install|use)',
        `      export PATH="${nvmBin}:$PATH"`,
        '      return 0',
        '      ;;',
        '    alias)',
        '      echo "nvm warning: npmrc prefix" >&2',
        '      return 11',
        '      ;;',
        '  esac',
        '}',
        'echo "nvm is not compatible with the npm config prefix option" >&2',
        'return 11',
        '',
      ].join('\n'),
      { mode: 0o644 },
    );

    const sysBin = await createMockBinDir({
      uname: 'if [[ "${1:-}" == "-m" ]]; then echo "x86_64"; else echo "Linux"; fi',
      ldd: 'echo "ldd (Ubuntu GLIBC 2.35) 2.35"',
    });

    const onlineWarnOk = await runCommand('bash', [BOOTSTRAP_PATH, '--online', '--node-version', '20'], {
      cwd: REPO_ROOT,
      env: {
        PATH: `${sysBin}:/usr/bin:/bin`,
        HOME: sandbox,
        NVM_DIR: nvmDir,
        ANT_EYES_BOOTSTRAP_SKIP_SYSTEM_NODE_FALLBACK: '1',
      },
    });
    expect(onlineWarnOk.code).toBe(0);
    expect(onlineWarnOk.stdout).toContain('Installed Node.js v20.18.1 via nvm');

    // Offline bundle with nvm.sh returning non-zero warning on source, `nvm use`, and `nvm alias`
    const offlineSandbox = await makeTempDir('ant-eyes-nvm-offline-warn-');
    const offNvmDir = path.join(offlineSandbox, '.nvm');
    await fs.mkdir(offNvmDir, { recursive: true });
    await fs.writeFile(
      path.join(offNvmDir, 'nvm.sh'),
      [
        'nvm() { return 11; }',
        'return 11',
        '',
      ].join('\n'),
      { mode: 0o644 },
    );

    const bundleDir = path.join(offlineSandbox, 'bundle');
    const nodeStage = path.join(offlineSandbox, 'node-stage/node-v20.18.1-linux-x64/bin');
    await fs.mkdir(path.join(bundleDir, 'runtime'), { recursive: true });
    await fs.mkdir(nodeStage, { recursive: true });
    await fs.writeFile(
      path.join(nodeStage, 'node'),
      '#!/usr/bin/env bash\nif [[ "${1:-}" == "-v" ]]; then echo "v20.18.1"; fi\n',
      { mode: 0o755 },
    );
    await fs.writeFile(path.join(nodeStage, 'npm'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    await fs.writeFile(path.join(nodeStage, 'ant-eyes'), '#!/usr/bin/env bash\necho "4.0.0"\n', { mode: 0o755 });
    const tarRes = await runCommand(
      'tar',
      ['-czf', path.join(bundleDir, 'runtime/node-v20.18.1-linux-x64.tar.gz'), '-C', path.join(offlineSandbox, 'node-stage'), 'node-v20.18.1-linux-x64'],
      { cwd: REPO_ROOT },
    );
    expect(tarRes.code).toBe(0);
    await fs.writeFile(path.join(bundleDir, 'runtime/ant-eyes-4.0.0.tgz'), 'dummy');

    const offlineWarnOk = await runCommand('bash', [BOOTSTRAP_PATH, '--offline', bundleDir], {
      cwd: REPO_ROOT,
      env: {
        PATH: `${sysBin}:/usr/bin:/bin`,
        HOME: offlineSandbox,
        NVM_DIR: offNvmDir,
        ANT_EYES_BOOTSTRAP_SKIP_SYSTEM_NODE_FALLBACK: '1',
      },
    });
    expect(offlineWarnOk.code).toBe(0);
    expect(offlineWarnOk.stdout).toContain('Installed offline Node.js v20.18.1');

    // Real nvm install failure (no Node >= 18 installed) still fails loudly with clear error message
    const failSandbox = await makeTempDir('ant-eyes-nvm-fail-');
    const failNvmDir = path.join(failSandbox, '.nvm');
    await fs.mkdir(failNvmDir, { recursive: true });
    await fs.writeFile(
      path.join(failNvmDir, 'nvm.sh'),
      [
        'nvm() {',
        '  return 1',
        '}',
        '',
      ].join('\n'),
      { mode: 0o644 },
    );
    const failRes = await runCommand('bash', [BOOTSTRAP_PATH, '--online', '--node-version', '20'], {
      cwd: REPO_ROOT,
      env: {
        PATH: `${sysBin}:/usr/bin:/bin`,
        HOME: failSandbox,
        NVM_DIR: failNvmDir,
        ANT_EYES_BOOTSTRAP_SKIP_SYSTEM_NODE_FALLBACK: '1',
      },
    });
    expect(failRes.code).not.toBe(0);
    expect(`${failRes.stdout}\n${failRes.stderr}`).toContain('Failed to install Node.js >= 18 via nvm');
  });
});
