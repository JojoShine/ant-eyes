import { commandExists, runCommand } from '../../core/exec.js';
import {
  assertSshNotLockedOut,
  extractSshClientIp,
  validateIpOrCidr,
  validatePortSpec,
} from '../../core/guard.js';
import type { FirewallEngine } from '../../core/platform.js';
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
  portSpecCoversPort,
  readFileSafe,
  resolveFirewallEngine,
  type PlannedCommand,
  type SecCommonOptions,
} from './common.js';

export type FirewallAction = 'status' | 'open' | 'close';
export type TransportProto = 'tcp' | 'udp';

export interface FwStatusData {
  engine: FirewallEngine;
  active: boolean;
  zone: string | null;
  policy: string | null;
  ports: string[];
  services: string[];
  richRuleCount: number;
  richRules: string[];
  selinux: string | null;
  apparmor: string | null;
  rawRules: string[];
}

export interface SecFwOptions extends SecCommonOptions {
  action?: FirewallAction;
  port?: string;
  proto?: TransportProto;
  temporary?: boolean;
  sshPort?: number;
  sshdConfigRaw?: string;
}

/**
 * Build native firewalld or UFW commands to open or close a single port or port range.
 */
export function buildPortRuleCommands(
  engine: 'firewalld' | 'ufw',
  action: 'open' | 'close',
  port: string,
  proto: 'tcp' | 'udp',
  permanent: boolean,
): PlannedCommand[] {
  if (action !== 'open' && action !== 'close') {
    throw new Error(`Invalid firewall port action: ${String(action)}`);
  }
  if (!validatePortSpec(port)) {
    throw new Error(`Invalid port or port range specification: ${port}`);
  }
  if (proto !== 'tcp' && proto !== 'udp') {
    throw new Error(`Invalid protocol (expected tcp or udp): ${String(proto)}`);
  }

  if (engine === 'firewalld') {
    const flag = action === 'open' ? `--add-port=${port}/${proto}` : `--remove-port=${port}/${proto}`;
    if (permanent) {
      return [
        { bin: 'firewall-cmd', args: ['--permanent', flag] },
        { bin: 'firewall-cmd', args: ['--reload'] },
      ];
    }
    return [{ bin: 'firewall-cmd', args: [flag] }];
  }

  const ufwPort = port.includes('-') ? port.replace('-', ':') : port;
  const target = `${ufwPort}/${proto}`;
  if (action === 'open') {
    return [{ bin: 'ufw', args: ['allow', target] }];
  }
  return [{ bin: 'ufw', args: ['delete', 'allow', target] }];
}

function parseFirewalldListAll(raw: string): {
  zone: string | null;
  policy: string | null;
  services: string[];
  ports: string[];
  richRules: string[];
} {
  let zone: string | null = null;
  let policy: string | null = null;
  const services: string[] = [];
  const ports: string[] = [];
  const richRules: string[] = [];

  const lines = raw.split(/\r?\n/);
  let inRichSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      inRichSection = false;
      const zoneMatch = /^([^\s(]+)\s*(?:\(|$)/.exec(trimmed);
      if (zoneMatch) {
        zone = zoneMatch[1];
      }
      continue;
    }

    if (inRichSection) {
      // Rich rules are indented deeper than top zone fields (typically 8 spaces or tab)
      if (/^[a-z-]+:\s*/i.test(trimmed) && !trimmed.startsWith('rule ')) {
        inRichSection = false;
      } else {
        richRules.push(trimmed);
        continue;
      }
    }

    if (trimmed.startsWith('target:')) {
      policy = trimmed.slice('target:'.length).trim() || null;
    } else if (trimmed.startsWith('services:')) {
      const val = trimmed.slice('services:'.length).trim();
      if (val) {
        services.push(...val.split(/\s+/));
      }
    } else if (trimmed.startsWith('ports:')) {
      const val = trimmed.slice('ports:'.length).trim();
      if (val) {
        ports.push(...val.split(/\s+/));
      }
    } else if (trimmed.startsWith('rich rules:')) {
      inRichSection = true;
      const inline = trimmed.slice('rich rules:'.length).trim();
      if (inline) {
        richRules.push(inline);
      }
    }
  }

  return { zone, policy, services, ports, richRules };
}

