import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { confirm as clackConfirm, isCancel } from '@clack/prompts';
import { Command, CommanderError, Option } from 'commander';
import type { CommandGroup, GlobalOptions } from './core/types.js';
import { startInteractiveGroup, startInteractiveHome } from './interactive.js';
import {
  COMMANDS,
  TOP_GROUPS,
  formatCommandOutput,
  getCommandsByGroup,
  getLegacyMigrationHint,
  type RegistryCommand,
} from './registry.js';

/** Injectable hooks for unit testing CLI parsing, interactive dispatch, and output without spawning processes. */
export interface CliDeps {
  onInteractiveHome?: (globalOpts: GlobalOptions) => Promise<void>;
  onInteractiveGroup?: (groupId: CommandGroup, globalOpts: GlobalOptions) => Promise<void>;
  isTTY?: () => boolean;
  writeOut?: (text: string) => void;
  writeErr?: (text: string) => void;
}

/**
 * Normalize Commander's parsed global options (mapping `--no-color` / `color: false` and `NO_COLOR`)
 * into `GlobalOptions`.
 */
export function extractGlobalOptions(raw: Record<string, unknown>): GlobalOptions {
  const noColor =
    raw.noColor === true ||
    raw.color === false ||
    (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '');

  return {
    json: Boolean(raw.json),
    dryRun: Boolean(raw.dryRun),
    yes: Boolean(raw.yes),
    autoInstall: Boolean(raw.autoInstall),
    noColor,
  };
}

function attachGlobalOptions(cmd: Command, hideFromHelp = false): Command {
  const defs = [
    new Option('--json', '以 JSON 格式输出结构化诊断结果'),
    new Option('--dry-run', '演练模式：仅预览拟执行命令与配置变更，不修改系统'),
    new Option('-y, --yes', '跳过非高危操作的交互确认 (高危防锁死校验仍强制生效)'),
    new Option('--auto-install', '缺少依赖命令且软件源可用时自动按需安装'),
    new Option('--no-color', '关闭终端颜色输出'),
  ];
  for (const opt of defs) {
    if (hideFromHelp) {
      opt.hideHelp();
    }
    cmd.addOption(opt);
  }
  return cmd;
}

function collectMergedOptions(cmdInstance: Command): Record<string, unknown> {
  const chain: Command[] = [];
  let cur: Command | null = cmdInstance;
  while (cur) {
    chain.unshift(cur);
    cur = cur.parent;
  }
  const merged: Record<string, unknown> = {};
  for (const node of chain) {
    for (const [key, val] of Object.entries(node.opts())) {
      const src = node.getOptionValueSource(key);
      if (src !== 'default' || !(key in merged)) {
        merged[key] = val;
      }
    }
  }
  return merged;
}

function registerCommandEntry(
  parent: Command,
  entry: RegistryCommand,
  isTTY: () => boolean,
  writeOut: (text: string) => void,
): void {
  const badge = entry.mode === 'read' ? '只读' : '修改';
  const sub = attachGlobalOptions(
    parent
      .command(entry.name)
      .description(`[${badge}] ${entry.title} — ${entry.description}`),
    true,
  );

  for (const arg of entry.arguments ?? []) {
    sub.argument(arg.syntax, arg.description);
  }

  for (const optDef of entry.options ?? []) {
    const option = new Option(optDef.flags, optDef.description);
    if (optDef.defaultValue !== undefined) {
      option.default(optDef.defaultValue);
    }
    if (optDef.choices && optDef.choices.length > 0) {
      option.choices(optDef.choices);
    }
    sub.addOption(option);
  }

  sub.action(async (...actionArgs: unknown[]) => {
    const cmdInstance = actionArgs[actionArgs.length - 1] as Command;
    const positionalArgs = actionArgs
      .slice(0, -2)
      .filter((val): val is string => typeof val === 'string' && val.length > 0);

    const mergedRaw = collectMergedOptions(cmdInstance);
    const globalOpts = extractGlobalOptions(mergedRaw);

    const confirmFn =
      entry.mode === 'write' &&
      !globalOpts.yes &&
      !globalOpts.dryRun &&
      !globalOpts.json &&
      isTTY()
        ? async (message: string): Promise<boolean> => {
            if (globalOpts.noColor && !process.env.NO_COLOR) {
              process.env.NO_COLOR = '1';
            }
            const ans = await clackConfirm({ message, initialValue: false });
            if (isCancel(ans)) {
              return false;
            }
            return Boolean(ans);
          }
        : undefined;

    const runOpts = {
      ...mergedRaw,
      ...globalOpts,
      ...(confirmFn ? { confirm: confirmFn } : {}),
      ...(entry.group === 'guide' ? { isTTY, writeOut } : {}),
    } as GlobalOptions;

    const result = await entry.run(runOpts, ...positionalArgs);
    if (result && typeof result === 'object') {
      writeOut(formatCommandOutput(entry, result, globalOpts));
    }
  });
}

