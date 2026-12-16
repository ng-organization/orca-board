import type { IBufferCell } from "@xterm/headless";

export interface ResolvedCellStyle {
  readonly className: string;
  readonly fgHex: string | null;
  readonly bgHex: string | null;
  readonly hasVisibleStyle: boolean;
  readonly key: string;
}

type CellColorSpec =
  | { readonly kind: "default" }
  | { readonly kind: "ansi16"; readonly index: number }
  | { readonly kind: "rgb"; readonly hex: string };

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;
const ANSI16_LIMIT = 16;
const CUBE_END = 232;
const GRAY_BASE = 8;
const GRAY_STEP = 10;
const DIM_HEX_ALPHA = "80";

function formatRgbHex(rgb: number): string {
  return `#${(rgb & 0xffffff).toString(16).padStart(6, "0")}`;
}

export function palette256ToHex(index: number): string {
  const clamped = Math.max(ANSI16_LIMIT, Math.min(255, Math.floor(index)));
  if (clamped < CUBE_END) {
    const offset = clamped - ANSI16_LIMIT;
    const r = CUBE_LEVELS[Math.floor(offset / 36)] ?? 0;
    const g = CUBE_LEVELS[Math.floor((offset % 36) / 6)] ?? 0;
    const b = CUBE_LEVELS[offset % 6] ?? 0;
    return formatRgbHex((r << 16) | (g << 8) | b);
  }
  const gray = GRAY_BASE + (clamped - CUBE_END) * GRAY_STEP;
  return formatRgbHex((gray << 16) | (gray << 8) | gray);
}

function readRawColor(
  isDefault: boolean,
  isPalette: boolean,
  isRgb: boolean,
  value: number,
): CellColorSpec {
  if (isDefault) return { kind: "default" };
  if (isPalette) {
    return value >= 0 && value < ANSI16_LIMIT
      ? { kind: "ansi16", index: value }
      : { kind: "rgb", hex: palette256ToHex(value) };
  }
  if (isRgb) return { kind: "rgb", hex: formatRgbHex(value) };
  return { kind: "default" };
}

function applyColorSpec(
  spec: CellColorSpec,
  invertedDefaultClass: string,
  ansiPrefix: string,
  isInverted: boolean,
  classes: string[],
): string | null {
  if (spec.kind === "default") {
    if (isInverted) classes.push(invertedDefaultClass);
    return null;
  }
  if (spec.kind === "ansi16") {
    classes.push(`${ansiPrefix}${String(spec.index)}`);
    return null;
  }
  return spec.hex;
}

function collectFlagClasses(cell: IBufferCell, classes: string[]): void {
  if (cell.isBold() !== 0) classes.push("terminal-bold");
  if (cell.isItalic() !== 0) classes.push("terminal-italic");
  if (cell.isDim() !== 0) classes.push("terminal-dim");
  if (cell.isUnderline() !== 0) classes.push("terminal-underline");
  if (cell.isStrikethrough() !== 0) classes.push("terminal-strikethrough");
  if (cell.isOverline() !== 0) classes.push("terminal-overline");
  if (cell.isInvisible() !== 0) classes.push("terminal-invisible");
}

const DEFAULT_CELL_STYLE: ResolvedCellStyle = {
  className: "",
  fgHex: null,
  bgHex: null,
  hasVisibleStyle: false,
  key: "",
};

export function resolveCellStyle(cell: IBufferCell): ResolvedCellStyle {
  if (cell.isAttributeDefault()) return DEFAULT_CELL_STYLE;
  const rawFg = readRawColor(
    cell.isFgDefault(),
    cell.isFgPalette(),
    cell.isFgRGB(),
    cell.getFgColor(),
  );
  const rawBg = readRawColor(
    cell.isBgDefault(),
    cell.isBgPalette(),
    cell.isBgRGB(),
    cell.getBgColor(),
  );
  const inverse = cell.isInverse() !== 0;
  const invisible = cell.isInvisible() !== 0;
  const dim = cell.isDim() !== 0;
  const effFg = inverse ? rawBg : rawFg;
  const effBg = inverse ? rawFg : rawBg;
  const classes: string[] = [];
  const rawFgHex = invisible
    ? null
    : applyColorSpec(effFg, "terminal-fg-inv-default", "terminal-fg-", inverse, classes);
  const fgHex = rawFgHex !== null && dim ? `${rawFgHex}${DIM_HEX_ALPHA}` : rawFgHex;
  const bgHex = applyColorSpec(effBg, "terminal-bg-inv-default", "terminal-bg-", inverse, classes);
  collectFlagClasses(cell, classes);
  const className = classes.join(" ");
  const hasVisibleStyle =
    effBg.kind !== "default" ||
    inverse ||
    cell.isUnderline() !== 0 ||
    cell.isStrikethrough() !== 0 ||
    cell.isOverline() !== 0;
  return {
    className,
    fgHex,
    bgHex,
    hasVisibleStyle,
    key: `${className}|${fgHex ?? ""}|${bgHex ?? ""}`,
  };
}
