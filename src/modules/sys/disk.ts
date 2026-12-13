import fs from 'node:fs/promises';
import path from 'node:path';
import { runCommand } from '../../core/exec.js';
import { backupFile, validateSafePath } from '../../core/guard.js';
import type {
  CommandRunner,
  Finding,
  GlobalOptions,
  ModuleResult,
  NextStep,
} from '../../core/types.js';

export type SupportedFsType = 'ext4' | 'xfs' | 'btrfs';

export interface BlockDevice {
  name: string;
  path?: string;
  size: string;
  type: string;
  fstype: string;
  mountpoint: string;
  mountpoints?: string[];
  uuid: string;
  model?: string;
  parent?: string;
  pkname?: string;
  children?: BlockDevice[];
}

export interface SysDiskData {
  devices: BlockDevice[];
  safeMountable: BlockDevice[];
  dfOutput: string;
  lsblkMode: 'json' | 'pairs' | 'unavailable';
}

export interface SysDiskOptions extends GlobalOptions {
  action?: 'list' | 'mount';
  device?: string;
  mountPoint?: string;
  fsType?: string;
  fstabPath?: string;
  runner?: CommandRunner;
  confirm?: (msg: string) => Promise<boolean>;
}

const SUPPORTED_FS_TYPES = new Set<string>(['ext4', 'xfs', 'btrfs']);
const UUID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PAIR_KV_RE = /([A-Za-z0-9_]+)="((?:[^"\\]|\\.)*)"/g;
const PROTECTED_MOUNTPOINTS = new Set([
  '/',
  '/boot',
  '/boot/efi',
  '/boot/grub',
  '/etc',
  '/usr',
  '/var',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/proc',
  '/sys',
  '/dev',
]);

interface RawJsonBlockDevice {
  name?: unknown;
  path?: unknown;
  size?: unknown;
  type?: unknown;
  fstype?: unknown;
  mountpoint?: unknown;
  mountpoints?: unknown;
  uuid?: unknown;
  model?: unknown;
  pkname?: unknown;
  children?: unknown;
}

function asString(val: unknown): string {
  if (typeof val === 'string') {
    return val.trim();
  }
  if (typeof val === 'number') {
    return String(val);
  }
  return '';
}

function normalizeDeviceName(rawName: string): string {
  return rawName.trim().replace(/^\/dev\//, '');
}

function resolveJsonMountpoints(node: RawJsonBlockDevice): {
  mountpoint: string;
  mountpoints: string[];
} {
  const mps: string[] = [];
  const single = asString(node.mountpoint);
  if (single) {
    mps.push(single);
  }
  if (Array.isArray(node.mountpoints)) {
    for (const item of node.mountpoints) {
      const s = asString(item);
      if (s && !mps.includes(s)) {
        mps.push(s);
      }
    }
  }
  return {
    mountpoint: mps[0] ?? '',
    mountpoints: mps,
  };
}

function flattenJsonDevice(
  node: RawJsonBlockDevice,
  parentName: string | undefined,
  out: BlockDevice[],
): void {
  const rawName = asString(node.name);
  if (!rawName) {
    return;
  }
  const name = normalizeDeviceName(rawName);
  const { mountpoint, mountpoints } = resolveJsonMountpoints(node);
  const pkname = asString(node.pkname) || undefined;

  const entry: BlockDevice = {
    name,
    path: asString(node.path) || `/dev/${name}`,
    size: asString(node.size),
    type: asString(node.type).toLowerCase(),
    fstype: asString(node.fstype),
    mountpoint,
    mountpoints,
    uuid: asString(node.uuid),
    model: asString(node.model),
    parent: parentName ?? pkname,
    pkname,
  };
  out.push(entry);

  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      if (child && typeof child === 'object') {
        flattenJsonDevice(child as RawJsonBlockDevice, name, out);
      }
    }
  }
}

