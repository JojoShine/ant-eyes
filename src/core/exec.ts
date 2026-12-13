import { execFile, spawn, type ExecFileException } from 'node:child_process';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import type { ExecOptions, ExecResult } from './types.js';

const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
const UNSAFE_BIN_RE = /[\s\x00-\x1f\x7f;|&$`<>\\]/;

function buildChildEnv(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (!extraEnv) {
    return undefined;
  }
  return { ...process.env, ...extraEnv };
}

function resolveExecErrorCode(err: ExecFileException): number {
  if (typeof err.code === 'number') {
    return err.code;
  }
  if (err.code === 'ENOENT') {
    return 127;
  }
  if (err.killed || err.code === 'ETIMEDOUT') {
    return 124;
  }
  return 1;
}

function runStreaming(
  bin: string,
  args: string[],
  command: string,
  opts: ExecOptions,
  env: NodeJS.ProcessEnv | undefined,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: ExecResult) => {
      if (settled) {
        return;
      }
      settled = true;
      if (killTimer) {
        clearTimeout(killTimer);
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
      }
      resolve(result);
    };

    const child = spawn(bin, args, {
      shell: false,
      cwd: opts.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        forceKillTimer = setTimeout(() => {
          child.kill('SIGKILL');
        }, 500);
        forceKillTimer.unref();
      }, opts.timeoutMs);
      killTimer.unref();
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stdout += text;
      process.stdout.write(text);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderr += text;
      process.stderr.write(text);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code === 'ENOENT' ? 127 : 1;
      finish({
        code,
        stdout,
        stderr: stderr || err.message,
        command,
        dryRun: false,
      });
    });

    child.on('close', (exitCode) => {
      let finalStderr = stderr;
      if (timedOut && !finalStderr.toLowerCase().includes('timed out')) {
        finalStderr = `${finalStderr}${finalStderr ? '\n' : ''}Command timed out after ${opts.timeoutMs}ms`;
      }
      finish({
        code: timedOut ? 124 : (exitCode ?? 1),
        stdout,
        stderr: finalStderr,
        command,
        dryRun: false,
      });
    });
  });
}

/**
 * Safely execute a binary with argument array (`shell: false`).
 * Never rejects on non-zero exit codes, missing binaries, or timeouts.
 */
export async function runCommand(
  bin: string,
  args: string[],
  opts: ExecOptions = {},
): Promise<ExecResult> {
  const command = [bin, ...args].join(' ');

  if (opts.dryRun) {
    return {
      code: 0,
      stdout: '',
      stderr: '',
      command,
      dryRun: true,
    };
  }

  if (!bin) {
    return {
      code: 1,
      stdout: '',
      stderr: 'Command binary must not be empty',
      command,
      dryRun: false,
    };
  }

  if (bin.includes('\0') || args.some((arg) => arg.includes('\0'))) {
    return {
      code: 1,
      stdout: '',
      stderr: 'Invalid null byte in command arguments',
      command,
      dryRun: false,
    };
  }

  const env = buildChildEnv(opts.env);

  if (opts.stream) {
    return runStreaming(bin, args, command, opts, env);
  }

  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        shell: false,
        timeout: opts.timeoutMs,
        cwd: opts.cwd,
        env,
        maxBuffer: DEFAULT_MAX_BUFFER,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        const out = stdout ?? '';
        let errOut = stderr ?? '';

        if (!err) {
          resolve({
            code: 0,
            stdout: out,
            stderr: errOut,
            command,
            dryRun: false,
          });
          return;
        }

        const timedOut = Boolean(err.killed || err.code === 'ETIMEDOUT');
        if (timedOut && opts.timeoutMs !== undefined && !errOut.toLowerCase().includes('timed out')) {
          errOut = `${errOut}${errOut ? '\n' : ''}Command timed out after ${opts.timeoutMs}ms`;
        } else if (!errOut) {
          errOut = err.message;
        }

        resolve({
          code: resolveExecErrorCode(err),
          stdout: out,
          stderr: errOut,
          command,
          dryRun: false,
        });
      },
    );
  });
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const stats = await fs.stat(filePath);
    if (!stats.isFile()) {
      return false;
    }
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check whether an executable binary exists on PATH (or at the given path) without invoking a shell.
 */
export async function commandExists(bin: string): Promise<boolean> {
  if (!bin || UNSAFE_BIN_RE.test(bin)) {
    return false;
  }

  if (bin.includes('/')) {
    return isExecutableFile(bin);
  }

  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    if (await isExecutableFile(path.join(dir, bin))) {
      return true;
    }
  }
  return false;
}
