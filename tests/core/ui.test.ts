import { describe, it, expect, afterEach } from 'vitest';
import { displayWidth, renderTable, renderBar, renderModuleResult } from '../../src/core/ui.js';
import type { ModuleResult } from '../../src/core/types.js';

const origNoColor = process.env.NO_COLOR;
const origIsTTY = process.stdout.isTTY;

afterEach(() => {
  if (origNoColor === undefined) {
    delete process.env.NO_COLOR;
  } else {
    process.env.NO_COLOR = origNoColor;
  }
  Object.defineProperty(process.stdout, 'isTTY', {
    value: origIsTTY,
    configurable: true,
    writable: true,
  });
});

describe('displayWidth', () => {
  it('computes CJK double-width, fullwidth punctuation, ASCII, and emoji widths accurately', () => {
    expect(displayWidth('')).toBe(0);
    expect(displayWidth('abc123')).toBe(6);
    expect(displayWidth('中文ab')).toBe(6);
    expect(displayWidth('状态：正常')).toBe(10);
    expect(displayWidth('（警告）')).toBe(8);
    expect(displayWidth('🚀ok')).toBe(4);
  });

  it('strips ANSI escape sequences and treats combining marks as zero width', () => {
    expect(displayWidth('\x1b[31mCRIT\x1b[0m')).toBe(4);
    expect(displayWidth('\x1b[1;32m系统正常\x1b[0m (OK)')).toBe(13);
    expect(displayWidth('e\u0301')).toBe(1);
    expect(displayWidth('a\u200Bb')).toBe(2);
  });
});

describe('renderTable', () => {
  it('pads mixed CJK and ASCII columns so every line aligns identically', () => {
    const table = renderTable(
      ['名称', 'Status', '说明'],
      [
        ['nginx', 'OK', '运行中'],
        ['防火墙', 'WARN', 'open 22'],
      ],
      { noColor: true },
    );

    const lines = table.trimEnd().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(4);
    const widths = lines.map((line) => displayWidth(line));
    expect(new Set(widths).size).toBe(1);
    expect(table).toContain('防火墙');
    expect(table).toContain('运行中');
  });

  it('auto-collapses trailing/secondary columns when maxWidth is narrower than table or < 100', () => {
    const table = renderTable(
      ['PID', '进程名', 'CPU使用率', '内存占用', '完整命令行详情'],
      [
        ['1234', 'nginx-worker', '12.5%', '256MB', '/usr/sbin/nginx -g daemon off; --very-long-command-argument'],
      ],
      { maxWidth: 48, noColor: true },
    );

    const lines = table.trimEnd().split('\n');
    for (const line of lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(48);
    }
    expect(table).toContain('PID');
    expect(table).toContain('1234');
    expect(table).not.toContain('完整命令行详情');
  });

  it('preserves ANSI colors and column alignment when TTY is true and noColor is unset', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true });
    delete process.env.NO_COLOR;

    const colored = renderTable(
      ['状态', '名称'],
      [
        ['\x1b[32mOK\x1b[0m', 'nginx'],
        ['\x1b[31mCRIT\x1b[0m', 'redis'],
      ],
    );
    expect(colored).toContain('\x1b[32mOK\x1b[0m');
    const lines = colored.trimEnd().split('\n');
    const widths = lines.map((line) => displayWidth(line));
    expect(new Set(widths).size).toBe(1);
  });

  it('suppresses ANSI color codes when noColor, NO_COLOR, or non-TTY is active', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true });

    const withNoColorOpt = renderTable(
      ['Col'],
      [['\x1b[31mWARN\x1b[0m']],
      { noColor: true },
    );
    expect(withNoColorOpt).not.toContain('\x1b[');

    process.env.NO_COLOR = '1';
    const withEnv = renderTable(['Col'], [['\x1b[32mOK\x1b[0m']]);
    expect(withEnv).not.toContain('\x1b[');

    delete process.env.NO_COLOR;
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true, writable: true });
    const withNonTty = renderTable(['Col'], [['\x1b[32mOK\x1b[0m']]);
    expect(withNonTty).not.toContain('\x1b[');
  });
});

describe('renderBar', () => {
  it('clamps percentages to 0-100 and respects custom width', () => {
    const low = renderBar(-20, 10);
    const high = renderBar(150, 10);
    const mid = renderBar(50, 10);
    const nanBar = renderBar(Number.NaN, 10);

    expect(low).toContain('0%');
    expect(high).toContain('100%');
    expect(mid).toContain('50%');
    expect(nanBar).toContain('0%');
    expect(mid).not.toEqual(low);
    expect(mid).not.toEqual(high);
  });
});

describe('renderModuleResult', () => {
  const sampleResult: ModuleResult<{ a: number; items: string[] }> = {
    title: '系统状态检查',
    summary: '发现 1 个警告和 1 个严重项',
    data: { a: 1, items: ['sda'] },
    findings: [
      { severity: 'ok', title: 'CPU 正常', detail: '使用率 22%' },
      { severity: 'warn', title: '磁盘偏高', detail: '/ 使用率 84%', nextCommand: 'ant-eyes ops io' },
      { severity: 'crit', title: 'inode 告急', detail: '/var 使用率 95%' },
    ],
    nextSteps: [
      { label: '排查大文件占用', command: 'ant-eyes ops io' },
    ],
  };

  it('emits clean parseable JSON with zero ANSI codes when json option is true', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true });
    const out = renderModuleResult(sampleResult, { json: true });
    expect(out).not.toContain('\x1b[');
    const parsed = JSON.parse(out);
    expect(parsed.data.a).toBe(1);
    expect(parsed.findings).toHaveLength(3);
    expect(parsed.nextSteps[0].command).toBe('ant-eyes ops io');
  });

  it('renders title, summary, OK/WARN/CRIT badges, and nextSteps in human mode', () => {
    const out = renderModuleResult(sampleResult, { noColor: true });
    expect(out).toContain('系统状态检查');
    expect(out).toContain('发现 1 个警告和 1 个严重项');
    expect(out).toContain('OK');
    expect(out).toContain('WARN');
    expect(out).toContain('CRIT');
    expect(out).toContain('磁盘偏高');
    expect(out).toContain('ant-eyes ops io');
  });
});