/**
 * Construct the unified `commander` program tree dynamically from `TOP_GROUPS` and `COMMANDS`.
 */
export function buildProgram(deps: CliDeps = {}): Command {
  const isTTY = deps.isTTY ?? (() => Boolean(process.stdin.isTTY));
  const writeOut = deps.writeOut ?? ((text: string) => console.log(text));
  const onInteractiveHome = deps.onInteractiveHome ?? startInteractiveHome;
  const onInteractiveGroup = deps.onInteractiveGroup ?? startInteractiveGroup;

  const program = attachGlobalOptions(
    new Command()
      .name('ant-eyes')
      .enablePositionalOptions()
      .version('4.0.0', '-V, --version', '显示版本号')
      .description('零常驻、纯命令行 Linux 服务器排错、安全运维与单机中间件部署工具')
      .helpOption('-h, --help', '显示帮助信息'),
  );

  if (deps.writeOut || deps.writeErr) {
    const outWriter = deps.writeOut ?? ((s: string) => console.log(s));
    const errWriter = deps.writeErr ?? ((s: string) => console.error(s));
    program.configureOutput({
      writeOut: (str) => outWriter(str.replace(/\n$/, '')),
      writeErr: (str) => errWriter(str.replace(/\n$/, '')),
    });
  }

  program.action(async (_opts, cmd: Command) => {
    const globalOpts = extractGlobalOptions(collectMergedOptions(cmd));
    if (!isTTY()) {
      writeOut(
        `当前为非交互式终端 (non-TTY)，请直接指定子命令或使用 --help 查看帮助。\n\n${program.helpInformation()}`,
      );
      return;
    }
    await onInteractiveHome(globalOpts);
  });

  for (const group of TOP_GROUPS) {
    const groupCmd = attachGlobalOptions(
      program
        .command(group.id)
        .description(`${group.title} — ${group.description}`),
      true,
    );

    const entries = getCommandsByGroup(group.id);
    for (const entry of entries) {
      registerCommandEntry(groupCmd, entry, isTTY, writeOut);
    }

    groupCmd.action(async (_opts, cmd: Command) => {
      const globalOpts = extractGlobalOptions(collectMergedOptions(cmd));
      if (!isTTY()) {
        writeOut(cmd.helpInformation());
        return;
      }
      await onInteractiveGroup(group.id, globalOpts);
    });
  }

  for (const guideEntry of COMMANDS.filter((entry) => entry.group === 'guide')) {
    registerCommandEntry(program, guideEntry, isTTY, writeOut);
  }

  return program;
}

/**
 * Execute the CLI for a given `argv` vector, handling legacy v2/v3 migration hints,
 * Commander parsing, interactive fallback, and clean uncaught error formatting.
 */
export async function runCli(
  argv: string[] = process.argv,
  deps: CliDeps = {},
): Promise<number> {
  const writeOut = deps.writeOut ?? ((text: string) => console.log(text));
  const writeErr = deps.writeErr ?? ((text: string) => console.error(text));

  const userArgs = argv.slice(2);
  const legacyHint = getLegacyMigrationHint(userArgs);
  if (legacyHint) {
    writeOut(legacyHint);
    return 0;
  }

  const program = buildProgram(deps);
  program.exitOverride();

  try {
    await program.parseAsync(argv);
    return 0;
  } catch (err) {
    if (err instanceof CommanderError) {
      return err.exitCode;
    }
    const message = err instanceof Error ? err.message : String(err);
    writeErr(`错误: ${message}`);
    if (process.env.DEBUG === '1' && err instanceof Error && err.stack) {
      writeErr(err.stack);
    }
    return 1;
  }
}

/**
 * Determine whether the given module URL is the active process entrypoint (handling npm bin symlinks).
 */
export function isMainModule(metaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) {
    return false;
  }
  const modulePath = fileURLToPath(metaUrl);
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(argv1) === path.resolve(modulePath);
  }
}

if (isMainModule(import.meta.url)) {
  const reportFatal = (label: string, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`${label}: ${message}`);
    if (process.env.DEBUG === '1' && err instanceof Error && err.stack) {
      console.error(err.stack);
    }
    process.exitCode = 1;
  };

  process.on('uncaughtException', (err) => reportFatal('未捕获异常', err));
  process.on('unhandledRejection', (reason) => reportFatal('未处理的异步异常', reason));

  void runCli(process.argv).then((code) => {
    if (code !== 0) {
      process.exitCode = code;
    }
  });
}
