import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const CANCEL_SYM = Symbol('clack:cancel');

const mockSelect = vi.fn();
const mockConfirm = vi.fn();
const mockText = vi.fn();
const mockIntro = vi.fn();
const mockOutro = vi.fn();
const mockNote = vi.fn();
const mockLogError = vi.fn();
const mockSpinnerStart = vi.fn();
const mockSpinnerStop = vi.fn();

vi.mock('@clack/prompts', () => ({
  select: mockSelect,
  confirm: mockConfirm,
  text: mockText,
  intro: mockIntro,
  outro: mockOutro,
  note: mockNote,
  log: { error: mockLogError },
  spinner: () => ({ start: mockSpinnerStart, stop: mockSpinnerStop }),
  isCancel: (val: unknown) => val === CANCEL_SYM,
}));

const mockRunSysTime = vi.fn();
vi.mock('../../src/modules/sys/time.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/sys/time.js')>();
  return {
    ...actual,
    runSysTime: mockRunSysTime,
  };
});

const mockRunOpsTraffic = vi.fn();
vi.mock('../../src/modules/ops/traffic.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/ops/traffic.js')>();
  return {
    ...actual,
    runOpsTraffic: mockRunOpsTraffic,
  };
});

const mockDiscoverNginxLogPaths = vi.fn();
const mockRunOpsNginxLog = vi.fn();
vi.mock('../../src/modules/ops/nginx-log.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/ops/nginx-log.js')>();
  return {
    ...actual,
    discoverNginxLogPaths: mockDiscoverNginxLogPaths,
    runOpsNginxLog: mockRunOpsNginxLog,
  };
});

