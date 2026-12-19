import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal, type IBufferCell, type IBufferLine } from "@xterm/headless";
import {
  DEFAULT_TERMINAL_INPUT_MODES,
  type TerminalInputModes,
} from "../input/terminal-key-encoding.ts";
import { resolveCellStyle, type ResolvedCellStyle } from "./terminal-colors.ts";

export interface XtermDomRenderer {
  resetAndResize(cols: number, rows: number): void;
  resize(cols: number, rows: number): void;
  writeBase64(base64Data: string): void;
  getModes(): TerminalInputModes;
  dispose(): void;
}

type RunCellMode = "ascii" | "single" | "wide";

interface StyledRun {
  text: string;
  readonly style: ResolvedCellStyle;
  readonly cellMode: RunCellMode;
}

type RendererOp =
  | { readonly kind: "write"; readonly bytes: Uint8Array }
  | { readonly kind: "resize"; readonly cols: number; readonly rows: number }
  | { readonly kind: "resetAndResize"; readonly cols: number; readonly rows: number };

interface RendererState {
  readonly container: HTMLElement;
  readonly term: Terminal;
  readonly nullCell: IBufferCell;
  readonly rowEls: HTMLDivElement[];
  readonly signatures: string[];
  readonly pendingOps: RendererOp[];
  inFlightWrite: boolean;
  scrollOffset: number;
  disposed: boolean;
  rafHandle: number | null;
}

const DEFAULT_SCROLLBACK = 2000;
const WHEEL_LINES_PER_STEP = 3;
const EMPTY_ROW_MARKER = "\u00a0";

export function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function findLastSignificantCol(line: IBufferLine, cols: number, cell: IBufferCell): number {
  const limit = Math.min(cols, line.length);
  for (let x = limit - 1; x >= 0; x -= 1) {
    const loaded = line.getCell(x, cell);
    if (loaded === undefined || loaded.getWidth() === 0) continue;
    const ch = loaded.getChars();
    if (ch !== "" && ch !== " ") return x;
    if (resolveCellStyle(loaded).hasVisibleStyle) return x;
  }
  return -1;
}

function classifyCellMode(ch: string, width: number): RunCellMode {
  if (width === 2) return "wide";
  if (ch.length !== 1 || ch.charCodeAt(0) > 0x7f) return "single";
  return "ascii";
}

function buildRowRuns(line: IBufferLine | undefined, cols: number, cell: IBufferCell): StyledRun[] {
  if (line === undefined) return [];
  const lastCol = findLastSignificantCol(line, cols, cell);
  if (lastCol < 0) return [];
  const runs: StyledRun[] = [];
  for (let x = 0; x <= lastCol; x += 1) {
    const loaded = line.getCell(x, cell);
    if (loaded === undefined) continue;
    const width = loaded.getWidth();
    if (width === 0) continue;
    const raw = loaded.getChars();
    const ch = raw.length > 0 ? raw : " ";
    const style = resolveCellStyle(loaded);
    const cellMode = classifyCellMode(ch, width);
    const prev = runs.at(-1);
    if (cellMode === "ascii" && prev !== undefined && prev.cellMode === "ascii" && prev.style.key === style.key) {
      prev.text += ch;
    } else {
      runs.push({ text: ch, style, cellMode });
    }
  }
  return runs;
}

function computeRowSignature(runs: readonly StyledRun[]): string {
  if (runs.length === 0) return "";
  return runs.map((run) => `${run.style.key}\u0002${run.cellMode}\u0000${run.text}`).join("\u0001");
}

function createStyledSpan(doc: Document, run: StyledRun): HTMLSpanElement {
  const span = doc.createElement("span");
  const baseClass = run.style.className;
  const widthClass =
    run.cellMode === "wide" ? "terminal-wide-cell"
      : run.cellMode === "single" ? "terminal-single-cell"
        : "";
  const fullClass = widthClass.length > 0
    ? (baseClass.length > 0 ? `${baseClass} ${widthClass}` : widthClass)
    : baseClass;
  if (fullClass.length > 0) span.className = fullClass;
  if (run.style.fgHex !== null) span.style.color = run.style.fgHex;
  if (run.style.bgHex !== null) span.style.backgroundColor = run.style.bgHex;
  span.textContent = run.text;
  return span;
}

function renderRowElement(rowEl: HTMLDivElement, runs: readonly StyledRun[]): void {
  const doc = rowEl.ownerDocument;
  if (runs.length === 0) {
    rowEl.textContent = EMPTY_ROW_MARKER;
    return;
  }
  const frag = doc.createDocumentFragment();
  for (const run of runs) {
    frag.appendChild(createStyledSpan(doc, run));
  }
  rowEl.replaceChildren(frag);
}

function syncRowPool(
  container: HTMLElement,
  rowEls: HTMLDivElement[],
  signatures: string[],
  rows: number,
): void {
  const doc = container.ownerDocument;
  while (rowEls.length < rows) {
    const div = doc.createElement("div");
    div.className = "terminal-live-row";
    div.textContent = EMPTY_ROW_MARKER;
    container.appendChild(div);
    rowEls.push(div);
    signatures.push("");
  }
  while (rowEls.length > rows) {
    rowEls.pop()?.remove();
    signatures.pop();
  }
}

