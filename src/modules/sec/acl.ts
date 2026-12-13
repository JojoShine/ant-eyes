import fs from 'node:fs/promises';
import { ensureCommand } from '../../core/deps.js';
import { commandExists, runCommand } from '../../core/exec.js';
import {
  backupFile,
  validateIpOrCidr,
  validateSafePath,
} from '../../core/guard.js';
import type { Finding, ModuleResult } from '../../core/types.js';
import {
  C_ENV,
  buildCancelledResult,
  buildUnsupportedFirewallResult,
  buildWriteFailureResult,
  checkWriteConsent,
  executePlannedCommands,
  formatPlannedCommands,
  readFileSafe,
  resolveFirewallEngine,
  type PlannedCommand,
  type SecCommonOptions,
} from './common.js';

export type AclKind = 'ipset' | 'hosts' | 'posix';
export type AclAction =
  | 'list'
  | 'create'
  | 'add'
  | 'remove'
  | 'delete'
  | 'bind'
  | 'grant'
  | 'revoke';

export interface PosixAclEntry {
  type: 'user' | 'group' | 'mask' | 'other';
  name: string;
  perms: string;
  isDefault?: boolean;
}

export interface ParsedGetfacl {
  file: string;
  owner: string;
  group: string;
  entries: PosixAclEntry[];
}

export interface TcpWrapperEntry {
  index: number;
  service: string;
  hosts: string;
  options?: string;
  raw: string;
}

export interface IpsetInfo {
  name: string;
  type: string;
  options?: string;
  entries: string[];
}

export interface SecAclOptions extends SecCommonOptions {
  kind?: AclKind;
  action?: AclAction;
  name?: string;
  ipsetType?: 'hash:net' | 'hash:ip' | 'hash:mac';
  entry?: string;
  policy?: 'accept' | 'reject' | 'drop';
  wrapper?: 'allow' | 'deny';
  service?: string;
  hosts?: string;
  index?: number;
  targetPath?: string;
  recursive?: boolean;
  hostsAllowPath?: string;
  hostsDenyPath?: string;
}