function parseLsblkPairs(raw: string): BlockDevice[] {
  const devices: BlockDevice[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    const kv: Record<string, string> = {};
    PAIR_KV_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PAIR_KV_RE.exec(trimmed)) !== null) {
      const key = match[1].toUpperCase();
      const value = match[2].replace(/\\(.)/g, '$1').trim();
      kv[key] = value;
    }

    if (!kv.NAME) {
      continue;
    }

    const name = normalizeDeviceName(kv.NAME);
    const mp = kv.MOUNTPOINT || kv.MOUNTPOINTS || '';
    const mps = mp ? mp.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const pkname = kv.PKNAME ? normalizeDeviceName(kv.PKNAME) : undefined;

    devices.push({
      name,
      path: kv.PATH || `/dev/${name}`,
      size: kv.SIZE ?? '',
      type: (kv.TYPE ?? '').toLowerCase(),
      fstype: kv.FSTYPE ?? '',
      mountpoint: mps[0] ?? '',
      mountpoints: mps,
      uuid: kv.UUID ?? '',
      model: kv.MODEL ?? '',
      parent: pkname,
      pkname,
    });
  }

  return devices;
}

/**
 * Parse either `lsblk -J` JSON (including nested `children` and `mountpoints` arrays)
 * or legacy `lsblk -P` key="value" output without throwing on malformed input.
 */
export function parseLsblk(raw: string): BlockDevice[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { blockdevices?: unknown }).blockdevices)
          ? (parsed as { blockdevices: unknown[] }).blockdevices
          : null;
      if (list) {
        const out: BlockDevice[] = [];
        for (const item of list) {
          if (item && typeof item === 'object') {
            flattenJsonDevice(item as RawJsonBlockDevice, undefined, out);
          }
        }
        return out;
      }
    } catch {
      // Fall through cleanly to key=value parser without throwing JSON.parse errors.
    }
  }

  return parseLsblkPairs(trimmed);
}

function inferParentDiskName(childName: string, knownDiskNames: Set<string>): string | undefined {
  const clean = normalizeDeviceName(childName);

  const pStyle = /^(nvme\d+n\d+|mmcblk\d+|loop\d+|md\d+)p\d+$/.exec(clean);
  if (pStyle) {
    return pStyle[1];
  }

  const sdStyle = /^((?:sd|vd|hd|xvd)[a-z]+)\d+$/.exec(clean);
  if (sdStyle) {
    return sdStyle[1];
  }

  for (const disk of knownDiskNames) {
    if (clean !== disk && clean.startsWith(disk)) {
      const suffix = clean.slice(disk.length);
      if (/^(?:p?\d+)$/.test(suffix)) {
        return disk;
      }
    }
  }

  return undefined;
}

function flattenBlockDevices(devices: BlockDevice[]): BlockDevice[] {
  const flat: BlockDevice[] = [];
  const seen = new Set<string>();

  const walk = (dev: BlockDevice, parentName?: string) => {
    const name = normalizeDeviceName(dev.name);
    if (!name) {
      return;
    }
    if (!seen.has(name)) {
      seen.add(name);
      flat.push({
        ...dev,
        name,
        parent: dev.parent ? normalizeDeviceName(dev.parent) : parentName ?? (dev.pkname ? normalizeDeviceName(dev.pkname) : undefined),
      });
    }
    if (Array.isArray(dev.children)) {
      for (const child of dev.children) {
        walk(child, name);
      }
    }
  };

  for (const dev of devices) {
    walk(dev, undefined);
  }
  return flat;
}

function getAllMountpoints(dev: BlockDevice): string[] {
  const list: string[] = [];
  if (dev.mountpoint && dev.mountpoint.trim()) {
    list.push(dev.mountpoint.trim());
  }
  if (Array.isArray(dev.mountpoints)) {
    for (const mp of dev.mountpoints) {
      const trimmed = mp.trim();
      if (trimmed && !list.includes(trimmed)) {
        list.push(trimmed);
      }
    }
  }
  return list;
}

function isProtectedSignature(dev: BlockDevice): boolean {
  const mps = getAllMountpoints(dev);
  if (mps.length > 0) {
    return true;
  }
  const fsLower = dev.fstype.trim().toLowerCase();
  return fsLower === 'swap' || fsLower === 'lvm2_member' || fsLower === 'crypto_luks' || fsLower === 'linux_raid_member';
}

/**
 * Filter block devices down to unmounted, unformatted disks/partitions whose parent disk
 * contains no `/`, `/boot`, `/boot/efi`, `[SWAP]`, or any mounted/swap/LVM child partition.
 */
