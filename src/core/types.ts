/** Diagnostic severity level used across findings and status badges. */
export type Severity = 'ok' | 'warn' | 'crit';

/** Single diagnostic observation produced by a module check. */
export interface Finding {
  severity: Severity;
  title: string;
  detail: string;
  nextCommand?: string;
}

/** Suggested follow-up action displayed at the end of module output. */
export interface NextStep {
  label: string;
  command: string;
}

/** Standardized return payload for all ant-eyes modules. */
export interface ModuleResult<T = unknown> {
  title: string;
  summary: string;
  data: T;
  findings: Finding[];
  nextSteps: NextStep[];
}

/** CLI global options shared across subcommands and interactive panels. */
export interface GlobalOptions {
  json?: boolean;
  dryRun?: boolean;
  yes?: boolean;
  autoInstall?: boolean;
  noColor?: boolean;
}

/** Options controlling command execution in `runCommand`. */
export interface ExecOptions {
  timeoutMs?: number;
  dryRun?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stream?: boolean;
}

/** Result returned by `runCommand`; never throws on non-zero exit codes. */
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  command: string;
  dryRun: boolean;
}

/** Injectable runner function signature for safe command execution and unit testing. */
export type CommandRunner = (
  bin: string,
  args: string[],
  opts?: ExecOptions,
) => Promise<ExecResult>;

/** Top-level functional groups in the CLI and interactive menu. */
export type CommandGroup = 'sys' | 'net' | 'sec' | 'install' | 'ops' | 'guide';

/** Unified command metadata entry used by CLI, interactive UI, and guide playbooks. */
export interface CommandEntry {
  id: string;
  group: CommandGroup;
  name: string;
  title: string;
  description: string;
  mode: 'read' | 'write';
  command: string;
  run: (opts: GlobalOptions, ...args: string[]) => Promise<ModuleResult<unknown> | void>;
}
