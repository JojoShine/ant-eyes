import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureCommand } from '../../core/deps.js';
import { commandExists, runCommand } from '../../core/exec.js';
import { validateSafePath } from '../../core/guard.js';
import type { Finding, ModuleResult, NextStep, Severity } from '../../core/types.js';
import {
  C_ENV,
  buildCancelledResult,
  buildWriteFailureResult,
  checkWriteConsent,
  executePlannedCommands,
  formatPlannedCommands,
  readFileSafe,
  resolveFirewallEngine,
  type PlannedCommand,
  type SecCommonOptions,
} from './common.js';

export type CertAction = 'scan' | 'install' | 'issue' | 'renew' | 'check-timer';
export type CertIssueMethod = 'nginx' | 'standalone' | 'webroot';

export interface CertExpiryInfo {
  expiresAt: Date;
  daysLeft: number;
  severity: Severity;
}

export interface CertInspectEntry {
  path: string;
  subject: string;
  issuer: string;
  expiresAt: string;
  daysLeft: number;
  severity: Severity;
}

export interface SecCertOptions extends SecCommonOptions {
  action?: CertAction;
  certPath?: string;
  domain?: string;
  email?: string;
  method?: CertIssueMethod;
  webroot?: string;
  letsencryptLiveDir?: string;
  nginxConfDirs?: string[];
  now?: Date;
}

const DOMAIN_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$/;
const MS_PER_DAY = 86_400_000;

/**
 * Parse an OpenSSL `notAfter=...` string or date string and classify expiry severity:
 * `< 7` days -> `'crit'`, `< 30` days -> `'warn'`, `>= 30` days -> `'ok'`.
 */
export function parseCertNotAfter(raw: string, now: Date = new Date()): CertExpiryInfo {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('Certificate notAfter string must not be empty');
  }
  const cleaned = raw.trim().replace(/^notAfter\s*=\s*/i, '').trim();
  const expiresAt = new Date(cleaned);
  if (Number.isNaN(expiresAt.getTime())) {
    throw new Error(`Unable to parse certificate expiry date: ${raw}`);
  }

  const daysLeft = Math.floor((expiresAt.getTime() - now.getTime()) / MS_PER_DAY);
  let severity: Severity = 'ok';
  if (daysLeft < 7) {
    severity = 'crit';
  } else if (daysLeft < 30) {
    severity = 'warn';
  }

  return { expiresAt, daysLeft, severity };
}