const IPSET_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const IPSET_TYPES = new Set(['hash:net', 'hash:ip', 'hash:mac']);
const MAC_RE = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
const WRAPPER_SERVICE_RE = /^[A-Za-z0-9_.*,@ -]{1,128}$/;
const WRAPPER_HOST_TOKEN_RE = /^(?:ALL|LOCAL|KNOWN|UNKNOWN|PARANOID|[A-Za-z0-9_.*:/-]+)$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const SHELL_META_RE = /[;|&$`<>(){}\[\]!?'\\"]/;
const POSIX_ACL_TYPE_MAP: Record<string, PosixAclEntry['type']> = {
  u: 'user',
  user: 'user',
  g: 'group',
  group: 'group',
  m: 'mask',
  mask: 'mask',
  o: 'other',
  other: 'other',
};
const POSIX_PERMS_RE = /^(?:[r-][w-][xX-]|[rwxX]{1,3}|-)$/;
const POSIX_NAME_RE = /^[A-Za-z0-9_.-]*$/;

/**
 * Parse `getfacl` output into file owner, group, and structured POSIX ACL entries.
 */
export function parseGetfacl(raw: string): ParsedGetfacl {
  let file = '';
  let owner = '';
  let group = '';
  const entries: PosixAclEntry[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    if (trimmed.startsWith('#')) {
      const fileMatch = /^#\s*file:\s*(.+)$/.exec(trimmed);
      if (fileMatch) {
        file = fileMatch[1].trim();
        continue;
      }
      const ownerMatch = /^#\s*owner:\s*(.+)$/.exec(trimmed);
      if (ownerMatch) {
        owner = ownerMatch[1].trim();
        continue;
      }
      const groupMatch = /^#\s*group:\s*(.+)$/.exec(trimmed);
      if (groupMatch) {
        group = groupMatch[1].trim();
      }
      continue;
    }

    let isDefault = false;
    let body = trimmed;
    if (body.startsWith('default:')) {
      isDefault = true;
      body = body.slice('default:'.length);
    }

    const parts = body.split(':');
    if (parts.length < 3) {
      continue;
    }
    const rawType = parts[0].trim().toLowerCase();
    const mappedType = POSIX_ACL_TYPE_MAP[rawType];
    if (!mappedType) {
      continue;
    }

    const name = parts[1].trim();
    const rawPerms = parts.slice(2).join(':').split(/\s+#/)[0].trim();
    if (!rawPerms) {
      continue;
    }

    entries.push({
      type: mappedType,
      name,
      perms: rawPerms,
      ...(isDefault ? { isDefault: true } : {}),
    });
  }

  return { file, owner, group, entries };
}

/**
 * Validate path and POSIX ACL entry specification and construct safe `setfacl` argument vector.
 */
export function buildSetfaclArgs(
  targetPath: string,
  entry: string,
  action: 'grant' | 'revoke',
  recursive = false,
): string[] {
  if (!validateSafePath(targetPath)) {
    throw new Error(`Unsafe target path for setfacl: ${targetPath}`);
  }
  if (action !== 'grant' && action !== 'revoke') {
    throw new Error(`Invalid setfacl action: ${String(action)}`);
  }
  if (typeof entry !== 'string' || entry.trim().length === 0) {
    throw new Error('POSIX ACL entry specification must not be empty');
  }

  const trimmed = entry.trim();
  if (CONTROL_RE.test(trimmed) || /\s/.test(trimmed) || SHELL_META_RE.test(trimmed)) {
    throw new Error(`POSIX ACL entry contains invalid whitespace or shell metacharacters: ${entry}`);
  }

  let prefix = '';
  let rest = trimmed;
  if (rest.startsWith('default:')) {
    prefix = 'default:';
    rest = rest.slice('default:'.length);
  } else if (rest.startsWith('d:')) {
    prefix = 'd:';
    rest = rest.slice('d:'.length);
  }

  const parts = rest.split(':');
  if (parts.length < 2 || parts.length > 3) {
    throw new Error(`Invalid POSIX ACL entry syntax (expected e.g. u:app:r-x): ${entry}`);
  }

  const rawType = parts[0].toLowerCase();
  const mappedType = POSIX_ACL_TYPE_MAP[rawType];
  if (!mappedType) {
    throw new Error(`Invalid POSIX ACL entry type "${parts[0]}" in: ${entry}`);
  }

  const name = parts[1];
  if (!POSIX_NAME_RE.test(name)) {
    throw new Error(`Invalid POSIX ACL principal name "${name}" in: ${entry}`);
  }

  const perms = parts[2];
  if (action === 'grant') {
    if (perms === undefined || !POSIX_PERMS_RE.test(perms)) {
      throw new Error(`Invalid or missing permissions in ACL grant entry (expected e.g. u:app:r-x): ${entry}`);
    }
    const args: string[] = [];
    if (recursive) {
      args.push('-R');
    }
    args.push('-m', trimmed, targetPath);
    return args;
  }

  // revoke: validate optional perms if provided, then emit `setfacl -x` entry without perms
  if (perms !== undefined && perms !== '' && !POSIX_PERMS_RE.test(perms)) {
    throw new Error(`Invalid permissions in ACL revoke entry: ${entry}`);
  }
  const revokeSpec =
    mappedType === 'mask' || mappedType === 'other'
      ? `${prefix}${rawType}`
      : `${prefix}${rawType}:${name}`;

  const args: string[] = [];
  if (recursive) {
    args.push('-R');
  }
  args.push('-x', revokeSpec, targetPath);
  return args;
}

/**
 * Parse `/etc/hosts.allow` or `/etc/hosts.deny` lines into structured TCP Wrappers entries.
 */
export function parseTcpWrappers(raw: string): TcpWrapperEntry[] {
  const entries: TcpWrapperEntry[] = [];
  let index = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const parts = trimmed.split(':');
    if (parts.length < 2) {
      continue;
    }
    index++;
    const service = parts[0].trim();
    const hosts = parts[1].trim();
    const options = parts.length > 2 ? parts.slice(2).join(':').trim() : undefined;
    entries.push({
      index,
      service,
      hosts,
      ...(options ? { options } : {}),
      raw: trimmed,
    });
  }

  return entries;
}

function validateWrapperField(value: string | undefined, kind: 'service' | 'hosts'): string {
  if (typeof value !== 'string') {
    throw new Error(`TCP Wrappers ${kind} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`TCP Wrappers ${kind} must not be empty`);
  }
  if (CONTROL_RE.test(trimmed) || SHELL_META_RE.test(trimmed) || trimmed.includes(':')) {
    throw new Error(`TCP Wrappers ${kind} contains disallowed characters or colons: ${value}`);
  }

  if (kind === 'service') {
    if (!WRAPPER_SERVICE_RE.test(trimmed)) {
      throw new Error(`Invalid TCP Wrappers service specification: ${value}`);
    }
    return trimmed;
  }

  const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new Error('TCP Wrappers hosts must contain at least one host/CIDR token');
  }
  for (const token of tokens) {
    if (token.includes('/')) {
      if (!validateIpOrCidr(token)) {
        throw new Error(`Invalid CIDR in TCP Wrappers hosts: ${token}`);
      }
      continue;
    }
    if (!WRAPPER_HOST_TOKEN_RE.test(token)) {
      throw new Error(`Invalid host specification in TCP Wrappers: ${token}`);
    }
  }
  return trimmed;
}