function parseUfwStatusVerbose(raw: string): {
  active: boolean;
  policy: string | null;
  ports: string[];
  rawRules: string[];
} {
  let active = false;
  let policy: string | null = null;
  const ports: string[] = [];
  const rawRules: string[] = [];
  let inTable = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (/^Status:\s*/i.test(trimmed)) {
      active = /^Status:\s*active/i.test(trimmed);
      continue;
    }
    if (/^Default:\s*/i.test(trimmed)) {
      policy = trimmed.slice('Default:'.length).trim() || null;
      continue;
    }
    if (/^-[-\s]+$/.test(trimmed)) {
      inTable = true;
      continue;
    }
    if (!inTable) {
      continue;
    }

    rawRules.push(trimmed);
    if (/\bALLOW\b/i.test(trimmed)) {
      const portMatch = /^(\d+(?::\d+)?\/(?:tcp|udp)|\d+(?::\d+)?)\b/i.exec(trimmed);
      if (portMatch && !ports.includes(portMatch[1])) {
        ports.push(portMatch[1]);
      }
    }
  }

  return { active, policy, ports, rawRules };
}

function parseFirewalldRichRuleAllowedCidrs(rules: string[], sshPort: number): string[] {
  const cidrs: string[] = [];
  for (const rawLine of rules) {
    const rule = rawLine.trim();
    if (!rule || !/\brule\b/.test(rule)) {
      continue;
    }
    if (!/(?:^|\s)accept(?:\s|$)/.test(rule)) {
      continue;
    }
    if (/\b(?:reject|drop|forward-port)\b/.test(rule) || /\bsource\s+not\b/.test(rule) || /\binvert\s*=/.test(rule)) {
      continue;
    }

    const srcMatch = /\bsource\s+address=["']([^"']+)["']/.exec(rule);
    if (!srcMatch) {
      continue;
    }
    const srcCidr = srcMatch[1].trim();
    if (!validateIpOrCidr(srcCidr)) {
      continue;
    }

    const hasPortElement = /\bport\s+/.test(rule);
    if (hasPortElement) {
      const portAttr = /\bport=["']([^"']+)["']/.exec(rule)?.[1];
      const protoAttr = /\bprotocol=["']([^"']+)["']/.exec(rule)?.[1]?.toLowerCase();
      if (!portAttr || !portSpecCoversPort(portAttr, sshPort)) {
        continue;
      }
      if (protoAttr !== undefined && protoAttr !== 'tcp') {
        continue;
      }
    } else {
      const svcMatch = /\bservice\s+name=["']([^"']+)["']/.exec(rule);
      if (svcMatch && !(svcMatch[1] === 'ssh' && sshPort === 22)) {
        continue;
      }
    }

    if (!cidrs.includes(srcCidr)) {
      cidrs.push(srcCidr);
    }
  }
  return cidrs;
}

function parseUfwAllowedCidrs(raw: string, sshPort: number): string[] {
  const cidrs: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line || /^Status:/i.test(line) || /^Default:/i.test(line) || /^To\s+/i.test(line) || /^-[-\s]+$/.test(line)) {
      if (/^Status:\s*inactive/i.test(line)) {
        return [];
      }
      continue;
    }

    const cleaned = line.replace(/^\[\s*\d+\]\s*/, '');
    const match = /^(\S+(?:\s+\(v6\))?)\s+(ALLOW(?:\s+IN)?)\s+(\S+)(?:\s+\(v6\))?$/i.exec(cleaned);
    if (!match) {
      continue;
    }

    const toToken = match[1].replace(/\s*\(v6\)\s*/gi, '').trim();
    const fromToken = match[3].replace(/\s*\(v6\)\s*/gi, '').trim();

    if (!validateIpOrCidr(fromToken)) {
      continue;
    }

    if (toToken.toLowerCase() !== 'anywhere') {
      const slashIdx = toToken.indexOf('/');
      const rawPortPart = slashIdx === -1 ? toToken : toToken.slice(0, slashIdx);
      const protoPart = slashIdx === -1 ? undefined : toToken.slice(slashIdx + 1).toLowerCase();
      if (protoPart !== undefined && protoPart !== 'tcp') {
        continue;
      }
      const normalizedPortSpec = rawPortPart.replace(':', '-');
      if (!portSpecCoversPort(normalizedPortSpec, sshPort)) {
        continue;
      }
    }

    if (!cidrs.includes(fromToken)) {
      cidrs.push(fromToken);
    }
  }
  return cidrs;
}