function parseNginxSslCertificates(confContent: string): string[] {
  const paths: string[] = [];
  for (const line of confContent.split(/\r?\n/)) {
    const uncommented = line.replace(/#.*$/, '').trim();
    if (!uncommented) {
      continue;
    }
    const match = /\bssl_certificate\s+([^;\s]+)\s*;/i.exec(uncommented);
    if (match && match[1]) {
      const candidate = match[1].replace(/^["']|["']$/g, '').trim();
      if (candidate && !candidate.includes('$')) {
        const absPath = candidate.startsWith('/') ? candidate : path.posix.join('/etc/nginx', candidate);
        if (validateSafePath(absPath)) {
          paths.push(absPath);
        }
      }
    }
  }
  return paths;
}

async function discoverLetsEncryptCerts(liveDir: string): Promise<string[]> {
  const discovered: string[] = [];
  try {
    const entries = await fs.readdir(liveDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const domainDir = path.join(liveDir, entry.name);
      const files = await fs.readdir(domainDir).catch(() => [] as string[]);
      if (files.includes('fullchain.pem')) {
        discovered.push(path.join(domainDir, 'fullchain.pem'));
      } else if (files.includes('cert.pem')) {
        discovered.push(path.join(domainDir, 'cert.pem'));
      } else {
        const otherPem = files.find(
          (f) => f.endsWith('.pem') && f !== 'privkey.pem' && f !== 'chain.pem',
        );
        if (otherPem) {
          discovered.push(path.join(domainDir, otherPem));
        }
      }
    }
  } catch {
    // Live directory absent or unreadable
  }
  return discovered;
}

async function discoverNginxCerts(
  opts: SecCertOptions,
  runner: NonNullable<SecCertOptions['runner']>,
  existsFn: (bin: string) => Promise<boolean>,
): Promise<string[]> {
  const found = new Set<string>();

  if (!opts.nginxConfDirs && (await existsFn('nginx'))) {
    const nginxDump = await runner('nginx', ['-T'], { timeoutMs: 5000, env: C_ENV });
    if (nginxDump.code === 0 && nginxDump.stdout) {
      for (const p of parseNginxSslCertificates(nginxDump.stdout)) {
        found.add(p);
      }
    }
  }

  const dirs = opts.nginxConfDirs ?? [
    '/etc/nginx/conf.d',
    '/etc/nginx/sites-enabled',
    '/usr/local/nginx/conf/conf.d',
  ];
  const singleFiles = opts.nginxConfDirs ? [] : ['/etc/nginx/nginx.conf', '/usr/local/nginx/conf/nginx.conf'];

  for (const file of singleFiles) {
    const raw = await readFileSafe(file, opts.readFileFn);
    if (raw) {
      for (const p of parseNginxSslCertificates(raw)) {
        found.add(p);
      }
    }
  }

  for (const dir of dirs) {
    try {
      const items = await fs.readdir(dir, { withFileTypes: true });
      for (const item of items) {
        if (item.isFile() || item.isSymbolicLink()) {
          const full = path.join(dir, item.name);
          const raw = await readFileSafe(full, opts.readFileFn);
          if (raw) {
            for (const p of parseNginxSslCertificates(raw)) {
              found.add(p);
            }
          }
        }
      }
    } catch {
      // Directory absent or unreadable
    }
  }

  return Array.from(found);
}

function parseOpensslX509Output(stdout: string): { subject: string; issuer: string; notAfter: string } {
  let subject = '';
  let issuer = '';
  let notAfter = '';

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^subject\s*=/i.test(trimmed)) {
      subject = trimmed.replace(/^subject\s*=\s*/i, '').trim();
    } else if (/^issuer\s*=/i.test(trimmed)) {
      issuer = trimmed.replace(/^issuer\s*=\s*/i, '').trim();
    } else if (/^notAfter\s*=/i.test(trimmed)) {
      notAfter = trimmed;
    }
  }

  return { subject, issuer, notAfter };
}

function validateDomainsInput(raw?: string): string[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('Certbot issue requires --domain (e.g. example.com or a.com,www.a.com)');
  }
  const domains = raw
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  if (domains.length === 0) {
    throw new Error('Certbot issue requires at least one valid domain');
  }
  for (const domain of domains) {
    if (!DOMAIN_RE.test(domain)) {
      throw new Error(`Invalid domain name for SSL certificate: ${domain}`);
    }
  }
  return domains;
}

function validateEmailInput(raw?: string): string {
  if (typeof raw !== 'string' || !EMAIL_RE.test(raw.trim())) {
    throw new Error(`Invalid or missing --email for Certbot: "${raw ?? ''}"`);
  }
  return raw.trim();
}