async function handlePosixAcl(opts: SecAclOptions): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const action = opts.action ?? 'list';

  if (action !== 'list' && action !== 'grant' && action !== 'revoke') {
    throw new Error(`Invalid POSIX ACL action (expected list | grant | revoke): ${action}`);
  }

  const targetPath = opts.targetPath?.trim() ?? '';
  if (!validateSafePath(targetPath)) {
    throw new Error(`Invalid or missing --path for POSIX ACL: "${targetPath}"`);
  }

  const dryRun = Boolean(opts.dryRun);
  const recursive = Boolean(opts.recursive);
  const setfaclArgs =
    action === 'grant' || action === 'revoke'
      ? buildSetfaclArgs(targetPath, opts.entry ?? '', action, recursive)
      : undefined;

  if (!dryRun) {
    const neededBin = action === 'list' ? 'getfacl' : 'setfacl';
    const { platform } = await resolveFirewallEngine({
      platform: opts.platform,
      runner,
      commandExistsFn: existsFn,
    });

    const depRes = await ensureCommand(neededBin, {
      platform,
      global: opts,
      confirm: opts.confirm,
      runner,
      commandExistsFn: existsFn,
    });

    if (depRes.status === 'declined' || depRes.status === 'offline-needed') {
      return {
        title: `文件 POSIX ACL (sec acl — ${action})`,
        summary: `缺少 ${neededBin} 命令 (软件包: ${depRes.packageName})`,
        data: { kind: 'posix', action, targetPath, missingCommand: neededBin, dependency: depRes },
        findings: [
          {
            severity: 'warn',
            title: `未安装 POSIX ACL 工具 (${neededBin})`,
            detail:
              depRes.hint ??
              `缺少 ${neededBin}，请先安装 ${depRes.packageName} 软件包 (例如: ${platform.pkgManager === 'apt' ? 'apt-get install -y acl' : 'dnf install -y acl'})`,
          },
        ],
        nextSteps: depRes.status === 'offline-needed'
          ? [{ label: '挂载离线仓库源', command: 'ant-eyes sys repo --load-offline /opt/ant-eyes/offline-repo' }]
          : [],
      };
    }
  }

  if (action === 'list') {
    if (dryRun) {
      const plannedStrings = [`getfacl -p ${targetPath}`];
      const execRes = await executePlannedCommands([{ bin: 'getfacl', args: ['-p', targetPath] }], runner, true);
      return {
        title: `文件 POSIX ACL (sec acl — ${targetPath})`,
        summary: `[DRY-RUN] 预览执行: ${plannedStrings[0]}`,
        data: {
          kind: 'posix',
          action: 'list',
          targetPath,
          dryRun: true,
          plannedCommands: plannedStrings,
          executedCommands: execRes.executedCommands,
        },
        findings: [
          {
            severity: 'ok',
            title: 'POSIX ACL 查询演练就绪',
            detail: `执行命令: ${plannedStrings[0]}`,
          },
        ],
        nextSteps: [],
      };
    }

    const res = await runner('getfacl', ['-p', targetPath], { timeoutMs: 5000, env: C_ENV });
    if (res.code !== 0) {
      return buildWriteFailureResult(`查看 POSIX ACL: ${targetPath}`, res, [res.command], {
        kind: 'posix',
        targetPath,
      });
    }
    const parsed = parseGetfacl(res.stdout);
    return {
      title: `文件 POSIX ACL (sec acl — ${targetPath})`,
      summary: `${targetPath} (所有者: ${parsed.owner || '-'}, 组: ${parsed.group || '-'}, 条目 ${parsed.entries.length} 条)`,
      data: { kind: 'posix', action: 'list', ...parsed },
      findings: [
        {
          severity: 'ok',
          title: `已解析 ${parsed.entries.length} 条 ACL 权限`,
          detail: parsed.entries
            .map((e) => `${e.isDefault ? 'default:' : ''}${e.type}:${e.name}:${e.perms}`)
            .join(' | '),
        },
      ],
      nextSteps: [],
    };
  }

  const args = setfaclArgs!;
  const plannedStrings = [`setfacl ${args.join(' ')}`];
  const title = `${action === 'grant' ? '授予' : '撤销'} POSIX ACL (${targetPath})`;

  const recursiveWarning = recursive
    ? '⚠️ 警告: 已启用递归选项 -R，将同步修改目标目录下全部子目录和文件的权限！\n'
    : '';
  const approved = await checkWriteConsent(
    opts,
    `${recursiveWarning}确认执行以下命令?\n${plannedStrings[0]}`,
  );
  if (!approved) {
    return buildCancelledResult(title, 'POSIX ACL 修改', plannedStrings, {
      kind: 'posix',
      action,
      targetPath,
      recursive,
    });
  }

  const execRes = await executePlannedCommands([{ bin: 'setfacl', args }], runner, dryRun);
  if (!execRes.ok && execRes.failedResult) {
    return buildWriteFailureResult(title, execRes.failedResult, execRes.executedCommands, {
      kind: 'posix',
      targetPath,
    });
  }

  return {
    title,
    summary: dryRun
      ? `[DRY-RUN] 预览执行: ${plannedStrings[0]}`
      : `已更新 ${targetPath} 的 POSIX ACL`,
    data: {
      kind: 'posix',
      action,
      targetPath,
      entry: opts.entry,
      recursive,
      dryRun,
      plannedCommands: plannedStrings,
      executedCommands: execRes.executedCommands,
    },
    findings: [
      {
        severity: 'ok',
        title: dryRun ? 'POSIX ACL 修改演练就绪' : 'POSIX ACL 更新成功',
        detail: `执行命令: ${plannedStrings[0]}`,
      },
    ],
    nextSteps: [{ label: '查看最新文件 ACL', command: `ant-eyes sec acl --kind posix --path ${targetPath}` }],
  };
}

