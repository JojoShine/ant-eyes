import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from '../../core/exec.js';
import { validateCronExpr } from '../../core/guard.js';
import type { CommandRunner, GlobalOptions, ModuleResult } from '../../core/types.js';

export interface CronPreset {
  id: string;
  label: string;
  expr: string | null;
  description: string;
}

export interface CronEntry {
  index: number;
  expr: string;
  command: string;
  description: string;
  raw: string;
}

export type SysCronAction = 'list' | 'add' | 'delete';

export interface SysCronOptions extends GlobalOptions {
  action?: SysCronAction;
  expr?: string;
  preset?: string;
  command?: string;
  deleteIndex?: number;
  user?: string;
  runner?: CommandRunner;
  confirm?: (msg: string) => Promise<boolean>;
  tempDirRoot?: string;
}

export const CRON_PRESETS: readonly CronPreset[] = [
  { id: 'hourly', label: '每小时', expr: '0 * * * *', description: '每小时整点执行' },
  { id: 'daily-2am', label: '每天凌晨2点', expr: '0 2 * * *', description: '每天 02:00 执行' },
  { id: 'weekly-sun', label: '每周日', expr: '0 0 * * 0', description: '每周日 00:00 执行' },
  { id: 'monthly-1st', label: '每月1日', expr: '0 0 1 * *', description: '每月 1 日 00:00 执行' },
  { id: 'custom', label: '自定义', expr: null, description: '手动输入 5 字段 Cron 表达式' },
];

const CRON_MACROS: Record<string, string> = {
  '@reboot': '系统启动时执行',
  '@yearly': '每年 1 月 1 日 00:00',
  '@annually': '每年 1 月 1 日 00:00',
  '@monthly': '每月 1 日 00:00',
  '@weekly': '每周日 00:00',
  '@daily': '每天 00:00',
  '@midnight': '每天 00:00',
  '@hourly': '每小时整点',
};

const DOW_CN: Record<string, string> = {
  '0': '日',
  '7': '日',
  sun: '日',
  '1': '一',
  mon: '一',
  '2': '二',
  tue: '二',
  '3': '三',
  wed: '三',
  '4': '四',
  thu: '四',
  '5': '五',
  fri: '五',
  '6': '六',
  sat: '六',
};