async function handleCertScan(opts: SecCertOptions): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;

  if (opts.certPath !== undefined && !validateSafePath(opts.certPath)) {
    throw new Error(`Unsafe --path certificate path: ${opts.certPath}`);
  }

  const liveDir = opts.letsencryptLiveDir ?? '/etc/letsencrypt/live';
  const [leCerts, nginxCerts] = await Promise.all([
    discoverLetsEncryptCerts(liveDir),
    discoverNginxCerts(opts, runner, existsFn),
  ]);

  const certPathSet = new Set<string>([...leCerts, ...nginxCerts]);
  if (opts.certPath) {
    certPathSet.add(opts.certPath);
  }

  const discoveredPaths = Array.from(certPathSet);
  if (discoveredPaths.length === 0) {
    return {
      title: 'SSL 证书到期巡检 (sec cert)',
      summary: '未在 /etc/letsencrypt/live 或 Nginx 配置中发现 SSL 证书文件',
      data: { action: 'scan', certs: [] },
      findings: [
        {
          severity: 'ok',
          title: '未发现本地托管的 SSL 证书',
          detail: '可使用 --path <cert.pem> 手动指定证书路径，或使用 --action issue 申请新证书',
        },
      ],
      nextSteps: [
        { label: '检查 Certbot 自动续期任务', command: 'ant-eyes sec cert --action check-timer' },
      ],
    };
  }

  const { platform } = await resolveFirewallEngine({
    platform: opts.platform,
    runner,
    commandExistsFn: existsFn,
  });
  const opensslDep = await ensureCommand('openssl', {
    platform,
    global: opts,
    confirm: opts.confirm,
    runner,
    commandExistsFn: existsFn,
  });
  if (opensslDep.status === 'declined' || opensslDep.status === 'offline-needed') {
    return {
      title: 'SSL 证书到期巡检 (sec cert)',
      summary: '缺少 openssl 命令，无法解析证书有效期',
      data: { action: 'scan', discoveredPaths, certs: [], dependency: opensslDep },
      findings: [
        {
          severity: 'warn',
          title: '缺少 openssl',
          detail: opensslDep.hint ?? `请先安装 ${opensslDep.packageName}`,
        },
      ],
      nextSteps: [],
    };
  }

  const certs: CertInspectEntry[] = [];
  const findings: Finding[] = [];

  for (const certFile of discoveredPaths) {
    const res = await runner(
      'openssl',
      ['x509', '-noout', '-subject', '-issuer', '-enddate', '-in', certFile],
      { timeoutMs: 5000, env: C_ENV },
    );
    if (res.code !== 0) {
      findings.push({
        severity: 'warn',
        title: `证书解析失败: ${certFile}`,
        detail: res.stderr.trim() || `openssl exited with code ${res.code}`,
      });
      continue;
    }

    const parsed = parseOpensslX509Output(res.stdout);
    if (!parsed.notAfter) {
      findings.push({
        severity: 'warn',
        title: `证书缺少到期字段: ${certFile}`,
        detail: res.stdout.trim() || '未输出 notAfter 字段',
      });
      continue;
    }

    const expiry = parseCertNotAfter(parsed.notAfter, opts.now);
    const entry: CertInspectEntry = {
      path: certFile,
      subject: parsed.subject,
      issuer: parsed.issuer,
      expiresAt: expiry.expiresAt.toISOString(),
      daysLeft: expiry.daysLeft,
      severity: expiry.severity,
    };
    certs.push(entry);

    if (expiry.severity === 'crit' || expiry.severity === 'warn') {
      findings.push({
        severity: expiry.severity,
        title:
          expiry.daysLeft < 0
            ? `证书已过期 (${certFile})`
            : `证书即将到期 (剩余 ${expiry.daysLeft} 天): ${certFile}`,
        detail: `Subject: ${parsed.subject || '-'} | Issuer: ${parsed.issuer || '-'} | 到期: ${entry.expiresAt}`,
        nextCommand: 'ant-eyes sec cert --action renew',
      });
    } else {
      findings.push({
        severity: 'ok',
        title: `证书有效期正常 (剩余 ${expiry.daysLeft} 天): ${certFile}`,
        detail: `Subject: ${parsed.subject || '-'} | 到期: ${entry.expiresAt}`,
      });
    }
  }

  const critCount = certs.filter((c) => c.severity === 'crit').length;
  const warnCount = certs.filter((c) => c.severity === 'warn').length;
  const nextSteps: NextStep[] =
    critCount > 0 || warnCount > 0
      ? [
          { label: '立即执行 Certbot 证书续期', command: 'ant-eyes sec cert --action renew' },
          { label: '检查自动续期定时器状态', command: 'ant-eyes sec cert --action check-timer' },
        ]
      : [{ label: '检查自动续期定时器状态', command: 'ant-eyes sec cert --action check-timer' }];

  return {
    title: 'SSL 证书到期巡检 (sec cert)',
    summary: `共扫描 ${certs.length} 张证书 (${critCount} 紧急 <7天, ${warnCount} 警告 <30天)`,
    data: { action: 'scan', certs },
    findings,
    nextSteps,
  };
}