export function filterSafeMountableDevices(devices: BlockDevice[]): BlockDevice[] {
  const flat = flattenBlockDevices(devices);
  const diskNames = new Set(flat.filter((d) => d.type === 'disk').map((d) => d.name));

  const parentOf = new Map<string, string>();
  for (const dev of flat) {
    const parent = dev.parent ?? inferParentDiskName(dev.name, diskNames);
    if (parent && parent !== dev.name) {
      parentOf.set(dev.name, parent);
    }
  }

  const collectAncestors = (name: string): string[] => {
    const ancestors: string[] = [];
    const visited = new Set<string>([name]);
    let cur = parentOf.get(name);
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      ancestors.push(cur);
      cur = parentOf.get(cur);
    }
    return ancestors;
  };

  const protectedNodes = new Set<string>();
  const parentsWithUsedChildren = new Set<string>();

  for (const dev of flat) {
    const mps = getAllMountpoints(dev);
    const hasFs = dev.fstype.trim().length > 0;

    if (isProtectedSignature(dev)) {
      protectedNodes.add(dev.name);
      for (const anc of collectAncestors(dev.name)) {
        protectedNodes.add(anc);
      }
    }

    if (mps.length > 0 || hasFs) {
      for (const anc of collectAncestors(dev.name)) {
        parentsWithUsedChildren.add(anc);
      }
    }
  }

  return flat.filter((dev) => {
    if (dev.type !== 'disk' && dev.type !== 'part') {
      return false;
    }
    if (getAllMountpoints(dev).length > 0) {
      return false;
    }
    if (dev.fstype.trim().length > 0) {
      return false;
    }
    if (protectedNodes.has(dev.name)) {
      return false;
    }
    for (const anc of collectAncestors(dev.name)) {
      if (protectedNodes.has(anc)) {
        return false;
      }
    }
    if (dev.type === 'disk' && parentsWithUsedChildren.has(dev.name)) {
      return false;
    }
    return true;
  });
}

/**
 * Canonicalize a mount point path using POSIX normalization and strip trailing slashes (except `/`).
 */
export function normalizeMountPoint(raw: string): string {
  if (typeof raw !== 'string') {
    throw new Error(`Unsafe or invalid mount point: ${String(raw)}`);
  }
  const trimmed = raw.trim();
  if (!validateSafePath(trimmed) || /\s/.test(trimmed)) {
    throw new Error(`Unsafe or invalid mount point: ${String(raw)}`);
  }
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, '') || '/';
  if (!validateSafePath(normalized) || /\s/.test(normalized)) {
    throw new Error(`Unsafe or invalid mount point: ${String(raw)}`);
  }
  return normalized;
}

/**
 * Validate UUID, safe mount path, and supported filesystem (`ext4`/`xfs`/`btrfs`)
 * and build a canonical `/etc/fstab` line.
 */
export function buildFstabLine(uuid: string, mountPoint: string, fsType: string): string {
  if (typeof uuid !== 'string' || !UUID_RE.test(uuid)) {
    throw new Error(`Invalid block device UUID: ${String(uuid)}`);
  }
  const canonicalMount = normalizeMountPoint(mountPoint);
  if (!SUPPORTED_FS_TYPES.has(fsType)) {
    throw new Error(`Unsupported filesystem type "${fsType}". Allowed: ext4, xfs, btrfs`);
  }
  return `UUID=${uuid} ${canonicalMount} ${fsType} defaults,nofail 0 2`;
}

function normalizeMountForMatch(raw: string): string {
  const unescaped = raw.trim().replace(/\\040/g, ' ');
  if (!unescaped.startsWith('/')) {
    return unescaped;
  }
  return path.posix.normalize(unescaped).replace(/\/+$/, '') || '/';
}

async function detectMountCollision(
  mountPoint: string,
  devicePath: string,
  devices: BlockDevice[],
  fstabPath: string,
): Promise<{ reason: string; source: 'mounted' | 'fstab' } | null> {
  for (const dev of devices) {
    for (const mp of getAllMountpoints(dev)) {
      if (normalizeMountForMatch(mp) === mountPoint) {
        return {
          source: 'mounted',
          reason: `挂载点 ${mountPoint} 已被设备 ${dev.path ?? `/dev/${dev.name}`} 挂载占用`,
        };
      }
    }
  }

  let fstabContent: string | null = null;
  try {
    fstabContent = await fs.readFile(fstabPath, 'utf8');
  } catch {
    fstabContent = null;
  }

  if (fstabContent) {
    for (const line of fstabContent.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      const cols = trimmed.split(/\s+/);
      if (cols.length < 2) {
        continue;
      }
      const spec = cols[0];
      const target = normalizeMountForMatch(cols[1]);
      if (target === mountPoint) {
        return {
          source: 'fstab',
          reason: `${fstabPath} 中已存在挂载点 ${mountPoint} 的配置 (${spec})`,
        };
      }
      if (spec === devicePath) {
        return {
          source: 'fstab',
          reason: `${fstabPath} 中已存在设备 ${devicePath} 的配置`,
        };
      }
    }
  }

  return null;
}

