import { commandExists, runCommand } from '../../core/exec.js';
import { validateIpOrCidr, validatePortSpec } from '../../core/guard.js';
import type { Finding, ModuleResult } from '../../core/types.js';
import {
  C_ENV,
  assertIpNotMatchingSshClient,
  buildCancelledResult,
  buildUnsupportedFirewallResult,
  buildWriteFailureResult,
  checkWriteConsent,
  detectCurrentSshPort,
  executePlannedCommands,
  formatPlannedCommands,
  ipFamilyForSpec,
  normalizeIpLiteral,
  portSpecCoversPort,
  readFileSafe,
  resolveFirewallEngine,
  type PlannedCommand,
  type SecCommonOptions,
} from './common.js';
import type { TransportProto } from './firewall.js';

export type RichRuleKind = 'allow-src' | 'deny-src' | 'forward-port' | 'rate-limit' | 'custom';
export type RichAction = 'list' | 'add' | 'delete';

export interface RichRuleSpec {
  kind: RichRuleKind;
  cidr?: string;
  port?: string;
  proto?: TransportProto;
  toPort?: string;
  toAddr?: string;
  limit?: string;
  rule?: string;
}

export interface IndexedRichRule {
  index: number;
  raw: string;
}

export interface SecRichOptions extends SecCommonOptions {
  action?: RichAction;
  kind?: RichRuleKind;
  cidr?: string;
  port?: string;
  proto?: TransportProto;
  toPort?: string;
  toAddr?: string;
  limit?: string;
  rule?: string;
  index?: number;
  sshPort?: number;
  sshdConfigRaw?: string;
}