async function handleTcpWrappers(opts: SecAclOptions): Promise<ModuleResult<unknown>> {
  const allowPath = opts.hostsAllowPath ?? '/etc/hosts.allow';
  const denyPath = opts.hostsDenyPath ?? '/etc/hosts.deny';
  if (!validateSafePath(allowPath) || !validateSafePath(denyPath)) {
    throw new Error('Unsafe hosts.allow or hosts.deny path');
  }

  const action = opts.action ?? 'list';
  if (action !== 'list' && action !== 'add' && action !== 'delete' && action !== 'remove') {
    throw new Error(`Invalid TCP Wrappers action (expected list | add | delete): ${action}`);
  }

  const [allowRaw, denyRaw] = await Promise.all([
    readFileSafe(allowPath, opts.readFileFn),
    readFileSafe(denyPath, opts.readFileFn),
  ]);

  const allowEntries = parseTcpWrappers(allowRaw ?? '');
  const denyEntries = parseTcpWrappers(denyRaw ?? '');

  if (action === 'list') {
    return {
      title: 'TCP Wrappers 访问控制 (sec acl — hosts)',
      summary: `${allowPath} (${allowEntries.length} 条), ${denyPath} (${denyEntries.length} 条)`,
      data: {
        kind: 'hosts',
        action: 'list',
        hostsAllowPath: allowPath,
        hostsDenyPath: denyPath,
        allowEntries,
        denyEntries,
      },
      findings: [
        {
          severity: 'ok',
          title: 'TCP Wrappers 规则已加载',
          detail: `allow: ${allowEntries.length} 条 | deny: ${denyEntries.length} 条`,
        },
      ],
      nextSteps: [],
    };
  }

  const wrapper = opts.wrapper ?? 'allow';
  if (wrapper !== 'allow' && wrapper !== 'deny') {
    throw new Error(`Invalid --wrapper file (expected allow or deny): ${String(wrapper)}`);
  }
  const targetFile = wrapper === 'allow' ? allowPath : denyPath;
  const currentRaw = (wrapper === 'allow' ? allowRaw : denyRaw) ?? '';
  const currentEntries = wrapper === 'allow' ? allowEntries : denyEntries;
  const dryRun = Boolean(opts.dryRun);

  let nextContent = '';
  let changeDesc = '';

  if (action === 'add') {
    const service = validateWrapperField(opts.service, 'service');
    const hosts = validateWrapperField(opts.hosts, 'hosts');
    const newLine = `${service} : ${hosts}`;
    const baseLines = currentRaw ? currentRaw.replace(/\r?\n$/, '').split(/\r?\n/) : [];
    nextContent = [...baseLines, newLine].filter((l, i, arr) => !(i === 0 && l === '' && arr.length > 1)).join('\n') + '\n';
    changeDesc = `添加规则 "${newLine}" 到 ${targetFile}`;
  } else {
    // delete / remove
    let targetLineRaw: string | undefined;
    if (opts.index !== undefined) {
      if (!Number.isInteger(opts.index) || opts.index < 1) {
        throw new Error(`Invalid TCP Wrappers rule --index (expected >= 1): ${String(opts.index)}`);
      }
      const found = currentEntries.find((e) => e.index === opts.index);
      if (!found) {
        return {
          title: `删除 TCP Wrappers 规则 (${targetFile})`,
          summary: `未找到编号为 #${opts.index} 的规则`,
          data: { kind: 'hosts', action, targetFile, entries: currentEntries },
          findings: [
            {
              severity: 'warn',
              title: '规则编号不存在',
              detail: `${targetFile} 共有 ${currentEntries.length} 条规则`,
            },
          ],
          nextSteps: [],
        };
      }
      targetLineRaw = found.raw;
    } else if (opts.service && opts.hosts) {
      const service = validateWrapperField(opts.service, 'service');
      const hosts = validateWrapperField(opts.hosts, 'hosts');
      const found = currentEntries.find((e) => e.service === service && e.hosts === hosts);
      if (!found) {
        return {
          title: `删除 TCP Wrappers 规则 (${targetFile})`,
          summary: `未在 ${targetFile} 找到匹配规则 ${service} : ${hosts}`,
          data: { kind: 'hosts', action, targetFile, entries: currentEntries },
          findings: [
            {
              severity: 'warn',
              title: '未找到匹配规则',
              detail: `${targetFile} 中不存在 "${service} : ${hosts}"`,
            },
          ],
          nextSteps: [],
        };
      }
      targetLineRaw = found.raw;
    } else {
      throw new Error('Deleting a TCP Wrappers rule requires --index or both --service and --hosts');
    }

    let removedOnce = false;
    const remaining = currentRaw
      .replace(/\r?\n$/, '')
      .split(/\r?\n/)
      .filter((line) => {
        if (!removedOnce && line.trim() === targetLineRaw) {
          removedOnce = true;
          return false;
        }
        return true;
      });
    nextContent = remaining.length > 0 ? `${remaining.join('\n')}\n` : '';
    changeDesc = `从 ${targetFile} 移除规则 "${targetLineRaw}"`;
  }

  const plannedBackup = await backupFile(targetFile, true);
  const title = `TCP Wrappers 配置修改 (sec acl — ${targetFile})`;
  const approved = await checkWriteConsent(
    opts,
    `确认${changeDesc}？(修改前将自动备份到 ${plannedBackup})`,
  );
  if (!approved) {
    return buildCancelledResult(title, 'TCP Wrappers 修改', [`write ${targetFile}`], {
      kind: 'hosts',
      action,
      targetFile,
      plannedBackup,
    });
  }

  let actualBackup: string | null = null;
  if (!dryRun) {
    const fileExists = (await readFileSafe(targetFile)) !== null;
    if (fileExists) {
      actualBackup = await backupFile(targetFile, false);
    }
    await fs.writeFile(targetFile, nextContent, 'utf8');
  }

  return {
    title,
    summary: dryRun ? `[DRY-RUN] 预览${changeDesc}` : `已${changeDesc}`,
    data: {
      kind: 'hosts',
      action,
      targetFile,
      dryRun,
      backupPath: dryRun ? plannedBackup : actualBackup,
      preview: nextContent,
    },
    findings: [
      {
        severity: 'ok',
        title: dryRun ? 'TCP Wrappers 变更演练就绪' : 'TCP Wrappers 更新成功',
        detail: dryRun
          ? `演练模式未写入磁盘；拟备份路径: ${plannedBackup}`
          : `${changeDesc}${actualBackup ? `；已备份至 ${actualBackup}` : ''}`,
      },
    ],
    nextSteps: [{ label: '查看最新 TCP Wrappers 配置', command: 'ant-eyes sec acl --kind hosts' }],
  };
}