function paintViewport(state: RendererState): void {
  state.rafHandle = null;
  if (state.disposed) return;
  const buffer = state.term.buffer.active;
  const { cols, rows } = state.term;
  state.scrollOffset = Math.max(0, Math.min(state.scrollOffset, buffer.baseY));
  const viewportY = Math.max(0, buffer.baseY - state.scrollOffset);
  state.container.style.width = `${String(cols)}ch`;
  syncRowPool(state.container, state.rowEls, state.signatures, rows);
  for (let r = 0; r < rows; r += 1) {
    const rowEl = state.rowEls[r];
    if (rowEl === undefined) continue;
    const runs = buildRowRuns(buffer.getLine(viewportY + r), cols, state.nullCell);
    const sig = computeRowSignature(runs);
    if (sig === state.signatures[r]) continue;
    state.signatures[r] = sig;
    renderRowElement(rowEl, runs);
  }
}

function scheduleViewportPaint(state: RendererState): void {
  if (state.disposed || state.rafHandle !== null) return;
  if (typeof globalThis.requestAnimationFrame === "function") {
    state.rafHandle = globalThis.requestAnimationFrame(() => { paintViewport(state); });
  } else {
    paintViewport(state);
  }
}

function drainPendingOps(state: RendererState): void {
  while (!state.disposed && !state.inFlightWrite) {
    const op = state.pendingOps.shift();
    if (op === undefined) return;
    if (op.kind === "resetAndResize") {
      state.term.reset();
      state.term.resize(op.cols, op.rows);
      state.scrollOffset = 0;
      paintViewport(state);
      continue;
    }
    if (op.kind === "resize") {
      state.term.resize(op.cols, op.rows);
      scheduleViewportPaint(state);
      continue;
    }
    state.inFlightWrite = true;
    state.term.write(op.bytes, () => {
      state.inFlightWrite = false;
      if (state.disposed) return;
      scheduleViewportPaint(state);
      drainPendingOps(state);
    });
    return;
  }
}

function findScrollableAncestor(container: HTMLElement): HTMLElement | null {
  let current = container.parentElement;
  while (current !== null) {
    if (current.scrollHeight > current.clientHeight) return current;
    current = current.parentElement;
  }
  return null;
}

function handleViewportWheel(state: RendererState, ev: WheelEvent): void {
  if (state.disposed || ev.deltaY === 0) return;
  const maxOffset = state.term.buffer.active.baseY;
  if (maxOffset <= 0) return;
  if (ev.deltaY < 0) {
    const scrollParent = findScrollableAncestor(state.container);
    if (scrollParent !== null && scrollParent.scrollTop > 0) return;
  }
  const step = ev.deltaY < 0 ? WHEEL_LINES_PER_STEP : -WHEEL_LINES_PER_STEP;
  const next = Math.max(0, Math.min(maxOffset, state.scrollOffset + step));
  if (next === state.scrollOffset) return;
  ev.preventDefault();
  state.scrollOffset = next;
  scheduleViewportPaint(state);
}

function disposeRenderer(state: RendererState, onWheel: (ev: WheelEvent) => void): void {
  if (state.disposed) return;
  state.disposed = true;
  state.pendingOps.length = 0;
  if (state.rafHandle !== null && typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(state.rafHandle);
    state.rafHandle = null;
  }
  state.container.removeEventListener("wheel", onWheel);
  state.container.replaceChildren();
  state.rowEls.length = 0;
  state.signatures.length = 0;
  state.term.dispose();
}

export function createXtermDomRenderer(container: HTMLElement): XtermDomRenderer {
  const term = new Terminal({
    cols: 80,
    rows: 24,
    scrollback: DEFAULT_SCROLLBACK,
    allowProposedApi: true,
    convertEol: false,
  });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  const state: RendererState = {
    container,
    term,
    nullCell: term.buffer.active.getNullCell(),
    rowEls: [],
    signatures: [],
    pendingOps: [],
    inFlightWrite: false,
    scrollOffset: 0,
    disposed: false,
    rafHandle: null,
  };
  const onWheel = (ev: WheelEvent): void => { handleViewportWheel(state, ev); };
  container.addEventListener("wheel", onWheel, { passive: false });

  return {
    resetAndResize(cols: number, rows: number): void {
      if (state.disposed) return;
      state.pendingOps.push({ kind: "resetAndResize", cols, rows });
      drainPendingOps(state);
    },
    resize(cols: number, rows: number): void {
      if (state.disposed) return;
      state.pendingOps.push({ kind: "resize", cols, rows });
      drainPendingOps(state);
    },
    writeBase64(base64Data: string): void {
      if (state.disposed || base64Data.length === 0) return;
      state.pendingOps.push({ kind: "write", bytes: decodeBase64ToBytes(base64Data) });
      drainPendingOps(state);
    },
    getModes(): TerminalInputModes {
      if (state.disposed) return DEFAULT_TERMINAL_INPUT_MODES;
      return {
        bracketedPasteMode: state.term.modes.bracketedPasteMode,
        applicationCursorKeysMode: state.term.modes.applicationCursorKeysMode,
      };
    },
    dispose(): void {
      disposeRenderer(state, onWheel);
    },
  };
}