const RATE_LIMIT_RE = /^[1-9]\d*\/[smhd]$/;
const CUSTOM_CONTROL_RE = /[\x00-\x1f\x7f]/;
const CUSTOM_SHELL_METACHAR_RE = /[;|&$`<>(){}\[\]!*?\\]/;

function assertValidProto(proto?: string): TransportProto {
  const value = proto ?? 'tcp';
  if (value !== 'tcp' && value !== 'udp') {
    throw new Error(`Invalid protocol (expected tcp or udp): ${value}`);
  }
  return value;
}

function assertValidCustomRule(rawRule?: string): string {
  if (typeof rawRule !== 'string') {
    throw new Error('Custom rich rule must be a non-empty string');
  }
  const trimmed = rawRule.trim();
  if (!trimmed) {
    throw new Error('Custom rich rule must not be empty');
  }
  if (CUSTOM_CONTROL_RE.test(trimmed) || CUSTOM_SHELL_METACHAR_RE.test(trimmed)) {
    throw new Error('Custom rich rule contains disallowed control characters or shell metacharacters');
  }
  if (!/^[A-Za-z]/.test(trimmed)) {
    throw new Error(`Invalid custom rich rule syntax: ${trimmed}`);
  }
  return trimmed;
}

/**
 * Build a validated `firewalld` rich-rule string from a structured `RichRuleSpec`.
 */
export function buildRichRule(spec: RichRuleSpec): string {
  switch (spec.kind) {
    case 'allow-src':
    case 'deny-src': {
      if (!spec.cidr || !validateIpOrCidr(spec.cidr)) {
        throw new Error(`Invalid or missing --cidr IP/CIDR: ${spec.cidr ?? '(empty)'}`);
      }
      const cidr = normalizeIpLiteral(spec.cidr);
      const family = ipFamilyForSpec(cidr);
      const actionWord = spec.kind === 'allow-src' ? 'accept' : 'reject';
      let portPart = '';
      if (spec.port !== undefined) {
        if (!validatePortSpec(spec.port)) {
          throw new Error(`Invalid --port specification: ${spec.port}`);
        }
        const proto = assertValidProto(spec.proto);
        portPart = ` port port="${spec.port}" protocol="${proto}"`;
      }
      return `rule family="${family}" source address="${cidr}"${portPart} ${actionWord}`;
    }

    case 'forward-port': {
      if (!spec.port || !validatePortSpec(spec.port)) {
        throw new Error(`Invalid or missing --port for port-forward: ${spec.port ?? '(empty)'}`);
      }
      const proto = assertValidProto(spec.proto);
      if (spec.toPort === undefined && spec.toAddr === undefined) {
        throw new Error('Port-forward requires --to-port and/or --to-addr');
      }
      let toPortPart = '';
      if (spec.toPort !== undefined) {
        if (!validatePortSpec(spec.toPort)) {
          throw new Error(`Invalid --to-port specification: ${spec.toPort}`);
        }
        toPortPart = ` to-port="${spec.toPort}"`;
      }
      let toAddrPart = '';
      let toAddrNorm: string | undefined;
      if (spec.toAddr !== undefined) {
        if (!validateIpOrCidr(spec.toAddr) || spec.toAddr.includes('/')) {
          throw new Error(`Invalid --to-addr target IP: ${spec.toAddr}`);
        }
        toAddrNorm = normalizeIpLiteral(spec.toAddr);
        toAddrPart = ` to-addr="${toAddrNorm}"`;
      }
      let sourcePart = '';
      let srcNorm: string | undefined;
      if (spec.cidr !== undefined) {
        if (!validateIpOrCidr(spec.cidr)) {
          throw new Error(`Invalid --cidr source IP/CIDR: ${spec.cidr}`);
        }
        srcNorm = normalizeIpLiteral(spec.cidr);
        sourcePart = ` source address="${srcNorm}"`;
      }
      const family =
        (srcNorm && ipFamilyForSpec(srcNorm) === 'ipv6') ||
        (toAddrNorm && ipFamilyForSpec(toAddrNorm) === 'ipv6')
          ? 'ipv6'
          : 'ipv4';
      return `rule family="${family}"${sourcePart} forward-port port="${spec.port}" protocol="${proto}"${toPortPart}${toAddrPart}`;
    }

    case 'rate-limit': {
      if (!spec.limit || !RATE_LIMIT_RE.test(spec.limit)) {
        throw new Error(`Invalid or missing --limit rate (expected <positive-int>/<s|m|h|d>, e.g. 10/m): ${spec.limit ?? '(empty)'}`);
      }
      let sourcePart = '';
      let srcNorm: string | undefined;
      if (spec.cidr !== undefined) {
        if (!validateIpOrCidr(spec.cidr)) {
          throw new Error(`Invalid --cidr IP/CIDR: ${spec.cidr}`);
        }
        srcNorm = normalizeIpLiteral(spec.cidr);
        sourcePart = ` source address="${srcNorm}"`;
      }
      let portPart = '';
      if (spec.port !== undefined) {
        if (!validatePortSpec(spec.port)) {
          throw new Error(`Invalid --port specification: ${spec.port}`);
        }
        const proto = assertValidProto(spec.proto);
        portPart = ` port port="${spec.port}" protocol="${proto}"`;
      }
      const family = srcNorm ? ipFamilyForSpec(srcNorm) : 'ipv4';
      return `rule family="${family}"${sourcePart}${portPart} accept limit value="${spec.limit}"`;
    }

    case 'custom': {
      return assertValidCustomRule(spec.rule);
    }

    default:
      throw new Error(`Unsupported rich rule kind: ${String((spec as { kind?: unknown }).kind)}`);
  }
}

/**
 * Translate a `RichRuleSpec` into `firewalld` or `ufw` commands, emitting an explicit `warning`
 * with native equivalent instructions for UFW limitations (`forward-port`, `custom`, rate-limit nuances).
 */
export function buildRichCommands(
  engine: 'firewalld' | 'ufw',
  spec: RichRuleSpec,
): { commands: PlannedCommand[]; warning?: string } {
  // Always run full validation before engine-specific mapping
  const firewalldRule = buildRichRule(spec);

  if (engine === 'firewalld') {
    return {
      commands: [
        { bin: 'firewall-cmd', args: ['--permanent', `--add-rich-rule=${firewalldRule}`] },
        { bin: 'firewall-cmd', args: ['--reload'] },
      ],
    };
  }

  switch (spec.kind) {
    case 'allow-src':
    case 'deny-src': {
      const ufwAction = spec.kind === 'allow-src' ? 'allow' : 'deny';
      const cidr = normalizeIpLiteral(spec.cidr!);
      if (spec.port !== undefined) {
        const ufwPort = spec.port.includes('-') ? spec.port.replace('-', ':') : spec.port;
        const proto = assertValidProto(spec.proto);
        return {
          commands: [
            {
              bin: 'ufw',
              args: [ufwAction, 'from', cidr, 'to', 'any', 'port', ufwPort, 'proto', proto],
            },
          ],
        };
      }
      return {
        commands: [{ bin: 'ufw', args: [ufwAction, 'from', cidr] }],
      };
    }

    case 'rate-limit': {
      if (!spec.port) {
        throw new Error('UFW rate-limit requires --port (e.g. --port 22 --proto tcp)');
      }
      const ufwPort = spec.port.includes('-') ? spec.port.replace('-', ':') : spec.port;
      const proto = assertValidProto(spec.proto);
      const warning =
        spec.limit || spec.cidr
          ? `UFW limit 规则固定为 30 秒内最多 6 次连接 (不支持精确自定义速率 ${spec.limit ?? ''} 或按源 IP 限速)，已映射为原生命令: ufw limit ${ufwPort}/${proto}`
          : undefined;
      return {
        commands: [{ bin: 'ufw', args: ['limit', `${ufwPort}/${proto}`] }],
        ...(warning ? { warning } : {}),
      };
    }

    case 'forward-port': {
      const proto = assertValidProto(spec.proto);
      const targetDesc = spec.toAddr
        ? `${spec.toAddr}:${spec.toPort ?? spec.port}`
        : `127.0.0.1:${spec.toPort}`;
      return {
        commands: [],
        warning:
          `UFW 原生 CLI 不直接支持单命令端口转发 (${spec.port}/${proto} -> ${targetDesc})。` +
          `请在 /etc/ufw/sysctl.conf 启用 net/ipv4/ip_forward=1，并在 /etc/ufw/before.rules 的 *nat 表中添加 PREROUTING DNAT/REDIRECT 规则` +
          `（等效底层 iptables: iptables -t nat -A PREROUTING -p ${proto} --dport ${spec.port} -j ${spec.toAddr ? `DNAT --to-destination ${targetDesc}` : `REDIRECT --to-port ${spec.toPort}`}），然后执行 ufw reload。`,
      };
    }

    case 'custom': {
      return {
        commands: [],
        warning:
          `UFW 不支持直接导入 firewalld 富规则语法 ("${firewalldRule}")。` +
          `请使用标准 UFW 命令 (如 ufw allow/deny/limit from <cidr> to any port <port> proto <proto>) 或手动编辑 /etc/ufw/before.rules。`,
      };
    }
  }
}

function parseUfwNumberedRules(raw: string): IndexedRichRule[] {
  const rules: IndexedRichRule[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\[\s*(\d+)\]\s+(.+)$/.exec(line.trim());
    if (match) {
      rules.push({
        index: Number.parseInt(match[1], 10),
        raw: match[2].trim(),
      });
    }
  }
  return rules;
}

async function listEngineRichRules(
  engine: 'firewalld' | 'ufw',
  runner: NonNullable<SecRichOptions['runner']>,
): Promise<IndexedRichRule[]> {
  if (engine === 'firewalld') {
    const res = await runner('firewall-cmd', ['--list-rich-rules'], { timeoutMs: 4000, env: C_ENV });
    if (res.code !== 0) {
      return [];
    }
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((raw, idx) => ({ index: idx + 1, raw }));
  }

  const res = await runner('ufw', ['status', 'numbered'], { timeoutMs: 4000, env: C_ENV });
  if (res.code !== 0) {
    return [];
  }
  return parseUfwNumberedRules(res.stdout);
}

/**
 * List, add, or delete firewall rich rules (`firewalld` / `ufw`) with preview, confirmation, and `--dry-run`.
 */
export async function runSecRich(opts: SecRichOptions = {}): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const action: RichAction = opts.action ?? 'list';

  if (action !== 'list' && action !== 'add' && action !== 'delete') {
    throw new Error(`Invalid sec rich action: ${String(action)}`);
  }

  const { engine } = await resolveFirewallEngine({
    platform: opts.platform,
    runner,
    commandExistsFn: existsFn,
  });

  if (engine !== 'firewalld' && engine !== 'ufw') {
    return buildUnsupportedFirewallResult(
      '防火墙富规则管理 (sec rich)',
      engine,
      '富规则管理仅支持运行中的 firewalld 或 ufw。',
      [{ label: '查看基础防火墙状态', command: 'ant-eyes sec fw' }],
    );
  }

  if (action === 'list') {
    const rules = await listEngineRichRules(engine, runner);
    return {
      title: `防火墙富规则列表 (sec rich — ${engine})`,
      summary:
        rules.length === 0
          ? `当前 ${engine} 暂无${engine === 'firewalld' ? '富规则' : '编号规则'}`
          : `共发现 ${rules.length} 条规则`,
      data: { engine, action, rules },
      findings: [
        {
          severity: 'ok',
          title: rules.length === 0 ? '暂无规则' : `已加载 ${rules.length} 条规则`,
          detail:
            rules.length === 0
              ? '可通过 --action add 添加源IP限制、端口转发或限速规则'
              : rules.map((r) => `#${r.index} ${r.raw}`).join('；'),
        },
      ],
      nextSteps: [],
    };
  }

  const dryRun = Boolean(opts.dryRun);

  if (action === 'add') {
    if (!opts.kind) {
      throw new Error('Adding a rich rule requires --kind (allow-src | deny-src | forward-port | rate-limit | custom)');
    }
    const spec: RichRuleSpec = {
      kind: opts.kind,
      cidr: opts.cidr,
      port: opts.port,
      proto: opts.proto,
      toPort: opts.toPort,
      toAddr: opts.toAddr,
      limit: opts.limit,
      rule: opts.rule,
    };

    const { commands, warning } = buildRichCommands(engine, spec);

    if (spec.kind === 'deny-src' && spec.cidr) {
      const sshdRaw =
        opts.sshdConfigRaw !== undefined
          ? opts.sshdConfigRaw
          : (await readFileSafe('/etc/ssh/sshd_config', opts.readFileFn)) ?? '';
      const sshPort = opts.sshPort ?? detectCurrentSshPort(sshdRaw, opts.sshConnEnv);
      if (spec.port === undefined || portSpecCoversPort(spec.port, sshPort)) {
        assertIpNotMatchingSshClient(spec.cidr, opts.sshConnEnv, 'add deny-src rich rule');
      }
    }

    if (commands.length === 0) {
      return {
        title: `添加富规则 (sec rich — ${engine})`,
        summary: `当前 ${engine} 不支持直接下发 ${spec.kind} 规则，已给出等效原生配置说明`,
        data: { engine, action, spec, unsupportedKind: true, warning, plannedCommands: [] },
        findings: [
          {
            severity: 'warn',
            title: `${engine} 不支持直接执行 ${spec.kind}`,
            detail: warning ?? '请参考原生防火墙文档手工配置',
          },
        ],
        nextSteps: [{ label: '查看当前规则列表', command: 'ant-eyes sec rich' }],
      };
    }

    const plannedStrings = formatPlannedCommands(commands);
    const title = `添加富规则 (sec rich — ${engine})`;
    const confirmMsg =
      `确认执行以下命令添加富规则?\n${plannedStrings.join(' && ')}` +
      (warning ? `\n提示: ${warning}` : '');
    const approved = await checkWriteConsent(opts, confirmMsg);
    if (!approved) {
      return buildCancelledResult(title, '富规则添加', plannedStrings, { engine, action, spec });
    }

    const execRes = await executePlannedCommands(commands, runner, dryRun);
    if (!execRes.ok && execRes.failedResult) {
      return buildWriteFailureResult(title, execRes.failedResult, execRes.executedCommands, {
        engine,
        action,
        spec,
      });
    }

    const findings: Finding[] = [
      {
        severity: 'ok',
        title: dryRun ? '富规则添加演练就绪' : '富规则添加成功',
        detail: `执行命令: ${plannedStrings.join(' && ')}`,
      },
    ];
    if (warning) {
      findings.push({
        severity: 'warn',
        title: 'UFW 映射差异提示',
        detail: warning,
      });
    }

    return {
      title,
      summary: dryRun ? `[DRY-RUN] 预览添加 ${spec.kind} 规则` : `已添加 ${spec.kind} 规则 (${engine})`,
      data: {
        engine,
        action,
        spec,
        dryRun,
        warning,
        plannedCommands: plannedStrings,
        executedCommands: execRes.executedCommands,
      },
      findings,
      nextSteps: [{ label: '查看最新富规则列表', command: 'ant-eyes sec rich' }],
    };
  }

  // action === 'delete'
  const title = `删除富规则 (sec rich — ${engine})`;
  let commands: PlannedCommand[] = [];
  let targetSummary = '';

  if (engine === 'firewalld') {
    let targetRule = opts.rule ? assertValidCustomRule(opts.rule) : undefined;
    if (!targetRule) {
      if (opts.index === undefined || !Number.isInteger(opts.index) || opts.index < 1) {
        throw new Error('Deleting a rich rule requires --index >= 1 (or --rule <raw>)');
      }
      const existing = await listEngineRichRules('firewalld', runner);
      const found = existing.find((r) => r.index === opts.index);
      if (!found) {
        return {
          title,
          summary: `未找到编号为 #${opts.index} 的富规则`,
          data: { engine, action, index: opts.index, rules: existing },
          findings: [
            {
              severity: 'warn',
              title: '富规则编号不存在',
              detail: `当前共有 ${existing.length} 条富规则，请先运行 ant-eyes sec rich 查看编号`,
            },
          ],
          nextSteps: [{ label: '查看当前富规则编号', command: 'ant-eyes sec rich' }],
        };
      }
      targetRule = found.raw;
    }
    targetSummary = targetRule;
    commands = [
      { bin: 'firewall-cmd', args: ['--permanent', `--remove-rich-rule=${targetRule}`] },
      { bin: 'firewall-cmd', args: ['--reload'] },
    ];
  } else {
    if (opts.index === undefined || !Number.isInteger(opts.index) || opts.index < 1) {
      throw new Error('Deleting a UFW rule requires --index >= 1');
    }
    const existing = await listEngineRichRules('ufw', runner);
    const found = existing.find((r) => r.index === opts.index);
    if (!found) {
      return {
        title,
        summary: `未找到编号为 #${opts.index} 的 UFW 规则`,
        data: { engine, action, index: opts.index, rules: existing },
        findings: [
          {
            severity: 'warn',
            title: 'UFW 规则编号不存在',
            detail: `当前共有 ${existing.length} 条编号规则，请先运行 ant-eyes sec rich 查看编号`,
          },
        ],
        nextSteps: [{ label: '查看当前规则编号', command: 'ant-eyes sec rich' }],
      };
    }
    targetSummary = `#${found.index} ${found.raw}`;
    commands = [{ bin: 'ufw', args: ['--force', 'delete', String(found.index)] }];
  }

  const plannedStrings = formatPlannedCommands(commands);
  const approved = await checkWriteConsent(
    opts,
    `确认删除规则 (${targetSummary})?\n${plannedStrings.join(' && ')}`,
  );
  if (!approved) {
    return buildCancelledResult(title, '富规则删除', plannedStrings, {
      engine,
      action,
      target: targetSummary,
    });
  }

  const execRes = await executePlannedCommands(commands, runner, dryRun);
  if (!execRes.ok && execRes.failedResult) {
    return buildWriteFailureResult(title, execRes.failedResult, execRes.executedCommands, {
      engine,
      action,
      target: targetSummary,
    });
  }

  return {
    title,
    summary: dryRun ? `[DRY-RUN] 预览删除规则: ${targetSummary}` : `已删除规则: ${targetSummary}`,
    data: {
      engine,
      action,
      target: targetSummary,
      dryRun,
      plannedCommands: plannedStrings,
      executedCommands: execRes.executedCommands,
    },
    findings: [
      {
        severity: 'ok',
        title: dryRun ? '富规则删除演练就绪' : '富规则删除成功',
        detail: `执行命令: ${plannedStrings.join(' && ')}`,
      },
    ],
    nextSteps: [{ label: '查看剩余规则列表', command: 'ant-eyes sec rich' }],
  };
}
