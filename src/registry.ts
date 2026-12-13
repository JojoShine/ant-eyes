import { renderModuleResult, renderTable } from './core/ui.js';
import type {
  CommandEntry,
  CommandGroup,
  GlobalOptions,
  ModuleResult,
} from './core/types.js';
import { runSysStatus, type SystemSnapshot } from './modules/sys/status.js';
import { runSysCron, type CronEntry, type SysCronAction } from './modules/sys/cron.js';
import { runSysTime, type TimeStatus } from './modules/sys/time.js';
import { runSysDisk, type SysDiskData } from './modules/sys/disk.js';
import {
  runSysRepo,
  type MirrorProvider,
  type SysRepoAction,
} from './modules/sys/repo.js';
import { runNetInfo, type NetInfoData } from './modules/net/info.js';
import { runNetArp, type ArpEntry } from './modules/net/arp.js';
import { runNetPorts, type NetPortsData } from './modules/net/ports.js';
import { runNetProbe, type ProbeData } from './modules/net/probe.js';
import {
  runSecFw,
  type FirewallAction,
  type FwStatusData,
  type TransportProto,
} from './modules/sec/firewall.js';
import {
  runSecRich,
  type IndexedRichRule,
  type RichAction,
  type RichRuleKind,
} from './modules/sec/rich.js';
import { runSecWhitelist, type WhitelistAction } from './modules/sec/whitelist.js';
import {
  runSecAcl,
  type AclAction,
  type AclKind,
  type IpsetInfo,
  type PosixAclEntry,
  type TcpWrapperEntry,
} from './modules/sec/acl.js';
import {
  runSecCert,
  type CertAction,
  type CertInspectEntry,
  type CertIssueMethod,
} from './modules/sec/cert.js';
import {
  renderTrafficTables,
  runOpsTraffic,
  type OpsTrafficData,
} from './modules/ops/traffic.js';
import {
  runOpsNginxLog,
  type NginxAnalysisResult,
} from './modules/ops/nginx-log.js';
import {
  runOpsIo,
  type OpsIoData,
  type OpsIoMode,
} from './modules/ops/io.js';
import {
  runOpsAudit,
  type AuthAuditData,
} from './modules/ops/audit.js';
import {
  THREAT_POOL_PORTS,
  isSuspiciousThreatProcess,
  runOpsThreat,
  type ThreatSnapshot,
} from './modules/ops/threat.js';
import {
  COMPOSE_SERVICES,
  COMPOSE_SERVICE_NAMES,
  type ComposeServiceName,
} from './modules/install/compose/templates.js';
import {
  runInstallCompose,
  runInstallLs,
  runInstallManage,
  type ComposeInstanceSummary,
  type ComposeManageAction,
} from './modules/install/compose/engine.js';
import {
  runInstallDocker,
  type DockerRepoMirror,
} from './modules/install/native/docker.js';
import {
  runInstallNginx,
  type NginxInstallSource,
} from './modules/install/native/nginx.js';
import {
  runInstallNvm,
  runInstallPython,
} from './modules/install/native/runtime.js';
import { runGuide } from './guide/scenarios.js';

/** Metadata for one of the 5 top-level navigation groups. */
export interface TopGroupMeta {
  id: Exclude<CommandGroup, 'guide'>;
  title: string;
  description: string;
}

/** Declarative CLI option specification attached to a registry command entry. */
export interface CliOptionDef {
  flags: string;
  description: string;
  defaultValue?: string | boolean;
  choices?: readonly string[];
}

/** Declarative positional argument specification attached to a registry command entry. */
export interface CliArgDef {
  syntax: string;
  description: string;
}

/** Extended registry entry supporting CLI option generation and table formatting while staying assignable to `CommandEntry`. */
export interface RegistryCommand extends CommandEntry {
  arguments?: CliArgDef[];
  options?: CliOptionDef[];
  formatTable?: (result: ModuleResult<unknown>, opts: GlobalOptions) => string;
}

/** Ordered list of the 5 top-level functional groups shown in CLI help and interactive home. */
export const TOP_GROUPS: readonly TopGroupMeta[] = [
  {
    id: 'sys',
    title: '系统基础',
    description: '服务器占用体检、定时任务、时间同步、磁盘与软件源管理',
  },
  {
    id: 'net',
    title: '网络运维',
    description: '网卡/IP/路由/ARP、连通性与寻址、端口占用',
  },
  {
    id: 'sec',
    title: '网络安全',
    description: '防火墙状态/规则/富规则、白名单、ACL、SSL 证书',
  },
  {
    id: 'install',
    title: '中间件安装',
    description: 'Docker/Nginx 本机安装、8 大 Compose 中间件（选版本）、运行环境',
  },
  {
    id: 'ops',
    title: '运维排错',
    description: '实时流量、Nginx 日志风控、IO 阻塞、访问溯源、异常/挖矿检测',
  },
];

/** Canonical v2/v3 legacy command mappings to v4 replacements. */
export const LEGACY_HINTS: Record<string, string> = {
  'check --system': 'ant-eyes sys status',
  'check --network': 'ant-eyes net info / ant-eyes net ports',
  'check --security': 'ant-eyes ops audit / ant-eyes ops threat',
  'check --firewall': 'ant-eyes sec fw',
  check: 'ant-eyes sys status / ant-eyes net info / ant-eyes sec fw / ant-eyes ops audit',
  'manage firewall': 'ant-eyes sec fw',
  'manage cron': 'ant-eyes sys cron',
  'manage time': 'ant-eyes sys time',
  'manage disk': 'ant-eyes sys disk',
  'manage performance': 'ant-eyes ops io',
  certbot: 'ant-eyes sec cert',
  'renew-cert': 'ant-eyes sec cert',
  'manage-cert': 'ant-eyes sec cert',
};

const GLOBAL_FLAG_TOKENS = new Set([
  '--json',
  '--dry-run',
  '-y',
  '--yes',
  '--auto-install',
  '--no-color',
]);

function formatLegacyHint(legacyKey: string, target: string): string {
  return [
    `旧版命令 "${legacyKey}" 已在 ant-eyes v4 中升级替换 (Legacy command migrated):`,
    `请改用 -> ${target}`,
    `提示: 运行 "ant-eyes --help" 查看完整命令树，或直接运行 "ant-eyes" 进入交互式主面板。`,
  ].join('\n');
}

/**
 * Inspect CLI argument tokens (excluding global flags) and return a bilingual migration hint
 * when a legacy v2/v3 command is detected; otherwise return `null`.
 */
export function getLegacyMigrationHint(argv: string[]): string | null {
  const tokens = argv.map((t) => t.trim()).filter((t) => t.length > 0 && !GLOBAL_FLAG_TOKENS.has(t));
  if (tokens.length === 0) {
    return null;
  }

  const head = tokens[0].toLowerCase();

  if (head === 'check') {
    const rest = tokens.slice(1).map((t) => t.toLowerCase());
    if (rest.includes('--system')) {
      return formatLegacyHint('check --system', LEGACY_HINTS['check --system']);
    }
    if (rest.includes('--network')) {
      return formatLegacyHint('check --network', LEGACY_HINTS['check --network']);
    }
    if (rest.includes('--security')) {
      return formatLegacyHint('check --security', LEGACY_HINTS['check --security']);
    }
    if (rest.includes('--firewall')) {
      return formatLegacyHint('check --firewall', LEGACY_HINTS['check --firewall']);
    }
    return formatLegacyHint('check', LEGACY_HINTS.check);
  }

  if (head === 'manage') {
    const sub = tokens[1]?.toLowerCase();
    if (sub) {
      const key = `manage ${sub}`;
      const mapped = LEGACY_HINTS[key];
      if (mapped) {
        return formatLegacyHint(key, mapped);
      }
    }
    return formatLegacyHint(
      sub ? `manage ${sub}` : 'manage',
      'ant-eyes sec fw / ant-eyes sys cron / ant-eyes sys time / ant-eyes sys disk / ant-eyes ops io',
    );
  }

  if (head === 'certbot' || head === 'renew-cert' || head === 'manage-cert') {
    return formatLegacyHint(head, LEGACY_HINTS[head]);
  }

  return null;
}