async function queryActiveSshAllowedCidrs(
  engine: 'firewalld' | 'ufw',
  sshPort: number,
  runner: NonNullable<SecFwOptions['runner']>,
): Promise<string[]> {
  if (engine === 'firewalld') {
    const richRes = await runner('firewall-cmd', ['--list-rich-rules'], { timeoutMs: 4000, env: C_ENV });
    if (richRes.code !== 0 || !richRes.stdout.trim()) {
      return [];
    }
    const rules = richRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return parseFirewalldRichRuleAllowedCidrs(rules, sshPort);
  }

  const ufwRes = await runner('ufw', ['status'], { timeoutMs: 4000, env: C_ENV });
  if (ufwRes.code !== 0 || !ufwRes.stdout.trim()) {
    return [];
  }
  return parseUfwAllowedCidrs(ufwRes.stdout, sshPort);
}

async function detectMacStatus(
  runner: NonNullable<SecFwOptions['runner']>,
  existsFn: (bin: string) => Promise<boolean>,
  readFileFn?: (p: string) => Promise<string>,
): Promise<{ selinux: string | null; apparmor: string | null }> {
  let selinux: string | null = null;
  let apparmor: string | null = null;

  if (await existsFn('getenforce')) {
    const res = await runner('getenforce', [], { timeoutMs: 3000, env: C_ENV });
    if (res.code === 0 && res.stdout.trim()) {
      selinux = res.stdout.trim();
    }
  }

  if (await existsFn('aa-status')) {
    const res = await runner('aa-status', ['--enabled'], { timeoutMs: 3000, env: C_ENV });
    apparmor = res.code === 0 ? 'enabled' : 'disabled';
  } else {
    const aaEnabled = await readFileSafe('/sys/module/apparmor/parameters/enabled', readFileFn);
    if (aaEnabled !== null) {
      apparmor = aaEnabled.trim().toUpperCase() === 'Y' ? 'enabled' : 'disabled';
    }
  }

  return { selinux, apparmor };
}

