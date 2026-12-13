import { commandExists, runCommand } from '../../core/exec.js';
import {
  assertSshNotLockedOut,
  extractSshClientIp,
  validateIpOrCidr,
} from '../../core/guard.js';
import type { Finding, ModuleResult, NextStep } from '../../core/types.js';
import {
  C_ENV,
  buildCancelledResult,
  buildUnsupportedFirewallResult,
  buildWriteFailureResult,
  checkWriteConsent,
  detectCurrentSshPort,
  executePlannedCommands,
  formatPlannedCommands,
  ipFamilyForSpec,
  normalizeIpLiteral,
  readFileSafe,
  resolveFirewallEngine,
  type PlannedCommand,
  type SecCommonOptions,
} from './common.js';
import type { TransportProto } from './firewall.js';

export { detectCurrentSshPort };

export type WhitelistAction = 'list' | 'whitelist' | 'ban' | 'unban';

export interface PlanWhitelistParams {
  engine: 'firewalld' | 'ufw';
  port: number;
  proto: TransportProto;
  cidrs: string[];
  sshPort: number;
  sshConnEnv?: string;
}

export interface SecWhitelistOptions extends SecCommonOptions {
  action?: WhitelistAction;
  ip?: string;
  port?: number | string;
  proto?: TransportProto;
  cidrs?: string[] | string;
  sshPort?: number;
  sshdConfigRaw?: string;
}