function formatBytesGiB(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return '-';
  }
  const gib = bytes / (1024 * 1024 * 1024);
  if (gib >= 1) {
    return `${gib.toFixed(1)}G`;
  }
  const mib = bytes / (1024 * 1024);
  return `${mib.toFixed(0)}M`;
}

function formatSysStatusTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const snap = result.data as SystemSnapshot | undefined;
  if (!snap || typeof snap !== 'object') {
    return '';
  }

  const sections: string[] = [];

  if (Array.isArray(snap.disks) && snap.disks.length > 0) {
    sections.push(
      renderTable(
        ['挂载点', '容量%', 'Inode%', '已用', '总容量'],
        snap.disks.map((d) => [
          d.mount,
          `${d.usedPercent}%`,
          `${d.inodePercent}%`,
          formatBytesGiB(d.usedBytes),
          formatBytesGiB(d.totalBytes),
        ]),
        { noColor: opts.noColor },
      ),
    );
  }

  if (Array.isArray(snap.topProcesses) && snap.topProcesses.length > 0) {
    sections.push(
      renderTable(
        ['PID', 'CPU%', '内存%', '命令', '用户', '状态'],
        snap.topProcesses.slice(0, 8).map((p) => [
          String(p.pid),
          `${p.cpuPercent}%`,
          `${p.memPercent}%`,
          p.command,
          p.user,
          p.stat,
        ]),
        { noColor: opts.noColor },
      ),
    );
  }

  return sections.join('\n\n');
}

function formatSysCronTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as { entries?: CronEntry[] } | undefined;
  if (!data || !Array.isArray(data.entries) || data.entries.length === 0) {
    return '';
  }
  return renderTable(
    ['编号', '表达式', '周期说明', '命令'],
    data.entries.map((e) => [String(e.index), e.expr, e.description, e.command]),
    { noColor: opts.noColor },
  );
}

function formatSysTimeTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as Partial<TimeStatus> | undefined;
  if (!data || typeof data.timezone !== 'string') {
    return '';
  }
  return renderTable(
    ['属性', '状态值'],
    [
      ['时区', data.timezone || '-'],
      ['本地时间', data.localTime || '-'],
      ['UTC 时间', data.utcTime || '-'],
      ['NTP 启用', data.ntpActive ? '是' : '否'],
      ['时钟已同步', data.ntpSynced ? '是' : '否'],
      ['同步工具', data.syncTool || '-'],
      ['时间源', data.source ?? '-'],
      ['时钟偏移', data.offset ?? '-'],
      ['Stratum', data.stratum !== null && data.stratum !== undefined ? String(data.stratum) : '-'],
    ],
    { noColor: opts.noColor },
  );
}

function formatSysDiskTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as Partial<SysDiskData> | undefined;
  if (!data || !Array.isArray(data.devices) || data.devices.length === 0) {
    return '';
  }
  const safeSet = new Set((data.safeMountable ?? []).map((d) => d.name));
  return renderTable(
    ['设备', '大小', '类型', '文件系统', '挂载点', '可安全挂载', 'UUID'],
    data.devices.map((d) => [
      d.path ?? `/dev/${d.name}`,
      d.size || '-',
      d.type || '-',
      d.fstype || '-',
      d.mountpoint || '-',
      safeSet.has(d.name) ? '是' : '否',
      d.uuid || '-',
    ]),
    { noColor: opts.noColor },
  );
}

function formatNetInfoTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as Partial<NetInfoData> | undefined;
  if (!data || typeof data !== 'object') {
    return '';
  }

  const sections: string[] = [];

  if (Array.isArray(data.interfaces) && data.interfaces.length > 0) {
    sections.push(
      renderTable(
        ['网卡', '状态', 'IPv4', '速率', '丢包/错包', 'MAC', 'MTU', 'IPv6'],
        data.interfaces.map((i) => [
          i.name,
          i.state,
          i.ipv4.join(', ') || '-',
          i.speed ?? '-',
          `${i.rxDropped + i.txDropped}/${i.rxErrors + i.txErrors}`,
          i.mac || '-',
          i.mtu > 0 ? String(i.mtu) : '-',
          i.ipv6.join(', ') || '-',
        ]),
        { noColor: opts.noColor },
      ),
    );
  }

  if (Array.isArray(data.routes) && data.routes.length > 0) {
    sections.push(
      renderTable(
        ['目标网段', '网关', '出接口', '协议', 'Metric'],
        data.routes.map((r) => [
          r.destination,
          r.gateway ?? '-',
          r.dev ?? '-',
          r.proto ?? '-',
          r.metric !== null ? String(r.metric) : '-',
        ]),
        { noColor: opts.noColor },
      ),
    );
  }

  if (data.dns) {
    sections.push(
      renderTable(
        ['DNS 配置项', '值'],
        [
          ['Nameservers', data.dns.nameservers.join(', ') || '-'],
          ['Search', data.dns.search.join(', ') || '-'],
        ],
        { noColor: opts.noColor },
      ),
    );
  }

  return sections.join('\n\n');
}

function formatNetArpTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const entries = result.data as ArpEntry[] | undefined;
  if (!Array.isArray(entries) || entries.length === 0) {
    return '';
  }
  return renderTable(
    ['IP', '状态', 'MAC', '网卡'],
    entries.map((e) => [e.ip, e.state, e.mac || '-', e.dev || '-']),
    { noColor: opts.noColor },
  );
}

function formatNetPortsTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as Partial<NetPortsData> | undefined;
  if (!data || typeof data !== 'object') {
    return '';
  }

  const sections: string[] = [];

  if (Array.isArray(data.listening) && data.listening.length > 0) {
    sections.push(
      renderTable(
        ['端口', '协议', '绑定地址', '进程', '暴露风险', 'PID'],
        data.listening.map((p) => [
          String(p.port),
          p.proto.toUpperCase(),
          p.bind,
          p.process || '-',
          p.exposedSensitive ? 'WARN(公网暴露)' : '正常',
          p.pid !== null ? String(p.pid) : '-',
        ]),
        { noColor: opts.noColor },
      ),
    );
  }

  if (data.tcp && data.tcp.total > 0) {
    const stateRows = Object.entries(data.tcp.states)
      .sort((a, b) => b[1] - a[1])
      .map(([state, count]) => [state, String(count)]);
    if (stateRows.length > 0) {
      sections.push(renderTable(['TCP 状态', '连接数'], stateRows, { noColor: opts.noColor }));
    }

    if (data.tcp.topRemoteIps.length > 0) {
      sections.push(
        renderTable(
          ['Top 对端 IP', '连接数'],
          data.tcp.topRemoteIps.map((item) => [item.ip, String(item.count)]),
          { noColor: opts.noColor },
        ),
      );
    }
  }

  return sections.join('\n\n');
}

function formatNetProbeTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as Partial<ProbeData> | undefined;
  if (!data || !data.dns || !data.ping || !data.tcp || !data.http || !data.trace) {
    return '';
  }

  const rows: string[][] = [
    [
      'DNS',
      data.dns.status.toUpperCase(),
      `${data.dns.durationMs} ms`,
      data.dns.status === 'ok'
        ? `${data.dns.server}: ${data.dns.addresses.join(', ')}`
        : data.dns.status === 'skipped'
          ? 'IP 地址'
          : data.dns.error ?? '-',
    ],
    [
      'ICMP Ping',
      data.ping.status.toUpperCase(),
      data.ping.avgMs !== null ? `${data.ping.avgMs} ms` : '-',
      data.ping.lossPercent !== null
        ? `丢包 ${data.ping.lossPercent}% (${data.ping.received ?? 0}/${data.ping.transmitted ?? 0})`
        : data.ping.error ?? '-',
    ],
    [
      'TCP 端口',
      data.tcp.status.toUpperCase(),
      data.tcp.latencyMs !== null ? `${data.tcp.latencyMs} ms` : '-',
      data.tcp.status === 'skipped' ? '未指定端口' : data.tcp.message,
    ],
    [
      'HTTP/TLS',
      data.http.status.toUpperCase(),
      data.http.ttfbMs !== null ? `${data.http.ttfbMs} ms` : '-',
      data.http.status === 'ok'
        ? `HTTP ${data.http.statusCode ?? '-'}${data.http.redirectLocation ? ` -> ${data.http.redirectLocation}` : ''}${data.http.tls ? ` | TLS ${data.http.tls.daysRemaining ?? '-'}d (${data.http.tls.issuer ?? '-'})` : ''}`
        : data.http.status === 'skipped'
          ? '非 HTTP URL'
          : data.http.error ?? '-',
    ],
    [
      '路由追踪',
      data.trace.status.toUpperCase(),
      '-',
      data.trace.hops.length > 0
        ? `${data.trace.tool ?? 'trace'} 共 ${data.trace.hops.length} 跳`
        : data.trace.suggestion ?? data.trace.error ?? '-',
    ],
  ];

  const sections = [renderTable(['探测项', '状态', '耗时', '结果摘要'], rows, { noColor: opts.noColor })];

  if (data.trace.hops.length > 0) {
    sections.push(
      renderTable(
        ['跳数', '节点', 'RTT'],
        data.trace.hops.map((h) => [
          String(h.hop),
          h.host,
          h.rttMs !== null ? `${h.rttMs} ms` : '*',
        ]),
        { noColor: opts.noColor },
      ),
    );
  }

  return sections.join('\n\n');
}

type ExtraOpts = Record<string, unknown>;

function strOpt(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function parseNumOpt(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') {
    return undefined;
  }
  return typeof val === 'number' ? val : Number(val);
}

function parseDeleteIndex(rawOpts: ExtraOpts): number | undefined {
  return parseNumOpt(rawOpts.deleteIndex ?? rawOpts.delete);
}

function formatSecFwTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const rawData = result.data as { status?: FwStatusData } & Partial<FwStatusData> | undefined;
  const candidate = rawData?.status ?? rawData;
  if (!candidate || typeof candidate.engine !== 'string' || typeof candidate.active !== 'boolean') {
    return '';
  }
  const status = candidate as FwStatusData;
  const rows: string[][] = [
    ['防火墙引擎', status.engine],
    ['运行状态', status.active ? '运行中' : '未激活'],
    ['默认 Zone', status.zone ?? '-'],
    ['默认策略', status.policy ?? '-'],
    ['开放端口', status.ports?.length ? status.ports.join(', ') : '-'],
    ['放行服务', status.services?.length ? status.services.join(', ') : '-'],
    ['富规则数', String(status.richRuleCount ?? 0)],
  ];
  if (status.selinux) {
    rows.push(['SELinux', status.selinux]);
  }
  if (status.apparmor) {
    rows.push(['AppArmor', status.apparmor]);
  }
  return renderTable(['项目', '状态值'], rows, { noColor: opts.noColor });
}

function formatSecRichTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as { rules?: IndexedRichRule[] } | undefined;
  if (!data || !Array.isArray(data.rules) || data.rules.length === 0) {
    return '';
  }
  return renderTable(
    ['编号', '规则内容'],
    data.rules.map((r) => [String(r.index), r.raw]),
    { noColor: opts.noColor },
  );
}

function formatSecWhitelistTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as { rules?: string[]; openPorts?: string[] } | undefined;
  if (!data || !Array.isArray(data.rules) || data.rules.length === 0) {
    return '';
  }
  return renderTable(
    ['编号', '白名单/封禁规则'],
    data.rules.map((rule, idx) => [String(idx + 1), rule]),
    { noColor: opts.noColor },
  );
}

function formatSecAclTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as {
    kind?: string;
    entries?: PosixAclEntry[];
    allowEntries?: TcpWrapperEntry[];
    denyEntries?: TcpWrapperEntry[];
    ipsets?: IpsetInfo[];
  } | undefined;
  if (!data) {
    return '';
  }
  if (data.kind === 'posix' && Array.isArray(data.entries) && data.entries.length > 0) {
    return renderTable(
      ['类型', '主体', '权限', '默认继承'],
      data.entries.map((e) => [e.type, e.name || '(默认)', e.perms, e.isDefault ? '是' : '否']),
      { noColor: opts.noColor },
    );
  }
  if (data.kind === 'hosts') {
    const sections: string[] = [];
    if (Array.isArray(data.allowEntries) && data.allowEntries.length > 0) {
      sections.push(
        renderTable(
          ['hosts.allow 编号', '服务', '来源网段'],
          data.allowEntries.map((e) => [String(e.index), e.service, e.hosts]),
          { noColor: opts.noColor },
        ),
      );
    }
    if (Array.isArray(data.denyEntries) && data.denyEntries.length > 0) {
      sections.push(
        renderTable(
          ['hosts.deny 编号', '服务', '来源网段'],
          data.denyEntries.map((e) => [String(e.index), e.service, e.hosts]),
          { noColor: opts.noColor },
        ),
      );
    }
    return sections.join('\n\n');
  }
  if (data.kind === 'ipset' && Array.isArray(data.ipsets) && data.ipsets.length > 0) {
    return renderTable(
      ['集合名', '类型', '条目数', '条目预览'],
      data.ipsets.map((s) => [s.name, s.type, String(s.entries.length), s.entries.join(', ') || '-']),
      { noColor: opts.noColor },
    );
  }
  return '';
}

function formatSecCertTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as { certs?: CertInspectEntry[] } | undefined;
  if (!data || !Array.isArray(data.certs) || data.certs.length === 0) {
    return '';
  }
  return renderTable(
    ['证书路径', '状态', '剩余天数', 'Subject', '到期时间'],
    data.certs.map((c) => [
      c.path,
      c.severity.toUpperCase(),
      String(c.daysLeft),
      c.subject || '-',
      c.expiresAt,
    ]),
    { noColor: opts.noColor },
  );
}

function formatOpsTrafficTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as Partial<OpsTrafficData> | undefined;
  if (!data || typeof data !== 'object') {
    return '';
  }
  return renderTrafficTables(data, opts.noColor).join('\n\n');
}

function formatOpsNginxLogTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as Partial<NginxAnalysisResult> | undefined;
  if (!data || typeof data.totalLines !== 'number') {
    return '';
  }

  const sections: string[] = [];

  if (data.statusDistribution) {
    sections.push(
      renderTable(
        ['总行数', '有效行', '异常行', '2xx', '3xx', '4xx', '5xx'],
        [
          [
            String(data.totalLines),
            String(data.validLines ?? 0),
            String(data.malformedLines ?? 0),
            String(data.statusDistribution['2xx'] ?? 0),
            String(data.statusDistribution['3xx'] ?? 0),
            String(data.statusDistribution['4xx'] ?? 0),
            String(data.statusDistribution['5xx'] ?? 0),
          ],
        ],
        { noColor: opts.noColor },
      ),
    );
  }

  if (Array.isArray(data.topIps) && data.topIps.length > 0) {
    sections.push(
      renderTable(
        ['Top 来源 IP', '请求数'],
        data.topIps.map((item) => [item.key, String(item.count)]),
        { noColor: opts.noColor },
      ),
    );
  }

  if (Array.isArray(data.topUris) && data.topUris.length > 0) {
    sections.push(
      renderTable(
        ['Top 请求 URI', '请求数'],
        data.topUris.map((item) => [item.key, String(item.count)]),
        { noColor: opts.noColor },
      ),
    );
  }

  if (Array.isArray(data.slowRequests) && data.slowRequests.length > 0) {
    sections.push(
      renderTable(
        ['慢请求 URI (Top 10)', '状态码', '耗时(s)', '来源 IP', 'Upstream'],
        data.slowRequests.map((s) => [
          `${s.method} ${s.uri}`,
          String(s.status),
          String(s.requestTimeSec),
          s.ip,
          s.upstream ?? '-',
        ]),
        { noColor: opts.noColor },
      ),
    );
  }

  if (Array.isArray(data.riskHits) && data.riskHits.length > 0) {
    sections.push(
      renderTable(
        ['风控规则', '级别', '命中次数', '涉及 IP', '样本预览'],
        data.riskHits.map((hit) => [
          hit.rule,
          hit.severity.toUpperCase(),
          String(hit.count),
          hit.ips.slice(0, 3).join(', ') || '-',
          hit.samples[0] ?? '-',
        ]),
        { noColor: opts.noColor },
      ),
    );
  }

  return sections.join('\n\n');
}

function formatOpsIoTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as Partial<OpsIoData> | undefined;
  if (!data || typeof data !== 'object' || !data.mode) {
    return '';
  }

  const sections: string[] = [];

  if (data.mode === 'bottleneck') {
    if (Array.isArray(data.dStateProcesses) && data.dStateProcesses.length > 0) {
      sections.push(
        renderTable(
          ['D状态 PID', 'PPID', '进程名', 'WCHAN', '命令行'],
          data.dStateProcesses.map((p) => [
            String(p.pid),
            String(p.ppid),
            p.comm || '-',
            p.wchan || '-',
            p.cmdline || '-',
          ]),
          { noColor: opts.noColor },
        ),
      );
    }

    if (Array.isArray(data.diskRates) && data.diskRates.length > 0) {
      sections.push(
        renderTable(
          ['磁盘设备', '读 MB/s', '写 MB/s', 'IOPS(读/写)', 'await(ms)', '利用率%'],
          data.diskRates.map((d) => [
            d.device,
            String(d.readMBps),
            String(d.writeMBps),
            `${d.readIops}/${d.writeIops}`,
            String(d.awaitMs),
            `${d.utilPercent}%`,
          ]),
          { noColor: opts.noColor },
        ),
      );
    }

    if (Array.isArray(data.topIoProcesses) && data.topIoProcesses.length > 0) {
      sections.push(
        renderTable(
          ['高IO PID', '进程名', '读(KB/s)', '写(KB/s)', '命令行'],
          data.topIoProcesses.map((p) => [
            String(p.pid),
            p.comm || '-',
            (p.readBytesPerSec / 1024).toFixed(1),
            (p.writeBytesPerSec / 1024).toFixed(1),
            p.cmdline || '-',
          ]),
          { noColor: opts.noColor },
        ),
      );
    }

    if (Array.isArray(data.deletedOpenFiles) && data.deletedOpenFiles.length > 0) {
      sections.push(
        renderTable(
          ['幽灵 PID', 'FD', '进程名', '占用(MB)', '已删除文件路径'],
          data.deletedOpenFiles.map((f) => [
            String(f.pid),
            f.fd,
            f.comm || '-',
            String(f.sizeMB),
            f.path,
          ]),
          { noColor: opts.noColor },
        ),
      );
    }
    return sections.join('\n\n');
  }

  if (data.mode === 'smart') {
    sections.push(
      renderTable(
        ['设备', 'SMART 健康状态', '温度'],
        [
          [
            data.device ?? '-',
            data.healthStatus ?? (data.dryRun ? 'DRY-RUN' : 'UNKNOWN'),
            data.temperatureC !== null && data.temperatureC !== undefined
              ? `${data.temperatureC}°C`
              : '-',
          ],
        ],
        { noColor: opts.noColor },
      ),
    );
    if (Array.isArray(data.attributes) && data.attributes.length > 0) {
      sections.push(
        renderTable(
          ['ID', 'SMART 属性', '原始值'],
          data.attributes.slice(0, 15).map((a) => [a.id, a.name, a.rawValue]),
          { noColor: opts.noColor },
        ),
      );
    }
    return sections.join('\n\n');
  }

  if (data.mode === 'fio') {
    return renderTable(
      ['压测目录', '状态', '读性能', '写性能'],
      [
        [
          data.targetDir ?? '-',
          data.dryRun ? 'DRY-RUN' : data.cancelled ? '已取消' : `exit=${data.exitCode ?? 0}`,
          data.readSummary ?? '-',
          data.writeSummary ?? '-',
        ],
      ],
      { noColor: opts.noColor },
    );
  }

  return '';
}

function formatOpsAuditTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as Partial<AuthAuditData> | undefined;
  if (!data || typeof data !== 'object') {
    return '';
  }

  const sections: string[] = [];

  if (Array.isArray(data.topBruteIps) && data.topBruteIps.length > 0) {
    sections.push(
      renderTable(
        ['爆破来源 IP (Top 10)', '失败次数'],
        data.topBruteIps.map((item) => [item.ip, String(item.count)]),
        { noColor: opts.noColor },
      ),
    );
  }

  if (Array.isArray(data.topTargetedUsers) && data.topTargetedUsers.length > 0) {
    sections.push(
      renderTable(
        ['高频被撞用户名', '尝试次数'],
        data.topTargetedUsers.map((item) => [item.user, String(item.count)]),
        { noColor: opts.noColor },
      ),
    );
  }

  if (Array.isArray(data.recentSuccess) && data.recentSuccess.length > 0) {
    sections.push(
      renderTable(
        ['近期登录时间', '用户', '来源 IP', '认证方式'],
        data.recentSuccess.slice(0, 15).map((s) => [s.time, s.user, s.ip, s.method]),
        { noColor: opts.noColor },
      ),
    );
  }

  if (Array.isArray(data.sudoCommands) && data.sudoCommands.length > 0) {
    sections.push(
      renderTable(
        ['Sudo 时间', '用户', '提权目标', '执行命令'],
        data.sudoCommands.slice(0, 15).map((s) => [s.time, s.user, s.runAs, s.command]),
        { noColor: opts.noColor },
      ),
    );
  }

  if (Array.isArray(data.sensitiveFileChanges) && data.sensitiveFileChanges.length > 0) {
    sections.push(
      renderTable(
        ['高敏变动文件 (<=7天)', '修改时间', '距今天数'],
        data.sensitiveFileChanges.map((f) => [f.path, f.mtimeIso, `${f.daysAgo}d`]),
        { noColor: opts.noColor },
      ),
    );
  }

  return sections.join('\n\n');
}

function formatOpsThreatTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as Partial<ThreatSnapshot> | undefined;
  if (!data || typeof data !== 'object') {
    return '';
  }

  const sections: string[] = [];

  if (Array.isArray(data.processes)) {
    const flaggedProcs = data.processes.filter(isSuspiciousThreatProcess);
    if (flaggedProcs.length > 0) {
      sections.push(
        renderTable(
          ['可疑 PID', 'PPID', 'CPU%', '进程名', 'EXE', '命令行'],
          flaggedProcs.slice(0, 15).map((p) => [
            String(p.pid),
            String(p.ppid),
            `${p.cpu}%`,
            p.comm || '-',
            p.exe || '-',
            p.cmdline || '-',
          ]),
          { noColor: opts.noColor },
        ),
      );
    }
  }

  if (Array.isArray(data.connections)) {
    const poolConns = data.connections.filter((c) => THREAT_POOL_PORTS.has(c.remotePort));
    if (poolConns.length > 0) {
      sections.push(
        renderTable(
          ['外连 PID', '矿池对端 IP', '端口', '进程'],
          poolConns.slice(0, 15).map((c) => [
            c.pid !== null ? String(c.pid) : '-',
            c.remoteIp,
            String(c.remotePort),
            c.process || '-',
          ]),
          { noColor: opts.noColor },
        ),
      );
    }
  }

  return sections.join('\n\n');
}

function formatInstallLsTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as { instances?: ComposeInstanceSummary[] } | undefined;
  if (!data || !Array.isArray(data.instances) || data.instances.length === 0) {
    return '';
  }
  return renderTable(
    ['实例名', '镜像:版本', '状态', '健康', '端口映射', '内存上限', '目录'],
    data.instances.map((inst) => [
      inst.instance,
      inst.image || '-',
      inst.status,
      inst.health,
      inst.ports.join(', ') || '-',
      inst.memLimit || '-',
      inst.dir,
    ]),
    { noColor: opts.noColor },
  );
}

function formatInstallComposeTable(result: ModuleResult<unknown>, opts: GlobalOptions): string {
  const data = result.data as
    | {
        service?: string;
        instanceName?: string;
        imageRef?: string;
        port?: number;
        secondaryPort?: number;
        bindHost?: string;
        memLimit?: string;
        dir?: string;
        passwordLocation?: string;
        dryRun?: boolean;
        healthStatus?: string;
        exitCode?: number;
      }
    | undefined;
  if (!data || typeof data.service !== 'string' || typeof data.imageRef !== 'string') {
    return '';
  }
  const portsText =
    data.secondaryPort !== undefined
      ? `${data.bindHost ?? '127.0.0.1'}:${data.port}, ${data.bindHost ?? '127.0.0.1'}:${data.secondaryPort}`
      : `${data.bindHost ?? '127.0.0.1'}:${data.port ?? '-'}`;
  const modeStatus = data.dryRun
    ? 'DRY-RUN 演练'
    : data.exitCode !== undefined && data.exitCode !== 0
      ? `failed (exit ${data.exitCode})`
      : data.healthStatus ?? 'deployed';
  return renderTable(
    ['配置项', '值'],
    [
      ['中间件', data.service],
      ['实例名', data.instanceName ?? '-'],
      ['镜像版本', data.imageRef],
      ['端口映射', portsText],
      ['内存上限', data.memLimit ?? '-'],
      ['安装目录', data.dir ?? '-'],
      ['凭据位置 (.env 0600)', data.passwordLocation ?? '-'],
      ['模式/状态', modeStatus],
    ],
    { noColor: opts.noColor },
  );
}

function createComposeCommandEntry(service: ComposeServiceName): RegistryCommand {
  const meta = COMPOSE_SERVICES[service];
  const options: CliOptionDef[] = [
    {
      flags: '--version <ver>',
      description: `镜像版本 Tag (推荐: ${meta.recommendedVersions.join(' | ')}，默认 ${meta.defaultVersion})`,
    },
    {
      flags: '--port <n>',
      description: `宿主机映射端口 (默认 ${meta.defaultPort}${meta.secondaryPort ? `，管理端口 ${meta.secondaryPort}` : ''})`,
    },
    {
      flags: '--dir <path>',
      description: `实例安装目录 (默认 /opt/ant-eyes/services/${service}-<port>)`,
    },
    {
      flags: '--registry-prefix <prefix>',
      description: '可选自定义镜像仓库前缀 (如 registry.cn-hangzhou.aliyuncs.com/ns)',
    },
    {
      flags: '--bind-host <ip>',
      description: '宿主机绑定 IP (默认 127.0.0.1，可选 0.0.0.0)',
    },
    {
      flags: '--mem-limit <limit>',
      description: `容器内存上限 (默认 ${meta.defaultMemLimit}，如 512m / 1g)`,
    },
  ];

  if (service === 'kafka') {
    options.push({
      flags: '--advertised-host <host>',
      description: 'Kafka 对外宣告地址 ADVERTISED_HOST (默认 127.0.0.1)',
    });
  }

  return {
    id: `install.${service}`,
    group: 'install',
    name: service,
    title: `部署 ${meta.title}`,
    description: meta.description,
    mode: 'write',
    command: `ant-eyes install ${service}`,
    options,
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runInstallCompose(service, {
        ...opts,
        version: strOpt(raw.version),
        port: parseNumOpt(raw.port),
        dir: strOpt(raw.dir),
        registryPrefix: strOpt(raw.registryPrefix),
        bindHost: strOpt(raw.bindHost),
        memLimit: strOpt(raw.memLimit),
        advertisedHost: strOpt(raw.advertisedHost),
      });
    },
    formatTable: formatInstallComposeTable,
  };
}

/**
 * Unified command registry shared across CLI subcommands, interactive panels, and guide playbooks.
 * Modules are wired incrementally and stub-free.
 */
