import type { GlobalOptions, ModuleResult, Severity } from './types.js';

// Matches OSC sequences, CSI sequences, and single-char ESC controls.
const ANSI_ESCAPE_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g;

const ANSI_COLORS = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
} as const;

const COL_GAP = '  ';
const COL_GAP_WIDTH = 2;

/** Remove ANSI terminal escape sequences from a string. */
export function stripAnsi(str: string): string {
  return str.replace(ANSI_ESCAPE_RE, '');
}

function isZeroWidthCodePoint(cp: number): boolean {
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
    return true;
  }
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  ) {
    return true;
  }
  if (
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return true;
  }
  return false;
}

function isDoubleWidthCodePoint(cp: number): boolean {
  if (cp >= 0x1100 && cp <= 0x115f) {
    return true;
  }
  if (
    cp === 0x231a ||
    cp === 0x231b ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x23e9 && cp <= 0x23ec) ||
    cp === 0x23f0 ||
    cp === 0x23f3 ||
    cp === 0x25fd ||
    cp === 0x25fe ||
    cp === 0x2614 ||
    cp === 0x2615 ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f ||
    cp === 0x2693 ||
    cp === 0x26a0 ||
    cp === 0x26a1 ||
    cp === 0x26aa ||
    cp === 0x26ab ||
    cp === 0x26bd ||
    cp === 0x26be ||
    cp === 0x26c4 ||
    cp === 0x26c5 ||
    cp === 0x26ce ||
    cp === 0x26d4 ||
    cp === 0x26ea ||
    cp === 0x26f2 ||
    cp === 0x26f3 ||
    cp === 0x26f5 ||
    cp === 0x26fa ||
    cp === 0x26fd ||
    cp === 0x2705 ||
    cp === 0x270a ||
    cp === 0x270b ||
    cp === 0x2728 ||
    cp === 0x274c ||
    cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) ||
    cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) ||
    cp === 0x27b0 ||
    cp === 0x27bf ||
    cp === 0x2b1b ||
    cp === 0x2b1c ||
    cp === 0x2b50 ||
    cp === 0x2b55
  ) {
    return true;
  }
  // CJK Radicals, Ideographs, Punctuation, Hiragana/Katakana, Hangul, Fullwidth Forms, Emoji, CJK Ext B+
  if (
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe1f) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return true;
  }
  return false;
}

/**
 * Compute terminal column width after stripping ANSI codes.
 * CJK, fullwidth forms, and emoji count as 2; combining marks and zero-width chars count as 0.
 */
export function displayWidth(str: string): number {
  const clean = stripAnsi(str);
  let width = 0;
  let afterZwj = false;

  for (const ch of clean) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) {
      continue;
    }
    if (cp === 0x200d) {
      afterZwj = true;
      continue;
    }
    if (isZeroWidthCodePoint(cp)) {
      continue;
    }
    if (afterZwj) {
      afterZwj = false;
      continue;
    }
    width += isDoubleWidthCodePoint(cp) ? 2 : 1;
  }

  return width;
}

function truncateToWidth(str: string, maxWidth: number): string {
  if (maxWidth <= 0) {
    return '';
  }
  const clean = stripAnsi(str);
  if (displayWidth(clean) <= maxWidth) {
    return str;
  }
  if (maxWidth <= 3) {
    let out = '';
    let w = 0;
    for (const ch of clean) {
      const cw = displayWidth(ch);
      if (w + cw > maxWidth) {
        break;
      }
      out += ch;
      w += cw;
    }
    return out;
  }

  const limit = maxWidth - 3;
  let out = '';
  let w = 0;
  for (const ch of clean) {
    const cw = displayWidth(ch);
    if (w + cw > limit) {
      break;
    }
    out += ch;
    w += cw;
  }
  return `${out}...`;
}

function padDisplayEnd(str: string, targetWidth: number): string {
  const w = displayWidth(str);
  if (w >= targetWidth) {
    return str;
  }
  return `${str}${' '.repeat(targetWidth - w)}`;
}

function shouldUseColor(noColor?: boolean): boolean {
  if (noColor) {
    return false;
  }
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') {
    return false;
  }
  return Boolean(process.stdout.isTTY);
}

function colorize(text: string, color: keyof typeof ANSI_COLORS, useColor: boolean): string {
  if (!useColor) {
    return text;
  }
  return `${ANSI_COLORS[color]}${text}${ANSI_COLORS.reset}`;
}

function normalizeCell(value: string | undefined, useColor: boolean): string {
  const singleLine = (value ?? '').replace(/[\r\n\t]+/g, ' ');
  return useColor ? singleLine : stripAnsi(singleLine);
}

function totalTableWidth(widths: number[]): number {
  if (widths.length === 0) {
    return 0;
  }
  return widths.reduce((sum, w) => sum + w, 0) + (widths.length - 1) * COL_GAP_WIDTH;
}

/**
 * Render a CJK-aware terminal table. Automatically collapses trailing columns when `maxWidth`
 * (or terminal columns) is narrower than the table or `< 100` columns and overflowing.
 */