function assertValidPortNumber(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port number (expected 1-65535): ${String(port)}`);
  }
  return port;
}

function assertValidProto(proto?: string): TransportProto {
  const val = proto ?? 'tcp';
  if (val !== 'tcp' && val !== 'udp') {
    throw new Error(`Invalid protocol (expected tcp or udp): ${val}`);
  }
  return val;
}

function parseCidrsInput(cidrs?: string[] | string): string[] {
  if (Array.isArray(cidrs)) {
    return cidrs.map((c) => c.trim()).filter(Boolean);
  }
  if (typeof cidrs === 'string') {
    return cidrs
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
  }
  return [];
}

function assertIpBanDoesNotLockOutSsh(ipOrCidr: string, sshConnEnv?: string): void {
  const clientIp = extractSshClientIp(sshConnEnv);
  if (!clientIp) {
    return;
  }

  let matchesActiveSshClient = false;
  try {
    assertSshNotLockedOut(22, 22, [ipOrCidr], sshConnEnv);
    matchesActiveSshClient = true;
  } catch {
    matchesActiveSshClient = false;
  }

  if (matchesActiveSshClient) {
    throw new Error(
      `SSH anti-lockout check failed: cannot ban ${ipOrCidr} because it matches active SSH client IP ${clientIp}. Remove your management IP from the ban target.`,
    );
  }
}

/**
 * Plan port-level IP/CIDR whitelist rules for `firewalld` or `ufw`,
 * unconditionally enforcing SSH anti-lockout protection regardless of `--yes`.
 */
export function planWhitelistChange(params: PlanWhitelistParams): PlannedCommand[] {
  const port = assertValidPortNumber(params.port);
  const proto = assertValidProto(params.proto);

  if (!Array.isArray(params.cidrs) || params.cidrs.length === 0) {
    throw new Error('Whitelist requires at least one valid IP or CIDR in --cidrs');
  }
  for (const cidr of params.cidrs) {
    if (!validateIpOrCidr(cidr)) {
      throw new Error(`Invalid IP or CIDR in whitelist: ${cidr}`);
    }
  }

  // Always enforce SSH anti-lockout even when caller intends --yes / --dry-run
  assertSshNotLockedOut(port, params.sshPort, params.cidrs, params.sshConnEnv);

  if (params.engine === 'firewalld') {
    const commands: PlannedCommand[] = params.cidrs.map((raw) => {
      const cidr = normalizeIpLiteral(raw);
      const family = ipFamilyForSpec(cidr);
      const rule = `rule family="${family}" source address="${cidr}" port port="${port}" protocol="${proto}" accept`;
      return {
        bin: 'firewall-cmd',
        args: ['--permanent', `--add-rich-rule=${rule}`],
      };
    });
    commands.push({ bin: 'firewall-cmd', args: ['--reload'] });
    return commands;
  }

  return params.cidrs.map((raw) => {
    const cidr = normalizeIpLiteral(raw);
    return {
      bin: 'ufw',
      args: ['allow', 'from', cidr, 'to', 'any', 'port', String(port), 'proto', proto],
    };
  });
}

function buildBanCommands(engine: 'firewalld' | 'ufw', rawIp: string, verb: 'reject' | 'drop' = 'reject'): PlannedCommand[] {
  const ip = normalizeIpLiteral(rawIp);
  if (engine === 'firewalld') {
    const family = ipFamilyForSpec(ip);
    const rule = `rule family="${family}" source address="${ip}" ${verb}`;
    return [
      { bin: 'firewall-cmd', args: ['--permanent', `--add-rich-rule=${rule}`] },
      { bin: 'firewall-cmd', args: ['--reload'] },
    ];
  }
  return [{ bin: 'ufw', args: ['insert', '1', 'deny', 'from', ip] }];
}

function buildUnbanCommands(
  engine: 'firewalld' | 'ufw',
  rawIp: string,
  matchedRules: string[] = [],
): PlannedCommand[] {
  const ip = normalizeIpLiteral(rawIp);
  if (engine === 'firewalld') {
    const family = ipFamilyForSpec(ip);
    const matchingRules = matchedRules.filter(
      (r) => r.includes(`source address="${ip}"`) && (r.endsWith(' reject') || r.endsWith(' drop')),
    );
    if (matchingRules.length > 0) {
      const commands: PlannedCommand[] = matchingRules.map((rule) => ({
        bin: 'firewall-cmd',
        args: ['--permanent', `--remove-rich-rule=${rule}`],
      }));
      commands.push({ bin: 'firewall-cmd', args: ['--reload'] });
      return commands;
    }
    const defaultRule = `rule family="${family}" source address="${ip}" reject`;
    return [
      { bin: 'firewall-cmd', args: ['--permanent', `--remove-rich-rule=${defaultRule}`] },
      { bin: 'firewall-cmd', args: ['--reload'] },
    ];
  }
  return [{ bin: 'ufw', args: ['delete', 'deny', 'from', ip] }];
}

async function listCurrentWhitelistState(
  engine: 'firewalld' | 'ufw',
  runner: NonNullable<SecWhitelistOptions['runner']>,
): Promise<{ rules: string[]; openPorts: string[] }> {
  if (engine === 'firewalld') {
    const [richRes, portRes] = await Promise.all([
      runner('firewall-cmd', ['--list-rich-rules'], { timeoutMs: 4000, env: C_ENV }),
      runner('firewall-cmd', ['--list-ports'], { timeoutMs: 4000, env: C_ENV }),
    ]);
    return {
      rules: richRes.code === 0 ? richRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [],
      openPorts: portRes.code === 0 ? portRes.stdout.trim().split(/\s+/).filter(Boolean) : [],
    };
  }

  const ufwRes = await runner('ufw', ['status', 'numbered'], { timeoutMs: 4000, env: C_ENV });
  const rules = ufwRes.code === 0
    ? ufwRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^\[\s*\d+\]/.test(l))
    : [];
  return { rules, openPorts: [] };
}

/**
 * Manage port-level IP/CIDR whitelists and fast IP ban/unban with unconditional SSH anti-lockout checks.
 */
export async function runSecWhitelist(opts: SecWhitelistOptions = {}): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;

  const inferredAction: WhitelistAction =
    opts.action ??
    (opts.port !== undefined || opts.cidrs !== undefined ? 'whitelist' : 'list');

  if (
    inferredAction !== 'list' &&
    inferredAction !== 'whitelist' &&
    inferredAction !== 'ban' &&
    inferredAction !== 'unban'
  ) {
    throw new Error(`Invalid sec whitelist action: ${String(inferredAction)}`);
  }

  if (inferredAction === 'ban' || inferredAction === 'unban') {
    const ip = opts.ip?.trim() ?? '';
    if (!validateIpOrCidr(ip)) {
      throw new Error(`Invalid or missing IP/CIDR for ${inferredAction}: "${ip}"`);
    }

    // Unconditional SSH anti-lockout BEFORE checking --yes or --dry-run
    if (inferredAction === 'ban') {
      assertIpBanDoesNotLockOutSsh(ip, opts.sshConnEnv);
    }

    const { engine } = await resolveFirewallEngine({
      platform: opts.platform,
      runner,
      commandExistsFn: existsFn,
    });

    if (engine !== 'firewalld' && engine !== 'ufw') {
      return buildUnsupportedFirewallResult(
        `恶意 IP ${inferredAction === 'ban' ? '封禁' : '解封'} (sec whitelist)`,
        engine,
        `IP ${inferredAction} 需要运行中的 firewalld 或 ufw。`,
      );
    }

    let commands: PlannedCommand[];
    if (inferredAction === 'ban') {
      commands = buildBanCommands(engine, ip);
    } else {
      let existingRules: string[] = [];
      if (engine === 'firewalld') {
        const richRes = await runner('firewall-cmd', ['--list-rich-rules'], {
          timeoutMs: 4000,
          env: C_ENV,
        });
        if (richRes.code === 0) {
          existingRules = richRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        }
      }
      commands = buildUnbanCommands(engine, ip, existingRules);
    }

    const plannedStrings = formatPlannedCommands(commands);
    const dryRun = Boolean(opts.dryRun);
    const title = `${inferredAction === 'ban' ? '封禁恶意 IP' : '解封 IP'} ${ip} (sec whitelist)`;

    const approved = await checkWriteConsent(
      opts,
      `确认执行以下命令以${inferredAction === 'ban' ? '封禁' : '解封'} ${ip}?\n${plannedStrings.join(' && ')}`,
    );
    if (!approved) {
      return buildCancelledResult(title, inferredAction === 'ban' ? 'IP 封禁' : 'IP 解封', plannedStrings, {
        engine,
        action: inferredAction,
        ip,
      });
    }

    const execRes = await executePlannedCommands(commands, runner, dryRun);
    if (!execRes.ok && execRes.failedResult) {
      return buildWriteFailureResult(title, execRes.failedResult, execRes.executedCommands, {
        engine,
        action: inferredAction,
        ip,
      });
    }

    return {
      title,
      summary: dryRun
        ? `[DRY-RUN] 预览${inferredAction === 'ban' ? '封禁' : '解封'} ${ip} (${engine})`
        : `已${inferredAction === 'ban' ? '封禁' : '解封'} ${ip} (${engine})`,
      data: {
        engine,
        action: inferredAction,
        ip,
        dryRun,
        plannedCommands: plannedStrings,
        executedCommands: execRes.executedCommands,
      },
      findings: [
        {
          severity: 'ok',
          title: dryRun
            ? `IP ${inferredAction === 'ban' ? '封禁' : '解封'}演练就绪`
            : `IP ${inferredAction === 'ban' ? '封禁' : '解封'}成功`,
          detail: `执行命令: ${plannedStrings.join(' && ')}`,
        },
      ],
      nextSteps: [{ label: '查看当前白名单与封禁规则', command: 'ant-eyes sec whitelist' }],
    };
  }

  if (inferredAction === 'list') {
    const { engine } = await resolveFirewallEngine({
      platform: opts.platform,
      runner,
      commandExistsFn: existsFn,
    });
    if (engine !== 'firewalld' && engine !== 'ufw') {
      return buildUnsupportedFirewallResult(
        '端口白名单与 IP 封禁状态 (sec whitelist)',
        engine,
        '白名单与快速封禁依赖运行中的 firewalld 或 ufw。',
        [{ label: '查看基础防火墙状态', command: 'ant-eyes sec fw' }],
      );
    }

    const state = await listCurrentWhitelistState(engine, runner);
    return {
      title: `端口白名单与封禁规则 (sec whitelist — ${engine})`,
      summary: `当前共有 ${state.rules.length} 条富/白名单规则${state.openPorts.length > 0 ? `，开放端口 ${state.openPorts.length} 个` : ''}`,
      data: { engine, action: 'list', ...state },
      findings: [
        {
          severity: 'ok',
          title: '当前访问控制规则',
          detail:
            state.rules.length > 0
              ? state.rules.join('；')
              : '暂无白名单或封禁规则，可用 --port <port> --cidrs <ip1,ip2> 或 ban <ip> 添加',
        },
      ],
      nextSteps: [],
    };
  }

  // Port whitelist mode
  const rawPort = opts.port;
  const port = typeof rawPort === 'number' ? rawPort : Number(rawPort);
  const proto = assertValidProto(opts.proto);
  const cidrs = parseCidrsInput(opts.cidrs);

  const sshdRaw =
    opts.sshdConfigRaw !== undefined
      ? opts.sshdConfigRaw
      : (await readFileSafe('/etc/ssh/sshd_config', opts.readFileFn)) ?? '';
  const sshPort = opts.sshPort ?? detectCurrentSshPort(sshdRaw, opts.sshConnEnv);

  const { engine } = await resolveFirewallEngine({
    platform: opts.platform,
    runner,
    commandExistsFn: existsFn,
  });

  // Validate and enforce SSH anti-lockout even when engine is unsupported or --yes is passed
  if (engine !== 'firewalld' && engine !== 'ufw') {
    assertValidPortNumber(port);
    if (cidrs.length === 0 || cidrs.some((c) => !validateIpOrCidr(c))) {
      throw new Error('Whitelist requires valid non-empty --cidrs');
    }
    assertSshNotLockedOut(port, sshPort, cidrs, opts.sshConnEnv);
    return buildUnsupportedFirewallResult(
      `端口白名单配置 ${port}/${proto} (sec whitelist)`,
      engine,
      '白名单自动下发仅支持运行中的 firewalld 或 ufw。',
    );
  }

  // Unconditional anti-lockout validation BEFORE consent / dryRun
  const commands = planWhitelistChange({
    engine,
    port,
    proto,
    cidrs,
    sshPort,
    sshConnEnv: opts.sshConnEnv,
  });
  const plannedStrings = formatPlannedCommands(commands);
  const dryRun = Boolean(opts.dryRun);
  const title = `端口白名单配置 ${port}/${proto} (sec whitelist)`;

  const broadRemovalCmd = `ant-eyes sec fw --action close --port ${port} --proto ${proto}`;
  const approved = await checkWriteConsent(
    opts,
    `确认执行以下命令为端口 ${port}/${proto} 添加来源白名单 [${cidrs.join(', ')}]?\n${plannedStrings.join(' && ')}\n注意: 验证白名单连通后，请记得移除该端口对全网的宽松放行 (${broadRemovalCmd})。`,
  );
  if (!approved) {
    return buildCancelledResult(title, '端口白名单配置', plannedStrings, {
      engine,
      action: 'whitelist',
      port,
      proto,
      cidrs,
      sshPort,
    });
  }

  const execRes = await executePlannedCommands(commands, runner, dryRun);
  if (!execRes.ok && execRes.failedResult) {
    return buildWriteFailureResult(title, execRes.failedResult, execRes.executedCommands, {
      engine,
      action: 'whitelist',
      port,
      proto,
      cidrs,
    });
  }

  let broadPortStillOpen = true;
  if (!dryRun && engine === 'firewalld') {
    const state = await listCurrentWhitelistState('firewalld', runner);
    broadPortStillOpen = state.openPorts.includes(`${port}/${proto}`);
  }

  const findings: Finding[] = [
    {
      severity: 'ok',
      title: dryRun ? '端口白名单演练就绪' : '端口白名单规则已生效',
      detail: `已配置 ${port}/${proto} 仅允许 [${cidrs.join(', ')}]；执行命令: ${plannedStrings.join(' && ')}`,
    },
    {
      severity: broadPortStillOpen ? 'warn' : 'ok',
      title: '宽松全网放行收敛提醒',
      detail: `请在确认当前管理会话与业务客户端通过白名单正常连接后，移除端口 ${port}/${proto} 的全网放行规则`,
      nextCommand: broadRemovalCmd,
    },
  ];

  const nextSteps: NextStep[] = [
    { label: `验证白名单后移除 ${port}/${proto} 全网放行`, command: broadRemovalCmd },
    { label: '查看最新防火墙与白名单规则', command: 'ant-eyes sec whitelist' },
  ];

  return {
    title,
    summary: dryRun
      ? `[DRY-RUN] 预览为 ${port}/${proto} 添加白名单 (${cidrs.length} 个网段)`
      : `已为 ${port}/${proto} 添加来源白名单 (${cidrs.join(', ')})`,
    data: {
      engine,
      action: 'whitelist',
      port,
      proto,
      cidrs,
      sshPort,
      dryRun,
      plannedCommands: plannedStrings,
      executedCommands: execRes.executedCommands,
      cleanupHint: broadRemovalCmd,
    },
    findings,
    nextSteps,
  };
}