export const COMMANDS: RegistryCommand[] = [
  {
    id: 'sys.status',
    group: 'sys',
    name: 'status',
    title: '系统状态体检',
    description: 'CPU/内存/Swap/磁盘/inode/负载/Top进程/异常服务体检',
    mode: 'read',
    command: 'ant-eyes sys status',
    run: (opts) => runSysStatus(opts),
    formatTable: formatSysStatusTable,
  },
  {
    id: 'sys.cron',
    group: 'sys',
    name: 'cron',
    title: '定时任务管理',
    description: '查看、按模板添加、删除 crontab（含表达式校验）',
    mode: 'write',
    command: 'ant-eyes sys cron',
    options: [
      { flags: '--action <action>', description: '操作类型 (list | add | delete)', choices: ['list', 'add', 'delete'] },
      { flags: '--expr <expr>', description: '5 字段 Cron 表达式 (如 "0 2 * * *")' },
      { flags: '--preset <preset>', description: '预设模板 (hourly | daily-2am | weekly-sun | monthly-1st)' },
      { flags: '--command <cmd>', description: '要调度执行的命令' },
      { flags: '--delete <index>', description: '按编号删除定时任务 (>= 1)' },
      { flags: '-u, --user <user>', description: '指定目标系统用户' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runSysCron({
        ...opts,
        action: strOpt(raw.action) as SysCronAction | undefined,
        expr: strOpt(raw.expr),
        preset: strOpt(raw.preset),
        command: strOpt(raw.command),
        deleteIndex: parseDeleteIndex(raw),
        user: strOpt(raw.user),
      });
    },
    formatTable: formatSysCronTable,
  },
  {
    id: 'sys.time',
    group: 'sys',
    name: 'time',
    title: '系统时间与同步',
    description: '查看时区与 NTP/Chrony 同步状态、切时区、手动同步',
    mode: 'write',
    command: 'ant-eyes sys time',
    options: [
      { flags: '--set-timezone <tz>', description: '设置 IANA 时区 (如 Asia/Shanghai 或 UTC)' },
      { flags: '--sync-now', description: '立即通过 chronyc / ntpdate 触发时间同步' },
      { flags: '--ntp-server <host>', description: '指定 ntpdate 使用的 NTP 服务器地址' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runSysTime({
        ...opts,
        setTimezone: strOpt(raw.setTimezone),
        syncNow: raw.syncNow === true ? true : undefined,
        ntpServer: strOpt(raw.ntpServer),
      });
    },
    formatTable: formatSysTimeTable,
  },
  {
    id: 'sys.disk',
    group: 'sys',
    name: 'disk',
    title: '磁盘与挂载管理',
    description: '块设备与挂载清单、安全向导式格式化与 UUID 挂载',
    mode: 'write',
    command: 'ant-eyes sys disk',
    options: [
      { flags: '--action <action>', description: '操作类型 (list | mount)', choices: ['list', 'mount'] },
      { flags: '--device <path>', description: '目标空闲块设备路径 (如 /dev/sdb)' },
      { flags: '--mount <dir>', description: '目标挂载目录 (如 /data)' },
      { flags: '--fs <type>', description: '文件系统类型 (ext4 | xfs | btrfs)', choices: ['ext4', 'xfs', 'btrfs'] },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runSysDisk({
        ...opts,
        action: strOpt(raw.action) as 'list' | 'mount' | undefined,
        device: strOpt(raw.device),
        mountPoint: strOpt(raw.mountPoint) ?? strOpt(raw.mount),
        fsType: strOpt(raw.fsType) ?? strOpt(raw.fs),
      });
    },
    formatTable: formatSysDiskTable,
  },
  {
    id: 'sys.repo',
    group: 'sys',
    name: 'repo',
    title: '软件源与离线仓库',
    description: '软件源体检、自动切换国内可用源、挂载离线本地仓库源与备份恢复',
    mode: 'write',
    command: 'ant-eyes sys repo',
    arguments: [
      { syntax: '[offlineDir]', description: '离线仓库目录路径 (配合 --action load-offline)' },
    ],
    options: [
      {
        flags: '--action <action>',
        description: '操作类型 (check | switch | load-offline | restore)',
        choices: ['check', 'switch', 'load-offline', 'restore'],
      },
      { flags: '--mirror <provider>', description: '国内镜像源 (aliyun | tuna)', choices: ['aliyun', 'tuna'] },
      { flags: '--load-offline [dir]', description: '快捷挂载本地离线仓库目录' },
      { flags: '--offline-dir <dir>', description: '指定本地离线仓库目录路径' },
      { flags: '--restore', description: '从最新 .ant-eyes.bak.* 备份回滚软件源' },
    ],
    run: (opts, ...args) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      let action = strOpt(raw.action) as SysRepoAction | undefined;
      let offlineDir =
        strOpt(raw.offlineDir) ??
        (typeof raw.loadOffline === 'string' ? strOpt(raw.loadOffline) : undefined) ??
        strOpt(args[0]);

      if (!action) {
        if (raw.restore === true) {
          action = 'restore';
        } else if (raw.loadOffline !== undefined) {
          action = 'load-offline';
        } else if (raw.mirror !== undefined) {
          action = 'switch';
        }
      }

      return runSysRepo({
        ...opts,
        action,
        mirror: strOpt(raw.mirror) as MirrorProvider | undefined,
        offlineDir,
      });
    },
  },
  {
    id: 'net.info',
    group: 'net',
    name: 'info',
    title: '网卡、路由与 DNS 信息',
    description: '网卡状态/IP/MAC/MTU/速率/丢包错包、路由表与 DNS 配置',
    mode: 'read',
    command: 'ant-eyes net info',
    run: (opts) => runNetInfo(opts),
    formatTable: formatNetInfoTable,
  },
  {
    id: 'net.arp',
    group: 'net',
    name: 'arp',
    title: 'ARP 与邻居表',
    description: 'ARP/邻居表解析、FAILED/INCOMPLETE 与异常共享 MAC 告警',
    mode: 'read',
    command: 'ant-eyes net arp',
    run: (opts) => runNetArp(opts),
    formatTable: formatNetArpTable,
  },
  {
    id: 'net.ports',
    group: 'net',
    name: 'ports',
    title: '端口监听与连接状态',
    description: '监听端口与 PID 映射、敏感端口暴露检测、TCP 状态与对端 Top 10 IP',
    mode: 'read',
    command: 'ant-eyes net ports',
    run: (opts) => runNetPorts(opts),
    formatTable: formatNetPortsTable,
  },
  {
    id: 'net.probe',
    group: 'net',
    name: 'probe',
    title: '多协议连通性探测',
    description: 'DNS / ICMP Ping / TCP 端口 / HTTP+TLS / 路由追踪一站式探测',
    mode: 'read',
    command: 'ant-eyes net probe',
    arguments: [
      { syntax: '[target]', description: '探测目标 (域名 / IP / host:port / http(s)://...)' },
    ],
    options: [
      { flags: '--dns <server>', description: '指定用于对比解析的 DNS 服务器 IP' },
    ],
    run: (opts, ...args) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runNetProbe(strOpt(args[0]), {
        ...opts,
        dns: strOpt(raw.dns),
      });
    },
    formatTable: formatNetProbeTable,
  },
  {
    id: 'sec.fw',
    group: 'sec',
    name: 'fw',
    title: '防火墙状态与端口管理',
    description: '防火墙总览 (firewalld/ufw/iptables兜底)、开放端口与 SELinux/AppArmor 状态',
    mode: 'write',
    command: 'ant-eyes sec fw',
    options: [
      { flags: '--action <action>', description: '操作类型 (status | open | close)', choices: ['status', 'open', 'close'] },
      { flags: '--port <spec>', description: '端口或端口段 (如 80 或 8000-8010)' },
      { flags: '--proto <proto>', description: '传输协议 (tcp | udp)', choices: ['tcp', 'udp'] },
      { flags: '--temporary', description: '仅临时生效 (不写入永久规则)' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runSecFw({
        ...opts,
        action: strOpt(raw.action) as FirewallAction | undefined,
        port: strOpt(raw.port),
        proto: strOpt(raw.proto) as TransportProto | undefined,
        temporary: raw.temporary === true ? true : undefined,
      });
    },
    formatTable: formatSecFwTable,
  },
  {
    id: 'sec.rich',
    group: 'sec',
    name: 'rich',
    title: '防火墙富规则管理',
    description: '源 IP/CIDR 允许或拒绝、端口转发、连接限速、自定义规则与按编号删除',
    mode: 'write',
    command: 'ant-eyes sec rich',
    options: [
      { flags: '--action <action>', description: '操作类型 (list | add | delete)', choices: ['list', 'add', 'delete'] },
      {
        flags: '--kind <kind>',
        description: '富规则类型 (allow-src | deny-src | forward-port | rate-limit | custom)',
        choices: ['allow-src', 'deny-src', 'forward-port', 'rate-limit', 'custom'],
      },
      { flags: '--cidr <cidr>', description: '来源 IP 或 CIDR 网段' },
      { flags: '--port <spec>', description: '目标端口或端口段' },
      { flags: '--to-port <port>', description: '端口转发的目标端口' },
      { flags: '--to-addr <ip>', description: '端口转发的目标 IP' },
      { flags: '--proto <proto>', description: '传输协议 (tcp | udp)', choices: ['tcp', 'udp'] },
      { flags: '--limit <rate>', description: '连接速率限制 (如 10/m)' },
      { flags: '--rule <raw>', description: '自定义原始富规则字符串' },
      { flags: '--index <n>', description: '按编号删除富规则 (>= 1)' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runSecRich({
        ...opts,
        action: strOpt(raw.action) as RichAction | undefined,
        kind: strOpt(raw.kind) as RichRuleKind | undefined,
        cidr: strOpt(raw.cidr),
        port: strOpt(raw.port),
        toPort: strOpt(raw.toPort),
        toAddr: strOpt(raw.toAddr),
        proto: strOpt(raw.proto) as TransportProto | undefined,
        limit: strOpt(raw.limit),
        rule: strOpt(raw.rule),
        index: parseNumOpt(raw.index),
      });
    },
    formatTable: formatSecRichTable,
  },
  {
    id: 'sec.whitelist',
    group: 'sec',
    name: 'whitelist',
    title: '端口白名单与 IP 封禁',
    description: '按端口维护来源 IP/CIDR 白名单 (SSH 防锁死) 及恶意 IP 快捷封禁/解封',
    mode: 'write',
    command: 'ant-eyes sec whitelist',
    arguments: [
      { syntax: '[action]', description: '快捷操作 (ban | unban)' },
      { syntax: '[ip]', description: '目标 IP 或 CIDR (配合 ban / unban)' },
    ],
    options: [
      { flags: '--port <num>', description: '白名单保护的目标端口号 (1-65535)' },
      { flags: '--proto <proto>', description: '传输协议 (tcp | udp)', choices: ['tcp', 'udp'] },
      { flags: '--cidrs <list>', description: '允许访问的源 IP/CIDR 列表 (逗号分隔)' },
    ],
    run: (opts, ...args) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runSecWhitelist({
        ...opts,
        action: strOpt(args[0]) as WhitelistAction | undefined,
        ip: strOpt(args[1]),
        port: strOpt(raw.port),
        proto: strOpt(raw.proto) as TransportProto | undefined,
        cidrs: strOpt(raw.cidrs),
      });
    },
    formatTable: formatSecWhitelistTable,
  },
  {
    id: 'sec.acl',
    group: 'sec',
    name: 'acl',
    title: '网络分组与文件 ACL',
    description: 'firewalld ipset、TCP Wrappers (hosts.allow/deny) 与 POSIX ACL (getfacl/setfacl)',
    mode: 'write',
    command: 'ant-eyes sec acl',
    options: [
      { flags: '--kind <kind>', description: 'ACL 类型 (ipset | hosts | posix)', choices: ['ipset', 'hosts', 'posix'] },
      {
        flags: '--action <action>',
        description: '操作类型 (list | create | add | remove | delete | bind | grant | revoke)',
        choices: ['list', 'create', 'add', 'remove', 'delete', 'bind', 'grant', 'revoke'],
      },
      { flags: '--name <name>', description: 'ipset 集合名称' },
      { flags: '--type <type>', description: 'ipset 类型 (hash:net | hash:ip | hash:mac)', choices: ['hash:net', 'hash:ip', 'hash:mac'] },
      { flags: '--entry <entry>', description: 'ipset IP/CIDR 或 POSIX ACL 条目 (如 u:app:r-x)' },
      { flags: '--policy <policy>', description: 'ipset 绑定策略 (accept | reject | drop)', choices: ['accept', 'reject', 'drop'] },
      { flags: '--wrapper <file>', description: 'TCP Wrappers 文件 (allow | deny)', choices: ['allow', 'deny'] },
      { flags: '--service <svc>', description: 'TCP Wrappers 服务名 (如 sshd / ALL)' },
      { flags: '--hosts <spec>', description: 'TCP Wrappers 来源主机/网段' },
      { flags: '--index <n>', description: '按编号删除 TCP Wrappers 规则 (>= 1)' },
      { flags: '--path <targetPath>', description: 'POSIX ACL 目标文件或目录路径' },
      { flags: '--recursive', description: '递归应用 POSIX ACL (-R，需二次确认)' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runSecAcl({
        ...opts,
        kind: strOpt(raw.kind) as AclKind | undefined,
        action: strOpt(raw.action) as AclAction | undefined,
        name: strOpt(raw.name),
        ipsetType: strOpt(raw.type) as 'hash:net' | 'hash:ip' | 'hash:mac' | undefined,
        entry: strOpt(raw.entry),
        policy: strOpt(raw.policy) as 'accept' | 'reject' | 'drop' | undefined,
        wrapper: strOpt(raw.wrapper) as 'allow' | 'deny' | undefined,
        service: strOpt(raw.service),
        hosts: strOpt(raw.hosts),
        index: parseNumOpt(raw.index),
        targetPath: strOpt(raw.path),
        recursive: raw.recursive === true ? true : undefined,
      });
    },
    formatTable: formatSecAclTable,
  },
  {
    id: 'sec.cert',
    group: 'sec',
    name: 'cert',
    title: 'SSL 证书巡检与 Certbot',
    description: '本地 SSL 证书到期扫描 (<30d WARN / <7d CRIT) 与 Certbot 安装/签发/续期',
    mode: 'write',
    command: 'ant-eyes sec cert',
    options: [
      {
        flags: '--action <action>',
        description: '操作类型 (scan | install | issue | renew | check-timer)',
        choices: ['scan', 'install', 'issue', 'renew', 'check-timer'],
      },
      { flags: '--path <certFile>', description: '额外扫描的证书文件路径' },
      { flags: '--domain <domain>', description: '申请证书的域名 (逗号分隔)' },
      { flags: '--email <email>', description: 'Certbot 通知邮箱' },
      { flags: '--method <method>', description: '验证方式 (nginx | standalone | webroot)', choices: ['nginx', 'standalone', 'webroot'] },
      { flags: '--webroot <dir>', description: 'webroot 验证根目录' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runSecCert({
        ...opts,
        action: strOpt(raw.action) as CertAction | undefined,
        certPath: strOpt(raw.path),
        domain: strOpt(raw.domain),
        email: strOpt(raw.email),
        method: strOpt(raw.method) as CertIssueMethod | undefined,
        webroot: strOpt(raw.webroot),
      });
    },
    formatTable: formatSecCertTable,
  },
  {
    id: 'ops.traffic',
    group: 'ops',
    name: 'traffic',
    title: '实时流量与活跃连接',
    description: '实时网卡收发速率、PPS/错包丢包增量监控 (q 退出) 与 ESTABLISHED 外连 Top 8',
    mode: 'read',
    command: 'ant-eyes ops traffic',
    options: [
      { flags: '--once', description: '仅采样一次并输出报告 (非阻塞)' },
      { flags: '--interval <sec>', description: '采样刷新间隔秒数 (默认 1)' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runOpsTraffic({
        ...opts,
        once: raw.once === true ? true : undefined,
        intervalSec: parseNumOpt(raw.interval),
      });
    },
    formatTable: formatOpsTrafficTable,
  },
  {
    id: 'ops.nginx-log',
    group: 'ops',
    name: 'nginx-log',
    title: 'Nginx 日志发现与风控分析',
    description: '零侵入自动发现并流式解析尾部 Nginx 日志，输出 6 类风控告警与封禁建议',
    mode: 'read',
    command: 'ant-eyes ops nginx-log',
    options: [
      { flags: '--file <path>', description: '指定 Nginx 访问日志绝对路径 (省略则自动发现)' },
      { flags: '--lines <n>', description: '从日志尾部读取的最大行数 (默认 50000)' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runOpsNginxLog({
        ...opts,
        file: strOpt(raw.file),
        lines: parseNumOpt(raw.lines),
      });
    },
    formatTable: formatOpsNginxLogTable,
  },
  {
    id: 'ops.io',
    group: 'ops',
    name: 'io',
    title: 'IO 阻塞排查与性能体检',
    description: 'D状态进程、磁盘 await/util、进程 IO Top 10、幽灵已删大文件及可选 SMART/FIO',
    mode: 'write',
    command: 'ant-eyes ops io',
    options: [
      {
        flags: '--mode <mode>',
        description: '排查模式 (bottleneck | smart | fio，默认 bottleneck)',
        choices: ['bottleneck', 'smart', 'fio'],
      },
      { flags: '--device <dev>', description: '目标块设备路径 (配合 --mode smart，如 /dev/sda)' },
      { flags: '--target-dir <dir>', description: '压测目标目录 (配合 --mode fio，默认 /tmp)' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runOpsIo({
        ...opts,
        mode: strOpt(raw.mode) as OpsIoMode | undefined,
        device: strOpt(raw.device),
        targetDir: strOpt(raw.targetDir),
      });
    },
    formatTable: formatOpsIoTable,
  },
  {
    id: 'ops.audit',
    group: 'ops',
    name: 'audit',
    title: '系统访问审计与登录溯源',
    description: 'SSH 成功/失败登录、暴力破解 Top IP、sudo 提权与敏感账户文件近 7 天变更',
    mode: 'read',
    command: 'ant-eyes ops audit',
    options: [
      { flags: '--file <path>', description: '指定认证日志路径 (默认自动探测 secure / auth.log / journalctl)' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runOpsAudit({
        ...opts,
        authLogPath: strOpt(raw.file),
      });
    },
    formatTable: formatOpsAuditTable,
  },
  {
    id: 'ops.threat',
    group: 'ops',
    name: 'threat',
    title: '挖矿与后门排查 (严格只读)',
    description: '严格只读排查异常进程、挖矿特征、矿池外连、可疑 crontab、ld.so.preload 与后门',
    mode: 'read',
    command: 'ant-eyes ops threat',
    run: (opts) => runOpsThreat(opts),
    formatTable: formatOpsThreatTable,
  },
  {
    id: 'install.ls',
    group: 'install',
    name: 'ls',
    title: '已部署中间件实例清单',
    description: '扫描 /opt/ant-eyes/services/ 并汇总 Compose 实例版本、端口与运行健康状态',
    mode: 'read',
    command: 'ant-eyes install ls',
    options: [
      { flags: '--dir <root>', description: '服务部署根目录 (默认 /opt/ant-eyes/services)' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runInstallLs({
        ...opts,
        servicesRoot: strOpt(raw.dir),
      });
    },
    formatTable: formatInstallLsTable,
  },
  {
    id: 'install.manage',
    group: 'install',
    name: 'manage',
    title: '中间件实例启停与日志',
    description: '对已部署的 Compose 实例执行 up / down / restart / logs 管理操作',
    mode: 'write',
    command: 'ant-eyes install manage',
    arguments: [
      { syntax: '[instance]', description: '中间件实例目录名 (如 redis-6379，可通过 install ls 查看)' },
    ],
    options: [
      {
        flags: '--action <action>',
        description: '操作类型 (up | down | restart | logs)',
        choices: ['up', 'down', 'restart', 'logs'],
      },
      { flags: '--dir <root>', description: '服务部署根目录 (默认 /opt/ant-eyes/services)' },
      { flags: '--tail <lines>', description: '日志末尾行数 (配合 --action logs，默认 100)' },
    ],
    run: (opts, ...args) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runInstallManage(strOpt(args[0]), {
        ...opts,
        action: strOpt(raw.action) as ComposeManageAction | undefined,
        servicesRoot: strOpt(raw.dir),
        tail: parseNumOpt(raw.tail),
      });
    },
  },
  ...COMPOSE_SERVICE_NAMES.map(createComposeCommandEntry),
  {
    id: 'install.docker',
    group: 'install',
    name: 'docker',
    title: '本机安装 Docker Engine',
    description: '配置国内 Docker CE 软件源、daemon.json 日志限额/镜像加速并启动 Docker 服务',
    mode: 'write',
    command: 'ant-eyes install docker',
    options: [
      { flags: '--version <ver>', description: '指定 Docker CE 版本号 (如 26.1.4，省略则安装稳定最新版)' },
      { flags: '--mirror <url>', description: '配置 daemon.json registry-mirrors 加速地址 (支持逗号分隔多个 http(s):// URL)' },
      { flags: '--repo-mirror <provider>', description: 'Docker CE 软件包镜像源 (aliyun | tuna，默认 aliyun)', choices: ['aliyun', 'tuna'] },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runInstallDocker({
        ...opts,
        version: strOpt(raw.version),
        mirror: strOpt(raw.mirror),
        repoMirror: strOpt(raw.repoMirror) as DockerRepoMirror | undefined,
      });
    },
  },
  {
    id: 'install.nginx',
    group: 'install',
    name: 'nginx',
    title: '本机安装 Nginx (零覆盖)',
    description: '支持系统源或 Nginx 官方源安装，检查 80/443 端口冲突，绝不覆盖现有业务配置',
    mode: 'write',
    command: 'ant-eyes install nginx',
    options: [
      { flags: '--version <ver>', description: '指定 Nginx 版本号 (如 1.24 或 1.26)' },
      {
        flags: '--source <source>',
        description: '软件源类型 (distro 系统源 | official Nginx 官方源，默认 distro)',
        choices: ['distro', 'official'],
      },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runInstallNginx({
        ...opts,
        version: strOpt(raw.version),
        source: strOpt(raw.source) as NginxInstallSource | undefined,
      });
    },
  },
  {
    id: 'install.nvm',
    group: 'install',
    name: 'nvm',
    title: '安装/配置 nvm 与 Node.js',
    description: '配置 NVM_NODEJS_ORG_MIRROR 与 npmmirror 国内源，安装或切换 Node.js LTS 版本',
    mode: 'write',
    command: 'ant-eyes install nvm',
    options: [
      { flags: '--node-version <ver>', description: '指定 Node.js 版本 (默认 20，支持 lts / lts/* / v20 / 22.11.0)' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runInstallNvm({
        ...opts,
        nodeVersion: strOpt(raw.nodeVersion),
      });
    },
  },
  {
    id: 'install.python',
    group: 'install',
    name: 'python',
    title: '安装 Python 3 与配置 pip 国内源',
    description: '检测/安装 Python 3 与 pip3，并备份写入 Aliyun/TUNA pip.conf 国内源',
    mode: 'write',
    command: 'ant-eyes install python',
    options: [
      { flags: '--version <ver>', description: '指定 Python 3 版本 (如 3.11 / 3.12)' },
      { flags: '--pip-mirror <url>', description: 'pip 国内镜像源 (aliyun | tuna 或完整 http(s):// URL，默认 aliyun)' },
    ],
    run: (opts) => {
      const raw = opts as GlobalOptions & ExtraOpts;
      return runInstallPython({
        ...opts,
        version: strOpt(raw.version),
        pipMirror: strOpt(raw.pipMirror),
      });
    },
  },
  {
    id: 'guide',
    group: 'guide',
    name: 'guide',
    title: '故障场景速查向导',
    description: '按 5 类典型故障症状提供 2–3 步标准排查路径，支持回车串联执行',
    mode: 'read',
    command: 'ant-eyes guide',
    arguments: [
      {
        syntax: '[scene]',
        description: '场景 ID (port-unreachable | high-cpu-load | disk-io-full | security-incident | middleware-unreachable)',
      },
    ],
    run: (opts, ...args) => runGuide(strOpt(args[0]), opts),
  },
];

/** Return all registered commands belonging to a top-level functional group. */
export function getCommandsByGroup(group: CommandGroup): RegistryCommand[] {
  return COMMANDS.filter((entry) => entry.group === group);
}

/** Find a registered command by its canonical ID (e.g. `sys.status`). */
export function findCommandById(id: string): RegistryCommand | undefined {
  return COMMANDS.find((entry) => entry.id === id);
}

function tokenizeCommandString(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i++;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === '\\' && i + 1 < input.length && /\s|['"\\]/.test(input[i + 1])) {
      current += input[i + 1];
      inToken = true;
      i++;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

function normalizeCommandTokens(cmd: string): string[] {
  const parts = tokenizeCommandString(cmd.trim());
  if (parts[0] === 'ant-eyes') {
    return parts.slice(1);
  }
  return parts;
}

/**
 * Parse a CLI invocation string (such as a `nextStep.command`) into its matching registry entry
 * and trailing argument tokens. Returns `undefined` for external commands (e.g. `systemctl`).
 */
export function parseCliCommandString(
  cmd: string,
): { entry: RegistryCommand; args: string[] } | undefined {
  const tokens = normalizeCommandTokens(cmd);
  if (tokens.length === 0) {
    return undefined;
  }

  const candidates = [...COMMANDS]
    .map((entry) => ({
      entry,
      parts: normalizeCommandTokens(entry.command),
    }))
    .filter((item) => item.parts.length > 0 && tokens.length >= item.parts.length)
    .sort((a, b) => b.parts.length - a.parts.length);

  for (const candidate of candidates) {
    const matches = candidate.parts.every((part, idx) => tokens[idx] === part);
    if (matches) {
      return {
        entry: candidate.entry,
        args: tokens.slice(candidate.parts.length),
      };
    }
  }

  return undefined;
}

/** Find the registered command referenced by a CLI command string (e.g. `ant-eyes sys repo --action check`). */
export function findCommandByCliString(cmd: string): RegistryCommand | undefined {
  return parseCliCommandString(cmd)?.entry;
}

/**
 * Format a `ModuleResult` for terminal output: clean JSON when `--json` is active,
 * or optional structured detail table + standardized `renderModuleResult` output in human mode.
 */
export function formatCommandOutput(
  entry: RegistryCommand | undefined,
  result: ModuleResult<unknown>,
  opts: GlobalOptions = {},
): string {
  if (opts.json) {
    return renderModuleResult(result, opts);
  }

  const summaryBlock = renderModuleResult(result, opts);
  const table = entry?.formatTable ? entry.formatTable(result, opts) : '';
  if (!table) {
    return summaryBlock;
  }
  return `${table}\n\n${summaryBlock}`;
}
