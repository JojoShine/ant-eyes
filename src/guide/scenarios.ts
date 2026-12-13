import {
  confirm as clackConfirm,
  isCancel,
  log as clackLog,
  note as clackNote,
  outro as clackOutro,
  select as clackSelect,
  spinner as clackSpinner,
  text as clackText,
} from '@clack/prompts';
import type { GlobalOptions, ModuleResult } from '../core/types.js';
import { findCommandById, formatCommandOutput } from '../registry.js';

export interface GuideStep {
  commandId: string;
  cliExample: string;
  purpose: string;
  stepOpts?: Record<string, unknown>;
  promptTarget?: {
    message: string;
    placeholder: string;
    initialValue: string;
  };
}

export interface GuideScenario {
  id: string;
  title: string;
  symptom: string;
  summary: string;
  steps: GuideStep[];
}

export interface GuideRunOptions extends GlobalOptions {
  isTTY?: () => boolean;
  writeOut?: (text: string) => void;
  writeErr?: (text: string) => void;
  selectFn?: typeof clackSelect;
  confirmFn?: typeof clackConfirm;
  textFn?: typeof clackText;
  spinnerFn?: () => { start: (msg?: string) => void; stop: (msg?: string, code?: number) => void };
  noteFn?: (message?: string, title?: string) => void;
  outroFn?: (message?: string) => void;
  isCancelFn?: (val: unknown) => boolean;
}

/**
 * Canonical 5 emergency troubleshooting playbooks, each referencing valid `COMMANDS` IDs from `src/registry.ts`.
 */
export const GUIDE_SCENARIOS: readonly GuideScenario[] = [
  {
    id: 'port-unreachable',
    title: '服务/端口连不上',
    symptom: '外部或本机无法连接服务端口，疑似进程未监听、仅绑定 127.0.0.1 或被防火墙拦截',
    summary: '按「端口监听状态 -> 防火墙策略 -> 端到端连通性探测」三步定位断连根因',
    steps: [
      {
        commandId: 'net.ports',
        cliExample: 'ant-eyes net ports',
        purpose: '核实目标端口是否处于 LISTEN 状态、绑定地址 (127.0.0.1 vs 0.0.0.0) 及所属 PID',
      },
      {
        commandId: 'sec.fw',
        cliExample: 'ant-eyes sec fw --action status',
        purpose: '检查防火墙当前开放端口列表、默认 Zone/策略与 SELinux/AppArmor 状态',
        stepOpts: { action: 'status' },
      },
      {
        commandId: 'net.probe',
        cliExample: 'ant-eyes net probe 127.0.0.1:80',
        purpose: '一站式执行 DNS / ICMP / TCP 端口 / HTTP+TLS / 路由探测，区分拒绝与超时丢包',
        promptTarget: {
          message: '请输入要探测的目标 (如 127.0.0.1:80 或域名:端口):',
          placeholder: '127.0.0.1:80',
          initialValue: '127.0.0.1:80',
        },
      },
    ],
  },
  {
    id: 'high-cpu-load',
    title: 'CPU 或负载飙高',
    symptom: '服务器卡顿、Load Average 明显高于核数或 CPU 使用率持续满载',
    summary: '按「系统体检定位 Top 进程 -> 严格只读挖矿/后门排查 -> 实时流量与外连观察」三步定位异常负载',
    steps: [
      {
        commandId: 'sys.status',
        cliExample: 'ant-eyes sys status',
        purpose: '检查 CPU/内存/负载、Top CPU 占用进程与异常 systemd 服务',
      },
      {
        commandId: 'ops.threat',
        cliExample: 'ant-eyes ops threat',
        purpose: '严格只读排查高占用进程是否命中挖矿特征、伪装 [kworker] 或矿池外连',
      },
      {
        commandId: 'ops.traffic',
        cliExample: 'ant-eyes ops traffic',
        purpose: '实时监控网卡 RX/TX 吞吐速率与 ESTABLISHED 外连 Top 8 (按 q 退出)',
      },
    ],
  },
  {
    id: 'disk-io-full',
    title: '磁盘满或 IO 卡顿',
    symptom: '磁盘容量或 inode 耗尽、写入报错 No space left on device、或存在大量 D 状态阻塞进程',
    summary: '按「磁盘容量与 inode 体检 -> IO 阻塞/幽灵已删大文件排查」两步定位空间与 IO 瓶颈',
    steps: [
      {
        commandId: 'sys.status',
        cliExample: 'ant-eyes sys status',
        purpose: '检查各挂载点容量百分比与 inode 占用百分比，排查磁盘/inode 耗尽风险',
      },
      {
        commandId: 'ops.io',
        cliExample: 'ant-eyes ops io --mode bottleneck',
        purpose: '只读排查 D 状态阻塞进程、磁盘 await/util、高 IO 进程及 >=50MB 幽灵已删文件',
        stepOpts: { mode: 'bottleneck' },
      },
    ],
  },
  {
    id: 'security-incident',
    title: '怀疑被扫描/攻击/挖矿',
    symptom: '发现异常外连、未知高 CPU 进程、SSH 频遭爆破或 Web 接口被高频扫描',
    summary: '按「恶意进程/后门排查 -> SSH 登录与提权溯源 -> Nginx 日志风控分析」三步取证',
    steps: [
      {
        commandId: 'ops.threat',
        cliExample: 'ant-eyes ops threat',
        purpose: '严格只读排查矿机进程、(deleted) 可执行文件、可疑 crontab 与 ld.so.preload',
      },
      {
        commandId: 'ops.audit',
        cliExample: 'ant-eyes ops audit',
        purpose: '审计 SSH 成功/失败登录、暴力破解来源 Top IP、sudo 提权与高敏账户文件变更',
      },
      {
        commandId: 'ops.nginx-log',
        cliExample: 'ant-eyes ops nginx-log',
        purpose: '零侵入发现并分析 Nginx 访问日志，识别 SQLi/XSS/路径穿越/扫描器 UA 与 404 爆破',
      },
    ],
  },
  {
    id: 'middleware-unreachable',
    title: '刚装完中间件外部连不上',
    symptom: '通过 ant-eyes install 部署完 Redis/MySQL/PostgreSQL/MinIO 等中间件后，远端客户端无法连接',
    summary: '按「实例状态与端口映射核对 -> 宿主机监听地址检查 -> 防火墙规则核查」三步排查',
    steps: [
      {
        commandId: 'install.ls',
        cliExample: 'ant-eyes install ls',
        purpose: '确认中间件容器处于 running/healthy 状态，并核对宿主机映射端口及绑定地址',
      },
      {
        commandId: 'net.ports',
        cliExample: 'ant-eyes net ports',
        purpose: '确认宿主机端口是否仅监听 127.0.0.1（默认安全绑定需改用 --bind-host 0.0.0.0 或加白名单）',
      },
      {
        commandId: 'sec.fw',
        cliExample: 'ant-eyes sec fw --action status',
        purpose: '检查防火墙是否放行对应端口（对外部放行建议配合 ant-eyes sec whitelist 限定源 IP）',
        stepOpts: { action: 'status' },
      },
    ],
  },
];