function parseIpsetInfo(name: string, raw: string): IpsetInfo {
  let type = 'hash:net';
  let options = '';
  const entries: string[] = [];
  let inEntries = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith('type:')) {
      inEntries = false;
      type = trimmed.slice('type:'.length).trim() || type;
      continue;
    }
    if (trimmed.startsWith('options:')) {
      inEntries = false;
      options = trimmed.slice('options:'.length).trim();
      continue;
    }
    if (trimmed.startsWith('entries:')) {
      inEntries = true;
      const inline = trimmed.slice('entries:'.length).trim();
      if (inline) {
        entries.push(...inline.split(/\s+/));
      }
      continue;
    }
    if (inEntries) {
      if (/^[a-z-]+:/i.test(trimmed)) {
        inEntries = false;
      } else {
        entries.push(trimmed);
      }
    }
  }

  return { name, type, ...(options ? { options } : {}), entries };
}

async function queryIpsetInfo(
  name: string,
  runner: NonNullable<SecAclOptions['runner']>,
): Promise<IpsetInfo | undefined> {
  const infoRes = await runner('firewall-cmd', [`--info-ipset=${name}`], { timeoutMs: 4000, env: C_ENV });
  if (infoRes.code !== 0 || !infoRes.stdout.trim()) {
    return undefined;
  }
  return parseIpsetInfo(name, infoRes.stdout);
}