const origStdinTTY = process.stdin.isTTY;
const origStdoutTTY = process.stdout.isTTY;
const origNoColor = process.env.NO_COLOR;

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(process.stdin, 'isTTY', {
    value: true,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(process.stdout, 'isTTY', {
    value: true,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  Object.defineProperty(process.stdin, 'isTTY', {
    value: origStdinTTY,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(process.stdout, 'isTTY', {
    value: origStdoutTTY,
    configurable: true,
    writable: true,
  });
  if (origNoColor === undefined) {
    delete process.env.NO_COLOR;
  } else {
    process.env.NO_COLOR = origNoColor;
  }
});

describe('interactive home and group menus', () => {
  it('renders 5 top groups with numbers and handles Esc/cancel cleanly', async () => {
    const { startInteractiveHome } = await import('../../src/interactive.js');

    mockSelect.mockResolvedValueOnce(CANCEL_SYM);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await startInteractiveHome({ noColor: true });
    logSpy.mockRestore();

    expect(mockIntro).toHaveBeenCalledTimes(1);
    expect(mockSelect).toHaveBeenCalledTimes(1);
    const selectArg = mockSelect.mock.calls[0][0] as {
      options: { value: string; label: string; hint?: string }[];
    };
    expect(selectArg.options.slice(0, 5).map((o) => o.value)).toEqual([
      'sys',
      'net',
      'sec',
      'install',
      'ops',
    ]);
    expect(selectArg.options[0].label).toMatch(/^1\./);
    expect(selectArg.options[4].label).toMatch(/^5\./);
    expect(selectArg.options[5].value).toBe('__guide__');
    expect(selectArg.options[5].label).toContain('故障场景速查向导 (guide)');
    expect(mockOutro).toHaveBeenCalledTimes(1);
  });

  it('renders [只读]/[修改] badges in sys submenu and handles Esc back to main menu without crashing', async () => {
    const { startInteractiveHome } = await import('../../src/interactive.js');

    // Home -> pick 'sys' -> submenu Esc -> Home exit
    mockSelect
      .mockResolvedValueOnce('sys')
      .mockResolvedValueOnce(CANCEL_SYM)
      .mockResolvedValueOnce('__exit__');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await startInteractiveHome({ noColor: true });
    logSpy.mockRestore();

    expect(mockSelect).toHaveBeenCalledTimes(3);
    const sysMenuArg = mockSelect.mock.calls[1][0] as {
      options: { value: string; label: string; hint?: string }[];
    };
    const labels = sysMenuArg.options.map((o) => o.label);
    expect(labels.some((l) => l.includes('status') && l.includes('[只读]'))).toBe(true);
    expect(labels.some((l) => l.includes('repo') && l.includes('[修改]'))).toBe(true);
    expect(mockOutro).toHaveBeenCalledTimes(1);
  });

  it('handles unpopulated group menu gracefully without crashing', async () => {
    const { startInteractiveGroup } = await import('../../src/interactive.js');

    await startInteractiveGroup('unpopulated' as never, { noColor: true });
    expect(mockNote).toHaveBeenCalledTimes(1);
  });

  it('renders [只读]/[修改] badges for install submenu commands (ls, manage, 8 middlewares) and exits cleanly on cancel', async () => {
    const { startInteractiveGroup } = await import('../../src/interactive.js');
    mockSelect.mockResolvedValueOnce(CANCEL_SYM);

    await startInteractiveGroup('install', { noColor: true });
    expect(mockSelect).toHaveBeenCalledTimes(1);
    const installMenuArg = mockSelect.mock.calls[0][0] as {
      options: { value: string; label: string }[];
    };
    const labels = installMenuArg.options.map((o) => o.label);
    expect(labels.some((l) => l.includes('ls') && l.includes('[只读]'))).toBe(true);
    expect(labels.some((l) => l.includes('manage') && l.includes('[修改]'))).toBe(true);
    for (const svc of ['redis', 'postgresql', 'mysql', 'mongodb', 'minio', 'rustfs', 'kafka', 'rabbitmq', 'docker', 'nginx', 'nvm', 'python']) {
      expect(labels.some((l) => l.includes(svc) && l.includes('[修改]'))).toBe(true);
    }
  });

  it('renders [修改] badges for sec submenu commands (fw, rich, whitelist, acl, cert) and exits cleanly on cancel', async () => {
    const { startInteractiveGroup } = await import('../../src/interactive.js');
    mockSelect.mockResolvedValueOnce(CANCEL_SYM);

    await startInteractiveGroup('sec', { noColor: true });
    expect(mockSelect).toHaveBeenCalledTimes(1);
    const secMenuArg = mockSelect.mock.calls[0][0] as {
      options: { value: string; label: string }[];
    };
    const labels = secMenuArg.options.map((o) => o.label);
    expect(labels.some((l) => l.includes('fw') && l.includes('[修改]'))).toBe(true);
    expect(labels.some((l) => l.includes('rich') && l.includes('[修改]'))).toBe(true);
    expect(labels.some((l) => l.includes('whitelist') && l.includes('[修改]'))).toBe(true);
    expect(labels.some((l) => l.includes('acl') && l.includes('[修改]'))).toBe(true);
    expect(labels.some((l) => l.includes('cert') && l.includes('[修改]'))).toBe(true);
  });

  it('renders [只读] badges for net submenu commands (info, arp, ports, probe) and exits cleanly on cancel', async () => {
    const { startInteractiveGroup } = await import('../../src/interactive.js');
    mockSelect.mockResolvedValueOnce(CANCEL_SYM);

    await startInteractiveGroup('net', { noColor: true });
    expect(mockSelect).toHaveBeenCalledTimes(1);
    const netMenuArg = mockSelect.mock.calls[0][0] as {
      options: { value: string; label: string }[];
    };
    const labels = netMenuArg.options.map((o) => o.label);
    expect(labels.some((l) => l.includes('info') && l.includes('[只读]'))).toBe(true);
    expect(labels.some((l) => l.includes('arp') && l.includes('[只读]'))).toBe(true);
    expect(labels.some((l) => l.includes('ports') && l.includes('[只读]'))).toBe(true);
    expect(labels.some((l) => l.includes('probe') && l.includes('[只读]'))).toBe(true);
  });

  it('renders [只读] badges for ops submenu commands (traffic, nginx-log) and exits cleanly on cancel', async () => {
    const { startInteractiveGroup } = await import('../../src/interactive.js');
    mockSelect.mockResolvedValueOnce(CANCEL_SYM);

    await startInteractiveGroup('ops', { noColor: true });
    expect(mockSelect).toHaveBeenCalledTimes(1);
    const opsMenuArg = mockSelect.mock.calls[0][0] as {
      options: { value: string; label: string }[];
    };
    const labels = opsMenuArg.options.map((o) => o.label);
    expect(labels.some((l) => l.includes('traffic') && l.includes('[只读]'))).toBe(true);
    expect(labels.some((l) => l.includes('nginx-log') && l.includes('[只读]'))).toBe(true);
  });

  it('wires confirm callback for interactive write commands and executes registered next-step jumps', async () => {
    const { startInteractiveGroup } = await import('../../src/interactive.js');

    mockRunSysTime
      .mockResolvedValueOnce({
        title: '系统时间与同步状态 (sys time)',
        summary: 'NTP 未同步',
        data: {
          timezone: 'Asia/Shanghai',
          localTime: 'Sun',
          utcTime: 'Sun',
          ntpActive: false,
          ntpSynced: false,
          offset: null,
          offsetSeconds: null,
          stratum: null,
          source: null,
          syncTool: 'unknown',
        },
        findings: [
          {
            severity: 'warn',
            title: 'NTP 未同步',
            detail: '未同步',
            nextCommand: 'ant-eyes sys time --sync-now',
          },
        ],
        nextSteps: [{ label: '立即执行 NTP 校时', command: 'ant-eyes sys time --sync-now' }],
      })
      .mockResolvedValueOnce({
        title: '立即同步系统时间 (sys time)',
        summary: '已完成时间同步',
        data: { executedCommand: 'chronyc makestep' },
        findings: [{ severity: 'ok', title: '系统时间同步成功', detail: 'chronyc makestep' }],
        nextSteps: [],
      });

    // Submenu -> pick sys.time -> pick status -> jump to 'ant-eyes sys time --sync-now' -> submenu back
    mockSelect
      .mockResolvedValueOnce('sys.time')
      .mockResolvedValueOnce('status')
      .mockResolvedValueOnce('ant-eyes sys time --sync-now')
      .mockResolvedValueOnce('__back__');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await startInteractiveGroup('sys', { noColor: true });
    logSpy.mockRestore();

    expect(mockRunSysTime).toHaveBeenCalledTimes(2);
    const secondCallOpts = mockRunSysTime.mock.calls[1][0] as {
      syncNow?: boolean;
      confirm?: (msg: string) => Promise<boolean>;
    };
    expect(secondCallOpts.syncNow).toBe(true);
    expect(typeof secondCallOpts.confirm).toBe('function');
  });

  it('exits immediately on non-TTY stdin without hanging', async () => {
    const { startInteractiveHome } = await import('../../src/interactive.js');
    Object.defineProperty(process.stdin, 'isTTY', {
      value: false,
      configurable: true,
      writable: true,
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await startInteractiveHome({ noColor: true });
    expect(logSpy).toHaveBeenCalled();
    logSpy.mockRestore();
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it('handles undefined text prompt values on immediate Enter without crashing and uses initialValue 22 for rich forward-port', async () => {
    const { startInteractiveGroup } = await import('../../src/interactive.js');

    // Navigate sec -> sec.rich -> add -> forward-port -> stay (jump prompt) -> submenu back
    mockSelect
      .mockResolvedValueOnce('sec.rich')
      .mockResolvedValueOnce('add')
      .mockResolvedValueOnce('forward-port')
      .mockResolvedValueOnce('__stay__')
      .mockResolvedValueOnce('__back__');

    // Simulate @clack/core calling validate(undefined) on immediate Enter, and returning undefined for optional taIn
    const capturedPortOpts: { initialValue?: string; defaultValue?: string }[] = [];
    mockText
      .mockImplementationOnce(async (opts: { validate?: (v: string | undefined) => unknown; initialValue?: string; defaultValue?: string }) => {
        capturedPortOpts.push({ initialValue: opts.initialValue, defaultValue: opts.defaultValue });
        // Immediate Enter with initialValue='22'
        expect(opts.validate?.(opts.initialValue)).toBeUndefined();
        // Verify validator also handles undefined gracefully without TypeError
        expect(() => opts.validate?.(undefined)).not.toThrow();
        return opts.initialValue ?? '22';
      })
      .mockImplementationOnce(async (opts: { validate?: (v: string | undefined) => unknown }) => {
        expect(() => opts.validate?.(undefined)).not.toThrow();
        return '80';
      })
      .mockImplementationOnce(async (opts: { validate?: (v: string | undefined) => unknown }) => {
        // Optional target IP: immediate Enter passes undefined to validate and returns undefined
        expect(opts.validate?.(undefined)).toBeUndefined();
        return undefined;
      });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await startInteractiveGroup('sec', { noColor: true, dryRun: true });
    logSpy.mockRestore();

    expect(capturedPortOpts[0]?.initialValue).toBe('22');
    expect(capturedPortOpts[0]?.defaultValue).toBeUndefined();

    // Also verify sec.cert -> issue handles immediate Enter (undefined domain/email) without TypeError
    vi.clearAllMocks();
    mockSelect
      .mockResolvedValueOnce('sec.cert')
      .mockResolvedValueOnce('issue')
      .mockResolvedValueOnce('nginx')
      .mockResolvedValueOnce('__back__');
    mockText
      .mockImplementationOnce(async (opts: { validate?: (v: string | undefined) => unknown }) => {
        expect(() => opts.validate?.(undefined)).not.toThrow();
        return undefined;
      })
      .mockImplementationOnce(async (opts: { validate?: (v: string | undefined) => unknown }) => {
        expect(() => opts.validate?.(undefined)).not.toThrow();
        return undefined;
      });

    const logSpy2 = vi.spyOn(console, 'log').mockImplementation(() => {});
    await startInteractiveGroup('sec', { noColor: true, dryRun: true });
    logSpy2.mockRestore();
    expect(mockLogError).toHaveBeenCalled();
  });

  it('bypasses clack spinner when jumping to live ant-eyes ops traffic from nextSteps (and keeps spinner for --once)', async () => {
    const { startInteractiveGroup } = await import('../../src/interactive.js');

    mockDiscoverNginxLogPaths.mockResolvedValueOnce(['/var/log/nginx/access.log']);
    mockRunOpsNginxLog.mockResolvedValueOnce({
      title: 'Nginx 访问日志风控分析 (ops nginx-log)',
      summary: '分析完成',
      data: {
        logPath: '/var/log/nginx/access.log',
        totalLines: 1,
        validLines: 1,
        malformedLines: 0,
        statusDistribution: { '2xx': 1, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 },
        topIps: [{ key: '1.2.3.4', count: 1 }],
        topUris: [{ key: '/', count: 1 }],
        slowRequests: [],
        riskHits: [],
        offendingIps: [],
      },
      findings: [{ severity: 'ok', title: 'ok', detail: 'ok' }],
      nextSteps: [
        { label: '查看实时网络流量与活跃外连', command: 'ant-eyes ops traffic' },
        { label: '单次采样实时流量', command: 'ant-eyes ops traffic --once' },
      ],
    });

    let spinnerActiveDuringLiveTraffic = false;
    mockRunOpsTraffic
      .mockImplementationOnce(async () => {
        spinnerActiveDuringLiveTraffic = mockSpinnerStart.mock.calls.length !== mockSpinnerStop.mock.calls.length;
        return {
          title: '实时网络流量与活跃连接监控 (ops traffic)',
          summary: 'ok',
          data: {
            source: 'proc-net-dev',
            peerSource: 'unavailable',
            intervalSec: 1,
            interfaces: [],
            establishedPeers: [],
          },
          findings: [],
          nextSteps: [{ label: '单次采样', command: 'ant-eyes ops traffic --once' }],
        };
      })
      .mockImplementationOnce(async () => ({
        title: '实时网络流量与活跃连接监控 (ops traffic)',
        summary: 'once ok',
        data: {
          source: 'proc-net-dev',
          peerSource: 'unavailable',
          intervalSec: 1,
          interfaces: [],
          establishedPeers: [],
        },
        findings: [],
        nextSteps: [],
      }));

    // ops -> ops.nginx-log -> pick discovered file -> jump 'ant-eyes ops traffic' -> jump 'ant-eyes ops traffic --once' -> submenu back
    mockSelect
      .mockResolvedValueOnce('ops.nginx-log')
      .mockResolvedValueOnce('/var/log/nginx/access.log')
      .mockResolvedValueOnce('ant-eyes ops traffic')
      .mockResolvedValueOnce('ant-eyes ops traffic --once')
      .mockResolvedValueOnce('__back__');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await startInteractiveGroup('ops', { noColor: true });
    logSpy.mockRestore();

    expect(mockRunOpsTraffic).toHaveBeenCalledTimes(2);
    expect(spinnerActiveDuringLiveTraffic).toBe(false);
    expect(mockSpinnerStart.mock.calls.some(([msg]) => String(msg) === '正在执行 ant-eyes ops traffic...')).toBe(false);
    expect(mockSpinnerStart.mock.calls.some(([msg]) => String(msg) === '正在执行 ant-eyes ops traffic --once...')).toBe(true);
    expect((mockRunOpsTraffic.mock.calls[0][0] as { once?: boolean }).once).toBeUndefined();
    expect((mockRunOpsTraffic.mock.calls[1][0] as { once?: boolean }).once).toBe(true);
  });
});
