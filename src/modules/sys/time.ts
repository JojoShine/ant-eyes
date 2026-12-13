import { ensureCommand } from '../../core/deps.js';
import { commandExists, runCommand } from '../../core/exec.js';
import { detectPlatform, type PlatformInfo } from '../../core/platform.js';
import type {
  CommandRunner,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../core/types.js';

export interface TimeStatus {
  timezone: string;
  localTime: string;
  utcTime: string;
  ntpActive: boolean;
  ntpSynced: boolean;
  offset: string | null;
  offsetSeconds: number | null;
  stratum: number | null;
  source: string | null;
  syncTool: 'chronyc' | 'ntpq' | 'timedatectl' | 'unknown';
}

export interface SysTimeOptions extends GlobalOptions {
  setTimezone?: string;
  syncNow?: boolean;
  ntpServer?: string;
  runner?: CommandRunner;
  commandExistsFn?: (bin: string) => Promise<boolean>;
  platform?: PlatformInfo;
  confirm?: (msg: string) => Promise<boolean>;
}

const TIMEZONE_RE = /^(?:UTC|GMT|Etc\/GMT[+-]?\d{1,2}|[A-Za-z][A-Za-z0-9_+-]{0,19}(?:\/[A-Za-z0-9_+-]{1,32}){1,2})$/;
const CONTROL_OR_WS_RE = /[\x00-\x1f\x7f\s]/;
const NTP_SERVER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;

/**
 * Validate an IANA timezone name (e.g. `Asia/Shanghai`, `UTC`, `America/New_York`).
 */
export function validateTimezone(tz: string): boolean {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) {
    return false;
  }
  if (CONTROL_OR_WS_RE.test(tz) || tz.includes('..')) {
    return false;
  }
  return TIMEZONE_RE.test(tz);
}

/**
 * Parse `timedatectl`, `chronyc tracking`, and/or `ntpq -p` output into a unified `TimeStatus`.
 */