const ENV_LINE_RE = /^[A-Za-z_][A-Za-z0-9_]*\s*=/;
const VALID_USER_RE = /^[a-z_][a-z0-9_-]{0,31}[$]?$/;
const CRON_CMD_CONTROL_RE = /[\x00-\x1f\x7f]/;
const CRON_CMD_SHELL_RE = /[;|&$`<>]/;

function pad2(val: string): string {
  return val.padStart(2, '0');
}

function formatDowLabel(dowField: string): string {
  const lower = dowField.toLowerCase();
  if (DOW_CN[lower]) {
    return `每周${DOW_CN[lower]}`;
  }
  if (lower === '1-5' || lower === 'mon-fri') {
    return '每周一至周五';
  }
  return `周(${dowField})`;
}

/**
 * Translate a 5-field cron expression or `@macro` into a readable Chinese schedule summary.
 */
export function describeCron(expr: string): string {
  const trimmed = expr.trim();
  const macroDesc = CRON_MACROS[trimmed.toLowerCase()];
  if (macroDesc) {
    return macroDesc;
  }

  if (!validateCronExpr(trimmed)) {
    return '无效的 Cron 表达式';
  }

  const [min, hour, dom, month, dow] = trimmed.split(/ +/);

  if (min === '*' && hour === '*' && dom === '*' && month === '*' && dow === '*') {
    return '每分钟执行';
  }

  const minStep = /^\*\/(\d+)$/.exec(min);
  if (minStep && hour === '*' && dom === '*' && month === '*' && dow === '*') {
    return `每隔 ${minStep[1]} 分钟`;
  }

  if (hour === '*' && dom === '*' && month === '*' && dow === '*') {
    return min === '0' ? '每小时整点' : `每小时第 ${min} 分钟`;
  }

  const hourStep = /^\*\/(\d+)$/.exec(hour);
  if (hourStep && /^\d{1,2}$/.test(min) && dom === '*' && month === '*' && dow === '*') {
    return min === '0' ? `每隔 ${hourStep[1]} 小时整点` : `每隔 ${hourStep[1]} 小时第 ${min} 分钟`;
  }

  const isExactTime = /^\d{1,2}$/.test(min) && /^\d{1,2}$/.test(hour);
  const hhmm = isExactTime ? `${pad2(hour)}:${pad2(min)}` : `${hour}时${min}分`;

  if (dom === '*' && month === '*' && dow === '*') {
    return `每天 ${hhmm}`;
  }

  if (dom === '*' && month === '*' && dow !== '*') {
    return `${formatDowLabel(dow)} ${hhmm}`;
  }

  if (dom !== '*' && month === '*' && dow === '*') {
    return `每月 ${dom} 日 ${hhmm}`;
  }

  if (dom !== '*' && month !== '*' && dow === '*') {
    return `每年 ${month} 月 ${dom} 日 ${hhmm}`;
  }

  const parts: string[] = [];
  if (month !== '*') parts.push(`${month}月`);
  if (dom !== '*') parts.push(`${dom}日`);
  if (dow !== '*') parts.push(formatDowLabel(dow));
  parts.push(hhmm);
  return parts.join(' ');
}

interface ParsedLineMeta {
  entry: CronEntry | null;
  rawLine: string;
}

function parseCrontabWithLines(raw: string): ParsedLineMeta[] {
  const lines = raw.split(/\r?\n/);
  const result: ParsedLineMeta[] = [];
  let jobIndex = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || ENV_LINE_RE.test(trimmed)) {
      result.push({ entry: null, rawLine: line });
      continue;
    }

    const macroMatch = /^(@[a-zA-Z]+)\s+(.+)$/.exec(trimmed);
    if (macroMatch) {
      const macro = macroMatch[1].toLowerCase();
      if (CRON_MACROS[macro]) {
        jobIndex++;
        result.push({
          entry: {
            index: jobIndex,
            expr: macroMatch[1],
            command: macroMatch[2].trim(),
            description: describeCron(macroMatch[1]),
            raw: trimmed,
          },
          rawLine: line,
        });
        continue;
      }
    }

    const fiveFieldMatch = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/.exec(trimmed);
    if (fiveFieldMatch) {
      const expr = fiveFieldMatch[1].replace(/\s+/g, ' ');
      const command = fiveFieldMatch[2].trim();
      jobIndex++;
      result.push({
        entry: {
          index: jobIndex,
          expr,
          command,
          description: describeCron(expr),
          raw: trimmed,
        },
        rawLine: line,
      });
      continue;
    }

    result.push({ entry: null, rawLine: line });
  }

  return result;
}

/**
 * Parse `crontab -l` output into structured entries, ignoring comments, blank lines, and env variables.
 */
export function parseCrontab(raw: string): CronEntry[] {
  return parseCrontabWithLines(raw)
    .map((m) => m.entry)
    .filter((entry): entry is CronEntry => entry !== null);
}

/**
 * Validate a cron job command against control characters, newlines, and shell injection metacharacters.
 */
export function validateCronCommand(command: string): boolean {
  if (typeof command !== 'string') {
    return false;
  }
  const trimmed = command.trim();
  if (!trimmed) {
    return false;
  }
  if (CRON_CMD_CONTROL_RE.test(command) || CRON_CMD_SHELL_RE.test(command)) {
    return false;
  }
  return true;
}

function isNoCrontabMessage(stderr: string): boolean {
  return /no crontab for/i.test(stderr);
}

function buildCrontabArgs(baseArgs: string[], user?: string): string[] {
  if (user) {
    return ['-u', user, ...baseArgs];
  }
  return baseArgs;
}

function resolveExprFromOptions(opts: SysCronOptions): string | undefined {
  if (opts.preset) {
    const preset = CRON_PRESETS.find(
      (p) => p.id === opts.preset || p.label === opts.preset,
    );
    if (preset && preset.expr) {
      return preset.expr;
    }
  }
  return opts.expr;
}

async function checkWriteConsent(
  opts: SysCronOptions,
  message: string,
): Promise<boolean> {
  if (opts.dryRun || opts.yes) {
    return true;
  }
  if (opts.confirm) {
    return opts.confirm(message);
  }
  return false;
}

async function applyCrontabContent(
  runner: CommandRunner,
  content: string,
  dryRun: boolean,
  user?: string,
  tempDirRoot?: string,
): Promise<{ command: string; code: number; stderr: string }> {
  const normalized = content.endsWith('\n') ? content : `${content}\n`;

  if (dryRun) {
    const previewArgs = buildCrontabArgs(['<temp-crontab-file>'], user);
    const res = await runner('crontab', previewArgs, { dryRun: true, timeoutMs: 5000 });
    return {
      command: res.command || `crontab ${previewArgs.join(' ')}`,
      code: res.code,
      stderr: res.stderr,
    };
  }

  const root = tempDirRoot ?? os.tmpdir();
  const dir = await fs.mkdtemp(path.join(root, 'ant-eyes-cron-'));
  const filePath = path.join(dir, 'crontab.txt');
  try {
    await fs.writeFile(filePath, normalized, { encoding: 'utf8', mode: 0o600 });
    const args = buildCrontabArgs([filePath], user);
    const res = await runner('crontab', args, { timeoutMs: 5000 });
    return {
      command: res.command || `crontab ${args.join(' ')}`,
      code: res.code,
      stderr: res.stderr,
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * View, add, or delete crontab entries safely via temp-file `crontab <file>` without shell concatenation.
 */
export async function runSysCron(
  opts: SysCronOptions = {},
): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const dryRun = Boolean(opts.dryRun);

  if (opts.user && !VALID_USER_RE.test(opts.user)) {
    return {
      title: '定时任务管理 (sys cron)',
      summary: `无效的用户名: ${opts.user}`,
      data: { user: opts.user },
      findings: [
        {
          severity: 'crit',
          title: '无效的用户名参数',
          detail: `用户名 "${opts.user}" 格式不合法`,
        },
      ],
      nextSteps: [],
    };
  }

  const action: SysCronAction =
    opts.action ??
    (opts.deleteIndex !== undefined
      ? 'delete'
      : opts.expr || opts.preset || opts.command
        ? 'add'
        : 'list');

  let validatedAdd: { expr: string; command: string; description: string; newLine: string } | null =
    null;
  if (action === 'add') {
    const expr = resolveExprFromOptions(opts)?.trim() ?? '';
    const command = opts.command?.trim() ?? '';

    if (!validateCronExpr(expr)) {
      return {
        title: '添加定时任务 (sys cron add)',
        summary: `Cron 表达式不合法: "${expr}"`,
        data: { action, expr, command },
        findings: [
          {
            severity: 'crit',
            title: '无效的 Cron 表达式',
            detail: `表达式 "${expr}" 不符合 5 字段格式 (分 时 日 月 周) 或包含非法字符`,
          },
        ],
        nextSteps: [],
      };
    }

    if (!validateCronCommand(command)) {
      return {
        title: '添加定时任务 (sys cron add)',
        summary: '定时任务命令包含非法控制字符或 Shell 注入操作符',
        data: { action, expr, command },
        findings: [
          {
            severity: 'crit',
            title: '拒绝不安全的定时任务命令',
            detail: '命令不能为空，且禁止包含换行符、控制字符或 Shell 控制符 (;|&$`<>)',
          },
        ],
        nextSteps: [],
      };
    }

    validatedAdd = {
      expr,
      command,
      description: describeCron(expr),
      newLine: `${expr} ${command}`,
    };
  }

  if (action === 'delete') {
    const deleteIndex = opts.deleteIndex;
    if (deleteIndex === undefined || !Number.isInteger(deleteIndex) || deleteIndex < 1) {
      return {
        title: '删除定时任务 (sys cron delete)',
        summary: `无效的定时任务编号: ${String(deleteIndex)}`,
        data: { action, deleteIndex },
        findings: [
          {
            severity: 'crit',
            title: '无效的任务编号',
            detail: '请提供 >= 1 的有效任务编号 (先运行 ant-eyes sys cron 查看编号)',
          },
        ],
        nextSteps: [{ label: '查看当前定时任务编号', command: 'ant-eyes sys cron' }],
      };
    }
  }

  const readRes = await runner('crontab', buildCrontabArgs(['-l'], opts.user), {
    timeoutMs: 5000,
    env: { LC_ALL: 'C', LANG: 'C' },
  });

  const noExistingCrontab = readRes.code !== 0 && isNoCrontabMessage(readRes.stderr);
  if (readRes.code !== 0 && !noExistingCrontab) {
    return {
      title: '定时任务管理 (sys cron)',
      summary: '读取系统 crontab 失败',
      data: { action, stderr: readRes.stderr },
      findings: [
        {
          severity: 'warn',
          title: '无法读取 crontab',
          detail: readRes.stderr.trim() || `crontab -l exited with code ${readRes.code}`,
        },
      ],
      nextSteps: [],
    };
  }

  const rawCrontab = noExistingCrontab ? '' : readRes.stdout;
  const entries = parseCrontab(rawCrontab);

  if (action === 'list') {
    return {
      title: '定时任务列表 (sys cron)',
      summary: entries.length === 0 ? '当前用户暂无定时任务' : `共发现 ${entries.length} 条定时任务`,
      data: { action, entries, presets: CRON_PRESETS },
      findings: [
        {
          severity: 'ok',
          title: entries.length === 0 ? '当前无定时任务' : `已加载 ${entries.length} 条定时任务`,
          detail:
            entries.length === 0
              ? '可使用预设模板或自定义 5 字段表达式添加定时任务'
              : entries.map((e) => `#${e.index} [${e.expr}] ${e.command}`).join('；'),
        },
      ],
      nextSteps: [],
    };
  }

  if (action === 'add' && validatedAdd) {
    const { expr, command, description, newLine } = validatedAdd;
    const existingLines = rawCrontab ? rawCrontab.replace(/\r?\n$/, '').split(/\r?\n/) : [];
    const nextContent = [...existingLines, newLine].filter((l, i, arr) => !(i === 0 && l === '' && arr.length > 1)).join('\n');
    const plannedCommand = `crontab ${buildCrontabArgs(['<temp-crontab-file>'], opts.user).join(' ')}`;

    const approved = await checkWriteConsent(
      opts,
      `确认执行 "${plannedCommand}" 添加定时任务: "${newLine}" (${description})?`,
    );
    if (!approved) {
      return {
        title: '添加定时任务 (sys cron add)',
        summary: '操作已取消 (未获确认)',
        data: { action, cancelled: true, preview: newLine, description, plannedCommand },
        findings: [
          {
            severity: 'warn',
            title: '已取消添加定时任务',
            detail: `待写入条目: ${newLine}；拟执行命令: ${plannedCommand}`,
          },
        ],
        nextSteps: [],
      };
    }

    const writeRes = await applyCrontabContent(
      runner,
      nextContent,
      dryRun,
      opts.user,
      opts.tempDirRoot,
    );
    if (!dryRun && writeRes.code !== 0) {
      return {
        title: '添加定时任务 (sys cron add)',
        summary: '写入 crontab 失败',
        data: { action, preview: newLine, command: writeRes.command, stderr: writeRes.stderr },
        findings: [
          {
            severity: 'crit',
            title: 'crontab 写入失败',
            detail: writeRes.stderr.trim() || `crontab exited with code ${writeRes.code}`,
          },
        ],
        nextSteps: [],
      };
    }

    return {
      title: '添加定时任务 (sys cron add)',
      summary: dryRun
        ? `[DRY-RUN] 预览添加定时任务: ${newLine} (${description})`
        : `已添加定时任务: ${newLine}`,
      data: {
        action,
        dryRun,
        added: { expr, command, description, raw: newLine },
        preview: nextContent,
        executedCommand: writeRes.command,
      },
      findings: [
        {
          severity: 'ok',
          title: dryRun ? '定时任务添加演练就绪' : '定时任务添加成功',
          detail: `${newLine} (${description})；执行命令: ${writeRes.command}`,
        },
      ],
      nextSteps: [{ label: '查看最新定时任务列表', command: 'ant-eyes sys cron' }],
    };
  }

  // action === 'delete'
  const deleteIndex = opts.deleteIndex!;
  const parsedLines = parseCrontabWithLines(rawCrontab);
  const targetMeta = parsedLines.find((m) => m.entry?.index === deleteIndex);
  if (!targetMeta || !targetMeta.entry) {
    return {
      title: '删除定时任务 (sys cron delete)',
      summary: `未找到编号为 ${deleteIndex} 的定时任务`,
      data: { action, deleteIndex, entries },
      findings: [
        {
          severity: 'warn',
          title: '定时任务不存在',
          detail: `当前共有 ${entries.length} 条任务，未找到编号 #${deleteIndex}`,
        },
      ],
      nextSteps: [{ label: '查看当前定时任务编号', command: 'ant-eyes sys cron' }],
    };
  }

  const remainingLines = parsedLines
    .filter((m) => m.entry?.index !== deleteIndex)
    .map((m) => m.rawLine);
  // Trim trailing empty lines introduced by trailing newline split
  while (remainingLines.length > 0 && remainingLines[remainingLines.length - 1] === '') {
    remainingLines.pop();
  }
  const nextContent = remainingLines.join('\n');
  const plannedCommand = `crontab ${buildCrontabArgs(['<temp-crontab-file>'], opts.user).join(' ')}`;

  const approved = await checkWriteConsent(
    opts,
    `确认执行 "${plannedCommand}" 删除编号 #${deleteIndex} 定时任务: "${targetMeta.entry.raw}"?`,
  );
  if (!approved) {
    return {
      title: '删除定时任务 (sys cron delete)',
      summary: '操作已取消 (未获确认)',
      data: { action, cancelled: true, target: targetMeta.entry, preview: nextContent, plannedCommand },
      findings: [
        {
          severity: 'warn',
          title: '已取消删除定时任务',
          detail: `保留任务 #${deleteIndex}: ${targetMeta.entry.raw}；拟执行命令: ${plannedCommand}`,
        },
      ],
      nextSteps: [],
    };
  }

  const writeRes = await applyCrontabContent(
    runner,
    nextContent,
    dryRun,
    opts.user,
    opts.tempDirRoot,
  );
  if (!dryRun && writeRes.code !== 0) {
    return {
      title: '删除定时任务 (sys cron delete)',
      summary: '更新 crontab 失败',
      data: { action, target: targetMeta.entry, command: writeRes.command, stderr: writeRes.stderr },
      findings: [
        {
          severity: 'crit',
          title: 'crontab 删除写回失败',
          detail: writeRes.stderr.trim() || `crontab exited with code ${writeRes.code}`,
        },
      ],
      nextSteps: [],
    };
  }

  return {
    title: '删除定时任务 (sys cron delete)',
    summary: dryRun
      ? `[DRY-RUN] 预览删除定时任务 #${deleteIndex}: ${targetMeta.entry.raw}`
      : `已删除定时任务 #${deleteIndex}: ${targetMeta.entry.raw}`,
    data: {
      action,
      dryRun,
      deleted: targetMeta.entry,
      preview: nextContent,
      executedCommand: writeRes.command,
    },
    findings: [
      {
        severity: 'ok',
        title: dryRun ? '定时任务删除演练就绪' : '定时任务删除成功',
        detail: `已移除 #${deleteIndex}: ${targetMeta.entry.raw}；执行命令: ${writeRes.command}`,
      },
    ],
    nextSteps: [{ label: '查看剩余定时任务', command: 'ant-eyes sys cron' }],
  };
}