async function handleCertInstall(opts: SecCertOptions): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;

  if (await existsFn('certbot')) {
    return {
      title: '安装 Certbot (sec cert)',
      summary: '系统已安装 certbot',
      data: { action: 'install', alreadyInstalled: true },
      findings: [
        {
          severity: 'ok',
          title: 'Certbot 已就绪',
          detail: '可直接执行 ant-eyes sec cert --action issue 或 --action renew',
        },
      ],
      nextSteps: [],
    };
  }

  const { platform } = await resolveFirewallEngine({
    platform: opts.platform,
    runner,
    commandExistsFn: existsFn,
  });
  if (platform.pkgManager === 'none') {
    return {
      title: '安装 Certbot (sec cert)',
      summary: '未检测到可用包管理器，无法安装 Certbot',
      data: { action: 'install', unsupported: true },
      findings: [
        {
          severity: 'warn',
          title: '未检测到 dnf / yum / apt-get',
          detail: '请检查软件源或挂载离线包后重试',
        },
      ],
      nextSteps: [{ label: '检查系统软件源', command: 'ant-eyes sys repo --action check' }],
    };
  }

  const hasNginx = await existsFn('nginx');
  const pkgs = hasNginx ? ['certbot', 'python3-certbot-nginx'] : ['certbot'];
  const commands: PlannedCommand[] =
    platform.pkgManager === 'apt'
      ? [{ bin: 'apt-get', args: ['install', '-y', ...pkgs] }]
      : [{ bin: platform.pkgManager, args: ['install', '-y', ...pkgs] }];
  const plannedStrings = formatPlannedCommands(commands);
  const dryRun = Boolean(opts.dryRun);

  const approved = await checkWriteConsent(
    opts,
    `确认安装 Certbot 软件包?\n${plannedStrings.join(' && ')}`,
  );
  if (!approved) {
    return buildCancelledResult('安装 Certbot (sec cert)', 'Certbot 安装', plannedStrings, {
      action: 'install',
      pkgs,
    });
  }

  const execRes = await executePlannedCommands(commands, runner, dryRun, 60000);
  if (!execRes.ok && execRes.failedResult) {
    return buildWriteFailureResult('安装 Certbot (sec cert)', execRes.failedResult, execRes.executedCommands);
  }

  return {
    title: '安装 Certbot (sec cert)',
    summary: dryRun ? `[DRY-RUN] 预览安装 ${pkgs.join(' ')}` : `已安装 ${pkgs.join(' ')}`,
    data: {
      action: 'install',
      pkgs,
      dryRun,
      plannedCommands: plannedStrings,
      executedCommands: execRes.executedCommands,
    },
    findings: [
      {
        severity: 'ok',
        title: dryRun ? 'Certbot 安装演练就绪' : 'Certbot 安装成功',
        detail: `执行命令: ${plannedStrings.join(' && ')}`,
      },
    ],
    nextSteps: [{ label: '检查自动续期定时器', command: 'ant-eyes sec cert --action check-timer' }],
  };
}