function resolveScenario(sceneId: string): GuideScenario | undefined {
  const trimmed = sceneId.trim();
  const byId = GUIDE_SCENARIOS.find((s) => s.id === trimmed);
  if (byId) {
    return byId;
  }
  if (/^[1-9]\d*$/.test(trimmed)) {
    const idx = Number.parseInt(trimmed, 10) - 1;
    if (idx >= 0 && idx < GUIDE_SCENARIOS.length) {
      return GUIDE_SCENARIOS[idx];
    }
  }
  return undefined;
}

/**
 * Render a human-readable structured troubleshooting playbook for a single scenario.
 */
export function formatScenarioPlaybook(
  scenario: GuideScenario,
  opts: GlobalOptions = {},
): string {
  const useColor =
    !opts.noColor &&
    (process.env.NO_COLOR === undefined || process.env.NO_COLOR === '') &&
    Boolean(process.stdout.isTTY);

  const bold = (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s);
  const cyan = (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s);

  const lines: string[] = [
    bold(`故障排查剧本 [${scenario.id}]: ${scenario.title}`),
    `症状说明: ${scenario.symptom}`,
    `排查思路: ${scenario.summary}`,
    '',
    bold('标准排查步骤:'),
  ];

  scenario.steps.forEach((step, idx) => {
    lines.push(`  ${idx + 1}. ${cyan(step.cliExample)} (${step.commandId})`);
    lines.push(`     作用: ${step.purpose}`);
  });

  return lines.join('\n');
}

function formatAllScenariosOverview(): string {
  const sections = GUIDE_SCENARIOS.map((s, idx) => {
    const stepList = s.steps.map((st, i) => `    ${i + 1}) ${st.cliExample} — ${st.purpose}`).join('\n');
    return `${idx + 1}. [${s.id}] ${s.title}\n   症状: ${s.symptom}\n${stepList}`;
  });

  return [
    'ant-eyes 故障场景速查向导 (guide)',
    '',
    ...sections,
    '',
    '用法: ant-eyes guide <scene-id> (如 ant-eyes guide port-unreachable) 或加 --json 输出结构化剧本',
  ].join('\n');
}

/**
 * Execute the troubleshooting playbook guide in JSON mode, non-TTY playbook mode,
 * or interactive step-by-step TTY execution mode.
 */