export function parseTimeStatus(raw: string): TimeStatus {
  let timezone = '';
  let localTime = '';
  let utcTime = '';
  let ntpActive: boolean | null = null;
  let ntpSynced: boolean | null = null;
  let offset: string | null = null;
  let offsetSeconds: number | null = null;
  let stratum: number | null = null;
  let source: string | null = null;
  let syncTool: TimeStatus['syncTool'] = 'unknown';

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    // `timedatectl show` key=value format
    if (trimmed.startsWith('Timezone=')) {
      timezone = trimmed.slice('Timezone='.length).trim();
      syncTool = syncTool === 'unknown' ? 'timedatectl' : syncTool;
      continue;
    }
    if (trimmed.startsWith('NTPSynchronized=')) {
      ntpSynced = trimmed.slice('NTPSynchronized='.length).trim().toLowerCase() === 'yes';
      syncTool = syncTool === 'unknown' ? 'timedatectl' : syncTool;
      continue;
    }
    if (trimmed.startsWith('NTP=')) {
      ntpActive = trimmed.slice('NTP='.length).trim().toLowerCase() === 'yes';
      syncTool = syncTool === 'unknown' ? 'timedatectl' : syncTool;
      continue;
    }

    // Standard `timedatectl` key: value format
    const localMatch = /^Local time:\s*(.+)$/i.exec(trimmed);
    if (localMatch) {
      localTime = localMatch[1].trim();
      syncTool = syncTool === 'unknown' ? 'timedatectl' : syncTool;
      continue;
    }

    const utcMatch = /^Universal time:\s*(.+)$/i.exec(trimmed);
    if (utcMatch) {
      utcTime = utcMatch[1].trim();
      continue;
    }

    const tzMatch = /^Time zone:\s*(\S+)/i.exec(trimmed);
    if (tzMatch) {
      timezone = tzMatch[1].trim();
      syncTool = syncTool === 'unknown' ? 'timedatectl' : syncTool;
      continue;
    }

    const syncedMatch = /^(?:System clock synchronized|NTP synchronized):\s*(\S+)/i.exec(trimmed);
    if (syncedMatch) {
      const val = syncedMatch[1].toLowerCase();
      ntpSynced = val === 'yes' || val === 'true';
      syncTool = syncTool === 'unknown' ? 'timedatectl' : syncTool;
      continue;
    }

    const ntpServiceMatch = /^(?:NTP service|NTP enabled):\s*(\S+)/i.exec(trimmed);
    if (ntpServiceMatch) {
      const val = ntpServiceMatch[1].toLowerCase();
      ntpActive = val === 'active' || val === 'yes' || val === 'enabled';
      syncTool = syncTool === 'unknown' ? 'timedatectl' : syncTool;
      continue;
    }

    // `chronyc tracking` format
    const refMatch = /^Reference ID\s*:\s*([A-Fa-f0-9]+)(?:\s*\(([^)]*)\))?/i.exec(trimmed);
    if (refMatch) {
      syncTool = 'chronyc';
      const parenName = refMatch[2]?.trim();
      if (parenName) {
        source = parenName;
      } else if (refMatch[1] && !/^0+$/.test(refMatch[1])) {
        source = refMatch[1];
      }
      continue;
    }

    const stratumMatch = /^Stratum\s*:\s*(\d+)/i.exec(trimmed);
    if (stratumMatch) {
      const val = Number.parseInt(stratumMatch[1], 10);
      if (Number.isFinite(val)) {
        stratum = val;
      }
      syncTool = 'chronyc';
      continue;
    }

    const lastOffsetMatch = /^Last offset\s*:\s*([+-]?\d+(?:\.\d+)?)\s*seconds/i.exec(trimmed);
    if (lastOffsetMatch) {
      const val = Number.parseFloat(lastOffsetMatch[1]);
      offset = `${lastOffsetMatch[1]} s`;
      offsetSeconds = Number.isFinite(val) ? val : null;
      syncTool = 'chronyc';
      continue;
    }

    const sysTimeMatch = /^System time\s*:\s*([+-]?\d+(?:\.\d+)?)\s*seconds\s*(fast|slow)?/i.exec(trimmed);
    if (sysTimeMatch && offset === null) {
      const mag = Number.parseFloat(sysTimeMatch[1]);
      const sign = sysTimeMatch[2]?.toLowerCase() === 'slow' ? -1 : 1;
      offset = `${sysTimeMatch[1]} s${sysTimeMatch[2] ? ` ${sysTimeMatch[2]}` : ''}`;
      offsetSeconds = Number.isFinite(mag) ? mag * sign : null;
      syncTool = 'chronyc';
      continue;
    }

    const leapMatch = /^Leap status\s*:\s*(.+)$/i.exec(trimmed);
    if (leapMatch) {
      syncTool = 'chronyc';
      const status = leapMatch[1].trim().toLowerCase();
      if (status.includes('not synchronised') || status.includes('not synchronized')) {
        ntpSynced = false;
      } else if (status === 'normal' && ntpSynced === null && source !== null) {
        ntpSynced = true;
        if (ntpActive === null) {
          ntpActive = true;
        }
      }
      continue;
    }

    // `ntpq -p` active peer line starting with `*`
    if (trimmed.startsWith('*')) {
      const cols = trimmed.split(/\s+/);
      if (cols.length >= 9) {
        syncTool = 'ntpq';
        source = cols[0].slice(1);
        const st = Number.parseInt(cols[2], 10);
        stratum = Number.isFinite(st) ? st : null;
        const offsetMs = Number.parseFloat(cols[8]);
        offset = `${cols[8]} ms`;
        offsetSeconds = Number.isFinite(offsetMs) ? offsetMs / 1000 : null;
        ntpSynced = true;
        if (ntpActive === null) {
          ntpActive = true;
        }
      }
    }
  }

  return {
    timezone,
    localTime,
    utcTime,
    ntpActive: Boolean(ntpActive),
    ntpSynced: Boolean(ntpSynced),
    offset,
    offsetSeconds,
    stratum,
    source,
    syncTool,
  };
}

async function checkWriteConsent(opts: SysTimeOptions, message: string): Promise<boolean> {
  if (opts.dryRun || opts.yes) {
    return true;
  }
  if (opts.confirm) {
    return opts.confirm(message);
  }
  return false;
}

