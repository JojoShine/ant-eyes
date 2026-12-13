import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommand, commandExists } from '../../src/core/exec.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ant-eyes-exec-test-'));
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

describe('runCommand', () => {
  it('returns simulated result and does not spawn when dryRun is true', async () => {
    const dir = await makeTempDir();
    const marker = path.join(dir, 'should-not-exist');

    const res = await runCommand('rm', ['-rf', '/tmp/should-not-run'], { dryRun: true });
    expect(res.dryRun).toBe(true);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe('');
    expect(res.stderr).toBe('');
    expect(res.command).toBe('rm -rf /tmp/should-not-run');

    const dryTouch = await runCommand(
      process.execPath,
      ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`],
      { dryRun: true },
    );
    expect(dryTouch.dryRun).toBe(true);
    await expect(fs.access(marker)).rejects.toThrow();
  });

  it('executes safe argv without shell interpolation', async () => {
    const res = await runCommand(process.execPath, [
      '-e',
      'console.log(JSON.stringify(process.argv.slice(1)))',
      '$(whoami)',
      'a; rm -rf /',
      '`id`',
    ]);
    expect(res.dryRun).toBe(false);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual(['$(whoami)', 'a; rm -rf /', '`id`']);
  });

  it('captures stdout, stderr, and non-zero exit code without rejecting', async () => {
    const res = await runCommand(process.execPath, [
      '-e',
      'process.stdout.write("out-line\\n"); process.stderr.write("err-line\\n"); process.exit(7);',
    ]);
    expect(res.dryRun).toBe(false);
    expect(res.code).toBe(7);
    expect(res.stdout).toBe('out-line\n');
    expect(res.stderr).toBe('err-line\n');
  });

  it('returns non-zero code and error message in stderr for missing binary', async () => {
    const res = await runCommand('ant-eyes-definitely-missing-binary-xyz', ['--help']);
    expect(res.dryRun).toBe(false);
    expect(res.code).not.toBe(0);
    expect(res.stderr.length).toBeGreaterThan(0);
  });

  it('honors timeoutMs and returns non-zero result without rejecting', async () => {
    const res = await runCommand(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 5000)'],
      { timeoutMs: 100 },
    );
    expect(res.dryRun).toBe(false);
    expect(res.code).not.toBe(0);
  });

  it('honors cwd and env options', async () => {
    const dir = await makeTempDir();
    const realDir = await fs.realpath(dir);
    const res = await runCommand(
      process.execPath,
      ['-e', 'console.log(JSON.stringify({ cwd: process.cwd(), val: process.env.ANT_EYES_TEST_VAR }))'],
      {
        cwd: dir,
        env: { ANT_EYES_TEST_VAR: 'ok-123' },
      },
    );
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({ cwd: realDir, val: 'ok-123' });
  });

  it('supports streaming mode and captures stdout, stderr, and exit code', async () => {
    const res = await runCommand(
      process.execPath,
      ['-e', 'process.stdout.write("stream-out\\n"); process.stderr.write("stream-err\\n"); process.exit(3);'],
      { stream: true },
    );
    expect(res.dryRun).toBe(false);
    expect(res.code).toBe(3);
    expect(res.stdout).toBe('stream-out\n');
    expect(res.stderr).toBe('stream-err\n');
  });
});

describe('commandExists', () => {
  it('returns true for executable binaries on PATH and absolute paths', async () => {
    expect(await commandExists(process.execPath)).toBe(true);
    expect(await commandExists('sh')).toBe(true);
  });

  it('returns false for missing binaries, empty input, directories, and non-executable files', async () => {
    expect(await commandExists('')).toBe(false);
    expect(await commandExists('ant-eyes-no-such-bin-9999')).toBe(false);
    expect(await commandExists('sh;id')).toBe(false);

    const dir = await makeTempDir();
    const subDir = path.join(dir, 'subdir');
    await fs.mkdir(subDir);
    const nonExecFile = path.join(dir, 'plain-file');
    await fs.writeFile(nonExecFile, '#!/bin/sh\n', { mode: 0o644 });
    const execFile = path.join(dir, 'real-tool');
    await fs.writeFile(execFile, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const origPath = process.env.PATH;
    try {
      process.env.PATH = `${dir}${path.delimiter}${origPath ?? ''}`;
      expect(await commandExists('subdir')).toBe(false);
      expect(await commandExists('plain-file')).toBe(false);
      expect(await commandExists('real-tool')).toBe(true);
    } finally {
      process.env.PATH = origPath;
    }
  });
});