export async function runGuide(
  sceneId: string | undefined,
  opts: GuideRunOptions = {},
): Promise<void> {
  const writeOut = opts.writeOut ?? ((text: string) => console.log(text));
  const isTTY = opts.isTTY ?? (() => Boolean(process.stdin.isTTY));

  let selectedScenario: GuideScenario | undefined;
  if (sceneId !== undefined && sceneId.trim().length > 0) {
    selectedScenario = resolveScenario(sceneId);
    if (!selectedScenario) {
      const validIds = GUIDE_SCENARIOS.map((s) => s.id).join(', ');
      throw new Error(`未知故障场景 "${sceneId}"。可用场景 ID: ${validIds}`);
    }
  }

  if (opts.json) {
    const payload = selectedScenario ?? GUIDE_SCENARIOS;
    writeOut(JSON.stringify(payload, null, 2));
    return;
  }

  if (!isTTY()) {
    if (selectedScenario) {
      writeOut(formatScenarioPlaybook(selectedScenario, opts));
    } else {
      writeOut(formatAllScenariosOverview());
    }
    return;
  }

  if (opts.noColor && !process.env.NO_COLOR) {
    process.env.NO_COLOR = '1';
  }

  const selectFn = opts.selectFn ?? clackSelect;
  const confirmFn = opts.confirmFn ?? clackConfirm;
  const textFn = opts.textFn ?? clackText;
  const spinnerFn = opts.spinnerFn ?? clackSpinner;
  const noteFn = opts.noteFn ?? clackNote;
  const outroFn = opts.outroFn ?? clackOutro;
  const isCancelFn = opts.isCancelFn ?? isCancel;

  if (!selectedScenario) {
    const picked = await selectFn({
      message: '故障场景速查向导 (guide) — 请选择当前遇到的问题场景:',
      options: [
        ...GUIDE_SCENARIOS.map((s, idx) => ({
          value: s.id,
          label: `${idx + 1}. ${s.title}`,
          hint: `${s.steps.map((st) => st.commandId).join(' -> ')} | ${s.symptom}`,
        })),
        { value: '__exit__', label: '← 返回 / 退出向导 (Esc)' },
      ],
    });

    if (isCancelFn(picked) || picked === '__exit__') {
      return;
    }

    selectedScenario = resolveScenario(String(picked));
    if (!selectedScenario) {
      return;
    }
  }

  noteFn(formatScenarioPlaybook(selectedScenario, opts), `故障向导: ${selectedScenario.title}`);

  const total = selectedScenario.steps.length;
  for (let i = 0; i < total; i++) {
    const step = selectedScenario.steps[i];
    const entry = findCommandById(step.commandId);
    if (!entry) {
      throw new Error(`Guide scenario step references unregistered command ID: ${step.commandId}`);
    }

    const proceed = await confirmFn({
      message: `[步骤 ${i + 1}/${total}] 执行 ${step.cliExample} (${step.purpose})? (回车执行 / n 跳过 / Esc 退出)`,
      initialValue: true,
    });

    if (isCancelFn(proceed)) {
      outroFn('已退出故障排查向导。');
      return;
    }

    if (!proceed) {
      continue;
    }

    const positionalArgs: string[] = [];
    if (step.promptTarget) {
      const targetVal = await textFn({
        message: step.promptTarget.message,
        placeholder: step.promptTarget.placeholder,
        initialValue: step.promptTarget.initialValue,
      });
      if (isCancelFn(targetVal)) {
        outroFn('已退出故障排查向导。');
        return;
      }
      const trimmedTarget = typeof targetVal === 'string' ? targetVal.trim() : '';
      if (trimmedTarget) {
        positionalArgs.push(trimmedTarget);
      }
    }

    const forwardGlobalOpts: GlobalOptions = {
      ...(opts.json !== undefined ? { json: opts.json } : {}),
      ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
      ...(opts.yes !== undefined ? { yes: opts.yes } : {}),
      ...(opts.autoInstall !== undefined ? { autoInstall: opts.autoInstall } : {}),
      ...(opts.noColor !== undefined ? { noColor: opts.noColor } : {}),
    };

    const runOpts: GlobalOptions & Record<string, unknown> = {
      ...forwardGlobalOpts,
      ...(step.stepOpts ?? {}),
    };

    const bypassSpinner = step.commandId === 'ops.traffic' && !runOpts.once;
    let result: ModuleResult<unknown> | void;

    if (!bypassSpinner) {
      const s = spinnerFn();
      s.start(`正在执行步骤 ${i + 1}/${total}: ${step.cliExample}...`);
      try {
        result = await entry.run(runOpts, ...positionalArgs);
        s.stop(`步骤 ${i + 1}/${total} (${step.cliExample}) 完成`);
      } catch (err) {
        s.stop(`步骤 ${i + 1}/${total} (${step.cliExample}) 失败`, 1);
        const msg = err instanceof Error ? err.message : String(err);
        clackLog.error(`执行 ${step.cliExample} 失败: ${msg}`);
        continue;
      }
    } else {
      try {
        result = await entry.run(runOpts, ...positionalArgs);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        clackLog.error(`执行 ${step.cliExample} 失败: ${msg}`);
        continue;
      }
    }

    if (result && typeof result === 'object') {
      writeOut('');
      writeOut(formatCommandOutput(entry, result, forwardGlobalOpts));
      writeOut('');
    }
  }

  outroFn(`「${selectedScenario.title}」排查步骤已全部完成。`);
}