async function handleIpset(opts: SecAclOptions): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const action = opts.action ?? 'list';

  const { engine } = await resolveFirewallEngine({
    platform: opts.platform,
    runner,
    commandExistsFn: existsFn,
  });

  if (engine !== 'firewalld') {
    return buildUnsupportedFirewallResult(
      'firewalld ipset 网络分组 ACL (sec acl)',
      engine,
      'ipset 分组管理依赖运行中的 firewalld。',
      [{ label: '查看 TCP Wrappers 或 POSIX ACL', command: 'ant-eyes sec acl --kind hosts' }],
    );
  }

  if (action === 'list') {
    const setsRes = await runner('firewall-cmd', ['--get-ipsets'], { timeoutMs: 4000, env: C_ENV });
    const names = setsRes.code === 0 ? setsRes.stdout.trim().split(/\s+/).filter(Boolean) : [];
    const ipsets: IpsetInfo[] = [];
    for (const name of names) {
      if (!IPSET_NAME_RE.test(name)) {
        continue;
      }
      const infoRes = await runner('firewall-cmd', [`--info-ipset=${name}`], { timeoutMs: 4000, env: C_ENV });
      ipsets.push(infoRes.code === 0 ? parseIpsetInfo(name, infoRes.stdout) : { name, type: '-', entries: [] });
    }
    return {
      title: 'firewalld ipset 列表 (sec acl — ipset)',
      summary: ipsets.length === 0 ? '当前未定义任何 firewalld ipset' : `共发现 ${ipsets.length} 个 ipset`,
      data: { kind: 'ipset', action: 'list', ipsets },
      findings: [
        {
          severity: 'ok',
          title: ipsets.length === 0 ? '暂无 ipset' : `已加载 ${ipsets.length} 个 ipset`,
          detail:
            ipsets.length === 0
              ? '可通过 --kind ipset --action create --name <name> 创建 IP 分组集合'
              : ipsets.map((s) => `${s.name}(${s.type}): ${s.entries.length} 条`).join(' | '),
        },
      ],
      nextSteps: [],
    };
  }

  const name = opts.name?.trim() ?? '';
  if (!IPSET_NAME_RE.test(name)) {
    throw new Error(`Invalid or missing ipset --name: "${name}"`);
  }

  let commands: PlannedCommand[] = [];
  if (action === 'create') {
    const ipsetType = opts.ipsetType ?? 'hash:net';
    if (!IPSET_TYPES.has(ipsetType)) {
      throw new Error(`Invalid ipset --type (expected hash:net | hash:ip | hash:mac): ${ipsetType}`);
    }
    commands = [
      { bin: 'firewall-cmd', args: ['--permanent', `--new-ipset=${name}`, `--type=${ipsetType}`] },
      { bin: 'firewall-cmd', args: ['--reload'] },
    ];
  } else if (action === 'add' || action === 'remove') {
    const entry = opts.entry?.trim() ?? '';
    if (opts.ipsetType !== undefined && !IPSET_TYPES.has(opts.ipsetType)) {
      throw new Error(`Invalid ipset --type (expected hash:net | hash:ip | hash:mac): ${opts.ipsetType}`);
    }
    const info = opts.ipsetType ? undefined : await queryIpsetInfo(name, runner);
    const resolvedType = opts.ipsetType ?? info?.type ?? 'hash:net';
    if (resolvedType === 'hash:mac') {
      if (!MAC_RE.test(entry)) {
        throw new Error(`Invalid or missing MAC --entry for hash:mac ipset ${action}: "${entry}"`);
      }
    } else if (!validateIpOrCidr(entry)) {
      throw new Error(`Invalid or missing IP/CIDR --entry for ipset ${action}: "${entry}"`);
    }
    const flag = action === 'add' ? `--add-entry=${entry}` : `--remove-entry=${entry}`;
    commands = [
      { bin: 'firewall-cmd', args: ['--permanent', `--ipset=${name}`, flag] },
      { bin: 'firewall-cmd', args: ['--reload'] },
    ];
  } else if (action === 'bind') {
    const policy = opts.policy ?? 'accept';
    if (policy !== 'accept' && policy !== 'reject' && policy !== 'drop') {
      throw new Error(`Invalid ipset bind --policy (expected accept | reject | drop): ${String(policy)}`);
    }
    if (opts.ipsetType !== undefined && !IPSET_TYPES.has(opts.ipsetType)) {
      throw new Error(`Invalid ipset --type (expected hash:net | hash:ip | hash:mac): ${opts.ipsetType}`);
    }
    const info = await queryIpsetInfo(name, runner);
    const resolvedType = opts.ipsetType ?? info?.type ?? 'hash:net';

    // `hash:mac` sets operate at L2 across IPv4/IPv6, so omit `family` in firewalld rich rules.
    let rule: string;
    if (resolvedType === 'hash:mac') {
      rule = `rule source ipset="${name}" ${policy}`;
    } else {
      const isIpv6 =
        Boolean(info?.options && /\bfamily=inet6\b/i.test(info.options)) ||
        Boolean(info?.entries.some((e) => e.includes(':') && validateIpOrCidr(e))) ||
        Boolean(opts.entry && opts.entry.includes(':') && validateIpOrCidr(opts.entry));
      const family = isIpv6 ? 'ipv6' : 'ipv4';
      rule = `rule family="${family}" source ipset="${name}" ${policy}`;
    }
    commands = [
      { bin: 'firewall-cmd', args: ['--permanent', `--add-rich-rule=${rule}`] },
      { bin: 'firewall-cmd', args: ['--reload'] },
    ];
  } else {
    throw new Error(`Invalid ipset action (expected list | create | add | remove | bind): ${action}`);
  }

  const plannedStrings = formatPlannedCommands(commands);
  const dryRun = Boolean(opts.dryRun);
  const title = `ipset ${action} (${name})`;
  const approved = await checkWriteConsent(
    opts,
    `确认执行以下命令操作 ipset "${name}"?\n${plannedStrings.join(' && ')}`,
  );
  if (!approved) {
    return buildCancelledResult(title, 'ipset 修改', plannedStrings, { kind: 'ipset', action, name });
  }

  const execRes = await executePlannedCommands(commands, runner, dryRun);
  if (!execRes.ok && execRes.failedResult) {
    return buildWriteFailureResult(title, execRes.failedResult, execRes.executedCommands, {
      kind: 'ipset',
      action,
      name,
    });
  }

  return {
    title,
    summary: dryRun ? `[DRY-RUN] 预览 ipset ${action} (${name})` : `已完成 ipset ${action} (${name})`,
    data: {
      kind: 'ipset',
      action,
      name,
      dryRun,
      plannedCommands: plannedStrings,
      executedCommands: execRes.executedCommands,
    },
    findings: [
      {
        severity: 'ok',
        title: dryRun ? 'ipset 变更演练就绪' : 'ipset 操作成功',
        detail: `执行命令: ${plannedStrings.join(' && ')}`,
      },
    ],
    nextSteps: [{ label: '查看 ipset 列表', command: 'ant-eyes sec acl --kind ipset' }],
  };
}

/**
 * Manage network group ACLs (`firewalld ipset`, TCP Wrappers `/etc/hosts.allow` & `/etc/hosts.deny`)
 * and POSIX filesystem ACLs (`getfacl` / `setfacl`).
 */
export async function runSecAcl(opts: SecAclOptions = {}): Promise<ModuleResult<unknown>> {
  const kind: AclKind =
    opts.kind ??
    (opts.targetPath !== undefined
      ? 'posix'
      : opts.wrapper !== undefined || opts.service !== undefined || opts.hosts !== undefined
        ? 'hosts'
        : opts.name !== undefined
          ? 'ipset'
          : 'hosts');

  if (kind === 'posix') {
    return handlePosixAcl(opts);
  }
  if (kind === 'hosts') {
    return handleTcpWrappers(opts);
  }
  if (kind === 'ipset') {
    return handleIpset(opts);
  }

  throw new Error(`Invalid sec acl kind: ${String(kind)}`);
}