async function handleCertIssue(opts: SecCertOptions): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;

  const domains = validateDomainsInput(opts.domain);
  const email = validateEmailInput(opts.email);
  const method: CertIssueMethod = opts.method ?? 'nginx';
  if (method !== 'nginx' && method !== 'standalone' && method !== 'webroot') {
    throw new Error(`Invalid Certbot --method (expected nginx | standalone | webroot): ${String(method)}`);
  }

  let webroot: string | undefined;
  if (method === 'webroot') {
    webroot = opts.webroot?.trim() ?? '';
    if (!validateSafePath(webroot)) {
      throw new Error(`Invalid or missing --webroot path: "${webroot}"`);
    }
  }

  if (!opts.dryRun && !(await existsFn('certbot'))) {
    return {
      title: '签发 SSL 证书 (sec cert issue)',
      summary: '未检测到 certbot 命令，请先安装',
      data: { action: 'issue', missingCertbot: true },
      findings: [
        {
          severity: 'warn',
          title: '未安装 Certbot',
          detail: '请先运行 ant-eyes sec cert --action install 安装 Certbot',
          nextCommand: 'ant-eyes sec cert --action install',
        },
      ],
      nextSteps: [{ label: '安装 Certbot', command: 'ant-eyes sec cert --action install' }],
    };
  }

  const domainArgs = domains.flatMap((d) => ['-d', d]);
  const baseArgs =
    method === 'webroot'
      ? ['certonly', '--webroot', '-w', webroot!]
      : method === 'standalone'
        ? ['certonly', '--standalone']
        : ['certonly', '--nginx'];

  const commands: PlannedCommand[] = [
    {
      bin: 'certbot',
      args: [...baseArgs, ...domainArgs, '--non-interactive', '--agree-tos', '-m', email],
    },
  ];
  const plannedStrings = formatPlannedCommands(commands);
  const dryRun = Boolean(opts.dryRun);

  const approved = await checkWriteConsent(
    opts,
    `确认申请 Let's Encrypt 证书 (${domains.join(', ')})?\n${plannedStrings[0]}`,
  );
  if (!approved) {
    return buildCancelledResult('签发 SSL 证书 (sec cert issue)', '证书申请', plannedStrings, {
      action: 'issue',
      domains,
      method,
    });
  }

  const execRes = await executePlannedCommands(commands, runner, dryRun, 60000);
  if (!execRes.ok && execRes.failedResult) {
    return buildWriteFailureResult('签发 SSL 证书 (sec cert issue)', execRes.failedResult, execRes.executedCommands);
  }

  return {
    title: '签发 SSL 证书 (sec cert issue)',
    summary: dryRun
      ? `[DRY-RUN] 预览签发证书: ${domains.join(', ')} (${method})`
      : `已签发证书: ${domains.join(', ')}`,
    data: {
      action: 'issue',
      domains,
      email,
      method,
      dryRun,
      plannedCommands: plannedStrings,
      executedCommands: execRes.executedCommands,
    },
    findings: [
      {
        severity: 'ok',
        title: dryRun ? '证书签发演练就绪' : '证书签发成功',
        detail: `执行命令: ${plannedStrings[0]}`,
      },
    ],
    nextSteps: [{ label: '扫描核验本机证书到期时间', command: 'ant-eyes sec cert' }],
  };
}

async function handleCertRenew(opts: SecCertOptions): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;
  const dryRun = Boolean(opts.dryRun);

  if (!dryRun && !(await existsFn('certbot'))) {
    return {
      title: '续期 SSL 证书 (sec cert renew)',
      summary: '未检测到 certbot 命令，请先安装',
      data: { action: 'renew', missingCertbot: true },
      findings: [
        {
          severity: 'warn',
          title: '未安装 Certbot',
          detail: '请先运行 ant-eyes sec cert --action install 安装 Certbot',
          nextCommand: 'ant-eyes sec cert --action install',
        },
      ],
      nextSteps: [{ label: '安装 Certbot', command: 'ant-eyes sec cert --action install' }],
    };
  }

  const commands: PlannedCommand[] = [
    { bin: 'certbot', args: dryRun ? ['renew', '--dry-run'] : ['renew'] },
  ];
  const plannedStrings = formatPlannedCommands(commands);

  const approved = await checkWriteConsent(
    opts,
    `确认执行证书续期命令?\n${plannedStrings[0]}`,
  );
  if (!approved) {
    return buildCancelledResult('续期 SSL 证书 (sec cert renew)', '证书续期', plannedStrings, {
      action: 'renew',
    });
  }

  const execRes = await executePlannedCommands(commands, runner, dryRun, 60000);
  if (!execRes.ok && execRes.failedResult) {
    return buildWriteFailureResult('续期 SSL 证书 (sec cert renew)', execRes.failedResult, execRes.executedCommands);
  }

  return {
    title: '续期 SSL 证书 (sec cert renew)',
    summary: dryRun ? '[DRY-RUN] 预览执行 certbot renew --dry-run' : '已完成 Certbot 证书续期检查/更新',
    data: {
      action: 'renew',
      dryRun,
      plannedCommands: plannedStrings,
      executedCommands: execRes.executedCommands,
    },
    findings: [
      {
        severity: 'ok',
        title: dryRun ? '证书续期演练就绪' : '证书续期命令执行成功',
        detail: `执行命令: ${plannedStrings[0]}`,
      },
    ],
    nextSteps: [{ label: '复查证书剩余有效期', command: 'ant-eyes sec cert' }],
  };
}