export async function inspectFirewallStatus(opts: SecCommonOptions): Promise<FwStatusData> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const { engine } = await resolveFirewallEngine({
    platform: opts.platform,
    runner,
    commandExistsFn: existsFn,
  });

  const mac = await detectMacStatus(runner, existsFn, opts.readFileFn);

  if (engine === 'firewalld') {
    const stateRes = await runner('firewall-cmd', ['--state'], { timeoutMs: 4000, env: C_ENV });
    const listAllRes = await runner('firewall-cmd', ['--list-all'], { timeoutMs: 4000, env: C_ENV });
    const parsed = parseFirewalldListAll(listAllRes.stdout);
    let zone = parsed.zone;
    if (!zone) {
      const zoneRes = await runner('firewall-cmd', ['--get-default-zone'], { timeoutMs: 3000, env: C_ENV });
      if (zoneRes.code === 0 && zoneRes.stdout.trim()) {
        zone = zoneRes.stdout.trim();
      }
    }
    return {
      engine,
      active: stateRes.code === 0 && stateRes.stdout.toLowerCase().includes('running'),
      zone,
      policy: parsed.policy,
      ports: parsed.ports,
      services: parsed.services,
      richRuleCount: parsed.richRules.length,
      richRules: parsed.richRules,
      selinux: mac.selinux,
      apparmor: mac.apparmor,
      rawRules: [],
    };
  }

  if (engine === 'ufw') {
    const statusRes = await runner('ufw', ['status', 'verbose'], { timeoutMs: 4000, env: C_ENV });
    const parsed = parseUfwStatusVerbose(statusRes.stdout);
    return {
      engine,
      active: parsed.active,
      zone: null,
      policy: parsed.policy,
      ports: parsed.ports,
      services: [],
      richRuleCount: 0,
      richRules: [],
      selinux: mac.selinux,
      apparmor: mac.apparmor,
      rawRules: parsed.rawRules,
    };
  }

  if (engine === 'iptables') {
    const rawRules: string[] = [];
    if (await existsFn('iptables')) {
      const iptRes = await runner('iptables', ['-S'], { timeoutMs: 4000, env: C_ENV });
      if (iptRes.code === 0 && iptRes.stdout.trim()) {
        rawRules.push(...iptRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
      }
    }
    if (rawRules.length === 0 && (await existsFn('nft'))) {
      const nftRes = await runner('nft', ['list', 'ruleset'], { timeoutMs: 4000, env: C_ENV });
      if (nftRes.code === 0 && nftRes.stdout.trim()) {
        rawRules.push(...nftRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
      }
    }
    return {
      engine,
      active: rawRules.length > 0,
      zone: null,
      policy: null,
      ports: [],
      services: [],
      richRuleCount: 0,
      richRules: [],
      selinux: mac.selinux,
      apparmor: mac.apparmor,
      rawRules,
    };
  }

  return {
    engine: 'none',
    active: false,
    zone: null,
    policy: null,
    ports: [],
    services: [],
    richRuleCount: 0,
    richRules: [],
    selinux: mac.selinux,
    apparmor: mac.apparmor,
    rawRules: [],
  };
}

function buildStatusFindings(status: FwStatusData): { findings: Finding[]; nextSteps: NextStep[] } {
  const findings: Finding[] = [];
  const nextSteps: NextStep[] = [];

  if (status.engine === 'none') {
    findings.push({
      severity: 'warn',
      title: '未检测到活动防火墙服务',
      detail: '未检测到运行中的 firewalld / ufw，也未发现 iptables / nftables 工具',
    });
  } else if (status.engine === 'iptables') {
    findings.push({
      severity: 'warn',
      title: '防火墙以 iptables/nft 只读模式呈现',
      detail:
        status.rawRules.length > 0
          ? `检测到 ${status.rawRules.length} 条底层规则（firewalld/ufw 未激活，仅提供只读视图）`
          : 'firewalld 与 ufw 均未激活，当前 iptables 规则为空',
    });
  } else if (!status.active) {
    findings.push({
      severity: 'warn',
      title: `${status.engine} 未处于激活状态`,
      detail: '主机端口放行控制当前未由活动防火墙保护',
    });
  } else {
    const scope = status.zone ? `Zone=${status.zone}` : 'UFW active';
    const openList =
      status.ports.length > 0 ? status.ports.join(', ') : '(无额外开放端口)';
    const serviceList = status.services.length > 0 ? status.services.join(', ') : '(无)';
    findings.push({
      severity: 'ok',
      title: `防火墙运行正常 (${status.engine})`,
      detail: `${scope} | 策略: ${status.policy ?? '-'} | 开放端口: ${openList} | 服务: ${serviceList} | 富规则: ${status.richRuleCount}`,
    });
  }

  if (status.selinux) {
    findings.push({
      severity: status.selinux.toLowerCase() === 'enforcing' ? 'ok' : 'warn',
      title: 'SELinux 状态',
      detail: status.selinux,
    });
  }
  if (status.apparmor) {
    findings.push({
      severity: status.apparmor === 'enabled' ? 'ok' : 'warn',
      title: 'AppArmor 状态',
      detail: status.apparmor,
    });
  }

  nextSteps.push(
    { label: '管理富规则 (源IP限制/转发/限速)', command: 'ant-eyes sec rich' },
    { label: '配置端口来源 IP 白名单', command: 'ant-eyes sec whitelist' },
  );

  return { findings, nextSteps };
}

/**
 * Inspect firewall status (firewalld / ufw / iptables fallback) or open/close ports with SSH anti-lockout protection.
 */
export async function runSecFw(opts: SecFwOptions = {}): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const action: FirewallAction = opts.action ?? 'status';

  if (action !== 'status' && action !== 'open' && action !== 'close') {
    throw new Error(`Invalid sec fw action: ${String(action)}`);
  }

  if (action === 'status') {
    const status = await inspectFirewallStatus(opts);
    const { findings, nextSteps } = buildStatusFindings(status);
    return {
      title: '防火墙状态总览 (sec fw)',
      summary:
        status.engine === 'none'
          ? '未检测到活动防火墙引擎'
          : `${status.engine} (${status.active ? '运行中' : '未激活'}) — 开放端口 ${status.ports.length} 个，富规则 ${status.richRuleCount} 条`,
      data: status,
      findings,
      nextSteps,
    };
  }

  const port = opts.port?.trim() ?? '';
  const proto: TransportProto = opts.proto ?? 'tcp';
  if (!validatePortSpec(port)) {
    throw new Error(`Invalid or missing --port specification: "${port}"`);
  }
  if (proto !== 'tcp' && proto !== 'udp') {
    throw new Error(`Invalid --proto (expected tcp or udp): "${String(proto)}"`);
  }

  const { engine } = await resolveFirewallEngine({
    platform: opts.platform,
    runner,
    commandExistsFn: existsFn,
  });

  if (engine !== 'firewalld' && engine !== 'ufw') {
    const status = await inspectFirewallStatus(opts);
    const res = buildUnsupportedFirewallResult(
      `防火墙端口${action === 'open' ? '放行' : '关闭'} (sec fw)`,
      engine,
      '仅支持在激活状态的 firewalld 或 ufw 上执行端口修改；当前仅提供只读规则查看。',
    );
    res.data = { ...res.data, status };
    return res;
  }

  // SSH anti-lockout check when closing ports (ALWAYS enforced, even with --yes)
  if (action === 'close') {
    const sshdRaw =
      opts.sshdConfigRaw !== undefined
        ? opts.sshdConfigRaw
        : (await readFileSafe('/etc/ssh/sshd_config', opts.readFileFn)) ?? '';
    const sshPort = opts.sshPort ?? detectCurrentSshPort(sshdRaw, opts.sshConnEnv);
    if (portSpecCoversPort(port, sshPort)) {
      const activeAllowedCidrs = extractSshClientIp(opts.sshConnEnv)
        ? await queryActiveSshAllowedCidrs(engine, sshPort, runner)
        : [];
      assertSshNotLockedOut(sshPort, sshPort, activeAllowedCidrs, opts.sshConnEnv);
    }
  }

  const permanent = !opts.temporary;
  const planned = buildPortRuleCommands(engine, action, port, proto, permanent);
  const plannedStrings = formatPlannedCommands(planned);
  const dryRun = Boolean(opts.dryRun);
  const actionTitle = `防火墙${action === 'open' ? '放行' : '关闭'}端口 ${port}/${proto} (sec fw)`;

  const approved = await checkWriteConsent(
    opts,
    `确认执行以下命令以${action === 'open' ? '放行' : '关闭'}端口 ${port}/${proto}?\n${plannedStrings.join(' && ')}`,
  );
  if (!approved) {
    return buildCancelledResult(actionTitle, '防火墙端口变更', plannedStrings, {
      engine,
      action,
      port,
      proto,
      permanent,
    });
  }

  const execRes = await executePlannedCommands(planned, runner, dryRun);
  if (!execRes.ok && execRes.failedResult) {
    return buildWriteFailureResult(actionTitle, execRes.failedResult, execRes.executedCommands, {
      engine,
      action,
      port,
      proto,
    });
  }

  const findings: Finding[] = [
    {
      severity: 'ok',
      title: dryRun ? '防火墙端口变更演练就绪' : '防火墙端口规则已更新',
      detail: `执行命令: ${plannedStrings.join(' && ')}`,
    },
  ];

  if (engine === 'ufw' && opts.temporary) {
    findings.push({
      severity: 'warn',
      title: 'UFW 不支持仅临时规则',
      detail: 'UFW 规则写入后即持久生效，已忽略 --temporary 临时模式标志',
    });
  }

  let updatedStatus: FwStatusData | undefined;
  if (!dryRun) {
    updatedStatus = await inspectFirewallStatus(opts);
    findings.push({
      severity: 'ok',
      title: '最新开放端口清单',
      detail: updatedStatus.ports.length > 0 ? updatedStatus.ports.join(', ') : '(无开放端口)',
    });
  }

  return {
    title: actionTitle,
    summary: dryRun
      ? `[DRY-RUN] 预览${action === 'open' ? '放行' : '关闭'}端口 ${port}/${proto} (${engine})`
      : `已${action === 'open' ? '放行' : '关闭'}端口 ${port}/${proto} (${engine})`,
    data: {
      engine,
      action,
      port,
      proto,
      permanent,
      dryRun,
      plannedCommands: plannedStrings,
      executedCommands: execRes.executedCommands,
      ...(updatedStatus ? { status: updatedStatus } : {}),
    },
    findings,
    nextSteps: [{ label: '查看防火墙状态与端口清单', command: 'ant-eyes sec fw' }],
  };
}
