export interface TerminalGridDimensions {
  readonly cols: number;
  readonly rows: number;
}

export interface ComputeTerminalGridSizeParams {
  readonly availableWidthPx: number;
  readonly availableHeightPx: number;
  readonly cellWidthPx: number;
  readonly cellHeightPx: number;
  readonly minCols?: number;
  readonly maxCols?: number;
  readonly minRows?: number;
  readonly maxRows?: number;
}

const DEFAULT_MIN_COLS = 20;
const DEFAULT_MAX_COLS = 500;
const DEFAULT_MIN_ROWS = 5;
const DEFAULT_MAX_ROWS = 200;
const SUBPIXEL_SAFETY_MARGIN_PX = 1;
const PROBE_SAMPLE_CHARS = 100;
const PROBE_TEXT = "0".repeat(PROBE_SAMPLE_CHARS);
const DEFAULT_LINE_HEIGHT_MULTIPLIER = 1.4;

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function clampBound(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function clampInt(value: number, min: number, max: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.max(lo, Math.min(hi, value));
}

export function computeTerminalGridSize(
  params: ComputeTerminalGridSizeParams,
): TerminalGridDimensions | null {
  const { availableWidthPx, availableHeightPx, cellWidthPx, cellHeightPx } = params;
  if (
    !isPositiveFinite(availableWidthPx) ||
    !isPositiveFinite(availableHeightPx) ||
    !isPositiveFinite(cellWidthPx) ||
    !isPositiveFinite(cellHeightPx)
  ) {
    return null;
  }
  const minCols = clampBound(params.minCols, DEFAULT_MIN_COLS);
  const maxCols = clampBound(params.maxCols, DEFAULT_MAX_COLS);
  const minRows = clampBound(params.minRows, DEFAULT_MIN_ROWS);
  const maxRows = clampBound(params.maxRows, DEFAULT_MAX_ROWS);

  const usableWidth = Math.max(0, availableWidthPx - SUBPIXEL_SAFETY_MARGIN_PX);
  const usableHeight = Math.max(0, availableHeightPx - SUBPIXEL_SAFETY_MARGIN_PX);
  const rawCols = Math.floor(usableWidth / cellWidthPx);
  const rawRows = Math.floor(usableHeight / cellHeightPx);

  return {
    cols: clampInt(rawCols, minCols, maxCols),
    rows: clampInt(rawRows, minRows, maxRows),
  };
}

function parseCssPixels(raw: string | undefined): number {
  if (raw === undefined || raw.length === 0) return 0;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function resolveFallbackLineHeightPx(screenEl: HTMLElement): number {
  const view = screenEl.ownerDocument.defaultView;
  if (view === null) return 0;
  const style = view.getComputedStyle(screenEl);
  const directLineHeight = parseCssPixels(style.lineHeight);
  if (directLineHeight > 0) return directLineHeight;
  const fontSize = parseCssPixels(style.fontSize);
  return fontSize > 0 ? fontSize * DEFAULT_LINE_HEIGHT_MULTIPLIER : 0;
}

function createMeasurementProbe(doc: Document): HTMLSpanElement {
  const probe = doc.createElement("span");
  probe.setAttribute("data-terminal-measure-probe", "true");
  probe.setAttribute("aria-hidden", "true");
  probe.style.position = "absolute";
  probe.style.top = "0";
  probe.style.left = "0";
  probe.style.display = "inline-block";
  probe.style.visibility = "hidden";
  probe.style.whiteSpace = "pre";
  probe.style.pointerEvents = "none";
  probe.style.font = "inherit";
  probe.style.lineHeight = "inherit";
  probe.style.padding = "0";
  probe.style.margin = "0";
  probe.style.border = "0";
  probe.textContent = PROBE_TEXT;
  return probe;
}

function measureFontCellSize(
  screenEl: HTMLElement,
): { readonly cellWidthPx: number; readonly cellHeightPx: number } | null {
  const probe = createMeasurementProbe(screenEl.ownerDocument);
  screenEl.appendChild(probe);
  let rect: DOMRect;
  try {
    rect = probe.getBoundingClientRect();
  } finally {
    probe.remove();
  }
  const cellWidthPx = rect.width / PROBE_SAMPLE_CHARS;
  const cellHeightPx =
    isPositiveFinite(rect.height) ? rect.height : resolveFallbackLineHeightPx(screenEl);
  if (!isPositiveFinite(cellWidthPx) || !isPositiveFinite(cellHeightPx)) {
    return null;
  }
  return { cellWidthPx, cellHeightPx };
}

export function measureTerminalContainerGrid(
  bodyEl: HTMLElement,
  screenEl: HTMLElement,
): TerminalGridDimensions | null {
  const clientWidth = bodyEl.clientWidth;
  const clientHeight = bodyEl.clientHeight;
  if (!isPositiveFinite(clientWidth) || !isPositiveFinite(clientHeight)) {
    return null;
  }
  const view = bodyEl.ownerDocument.defaultView;
  const bodyStyle = view !== null ? view.getComputedStyle(bodyEl) : null;
  const padX =
    parseCssPixels(bodyStyle?.paddingLeft) + parseCssPixels(bodyStyle?.paddingRight);
  const padY =
    parseCssPixels(bodyStyle?.paddingTop) + parseCssPixels(bodyStyle?.paddingBottom);
  const availableWidthPx = clientWidth - padX;
  const availableHeightPx = clientHeight - padY;
  if (!isPositiveFinite(availableWidthPx) || !isPositiveFinite(availableHeightPx)) {
    return null;
  }
  const cell = measureFontCellSize(screenEl);
  if (cell === null) return null;
  return computeTerminalGridSize({
    availableWidthPx,
    availableHeightPx,
    cellWidthPx: cell.cellWidthPx,
    cellHeightPx: cell.cellHeightPx,
  });
}