async function probeBlockDevices(runner: CommandRunner): Promise<{
  devices: BlockDevice[];
  lsblkMode: SysDiskData['lsblkMode'];
}> {
  const cEnv = { LC_ALL: 'C', LANG: 'C' };
  const cols = 'NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT,UUID,MODEL';

  const jsonRes = await runner('lsblk', ['-J', '-o', cols], { timeoutMs: 5000, env: cEnv });
  if (jsonRes.code === 0 && jsonRes.stdout.trim().startsWith('{')) {
    try {
      const parsedJson = JSON.parse(jsonRes.stdout) as { blockdevices?: unknown };
      if (parsedJson && Array.isArray(parsedJson.blockdevices)) {
        return { devices: parseLsblk(jsonRes.stdout), lsblkMode: 'json' };
      }
    } catch {
      // Fall back to lsblk -P below.
    }
  }

  const pairRes = await runner('lsblk', ['-P', '-o', cols], { timeoutMs: 5000, env: cEnv });
  if (pairRes.code === 0 && pairRes.stdout.trim()) {
    return { devices: parseLsblk(pairRes.stdout), lsblkMode: 'pairs' };
  }

  return { devices: [], lsblkMode: 'unavailable' };
}

function buildMkfsCommand(fsType: SupportedFsType, devicePath: string): { bin: string; args: string[] } {
  switch (fsType) {
    case 'ext4':
      return { bin: 'mkfs.ext4', args: ['-F', devicePath] };
    case 'xfs':
      return { bin: 'mkfs.xfs', args: [devicePath] };
    case 'btrfs':
      return { bin: 'mkfs.btrfs', args: [devicePath] };
  }
}

async function checkWriteConsent(opts: SysDiskOptions, message: string): Promise<boolean> {
  if (opts.dryRun || opts.yes) {
    return true;
  }
  if (opts.confirm) {
    return opts.confirm(message);
  }
  return false;
}

/**
 * List block devices and mount inventory (`lsblk -J` with `-P` fallback + `df -hT`),
 * or safely format and UUID-mount an unmounted non-system disk with `/etc/fstab` backup.
 */