async function collectTimeStatus(
  runner: CommandRunner,
  existsFn: (bin: string) => Promise<boolean>,
): Promise<TimeStatus> {
  const cEnv = { LC_ALL: 'C', LANG: 'C' };
  const chunks: string[] = [];

  if (await existsFn('timedatectl')) {
    const tdRes = await runner('timedatectl', [], { timeoutMs: 4000, env: cEnv });
    if (tdRes.code === 0 && tdRes.stdout) {
      chunks.push(tdRes.stdout);
    }
  }

  if (await existsFn('chronyc')) {
    const chRes = await runner('chronyc', ['tracking'], { timeoutMs: 4000, env: cEnv });
    if (chRes.code === 0 && chRes.stdout) {
      chunks.push(chRes.stdout);
    }
  } else if (await existsFn('ntpq')) {
    const ntpRes = await runner('ntpq', ['-p'], { timeoutMs: 4000, env: cEnv });
    if (ntpRes.code === 0 && ntpRes.stdout) {
      chunks.push(ntpRes.stdout);
    }
  }

  const status = parseTimeStatus(chunks.join('\n'));
  if (!status.timezone) {
    status.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }
  if (!status.utcTime) {
    status.utcTime = new Date().toISOString();
  }
  if (!status.localTime) {
    status.localTime = new Date().toString();
  }
  return status;
}

interface TimezoneActionOutcome {
  timezone: string;
  command: string;
  dryRun: boolean;
  status: 'applied' | 'planned';
}

function buildTimezoneFinding(outcome: TimezoneActionOutcome): Finding {
  return {
    severity: 'ok',
    title: outcome.dryRun ? '时区切换演练就绪' : '时区切换成功',
    detail: `目标时区: ${outcome.timezone} (${outcome.command})`,
  };
}

function formatWithTimezoneSummary(
  tzOutcome: TimezoneActionOutcome | null,
  syncSummary: string,
): string {
  if (!tzOutcome) {
    return syncSummary;
  }
  const cleanSync = syncSummary.replace(/^\[DRY-RUN\]\s*/, '');
  if (tzOutcome.status === 'planned') {
    return `[DRY-RUN] 预览设置时区为 ${tzOutcome.timezone}；${cleanSync}`;
  }
  return `已设置时区为 ${tzOutcome.timezone}；${cleanSync}`;
}

/**
 * Inspect timezone and NTP/Chrony sync status, or update timezone / trigger immediate NTP sync.
 */