export function renderTable(
  headers: string[],
  rows: string[][],
  opts: { maxWidth?: number; noColor?: boolean } = {},
): string {
  if (headers.length === 0) {
    return '';
  }

  const useColor = shouldUseColor(opts.noColor);
  const normHeaders = headers.map((h) => normalizeCell(h, useColor));
  const normRows = rows.map((row) => normHeaders.map((_, idx) => normalizeCell(row[idx], useColor)));

  const termWidth =
    opts.maxWidth ??
    (process.stdout.columns && process.stdout.columns > 0 ? process.stdout.columns : undefined);

  const computeWidths = (colCount: number): number[] => {
    const widths: number[] = [];
    for (let c = 0; c < colCount; c++) {
      let maxW = displayWidth(normHeaders[c]);
      for (const row of normRows) {
        const cw = displayWidth(row[c]);
        if (cw > maxW) {
          maxW = cw;
        }
      }
      widths.push(maxW);
    }
    return widths;
  };

  let keptCols = normHeaders.length;
  let colWidths = computeWidths(keptCols);

  if (termWidth !== undefined && termWidth > 0) {
    while (keptCols > 1 && totalTableWidth(colWidths) > termWidth) {
      keptCols--;
      colWidths = computeWidths(keptCols);
    }

    // Also clamp remaining columns if even kept columns exceed terminal width.
    if (totalTableWidth(colWidths) > termWidth) {
      const gapSpace = (keptCols - 1) * COL_GAP_WIDTH;
      const available = Math.max(1, termWidth - gapSpace);
      if (keptCols === 1) {
        colWidths[0] = Math.min(colWidths[0], available);
      } else {
        const leadingWidth = colWidths.slice(0, -1).reduce((s, w) => s + w, 0);
        const lastBudget = Math.max(4, available - leadingWidth);
        colWidths[keptCols - 1] = Math.min(colWidths[keptCols - 1], lastBudget);
      }
    }
  }

  const formatCell = (cell: string, colIdx: number): string => {
    const targetW = colWidths[colIdx];
    const fitted = displayWidth(cell) > targetW ? truncateToWidth(cell, targetW) : cell;
    return padDisplayEnd(fitted, targetW);
  };

  const headerLine = normHeaders
    .slice(0, keptCols)
    .map((h, i) => {
      const padded = formatCell(h, i);
      return useColor ? `${ANSI_COLORS.bold}${ANSI_COLORS.cyan}${padded}${ANSI_COLORS.reset}` : padded;
    })
    .join(COL_GAP);

  const sepLine = colWidths.map((w) => '-'.repeat(w)).join(COL_GAP);
  const bodyLines = normRows.map((row) =>
    row
      .slice(0, keptCols)
      .map((cell, i) => formatCell(cell, i))
      .join(COL_GAP),
  );

  return [headerLine, sepLine, ...bodyLines].join('\n');
}

/**
 * Render a clamped 0-100 progress bar with percentage label.
 */
export function renderBar(percent: number, width = 20): string {
  const clamped = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
  const barWidth = Number.isFinite(width) && width > 0 ? Math.floor(width) : 20;
  const filled = Math.round((clamped / 100) * barWidth);
  const empty = Math.max(0, barWidth - filled);
  return `[${'█'.repeat(filled)}${'░'.repeat(empty)}] ${Math.round(clamped)}%`;
}

function formatSeverityBadge(severity: Severity, useColor: boolean): string {
  const label = severity.toUpperCase();
  if (!useColor) {
    return `[${label}]`;
  }
  switch (severity) {
    case 'ok':
      return colorize(`[${label}]`, 'green', true);
    case 'warn':
      return colorize(`[${label}]`, 'yellow', true);
    case 'crit':
      return colorize(`[${label}]`, 'red', true);
  }
}

/**
 * Render a standardized `ModuleResult<T>` as clean JSON (`--json`) or human-readable terminal report.
 */
export function renderModuleResult<T>(result: ModuleResult<T>, opts: GlobalOptions = {}): string {
  if (opts.json) {
    return JSON.stringify(result, null, 2);
  }

  const useColor = shouldUseColor(opts.noColor);
  const lines: string[] = [];

  lines.push(useColor ? `${ANSI_COLORS.bold}${result.title}${ANSI_COLORS.reset}` : result.title);
  lines.push(result.summary);

  if (result.findings.length > 0) {
    lines.push('');
    for (const finding of result.findings) {
      const badge = formatSeverityBadge(finding.severity, useColor);
      lines.push(`${badge} ${finding.title}: ${finding.detail}`);
      if (finding.nextCommand) {
        lines.push(`  -> ${colorize(finding.nextCommand, 'cyan', useColor)}`);
      }
    }
  }

  if (result.nextSteps.length > 0) {
    lines.push('');
    lines.push(useColor ? `${ANSI_COLORS.bold}下一步建议:${ANSI_COLORS.reset}` : '下一步建议:');
    for (const step of result.nextSteps) {
      lines.push(`  - ${step.label}: ${colorize(step.command, 'cyan', useColor)}`);
    }
  }

  return lines.join('\n');
}