export async function runSysDisk(
  opts: SysDiskOptions = {},
): Promise<ModuleResult<SysDiskData & Record<string, unknown>>> {
  const runner = opts.runner ?? runCommand;
  const dryRun = Boolean(opts.dryRun);
  const cEnv = { LC_ALL: 'C', LANG: 'C' };

  const action =
    opts.action ?? (opts.device !== undefined || opts.mountPoint !== undefined ? 'mount' : 'list');

  const { devices, lsblkMode } = await probeBlockDevices(runner);
  const safeMountable = filterSafeMountableDevices(devices);

  let dfRes = await runner('df', ['-hT'], { timeoutMs: 4000, env: cEnv });
  if (dfRes.code !== 0) {
    dfRes = await runner('df', ['-h'], { timeoutMs: 4000, env: cEnv });
  }
  const dfOutput = dfRes.code === 0 ? dfRes.stdout : '';

  if (action === 'list') {
    const findings: Finding[] = [];
    const nextSteps: NextStep[] = [];

    if (lsblkMode === 'unavailable') {
      findings.push({
        severity: 'warn',
        title: '无法读取 lsblk 块设备信息',
        detail: '当前环境缺少 lsblk (例如容器或非 Linux 主机)，已仅返回 df 挂载信息。',
      });
    } else if (safeMountable.length > 0) {
      findings.push({
        severity: 'ok',
        title: `发现 ${safeMountable.length} 个可安全格式化挂载的空闲块设备`,
        detail: safeMountable.map((d) => `${d.path ?? `/dev/${d.name}`} (${d.size})`).join(', '),
        nextCommand: `ant-eyes sys disk --device ${safeMountable[0].path ?? `/dev/${safeMountable[0].name}`} --mount /data`,
      });
      nextSteps.push({
        label: '格式化并挂载空闲数据盘',
        command: `ant-eyes sys disk --device ${safeMountable[0].path ?? `/dev/${safeMountable[0].name}`} --mount /data --fs ext4`,
      });
    } else {
      findings.push({
        severity: 'ok',
        title: '所有磁盘均已挂载或受系统保护',
        detail: `共检测到 ${devices.length} 个块设备，无未挂载的空闲裸盘。`,
      });
    }

    return {
      title: '磁盘与块设备清单 (sys disk)',
      summary: `共 ${devices.length} 个块设备 (${lsblkMode})，其中可安全挂载 ${safeMountable.length} 个`,
      data: {
        devices,
        safeMountable,
        dfOutput,
        lsblkMode,
      },
      findings,
      nextSteps,
    };
  }

  // action === 'mount'
  const rawDevice = opts.device?.trim() ?? '';
  const rawMountPoint = opts.mountPoint?.trim() ?? '';
  const fsTypeRaw = opts.fsType?.trim() ?? 'ext4';
  const fstabPath = opts.fstabPath ?? '/etc/fstab';

  if (!rawDevice || !rawMountPoint) {
    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: '缺少必需参数: --device 与 --mount',
      data: { devices, safeMountable, dfOutput, lsblkMode },
      findings: [
        {
          severity: 'crit',
          title: '参数不完整',
          detail: '请同时指定目标设备 (--device /dev/sdb) 与挂载目录 (--mount /data)',
        },
      ],
      nextSteps: [],
    };
  }

  const normalizedName = normalizeDeviceName(rawDevice);
  const devicePath = rawDevice.startsWith('/') ? rawDevice : `/dev/${normalizedName}`;

  if (!validateSafePath(devicePath) || /\s/.test(devicePath) || !devicePath.startsWith('/dev/')) {
    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: `非法的块设备路径: "${rawDevice}"`,
      data: { devices, safeMountable, dfOutput, lsblkMode },
      findings: [
        {
          severity: 'crit',
          title: '非法的设备路径',
          detail: `设备路径必须位于 /dev/ 下且不含特殊字符: ${rawDevice}`,
        },
      ],
      nextSteps: [],
    };
  }

  let mountPoint = '';
  try {
    mountPoint = normalizeMountPoint(rawMountPoint);
  } catch {
    mountPoint = '';
  }

  if (!mountPoint || PROTECTED_MOUNTPOINTS.has(mountPoint)) {
    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: `禁止使用系统保护路径或非法路径作为挂载点: "${rawMountPoint}"`,
      data: { devices, safeMountable, dfOutput, lsblkMode, mountPoint: mountPoint || rawMountPoint },
      findings: [
        {
          severity: 'crit',
          title: '危险或非法的挂载目录',
          detail: `挂载点 "${rawMountPoint}" (规范化: "${mountPoint || rawMountPoint}") 必须是安全绝对路径且不能覆盖系统目录 (/, /boot, /etc, /usr 等)`,
        },
      ],
      nextSteps: [],
    };
  }

  if (!SUPPORTED_FS_TYPES.has(fsTypeRaw)) {
    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: `不支持的文件系统类型: "${fsTypeRaw}"`,
      data: { devices, safeMountable, dfOutput, lsblkMode },
      findings: [
        {
          severity: 'crit',
          title: '不支持的文件系统',
          detail: `仅支持 ext4 / xfs / btrfs，收到: "${fsTypeRaw}"`,
        },
      ],
      nextSteps: [],
    };
  }
  const fsType = fsTypeRaw as SupportedFsType;

  if (!validateSafePath(fstabPath)) {
    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: `非法的 fstab 路径: "${fstabPath}"`,
      data: { devices, safeMountable, dfOutput, lsblkMode },
      findings: [
        {
          severity: 'crit',
          title: '非法的 fstab 路径',
          detail: `路径 "${fstabPath}" 未通过安全校验`,
        },
      ],
      nextSteps: [],
    };
  }

  // Mandatory system-disk / mounted-device guard (cannot be bypassed by --yes!)
  const matchedSafe = safeMountable.find(
    (d) => d.name === normalizedName || d.path === devicePath,
  );
  if (!matchedSafe) {
    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: `安全拦截: 拒绝操作设备 ${devicePath}`,
      data: { devices, safeMountable, dfOutput, lsblkMode, blockedDevice: devicePath },
      findings: [
        {
          severity: 'crit',
          title: '高危拦截：目标设备不在可安全挂载清单中',
          detail: `设备 ${devicePath} 属于系统盘 (含 /、/boot、/boot/efi、[SWAP])、已挂载分区、已有文件系统或不存在，已强制阻止格式化操作。`,
        },
      ],
      nextSteps: [{ label: '查看可安全挂载的空闲块设备', command: 'ant-eyes sys disk' }],
    };
  }

  // Target mountpoint / fstab collision guard before formatting or mutating anything
  const collision = await detectMountCollision(mountPoint, devicePath, devices, fstabPath);
  if (collision) {
    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: `挂载点冲突: ${collision.reason}`,
      data: {
        devices,
        safeMountable,
        dfOutput,
        lsblkMode,
        mountPoint,
        collisionSource: collision.source,
      },
      findings: [
        {
          severity: 'crit',
          title: '挂载目标冲突，已阻止格式化',
          detail: collision.reason,
        },
      ],
      nextSteps: [{ label: '查看当前磁盘与挂载清单', command: 'ant-eyes sys disk' }],
    };
  }

  const mkfsCmd = buildMkfsCommand(fsType, devicePath);
  const previewFstabLine = `UUID=<blkid-uuid> ${mountPoint} ${fsType} defaults,nofail 0 2`;
  const plannedBackupPath = await backupFile(fstabPath, true);
  const plannedCommands = [
    `${mkfsCmd.bin} ${mkfsCmd.args.join(' ')}`,
    `mkdir -p ${mountPoint}`,
    `blkid -s UUID -o value ${devicePath}`,
    `cp ${fstabPath} ${plannedBackupPath}`,
    `append "${previewFstabLine}" >> ${fstabPath}`,
    'mount -a',
  ];
  const plannedCommandText = plannedCommands.join(' ; ');

  const approved = await checkWriteConsent(
    opts,
    `警告：即将格式化 ${devicePath} 为 ${fsType} 并挂载到 ${mountPoint}。\n拟执行命令:\n${plannedCommands.map((c) => `  ${c}`).join('\n')}\n确认执行?`,
  );
  if (!approved) {
    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: '操作已取消 (未获确认)',
      data: {
        devices,
        safeMountable,
        dfOutput,
        lsblkMode,
        cancelled: true,
        plannedCommand: plannedCommandText,
        plannedCommands,
      },
      findings: [
        {
          severity: 'warn',
          title: '已取消磁盘格式化与挂载',
          detail: `未改动 ${devicePath} 或 ${fstabPath}；拟执行命令: ${plannedCommandText}`,
        },
      ],
      nextSteps: [],
    };
  }

  if (dryRun) {
    await runner(mkfsCmd.bin, mkfsCmd.args, { dryRun: true });
    await runner('mkdir', ['-p', mountPoint], { dryRun: true });
    await runner('mount', ['-a'], { dryRun: true });

    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: `[DRY-RUN] 预览格式化 ${devicePath} (${fsType}) 并挂载至 ${mountPoint}`,
      data: {
        devices,
        safeMountable,
        dfOutput,
        lsblkMode,
        dryRun: true,
        device: devicePath,
        mountPoint,
        fsType,
        fstabPath,
        backupPath: plannedBackupPath,
        fstabLine: previewFstabLine,
        plannedCommand: plannedCommandText,
        plannedCommands,
      },
      findings: [
        {
          severity: 'ok',
          title: '磁盘格式化与挂载演练就绪',
          detail: `拟备份 ${fstabPath} -> ${plannedBackupPath}，拟写入: ${previewFstabLine}；拟执行命令: ${plannedCommandText}`,
        },
      ],
      nextSteps: [],
    };
  }

  // Real execution path
  const mkfsRes = await runner(mkfsCmd.bin, mkfsCmd.args, { timeoutMs: 60000 });
  if (mkfsRes.code !== 0) {
    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: `格式化 ${devicePath} 失败`,
      data: { devices, safeMountable, dfOutput, lsblkMode, command: mkfsRes.command, stderr: mkfsRes.stderr },
      findings: [
        {
          severity: 'crit',
          title: `${mkfsCmd.bin} 执行失败`,
          detail: mkfsRes.stderr.trim() || `${mkfsCmd.bin} exited with code ${mkfsRes.code}`,
        },
      ],
      nextSteps: [],
    };
  }

  const mkdirRes = await runner('mkdir', ['-p', mountPoint], { timeoutMs: 5000 });
  if (mkdirRes.code !== 0) {
    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: `创建挂载目录 ${mountPoint} 失败`,
      data: { devices, safeMountable, dfOutput, lsblkMode, command: mkdirRes.command, stderr: mkdirRes.stderr },
      findings: [
        {
          severity: 'crit',
          title: '创建挂载点目录失败',
          detail: mkdirRes.stderr.trim() || `mkdir exited with code ${mkdirRes.code}`,
        },
      ],
      nextSteps: [],
    };
  }

  const blkidRes = await runner('blkid', ['-s', 'UUID', '-o', 'value', devicePath], {
    timeoutMs: 5000,
    env: cEnv,
  });
  const uuid = blkidRes.stdout.trim();
  if (blkidRes.code !== 0 || !uuid || !UUID_RE.test(uuid)) {
    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: `无法获取有效的设备 UUID (${devicePath})`,
      data: { devices, safeMountable, dfOutput, lsblkMode, blkidStdout: blkidRes.stdout, stderr: blkidRes.stderr },
      findings: [
        {
          severity: 'crit',
          title: '获取或校验磁盘 UUID 失败',
          detail:
            blkidRes.stderr.trim() ||
            `blkid 返回非预期 UUID "${uuid}" (${devicePath})，已中止写入 ${fstabPath}`,
        },
      ],
      nextSteps: [],
    };
  }

  const fstabLine = buildFstabLine(uuid, mountPoint, fsType);
  const backupPath = await backupFile(fstabPath, false);
  const currentFstab = await fs.readFile(fstabPath, 'utf8');
  const separator = currentFstab.length > 0 && !currentFstab.endsWith('\n') ? '\n' : '';
  await fs.writeFile(fstabPath, `${currentFstab}${separator}${fstabLine}\n`, 'utf8');

  const mountRes = await runner('mount', ['-a'], { timeoutMs: 10000 });
  if (mountRes.code !== 0) {
    let rolledBack = false;
    let rollbackDetail = '';
    try {
      await fs.copyFile(backupPath, fstabPath);
      rolledBack = true;
      rollbackDetail = `已自动从备份 ${backupPath} 恢复 ${fstabPath}`;
    } catch (restoreErr) {
      const msg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
      rollbackDetail = `自动恢复失败 (${msg})，请手动从 ${backupPath} 恢复 ${fstabPath}`;
    }

    return {
      title: '磁盘格式化与挂载 (sys disk mount)',
      summary: rolledBack
        ? `mount -a 失败，已自动回滚 ${fstabPath}`
        : `mount -a 失败，请手动恢复 ${fstabPath}`,
      data: {
        devices,
        safeMountable,
        dfOutput,
        lsblkMode,
        device: devicePath,
        mountPoint,
        fsType,
        uuid,
        fstabPath,
        backupPath,
        fstabLine,
        rolledBack,
        rollbackDetail,
        stderr: mountRes.stderr,
      },
      findings: [
        {
          severity: 'crit',
          title: 'mount -a 挂载验证失败',
          detail: `${mountRes.stderr.trim() || `mount exited with code ${mountRes.code}`}；${rollbackDetail}`,
        },
      ],
      nextSteps: [],
    };
  }

  const executedCommands = [
    `${mkfsCmd.bin} ${mkfsCmd.args.join(' ')}`,
    `mkdir -p ${mountPoint}`,
    `blkid -s UUID -o value ${devicePath}`,
    `cp ${fstabPath} ${backupPath}`,
    `append "${fstabLine}" >> ${fstabPath}`,
    'mount -a',
  ];

  return {
    title: '磁盘格式化与挂载 (sys disk mount)',
    summary: `已格式化 ${devicePath} (${fsType}) 并按 UUID 挂载到 ${mountPoint}`,
    data: {
      devices,
      safeMountable,
      dfOutput,
      lsblkMode,
      device: devicePath,
      mountPoint,
      fsType,
      uuid,
      fstabPath,
      backupPath,
      fstabLine,
      executedCommands,
    },
    findings: [
      {
        severity: 'ok',
        title: '磁盘格式化与持久化挂载完成',
        detail: `已备份 ${fstabPath} -> ${backupPath}；写入 ${fstabLine} 并通过 mount -a 验证；执行命令: ${executedCommands.join(' ; ')}`,
      },
    ],
    nextSteps: [{ label: '查看最新磁盘挂载清单', command: 'ant-eyes sys disk' }],
  };
}