export async function runSysTime(
  opts: SysTimeOptions = {},
): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const dryRun = Boolean(opts.dryRun);
  const ntpServer = opts.ntpServer?.trim() || 'ntp.aliyun.com';

  if (opts.syncNow && !NTP_SERVER_RE.test(ntpServer)) {
    return {
      title: '立即同步系统时间 (sys time)',
      summary: `无效的 NTP 服务器地址: "${ntpServer}"`,
      data: { ntpServer },
      findings: [
        {
          severity: 'crit',
          title: '无效的 NTP 服务器格式',
          detail: `NTP 服务器 "${ntpServer}" 包含非法字符`,
        },
      ],
      nextSteps: [],
    };
  }

  let tzOutcome: TimezoneActionOutcome | null = null;

  if (opts.setTimezone !== undefined) {
    const tz = opts.setTimezone.trim();
    if (!validateTimezone(tz)) {
      return {
        title: '设置系统时区 (sys time)',
        summary: `无效的时区名称: "${opts.setTimezone}"`,
        data: { setTimezone: opts.setTimezone },
        findings: [
          {
            severity: 'crit',
            title: '无效的时区格式',
            detail: `时区 "${opts.setTimezone}" 不符合标准 IANA 时区格式 (如 Asia/Shanghai 或 UTC)`,
          },
        ],
        nextSteps: [],
      };
    }

    const plannedCmd = `timedatectl set-timezone ${tz}`;
    const approved = await checkWriteConsent(
      opts,
      `确认执行 "${plannedCmd}" 切换系统时区为 ${tz}?`,
    );
    if (!approved) {
      return {
        title: '设置系统时区 (sys time)',
        summary: '操作已取消 (未获确认)',
        data: { cancelled: true, setTimezone: tz, plannedCommand: plannedCmd },
        findings: [
          {
            severity: 'warn',
            title: '已取消切换时区',
            detail: `拟执行命令: ${plannedCmd}`,
          },
        ],
        nextSteps: [],
      };
    }

    const res = await runner('timedatectl', ['set-timezone', tz], { dryRun, timeoutMs: 5000 });
    if (!dryRun && res.code !== 0) {
      return {
        title: '设置系统时区 (sys time)',
        summary: `切换时区为 ${tz} 失败`,
        data: { setTimezone: tz, command: res.command, stderr: res.stderr },
        findings: [
          {
            severity: 'crit',
            title: 'timedatectl 设置时区失败',
            detail: res.stderr.trim() || `timedatectl exited with code ${res.code}`,
          },
        ],
        nextSteps: [],
      };
    }

    tzOutcome = {
      timezone: tz,
      command: res.command || plannedCmd,
      dryRun,
      status: dryRun ? 'planned' : 'applied',
    };

    if (!opts.syncNow) {
      return {
        title: '设置系统时区 (sys time)',
        summary: dryRun ? `[DRY-RUN] 预览设置时区为 ${tz}` : `已将系统时区切换为 ${tz}`,
        data: { dryRun, setTimezone: tz, timezoneResult: tzOutcome, executedCommand: tzOutcome.command },
        findings: [buildTimezoneFinding(tzOutcome)],
        nextSteps: [{ label: '查看当前时间与同步状态', command: 'ant-eyes sys time' }],
      };
    }
  }

  if (opts.syncNow) {
    let syncBin = '';
    let syncArgs: string[] = [];

    if (await existsFn('chronyc')) {
      syncBin = 'chronyc';
      syncArgs = ['makestep'];
    } else if (await existsFn('ntpdate')) {
      syncBin = 'ntpdate';
      syncArgs = [ntpServer];
    } else {
      const platform = opts.platform ?? (await detectPlatform({ runner, commandExists: existsFn }));
      const dep = await ensureCommand('chronyc', {
        platform,
        global: opts,
        confirm: opts.confirm,
        runner,
        commandExistsFn: existsFn,
      });

      if (dep.status === 'declined') {
        const findings: Finding[] = [
          ...(tzOutcome ? [buildTimezoneFinding(tzOutcome)] : []),
          {
            severity: 'warn',
            title: '缺少 chronyc / ntpdate 且用户取消安装',
            detail: dep.actions.join('；'),
          },
        ];
        return {
          title: '立即同步系统时间 (sys time)',
          summary: formatWithTimezoneSummary(tzOutcome, '已取消安装时间同步工具 (chrony)'),
          data: {
            dependency: dep,
            ...(tzOutcome ? { setTimezone: tzOutcome.timezone, timezoneResult: tzOutcome } : {}),
          },
          findings,
          nextSteps: [],
        };
      }

      if (dep.status === 'offline-needed') {
        const findings: Finding[] = [
          ...(tzOutcome ? [buildTimezoneFinding(tzOutcome)] : []),
          {
            severity: 'warn',
            title: '缺少时间同步依赖工具',
            detail: dep.hint ?? dep.actions.join('；'),
            nextCommand: 'ant-eyes sys repo --action load-offline /opt/ant-eyes/offline-repo',
          },
        ];
        return {
          title: '立即同步系统时间 (sys time)',
          summary: formatWithTimezoneSummary(
            tzOutcome,
            '缺少时间同步工具 (chronyc / ntpdate)，且当前软件源不可达',
          ),
          data: {
            dependency: dep,
            ...(tzOutcome ? { setTimezone: tzOutcome.timezone, timezoneResult: tzOutcome } : {}),
          },
          findings,
          nextSteps: [
            {
              label: '挂载本地离线软件源后重试',
              command: 'ant-eyes sys repo --action load-offline /opt/ant-eyes/offline-repo',
            },
          ],
        };
      }

      syncBin = 'chronyc';
      syncArgs = ['makestep'];
    }

    const plannedCmd = `${syncBin} ${syncArgs.join(' ')}`;
    const approved = await checkWriteConsent(
      opts,
      `确认执行时间同步命令 "${plannedCmd}"?`,
    );
    if (!approved) {
      const findings: Finding[] = [
        ...(tzOutcome ? [buildTimezoneFinding(tzOutcome)] : []),
        {
          severity: 'warn',
          title: '已取消时间同步',
          detail: `拟执行命令: ${plannedCmd}`,
        },
      ];
      return {
        title: '立即同步系统时间 (sys time)',
        summary: formatWithTimezoneSummary(tzOutcome, '时间同步操作已取消 (未获确认)'),
        data: {
          cancelled: true,
          plannedCommand: plannedCmd,
          ...(tzOutcome ? { setTimezone: tzOutcome.timezone, timezoneResult: tzOutcome } : {}),
        },
        findings,
        nextSteps: [],
      };
    }

    const res = await runner(syncBin, syncArgs, { dryRun, timeoutMs: 10000 });
    if (!dryRun && res.code !== 0) {
      const findings: Finding[] = [
        ...(tzOutcome ? [buildTimezoneFinding(tzOutcome)] : []),
        {
          severity: 'warn',
          title: '时间同步失败',
          detail: res.stderr.trim() || res.stdout.trim() || `${syncBin} exited with code ${res.code}`,
        },
      ];
      return {
        title: '立即同步系统时间 (sys time)',
        summary: formatWithTimezoneSummary(tzOutcome, `执行 ${plannedCmd} 失败`),
        data: {
          command: res.command || plannedCmd,
          stdout: res.stdout,
          stderr: res.stderr,
          ...(tzOutcome ? { setTimezone: tzOutcome.timezone, timezoneResult: tzOutcome } : {}),
        },
        findings,
        nextSteps: [{ label: '检查 chronyd / ntpd 服务状态', command: 'systemctl status chronyd' }],
      };
    }

    const executedCmd = res.command || plannedCmd;
    const findings: Finding[] = [
      ...(tzOutcome ? [buildTimezoneFinding(tzOutcome)] : []),
      {
        severity: 'ok',
        title: dryRun ? '时间同步演练就绪' : '系统时间同步成功',
        detail: res.stdout.trim() || executedCmd,
      },
    ];
    return {
      title: '立即同步系统时间 (sys time)',
      summary: dryRun
        ? formatWithTimezoneSummary(tzOutcome, `[DRY-RUN] 预览时间同步: ${plannedCmd}`)
        : formatWithTimezoneSummary(tzOutcome, `已完成时间同步 (${plannedCmd})`),
      data: {
        dryRun,
        ...(tzOutcome
          ? {
              setTimezone: tzOutcome.timezone,
              timezoneResult: tzOutcome,
              executedCommands: [tzOutcome.command, executedCmd],
            }
          : { executedCommands: [executedCmd] }),
        executedCommand: executedCmd,
        output: res.stdout.trim(),
      },
      findings,
      nextSteps: [{ label: '查看最新时间与同步精度', command: 'ant-eyes sys time' }],
    };
  }

  // Default read-only status
  const status = await collectTimeStatus(runner, existsFn);
  const findings: Finding[] = [];
  const nextSteps: NextStep[] = [];

  if (!status.ntpSynced) {
    findings.push({
      severity: 'warn',
      title: 'NTP 时间未同步',
      detail: `当前时区 ${status.timezone}，系统时钟未完成 NTP 同步 (工具: ${status.syncTool})`,
      nextCommand: 'ant-eyes sys time --sync-now',
    });
    nextSteps.push({ label: '立即执行 NTP 校时', command: 'ant-eyes sys time --sync-now' });
  } else if (status.offsetSeconds !== null && Math.abs(status.offsetSeconds) > 1) {
    findings.push({
      severity: 'warn',
      title: '系统时钟偏移较大',
      detail: `当前偏移 ${status.offset} (> 1s)，建议手动校时`,
      nextCommand: 'ant-eyes sys time --sync-now',
    });
    nextSteps.push({ label: '立即执行 NTP 校时', command: 'ant-eyes sys time --sync-now' });
  } else {
    findings.push({
      severity: 'ok',
      title: '系统时间与 NTP 同步正常',
      detail: `时区: ${status.timezone}${status.source ? ` | 时间源: ${status.source}` : ''}${status.offset ? ` | 偏移: ${status.offset}` : ''}`,
    });
  }

  return {
    title: '系统时间与同步状态 (sys time)',
    summary: `时区 ${status.timezone} | NTP ${status.ntpSynced ? '已同步' : '未同步'}${status.source ? ` | 源 ${status.source}` : ''}`,
    data: status,
    findings,
    nextSteps,
  };
}