async function handleCheckTimer(opts: SecCertOptions): Promise<ModuleResult<unknown>> {
  const runner = opts.runner ?? runCommand;
  const existsFn = opts.commandExistsFn ?? commandExists;

  let systemdTimerActive = false;
  let systemdDetail = '';
  if (await existsFn('systemctl')) {
    const timerRes = await runner('systemctl', ['list-timers', '--all', '--no-pager'], {
      timeoutMs: 4000,
      env: C_ENV,
    });
    if (timerRes.code === 0) {
      const certLines = timerRes.stdout
        .split(/\r?\n/)
        .filter((l) => /certbot/i.test(l))
        .map((l) => l.trim());
      if (certLines.length > 0) {
        systemdTimerActive = true;
        systemdDetail = certLines.join('；');
      }
    }
  }

  const cronFiles: string[] = [];
  const cronDContent = await readFileSafe('/etc/cron.d/certbot', opts.readFileFn);
  if (cronDContent && /certbot/i.test(cronDContent)) {
    cronFiles.push('/etc/cron.d/certbot');
  }

  let crontabHasCertbot = false;
  if (await existsFn('crontab')) {
    const cRes = await runner('crontab', ['-l'], { timeoutMs: 3000, env: C_ENV });
    if (cRes.code === 0 && /certbot/i.test(cRes.stdout)) {
      crontabHasCertbot = true;
    }
  }

  const configured = systemdTimerActive || cronFiles.length > 0 || crontabHasCertbot;
  return {
    title: 'Certbot 自动续期任务检查 (sec cert)',
    summary: configured ? '已配置 Certbot 自动续期定时任务' : '未检测到 Certbot 自动续期定时任务',
    data: {
      action: 'check-timer',
      configured,
      systemdTimerActive,
      systemdDetail,
      cronFiles,
      crontabHasCertbot,
    },
    findings: [
      configured
        ? {
            severity: 'ok',
            title: '自动续期调度已存在',
            detail:
              systemdDetail ||
              (cronFiles.length > 0 ? `Cron 文件: ${cronFiles.join(', ')}` : '已在 crontab 中配置 certbot 续期'),
          }
        : {
            severity: 'warn',
            title: '未检测到自动续期调度',
            detail: '建议启用 systemd certbot.timer 或在 sys cron 添加每日 certbot renew 定时任务',
            nextCommand: 'ant-eyes sys cron --action add --preset daily-2am --command "certbot renew -q"',
          },
    ],
    nextSteps: configured
      ? [{ label: '扫描本地证书到期时间', command: 'ant-eyes sec cert' }]
      : [
          {
            label: '添加每日凌晨 2 点自动续期任务',
            command: 'ant-eyes sys cron --action add --preset daily-2am --command "certbot renew -q"',
          },
        ],
  };
}

/**
 * Scan local SSL certificates for expiry or manage Certbot installation, issuance, renewal, and auto-renew timers.
 */
export async function runSecCert(opts: SecCertOptions = {}): Promise<ModuleResult<unknown>> {
  const action: CertAction = opts.action ?? 'scan';
  switch (action) {
    case 'scan':
      return handleCertScan(opts);
    case 'install':
      return handleCertInstall(opts);
    case 'issue':
      return handleCertIssue(opts);
    case 'renew':
      return handleCertRenew(opts);
    case 'check-timer':
      return handleCheckTimer(opts);
    default:
      throw new Error(`Invalid sec cert action: ${String(action)}`);
  }
}
