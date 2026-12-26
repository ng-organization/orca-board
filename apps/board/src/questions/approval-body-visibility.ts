import type { QuestionId } from "@orca-board/contract";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  readIsCoarsePointer,
  subscribeCoarsePointer,
} from "../conversation/messages/quote-selection-dom.ts";
import { readWindowViewportState, subscribeWindowViewport } from "../shared/shell/visual-viewport-store.ts";
import { KEYBOARD_OPEN_CLASS } from "../shared/shell/visual-viewport.ts";

export const ALLOW_ONCE_BUTTON_CLASS =
  "inline-flex min-h-11 w-full cursor-pointer appearance-none items-center justify-center gap-1.5 rounded-xl border-0 bg-text-primary px-3 py-2 text-center font-sans text-caption leading-tight font-semibold text-text-on-accent transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-10";

export const ALLOW_SUGGESTION_BUTTON_CLASS =
  "inline-flex min-h-11 w-full cursor-pointer appearance-none items-center justify-center rounded-xl border border-solid border-border-subtle bg-bg-raised px-3 py-2 text-center font-sans text-caption leading-body font-medium wrap-anywhere text-text-secondary transition-colors hover:border-border-strong hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-10";

type ApprovalClippedNoticeKey =
  | "approval_clipped.rotate_portrait"
  | "approval_clipped.hide_keyboard"
  | "approval_clipped.hide_keyboard_and_rotate"
  | "approval_clipped.taller_window"
  | "approval_clipped.terminal_only";

interface ApprovalVisibilityHookParams {
  readonly answerable: boolean;
  readonly hasExpectedBody: boolean;
  readonly questionId: QuestionId;
  readonly allowOnceLabel: string;
  readonly hasSuggestions: boolean;
  readonly suggestionLabelsJoined: string;
  readonly contentFingerprint: string;
}

interface ApprovalProbeParams {
  readonly answerable: boolean;
  readonly questionId: QuestionId;
  readonly allowOnceLabel: string;
  readonly suggestionLabels: readonly string[];
}

interface BoxContentClip {
  readonly ancScrollSum: number;
  readonly borderTop: number;
  readonly borderBottom: number;
  readonly padTop: number;
  readonly padBottom: number;
  readonly horizScrollbarH: number;
  readonly boxContentTop: number;
  readonly clipTop: number;
  readonly clipBottom: number;
}

interface BlockVisibilityOutcome {
  readonly meetsThreshold: boolean;
  readonly canFitAtMaxBoxHeight: boolean;
}

interface CardVisibilityOutcome extends BlockVisibilityOutcome {
  readonly hasBodyBoxes: boolean;
}

interface SavedScrollOffset {
  readonly el: HTMLElement;
  readonly top: number;
  readonly left: number;
}

interface PortraitStageSize {
  readonly widthPx: number;
  readonly heightPx: number;
  readonly narrowComposerPadding: boolean;
}

const REQUIRED_BODY_LINES = 4;
const BODY_THRESHOLD_EPSILON_PX = 0.75;
const DEFAULT_BODY_LINE_HEIGHT_PX = 20.8;
const MOBILE_BREAKPOINT_PX = 768;
const DESKTOP_BREAKPOINT_PX = 1024;
const MOBILE_SHELL_SIDE_PAD_PX = 8;
const TABLET_SHELL_SIDE_PAD_PX = 12;
const DESKTOP_SIDEBAR_AND_GAP_PX = 332;
// 横屏估竖屏可用高度时宁少勿多：无法预知竖过来是主屏幕独立窗口还是带地址栏与底栏的浏览器，统一按更矮的浏览器竖屏扣减。
// 16:9 非全面屏扣 20px 状态栏、52px 地址栏与 44px 底部工具栏共 116px；长宽比 >= 1.95 的全面屏再多扣刘海或灵动岛高出状态栏的 39px 与底部横条 34px 共 73px（合计 189px，如 844 高实得约 664）。
const PORTRAIT_BASE_STATUS_AND_BROWSER_BARS_PX = 116;
const ALL_SCREEN_PORTRAIT_ASPECT_RATIO = 1.95;
const PORTRAIT_NOTCH_AND_HOME_BAR_EXTRA_PX = 73;
const SUGGESTION_JOIN_SEP = "\u0001";
const LIVE_BODY_BOX_SELECTOR = '[data-testid="question-command-text"], [data-testid="question-input-preview"]';
const PROBE_BODY_BOX_SELECTOR = '[data-probe-box="true"]';
const CLIPPED_NOTICE_SELECTOR = '[data-testid="approval-clipped-notice"]';

function parseCssPx(raw: string): number {
  const num = Number.parseFloat(raw);
  return Number.isFinite(num) ? num : 0;
}

function readLineHeightPx(el: Element): number {
  const win = el.ownerDocument.defaultView;
  const parsed = win !== null ? parseCssPx(win.getComputedStyle(el).lineHeight) : 0;
  return parsed > 0 ? parsed : DEFAULT_BODY_LINE_HEIGHT_PX;
}

function isClippingOverflowY(overflowY: string): boolean {
  return overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden" || overflowY === "clip";
}

function computeAncestorClip(
  boxEl: HTMLElement,
  cardEl: HTMLElement,
  boundaryEl: HTMLElement | null,
  initialTop: number,
  initialBottom: number,
): { readonly outerTop: number; readonly outerBottom: number; readonly ancScrollSum: number } {
  const doc = boxEl.ownerDocument;
  const win = doc.defaultView;
  let outerTop = initialTop;
  let outerBottom = initialBottom;
  let ancScrollSum = 0;

  for (let cur = boxEl.parentElement; cur !== null && cur !== doc.body; cur = cur.parentElement) {
    if (win !== null && isClippingOverflowY(win.getComputedStyle(cur).overflowY)) {
      const rect = cur.getBoundingClientRect();
      outerTop = Math.max(outerTop, rect.top + cur.clientTop);
      outerBottom = Math.min(outerBottom, rect.top + cur.clientTop + cur.clientHeight);
      if (cardEl.contains(cur)) ancScrollSum += cur.scrollTop;
    }
    if (boundaryEl !== null && cur === boundaryEl) break;
  }
  return { outerTop, outerBottom, ancScrollSum };
}

function computeBoxContentClip(
  boxEl: HTMLElement,
  cardEl: HTMLElement,
  boundaryEl: HTMLElement | null,
  initialTop: number,
  initialBottom: number,
): BoxContentClip {
  const anc = computeAncestorClip(boxEl, cardEl, boundaryEl, initialTop, initialBottom);
  const win = boxEl.ownerDocument.defaultView;
  const boxRect = boxEl.getBoundingClientRect();
  const boxSt = win !== null ? win.getComputedStyle(boxEl) : null;
  const borderTop = boxSt !== null ? parseCssPx(boxSt.borderTopWidth) : 0;
  const borderBottom = boxSt !== null ? parseCssPx(boxSt.borderBottomWidth) : 0;
  const padTop = boxSt !== null ? parseCssPx(boxSt.paddingTop) : 0;
  const padBottom = boxSt !== null ? parseCssPx(boxSt.paddingBottom) : 0;
  const paddingBoxH = Math.max(0, boxRect.height - borderTop - borderBottom);
  const horizScrollbarH = paddingBoxH - boxEl.clientHeight > 1 ? paddingBoxH - boxEl.clientHeight : 0;
  const innerBoxH = Math.max(0, paddingBoxH - horizScrollbarH);
  const boxContentTop = boxRect.top + anc.ancScrollSum + borderTop + padTop;
  const boxContentBottom = boxRect.top + anc.ancScrollSum + borderTop + innerBoxH - padBottom;
  return {
    ancScrollSum: anc.ancScrollSum,
    borderTop,
    borderBottom,
    padTop,
    padBottom,
    horizScrollbarH,
    boxContentTop,
    clipTop: Math.max(anc.outerTop, boxContentTop),
    clipBottom: Math.min(anc.outerBottom, boxContentBottom),
  };
}

function checkMaxBoxHeightCapacity(
  boxEl: HTMLElement,
  clip: BoxContentClip,
  bodyTop: number,
  totalH: number,
  requiredH: number,
): boolean {
  const win = boxEl.ownerDocument.defaultView;
  if (win === null) return true;
  const maxHeightPx = Number.parseFloat(win.getComputedStyle(boxEl).maxHeight);
  if (!Number.isFinite(maxHeightPx) || maxHeightPx <= 0) return true;
  const maxBoxContentH = Math.max(
    0,
    maxHeightPx - clip.borderTop - clip.borderBottom - clip.horizScrollbarH - clip.padTop - clip.padBottom,
  );
  const bodyOffsetTop = Math.max(0, bodyTop - clip.boxContentTop);
  const maxPossibleVisH = Math.max(0, Math.min(bodyOffsetTop + totalH, maxBoxContentH) - bodyOffsetTop);
  return maxPossibleVisH >= requiredH - BODY_THRESHOLD_EPSILON_PX;
}

function evaluateRequiredOffsetVisibility(
  boxEl: HTMLElement,
  clip: BoxContentClip,
  bodyTop: number,
  totalH: number,
  requiredH: number,
): BlockVisibilityOutcome {
  const visH = Math.max(0, Math.min(bodyTop + totalH, clip.clipBottom) - Math.max(bodyTop, clip.clipTop));
  return {
    meetsThreshold: visH >= requiredH - BODY_THRESHOLD_EPSILON_PX,
    canFitAtMaxBoxHeight: checkMaxBoxHeightCapacity(boxEl, clip, bodyTop, totalH, requiredH),
  };
}

function evaluateSpanVisibility(
  boxEl: HTMLElement,
  clip: BoxContentClip,
  bodyTop: number,
  bodyBottom: number,
  lineHeight: number,
): BlockVisibilityOutcome {
  const totalH = Math.max(0, bodyBottom - bodyTop);
  const requiredH = Math.min(totalH, REQUIRED_BODY_LINES * lineHeight);
  return evaluateRequiredOffsetVisibility(boxEl, clip, bodyTop, totalH, requiredH);
}

function measurePreElement(
  preEl: HTMLElement,
  cardEl: HTMLElement,
  boundaryEl: HTMLElement | null,
  initialTop: number,
  initialBottom: number,
): BlockVisibilityOutcome {
  const boxRect = preEl.getBoundingClientRect();
  if (boxRect.width <= 0 || boxRect.height <= 0) {
    return { meetsThreshold: false, canFitAtMaxBoxHeight: false };
  }
  const lh = readLineHeightPx(preEl);
  const clip = computeBoxContentClip(preEl, cardEl, boundaryEl, initialTop, initialBottom);
  const totalH = Math.max(0, preEl.scrollHeight - clip.padTop - clip.padBottom);
  if (totalH <= 0) {
    return { meetsThreshold: false, canFitAtMaxBoxHeight: false };
  }
  return evaluateSpanVisibility(preEl, clip, clip.boxContentTop, clip.boxContentTop + totalH, lh);
}

function findScreenBoxBodyRows(cmdEl: HTMLElement): readonly Element[] | null {
  let rowContainer: Element = cmdEl;
  while (rowContainer.children.length === 1 && rowContainer.firstElementChild !== null) {
    rowContainer = rowContainer.firstElementChild;
  }
  const children = [...rowContainer.children];
  const sepIndexes: number[] = [];
  for (const [idx, child] of children.entries()) {
    if (child.tagName === "HR" || child.getAttribute("role") === "separator") {
      sepIndexes.push(idx);
    }
  }
  const firstSep = sepIndexes[0];
  const secondSep = sepIndexes[1];
  if (firstSep === undefined || secondSep === undefined) return null;
  return children.slice(firstSep + 1, secondSep);
}

function measureScreenBoxElement(
  cmdEl: HTMLElement,
  cardEl: HTMLElement,
  boundaryEl: HTMLElement | null,
  initialTop: number,
  initialBottom: number,
): BlockVisibilityOutcome {
  const boxRect = cmdEl.getBoundingClientRect();
  if (boxRect.width <= 0 || boxRect.height <= 0) {
    return { meetsThreshold: false, canFitAtMaxBoxHeight: false };
  }
  const bodyRows = findScreenBoxBodyRows(cmdEl);
  if (bodyRows === null) return measurePreElement(cmdEl, cardEl, boundaryEl, initialTop, initialBottom);
  const firstRow = bodyRows[0];
  const lastRow = bodyRows.at(-1);
  if (firstRow === undefined || lastRow === undefined) {
    return { meetsThreshold: false, canFitAtMaxBoxHeight: false };
  }
  const lh = readLineHeightPx(firstRow);
  const clip = computeBoxContentClip(cmdEl, cardEl, boundaryEl, initialTop, initialBottom);
  const bodyTop = firstRow.getBoundingClientRect().top + cmdEl.scrollTop + clip.ancScrollSum;
  const bodyBottom = lastRow.getBoundingClientRect().bottom + cmdEl.scrollTop + clip.ancScrollSum;
  if (bodyBottom <= bodyTop) {
    return { meetsThreshold: false, canFitAtMaxBoxHeight: false };
  }
  return evaluateSpanVisibility(cmdEl, clip, bodyTop, bodyBottom, lh);
}

type FieldsRequiredOffsetResult =
  | { readonly kind: "not_applicable" }
  | { readonly kind: "unmeasurable" }
  | { readonly kind: "measured"; readonly requiredOffsetPx: number };

function expandToLineBoxBottom(top: number, bottom: number, lineHeight: number): number {
  const glyphHeight = Math.max(0, bottom - top);
  return bottom + Math.max(0, (lineHeight - glyphHeight) / 2);
}

function countNodeVisualLinesUntil(
  doc: Document,
  node: Node,
  startCount: number,
  targetLines: number,
  lineHeight: number,
): { readonly counted: number; readonly targetBottom: number | null; readonly sawRect: boolean } {
  if (typeof doc.createRange !== "function") {
    return { counted: startCount, targetBottom: null, sawRect: false };
  }
  const range = doc.createRange();
  range.selectNodeContents(node);
  const rects = range.getClientRects();
  let counted = startCount;
  let curLineTop = Number.POSITIVE_INFINITY;
  let curLineBottom = Number.NEGATIVE_INFINITY;
  let sawRect = false;

  for (const rect of rects) {
    if (rect.height <= 0) continue;
    sawRect = true;
    if (curLineBottom === Number.NEGATIVE_INFINITY || rect.top >= curLineBottom - 1) {
      counted += 1;
      curLineTop = rect.top;
      curLineBottom = rect.bottom;
      if (counted >= targetLines) {
        return {
          counted,
          targetBottom: expandToLineBoxBottom(curLineTop, curLineBottom, lineHeight),
          sawRect: true,
        };
      }
    } else {
      curLineTop = Math.min(curLineTop, rect.top);
      curLineBottom = Math.max(curLineBottom, rect.bottom);
    }
  }
  return { counted, targetBottom: null, sawRect };
}

function readEmptyLineBottom(doc: Document, span: Element, lineHeight: number): number | null {
  const spanRect = span.getBoundingClientRect();
  if (spanRect.height > 0) return expandToLineBoxBottom(spanRect.top, spanRect.bottom, lineHeight);
  if (typeof doc.createRange !== "function") return null;
  const range = doc.createRange();
  range.setStart(span, 0);
  range.collapse(true);
  for (const rect of range.getClientRects()) {
    if (rect.height > 0) return expandToLineBoxBottom(rect.top, rect.bottom, lineHeight);
  }
  return null;
}

function measureValueLinesUntil(
  doc: Document,
  valueEl: Element,
  startCount: number,
  targetLines: number,
): {
  readonly counted: number;
  readonly targetBottom: number | null;
  readonly uncountable: boolean;
} {
  const text = valueEl.textContent;
  if (text.length === 0) {
    return { counted: startCount, targetBottom: null, uncountable: false };
  }

  const lineHeight = readLineHeightPx(valueEl);
  const lineSpans = [...valueEl.children].filter((child) => child.tagName === "SPAN");
  if (lineSpans.length === 0) {
    const res = countNodeVisualLinesUntil(doc, valueEl, startCount, targetLines, lineHeight);
    return {
      counted: res.counted,
      targetBottom: res.targetBottom,
      uncountable: !res.sawRect,
    };
  }

  let counted = startCount;
  const hasNewline = text.includes("\n");
  const lastSpanIdx = lineSpans.length - 1;
  for (const [idx, span] of lineSpans.entries()) {
    const spanText = span.textContent;
    if (spanText.length === 0) {
      if (!hasNewline || idx === lastSpanIdx) continue;
      counted += 1;
      if (counted >= targetLines) {
        return {
          counted,
          targetBottom: readEmptyLineBottom(doc, span, lineHeight),
          uncountable: false,
        };
      }
      continue;
    }
    const res = countNodeVisualLinesUntil(doc, span, counted, targetLines, lineHeight);
    if (!res.sawRect) {
      return { counted, targetBottom: null, uncountable: true };
    }
    counted = res.counted;
    if (res.targetBottom !== null) {
      return { counted, targetBottom: res.targetBottom, uncountable: false };
    }
  }
  return { counted, targetBottom: null, uncountable: false };
}

function findFieldsBoxBodyFields(boxEl: HTMLElement): readonly HTMLElement[] | null {
  const fieldEls = [...boxEl.querySelectorAll<HTMLElement>(":scope > [data-field-key]")];
  const bodyFieldEls = fieldEls.filter((el) => el.getAttribute("data-field-key") !== "file_path");
  return bodyFieldEls.length > 0 ? bodyFieldEls : null;
}

function toMeasuredOffsetResult(offset: number): FieldsRequiredOffsetResult {
  return Number.isFinite(offset) && offset > 0
    ? { kind: "measured", requiredOffsetPx: offset }
    : { kind: "unmeasurable" };
}

function scanFieldsTargetBottom(
  doc: Document,
  bodyFieldEls: readonly HTMLElement[],
): { readonly kind: "ok"; readonly targetBottom: number | null } | { readonly kind: "unmeasurable" } {
  let counted = 0;
  let uncountable = false;
  let targetBottom: number | null = null;
  for (const fieldEl of bodyFieldEls) {
    const valueEl = fieldEl.querySelector("[data-field-value='true']");
    if (valueEl === null) return { kind: "unmeasurable" };
    if (uncountable || targetBottom !== null) continue;
    const res = measureValueLinesUntil(doc, valueEl, counted, REQUIRED_BODY_LINES);
    if (res.uncountable) {
      uncountable = true;
      continue;
    }
    counted = res.counted;
    if (counted >= REQUIRED_BODY_LINES && res.targetBottom !== null) {
      targetBottom = res.targetBottom;
    } else if (counted >= REQUIRED_BODY_LINES) {
      uncountable = true;
    }
  }
  return { kind: "ok", targetBottom };
}

function computeFieldsRequiredContentHeight(boxEl: HTMLElement): FieldsRequiredOffsetResult {
  const bodyFieldEls = findFieldsBoxBodyFields(boxEl);
  if (bodyFieldEls === null) return { kind: "not_applicable" };
  const lastField = bodyFieldEls.at(-1);
  if (lastField === undefined) return { kind: "not_applicable" };

  const doc = boxEl.ownerDocument;
  const win = doc.defaultView;
  const boxSt = win !== null ? win.getComputedStyle(boxEl) : null;
  const borderTop = boxSt !== null ? parseCssPx(boxSt.borderTopWidth) : 0;
  const padTop = boxSt !== null ? parseCssPx(boxSt.paddingTop) : 0;
  const boxContentTopRaw = boxEl.getBoundingClientRect().top + borderTop + padTop;
  const scrollTop = boxEl.scrollTop;

  const scan = scanFieldsTargetBottom(doc, bodyFieldEls);
  if (scan.kind === "unmeasurable") return { kind: "unmeasurable" };
  const bottom = scan.targetBottom ?? lastField.getBoundingClientRect().bottom;
  return toMeasuredOffsetResult(bottom + scrollTop - boxContentTopRaw);
}

function measureFieldsBoxElement(
  boxEl: HTMLElement,
  cardEl: HTMLElement,
  boundaryEl: HTMLElement | null,
  initialTop: number,
  initialBottom: number,
): BlockVisibilityOutcome {
  const boxRect = boxEl.getBoundingClientRect();
  if (boxRect.width <= 0 || boxRect.height <= 0) {
    return { meetsThreshold: false, canFitAtMaxBoxHeight: false };
  }
  const result = computeFieldsRequiredContentHeight(boxEl);
  if (result.kind === "not_applicable") {
    return measurePreElement(boxEl, cardEl, boundaryEl, initialTop, initialBottom);
  }
  if (result.kind === "unmeasurable") {
    return { meetsThreshold: false, canFitAtMaxBoxHeight: false };
  }
  const clip = computeBoxContentClip(boxEl, cardEl, boundaryEl, initialTop, initialBottom);
  return evaluateRequiredOffsetVisibility(
    boxEl,
    clip,
    clip.boxContentTop,
    result.requiredOffsetPx,
    result.requiredOffsetPx,
  );
}

function isHiddenWithinCard(el: HTMLElement, cardEl: HTMLElement): boolean {
  for (let cur: HTMLElement | null = el; cur !== null && cur !== cardEl; cur = cur.parentElement) {
    if (cur.hasAttribute("hidden") || cur.getAttribute("aria-hidden") === "true") return true;
  }
  return false;
}

function collectBodyBoxes(cardEl: HTMLElement, selector: string): readonly HTMLElement[] {
  const win = cardEl.ownerDocument.defaultView;
  const candidates = [...cardEl.querySelectorAll<HTMLElement>(selector)];
  return candidates.filter((el) => {
    if (isHiddenWithinCard(el, cardEl)) return false;
    return win === null || win.getComputedStyle(el).display !== "none";
  });
}

function computeBoxRequiredOuterHeight(boxEl: HTMLElement): number {
  const win = boxEl.ownerDocument.defaultView;
  const boxSt = win !== null ? win.getComputedStyle(boxEl) : null;
  const borderTop = boxSt !== null ? parseCssPx(boxSt.borderTopWidth) : 0;
  const borderBottom = boxSt !== null ? parseCssPx(boxSt.borderBottomWidth) : 0;
  const padTop = boxSt !== null ? parseCssPx(boxSt.paddingTop) : 0;
  const padBottom = boxSt !== null ? parseCssPx(boxSt.paddingBottom) : 0;
  const boxRect = boxEl.getBoundingClientRect();
  const paddingBoxH = Math.max(0, boxRect.height - borderTop - borderBottom);
  const horizScrollbarH = paddingBoxH - boxEl.clientHeight > 1 ? paddingBoxH - boxEl.clientHeight : 0;
  const fieldsResult =
    boxEl.getAttribute("data-fields-box") === "true" ? computeFieldsRequiredContentHeight(boxEl) : null;
  if (fieldsResult !== null && fieldsResult.kind === "measured") {
    return fieldsResult.requiredOffsetPx + borderTop + borderBottom + padTop + padBottom + horizScrollbarH;
  }
  if (fieldsResult !== null && fieldsResult.kind === "unmeasurable") {
    return boxRect.height;
  }
  const lh = readLineHeightPx(boxEl);
  const totalH = Math.max(0, boxEl.scrollHeight - padTop - padBottom);
  const requiredContentH = Math.min(totalH, REQUIRED_BODY_LINES * lh);
  return requiredContentH + borderTop + borderBottom + padTop + padBottom + horizScrollbarH;
}

function syncBodyBoxMinHeights(boxes: readonly HTMLElement[]): void {
  if (boxes.length <= 1) {
    for (const box of boxes) {
      if (box.style.minHeight !== "") box.style.minHeight = "";
    }
    return;
  }

  for (const box of boxes) {
    if (box.style.minHeight !== "") box.style.minHeight = "";
  }
  const minHeights = boxes.map((box) => {
    const isLineBox = box.tagName === "PRE" || box.getAttribute("data-fields-box") === "true";
    return isLineBox ? `${String(Math.round(computeBoxRequiredOuterHeight(box) * 100) / 100)}px` : "";
  });
  for (const [idx, box] of boxes.entries()) {
    const nextMinH = minHeights[idx] ?? "";
    if (box.style.minHeight !== nextMinH) box.style.minHeight = nextMinH;
  }
}

function measureCardBodyBlocks(
  cardEl: HTMLElement,
  selector: string,
  boundaryEl: HTMLElement | null,
  initialTop: number,
  initialBottom: number,
): CardVisibilityOutcome {
  const boxes = collectBodyBoxes(cardEl, selector);
  if (boxes.length === 0) {
    return { hasBodyBoxes: false, meetsThreshold: true, canFitAtMaxBoxHeight: true };
  }
  syncBodyBoxMinHeights(boxes);
  const outcomes = boxes.map((box) => {
    if (box.tagName === "PRE") return measurePreElement(box, cardEl, boundaryEl, initialTop, initialBottom);
    if (box.getAttribute("data-fields-box") === "true") {
      return measureFieldsBoxElement(box, cardEl, boundaryEl, initialTop, initialBottom);
    }
    return measureScreenBoxElement(box, cardEl, boundaryEl, initialTop, initialBottom);
  });
  return {
    hasBodyBoxes: true,
    meetsThreshold: outcomes.every((o) => o.meetsThreshold),
    canFitAtMaxBoxHeight: outcomes.every((o) => o.canFitAtMaxBoxHeight),
  };
}

function buildAllowStandInButtons(
  doc: Document,
  allowOnceLabel: string,
  suggestionLabels: readonly string[],
): readonly HTMLButtonElement[] {
  const buttons: HTMLButtonElement[] = [];
  const onceBtn = doc.createElement("button");
  onceBtn.type = "button";
  onceBtn.tabIndex = -1;
  onceBtn.setAttribute("aria-hidden", "true");
  onceBtn.style.pointerEvents = "none";
  onceBtn.className = ALLOW_ONCE_BUTTON_CLASS;

  const glyph = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  glyph.setAttribute("width", "15");
  glyph.setAttribute("height", "15");
  glyph.setAttribute("viewBox", "0 0 24 24");
  glyph.setAttribute("class", "shrink-0");
  glyph.setAttribute("aria-hidden", "true");

  const labelSpan = doc.createElement("span");
  labelSpan.textContent = allowOnceLabel;
  onceBtn.append(glyph, labelSpan);
  buttons.push(onceBtn);

  for (const text of suggestionLabels) {
    const sugBtn = doc.createElement("button");
    sugBtn.type = "button";
    sugBtn.tabIndex = -1;
    sugBtn.setAttribute("aria-hidden", "true");
    sugBtn.style.pointerEvents = "none";
    sugBtn.className = ALLOW_SUGGESTION_BUTTON_CLASS;
    sugBtn.textContent = text;
    buttons.push(sugBtn);
  }
  return buttons;
}

function captureScrollOffsets(dockEl: HTMLElement, cardEl: HTMLElement): readonly SavedScrollOffset[] {
  const saved: SavedScrollOffset[] = [];
  const seen = new Set<HTMLElement>();
  const record = (el: HTMLElement | null): void => {
    if (el === null || seen.has(el)) return;
    seen.add(el);
    if (el.scrollTop !== 0 || el.scrollLeft !== 0) {
      saved.push({ el, top: el.scrollTop, left: el.scrollLeft });
    }
  };

  const viewEl = dockEl.closest<HTMLElement>('[data-testid="conversation-view"]');
  record(viewEl?.querySelector<HTMLElement>('[data-testid="conversation-scroll"]') ?? null);
  record(cardEl);
  for (const el of cardEl.querySelectorAll<HTMLElement>("*")) {
    record(el);
  }
  return saved;
}

function restoreScrollOffsets(saved: readonly SavedScrollOffset[]): void {
  for (const item of saved) {
    if (item.el.scrollTop !== item.top) item.el.scrollTop = item.top;
    if (item.el.scrollLeft !== item.left) item.el.scrollLeft = item.left;
  }
}

/**
 * 无论眼下卡片上显示的是允许按钮还是提示文字，都在同一个真实 `.board-shell` / `.conversation-view` 布局里测量：
 * 若当前正显示提示文字，则在同一次同步任务里临时隐藏提示并原位插入无 `data-testid`、不可交互的等高占位允许按钮，
 * 量完真卡片后在 `finally` 里立即撤走占位、恢复提示并原样放回所有滚动框偏移，全程不让占位按钮画上屏幕。
 */
function measureLiveCardWithAllowInPlace(
  dockEl: HTMLElement,
  cardEl: HTMLElement,
  shellEl: HTMLElement | null,
  params: ApprovalProbeParams,
  viewportSpan: { readonly top: number; readonly bottom: number },
): CardVisibilityOutcome {
  const savedScroll = captureScrollOffsets(dockEl, cardEl);
  const noticeEl = cardEl.querySelector<HTMLElement>(CLIPPED_NOTICE_SELECTOR);
  const noticeParent = noticeEl?.parentElement ?? null;
  if (noticeEl === null || noticeParent === null) {
    const guarded = [...cardEl.querySelectorAll<HTMLButtonElement>('[data-clipped-hidden="true"]')];
    const savedGuarded = guarded.map((btn) => ({
      btn,
      hidden: btn.hidden,
      display: btn.style.display,
    }));
    for (const item of savedGuarded) {
      item.btn.hidden = false;
      item.btn.style.display = "";
    }
    try {
      return measureCardBodyBlocks(cardEl, LIVE_BODY_BOX_SELECTOR, shellEl, viewportSpan.top, viewportSpan.bottom);
    } finally {
      for (const item of savedGuarded) {
        item.btn.hidden = item.hidden;
        item.btn.style.display = item.display;
      }
      dockEl.getBoundingClientRect();
      restoreScrollOffsets(savedScroll);
    }
  }
  const standIns = buildAllowStandInButtons(dockEl.ownerDocument, params.allowOnceLabel, params.suggestionLabels);
  const prevNoticeDisplay = noticeEl.style.display;
  noticeEl.style.display = "none";
  for (const btn of standIns) {
    noticeParent.insertBefore(btn, noticeEl);
  }

  try {
    return measureCardBodyBlocks(cardEl, LIVE_BODY_BOX_SELECTOR, shellEl, viewportSpan.top, viewportSpan.bottom);
  } finally {
    for (const btn of standIns) {
      btn.remove();
    }
    noticeEl.style.display = prevNoticeDisplay;
    dockEl.getBoundingClientRect();
    restoreScrollOffsets(savedScroll);
  }
}

function estimateLandscapeToPortraitReservePx(
  portraitScreenW: number,
  portraitScreenH: number,
  portraitSidePad: number,
  currentSafeTop: number,
): number {
  const isAllScreenAspect =
    portraitScreenW > 0 && portraitScreenH / portraitScreenW >= ALL_SCREEN_PORTRAIT_ASPECT_RATIO;
  const estimatedBarsPx =
    PORTRAIT_BASE_STATUS_AND_BROWSER_BARS_PX +
    (isAllScreenAspect ? PORTRAIT_NOTCH_AND_HOME_BAR_EXTRA_PX : 0);
  return portraitSidePad + Math.max(currentSafeTop, estimatedBarsPx);
}

function computePortraitStageSize(
  dockEl: HTMLElement,
  shellEl: HTMLElement | null,
  viewEl: HTMLElement | null,
  dockWidth: number,
  isLandscape: boolean,
  layoutWidth: number,
  layoutHeight: number,
): PortraitStageSize {
  const portraitScreenW = Math.min(layoutWidth, layoutHeight);
  const portraitScreenH = Math.max(layoutWidth, layoutHeight);
  const win = dockEl.ownerDocument.defaultView;
  const shellSt = win !== null && shellEl !== null ? win.getComputedStyle(shellEl) : null;
  const currentShellPadTop = shellSt !== null ? parseCssPx(shellSt.paddingTop) : 0;
  const currentShellPadBottom = shellSt !== null ? parseCssPx(shellSt.paddingBottom) : 0;

  if (!isLandscape) {
    const stageW = viewEl !== null ? viewEl.getBoundingClientRect().width : dockWidth;
    return {
      widthPx: Math.max(0, stageW),
      heightPx: Math.max(0, portraitScreenH - currentShellPadTop - currentShellPadBottom),
      narrowComposerPadding: portraitScreenW < DESKTOP_BREAKPOINT_PX,
    };
  }

  const currentBasePadTop = layoutWidth < MOBILE_BREAKPOINT_PX ? MOBILE_SHELL_SIDE_PAD_PX : TABLET_SHELL_SIDE_PAD_PX;
  const currentSafeTop = Math.max(0, currentShellPadTop - currentBasePadTop);
  const portraitSidePad = portraitScreenW < MOBILE_BREAKPOINT_PX ? MOBILE_SHELL_SIDE_PAD_PX : TABLET_SHELL_SIDE_PAD_PX;
  const portraitReservePx = estimateLandscapeToPortraitReservePx(
    portraitScreenW,
    portraitScreenH,
    portraitSidePad,
    currentSafeTop,
  );
  const stageW =
    portraitScreenW >= DESKTOP_BREAKPOINT_PX
      ? Math.max(0, portraitScreenW - portraitSidePad * 2 - DESKTOP_SIDEBAR_AND_GAP_PX)
      : Math.max(0, portraitScreenW - portraitSidePad * 2);

  return {
    widthPx: stageW,
    heightPx: Math.max(0, portraitScreenH - portraitReservePx),
    narrowComposerPadding: portraitScreenW < DESKTOP_BREAKPOINT_PX,
  };
}

function cloneStageWithoutScrollMessages(viewEl: HTMLElement | null, dockEl: HTMLElement): HTMLElement | null {
  if (viewEl === null) {
    const clonedDock = dockEl.cloneNode(true);
    return clonedDock instanceof HTMLElement ? clonedDock : null;
  }
  const clonedView = viewEl.cloneNode(false);
  if (!(clonedView instanceof HTMLElement)) return null;
  for (const child of viewEl.children) {
    const childClone = child.classList.contains("conversation-scroll-wrap")
      ? child.cloneNode(false)
      : child.cloneNode(true);
    clonedView.append(childClone);
  }
  return clonedView;
}

function preparePortraitProbeTree(
  viewEl: HTMLElement | null,
  dockEl: HTMLElement,
  params: ApprovalProbeParams,
  narrowComposerPadding: boolean,
): { readonly probeRoot: HTMLElement; readonly probeCard: HTMLElement } | null {
  const probeRoot = cloneStageWithoutScrollMessages(viewEl, dockEl);
  if (probeRoot === null) return null;

  const probeCard = probeRoot.querySelector<HTMLElement>(`[data-testid="approval-dock-${params.questionId}"]`);
  if (probeCard === null) return null;

  const probeDock = probeCard.closest<HTMLElement>(".message-composer");
  if (narrowComposerPadding && probeDock !== null) {
    probeDock.style.paddingLeft = "calc(var(--spacing) * 3)";
    probeDock.style.paddingRight = "calc(var(--spacing) * 3)";
  }
  for (const box of probeCard.querySelectorAll<HTMLElement>(LIVE_BODY_BOX_SELECTOR)) {
    box.setAttribute("data-probe-box", "true");
  }
  const noticeEl = probeCard.querySelector(CLIPPED_NOTICE_SELECTOR);
  if (noticeEl !== null) {
    const standIns = buildAllowStandInButtons(dockEl.ownerDocument, params.allowOnceLabel, params.suggestionLabels);
    noticeEl.replaceWith(...standIns);
  }
  for (const el of [probeRoot, ...probeRoot.querySelectorAll("*")]) {
    el.removeAttribute("data-testid");
    el.removeAttribute("id");
  }
  return { probeRoot, probeCard };
}

function measurePortraitRecoveryProbe(
  viewEl: HTMLElement | null,
  dockEl: HTMLElement,
  params: ApprovalProbeParams,
  stageSize: PortraitStageSize,
): CardVisibilityOutcome {
  const prepared = preparePortraitProbeTree(viewEl, dockEl, params, stageSize.narrowComposerPadding);
  if (prepared === null) {
    return { hasBodyBoxes: false, meetsThreshold: true, canFitAtMaxBoxHeight: true };
  }
  const doc = dockEl.ownerDocument;
  const host = doc.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.position = "fixed";
  host.style.top = "0";
  host.style.left = "0";
  host.style.padding = "0";
  host.style.margin = "0";
  host.style.width = `${String(stageSize.widthPx)}px`;
  host.style.height = `${String(stageSize.heightPx)}px`;
  host.style.display = "flex";
  host.style.flexDirection = "column";
  host.style.overflow = "hidden";
  host.style.visibility = "hidden";
  host.style.pointerEvents = "none";
  host.append(prepared.probeRoot);

  try {
    doc.body.append(host);
    return measureCardBodyBlocks(prepared.probeCard, PROBE_BODY_BOX_SELECTOR, host, 0, stageSize.heightPx);
  } finally {
    host.remove();
  }
}

function readIsKeyboardOpen(shellEl: HTMLElement | null): boolean {
  if (shellEl !== null && shellEl.classList.contains(KEYBOARD_OPEN_CLASS)) return true;
  return readWindowViewportState()?.keyboardOpen ?? false;
}

function readLayoutHeight(win: Window): number {
  return Math.max(win.innerHeight, win.document.documentElement.clientHeight);
}

function readViewportVerticalSpan(win: Window): { readonly top: number; readonly bottom: number } {
  const state = readWindowViewportState();
  if (state !== null && state.active && state.heightPx !== null) {
    const top = state.offsetTopPx > 0 ? state.offsetTopPx : 0;
    return { top, bottom: top + state.heightPx };
  }
  return { top: 0, bottom: readLayoutHeight(win) };
}

function resolveTouchClippedNoticeKey(
  dockEl: HTMLElement,
  shellEl: HTMLElement | null,
  params: ApprovalProbeParams,
  dockWidth: number,
  isLandscape: boolean,
  isKeyboardOpen: boolean,
  layoutWidth: number,
  layoutHeight: number,
): ApprovalClippedNoticeKey {
  if (!isLandscape && !isKeyboardOpen) return "approval_clipped.terminal_only";

  const viewEl = dockEl.closest<HTMLElement>('[data-testid="conversation-view"]');
  const stageSize = computePortraitStageSize(dockEl, shellEl, viewEl, dockWidth, isLandscape, layoutWidth, layoutHeight);
  const portraitOutcome = measurePortraitRecoveryProbe(viewEl, dockEl, params, stageSize);
  if (!portraitOutcome.hasBodyBoxes || !portraitOutcome.meetsThreshold) {
    return "approval_clipped.terminal_only";
  }

  if (isLandscape && isKeyboardOpen) return "approval_clipped.hide_keyboard_and_rotate";
  return isLandscape ? "approval_clipped.rotate_portrait" : "approval_clipped.hide_keyboard";
}

function evaluateClippedNoticeKey(
  dockEl: HTMLElement,
  params: ApprovalProbeParams,
  hasExpectedBody: boolean,
): ApprovalClippedNoticeKey | null {
  if (!params.answerable) return null;
  const win = dockEl.ownerDocument.defaultView;
  if (win === null) return null;

  const cardEl = dockEl.querySelector<HTMLElement>(`[data-testid="approval-dock-${params.questionId}"]`);
  if (cardEl === null) return null;

  const dockRect = dockEl.getBoundingClientRect();
  const cardRect = cardEl.getBoundingClientRect();
  if (dockRect.width <= 0 || cardRect.width <= 0 || cardRect.height <= 0) return null;

  if (collectBodyBoxes(cardEl, LIVE_BODY_BOX_SELECTOR).length === 0) {
    return hasExpectedBody ? "approval_clipped.terminal_only" : null;
  }

  const shellEl = dockEl.closest<HTMLElement>(".board-shell");
  const viewportSpan = readViewportVerticalSpan(win);
  const outcome = measureLiveCardWithAllowInPlace(dockEl, cardEl, shellEl, params, viewportSpan);

  if (!outcome.hasBodyBoxes) {
    return hasExpectedBody ? "approval_clipped.terminal_only" : null;
  }
  if (outcome.meetsThreshold) return null;
  if (!outcome.canFitAtMaxBoxHeight) return "approval_clipped.terminal_only";

  if (!readIsCoarsePointer()) return "approval_clipped.taller_window";

  const isKeyboardOpen = readIsKeyboardOpen(shellEl);
  const layoutWidth = Math.max(win.innerWidth, win.document.documentElement.clientWidth);
  const layoutHeight = readLayoutHeight(win);
  const isLandscape = layoutWidth > layoutHeight;

  return resolveTouchClippedNoticeKey(
    dockEl,
    shellEl,
    params,
    dockRect.width,
    isLandscape,
    isKeyboardOpen,
    layoutWidth,
    layoutHeight,
  );
}

function collectResizeTargets(dockEl: HTMLElement, questionId: QuestionId): readonly HTMLElement[] {
  const targets = new Set<HTMLElement>([dockEl]);
  const cardEl = dockEl.querySelector<HTMLElement>(`[data-testid="approval-dock-${questionId}"]`);
  if (cardEl !== null) {
    targets.add(cardEl);
    for (const box of cardEl.querySelectorAll<HTMLElement>(LIVE_BODY_BOX_SELECTOR)) {
      targets.add(box);
      if (box.parentElement !== null) targets.add(box.parentElement);
      for (const valueEl of box.querySelectorAll<HTMLElement>("[data-field-value='true']")) {
        targets.add(valueEl);
      }
    }
  }
  const viewEl = dockEl.closest<HTMLElement>('[data-testid="conversation-view"]');
  if (viewEl !== null) {
    targets.add(viewEl);
    const scrollWrap = viewEl.querySelector<HTMLElement>(".conversation-scroll-wrap");
    if (scrollWrap !== null) targets.add(scrollWrap);
  }
  const shellEl = dockEl.closest<HTMLElement>(".board-shell");
  if (shellEl !== null) targets.add(shellEl);
  return [...targets];
}

function bindDockLayoutObservers(
  dockEl: HTMLElement,
  questionId: QuestionId,
  onLayoutChange: () => void,
): { readonly detach: () => void; readonly flush: () => void } {
  let resizeObserver: ResizeObserver | null = null;
  const mutationObservers: MutationObserver[] = [];
  let boxContentObserver: MutationObserver | null = null;

  const rebindBoxContentObserver = (): void => {
    if (typeof MutationObserver !== "function") return;
    boxContentObserver?.disconnect();
    const cardEl = dockEl.querySelector<HTMLElement>(`[data-testid="approval-dock-${questionId}"]`);
    if (cardEl === null) return;
    const boxes = cardEl.querySelectorAll<HTMLElement>(LIVE_BODY_BOX_SELECTOR);
    if (boxes.length === 0) return;
    boxContentObserver = new MutationObserver(onLayoutChange);
    for (const box of boxes) {
      boxContentObserver.observe(box, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style", "hidden", "aria-hidden"],
      });
    }
  };

  const rebindResizeTargets = (): void => {
    if (typeof ResizeObserver !== "function") return;
    resizeObserver?.disconnect();
    resizeObserver = new ResizeObserver(onLayoutChange);
    for (const target of collectResizeTargets(dockEl, questionId)) {
      resizeObserver.observe(target);
    }
  };

  rebindResizeTargets();
  rebindBoxContentObserver();

  if (typeof MutationObserver === "function") {
    const doc = dockEl.ownerDocument;
    for (const rootTarget of [doc.documentElement, doc.body]) {
      const rootObserver = new MutationObserver(onLayoutChange);
      rootObserver.observe(rootTarget, { attributes: true, attributeFilter: ["class", "style"] });
      mutationObservers.push(rootObserver);
    }
    const shellEl = dockEl.closest<HTMLElement>(".board-shell");
    if (shellEl !== null) {
      const shellObserver = new MutationObserver(onLayoutChange);
      shellObserver.observe(shellEl, { attributes: true, attributeFilter: ["class", "style"] });
      mutationObservers.push(shellObserver);
    }
    const viewEl = dockEl.closest<HTMLElement>('[data-testid="conversation-view"]');
    if (viewEl !== null) {
      const viewObserver = new MutationObserver(() => {
        rebindResizeTargets();
        rebindBoxContentObserver();
        onLayoutChange();
      });
      viewObserver.observe(viewEl, { childList: true });
      mutationObservers.push(viewObserver);
    }
  }

  return {
    flush: () => {
      boxContentObserver?.takeRecords();
      for (const obs of mutationObservers) obs.takeRecords();
    },
    detach: () => {
      resizeObserver?.disconnect();
      boxContentObserver?.disconnect();
      for (const obs of mutationObservers) obs.disconnect();
    },
  };
}

function bindFontLoadingListener(doc: Document, onLoaded: () => void): () => void {
  const fontSet: unknown = Reflect.get(doc, "fonts");
  if (!(fontSet instanceof EventTarget)) return () => undefined;
  fontSet.addEventListener("loadingdone", onLoaded);
  return () => {
    fontSet.removeEventListener("loadingdone", onLoaded);
  };
}

export function useApprovalClippedNoticeKey(params: ApprovalVisibilityHookParams): {
  readonly dockRef: RefObject<HTMLDivElement | null>;
  readonly clippedNoticeKey: ApprovalClippedNoticeKey | null;
} {
  const {
    answerable,
    hasExpectedBody,
    questionId,
    allowOnceLabel,
    hasSuggestions,
    suggestionLabelsJoined,
    contentFingerprint,
  } = params;
  const dockRef = useRef<HTMLDivElement | null>(null);
  const initialNoticeKey: ApprovalClippedNoticeKey | null =
    answerable && hasExpectedBody ? "approval_clipped.terminal_only" : null;
  const [clippedNoticeKey, setClippedNoticeKey] = useState<ApprovalClippedNoticeKey | null>(initialNoticeKey);
  const clippedRef = useRef<ApprovalClippedNoticeKey | null>(initialNoticeKey);

  useLayoutEffect(() => {
    const dockEl = dockRef.current;
    if (dockEl === null) return;
    if (!answerable) {
      if (clippedRef.current !== null) {
        clippedRef.current = null;
        setClippedNoticeKey(null);
      }
      return;
    }

    const probeParams: ApprovalProbeParams = {
      answerable,
      questionId,
      allowOnceLabel,
      suggestionLabels: hasSuggestions ? suggestionLabelsJoined.split(SUGGESTION_JOIN_SEP) : [],
    };
    let disposed = false;
    let measuring = false;
    let observers: { readonly detach: () => void; readonly flush: () => void } | null = null;
    const readNextNoticeKey = (): {
      readonly noticeKey: ApprovalClippedNoticeKey | null;
      readonly reason: "ok" | "measure_error";
    } => {
      try {
        return {
          noticeKey: evaluateClippedNoticeKey(dockEl, probeParams, hasExpectedBody),
          reason: "ok",
        };
      } catch {
        return {
          noticeKey: "approval_clipped.terminal_only",
          reason: "measure_error",
        };
      }
    };

    const applyAllowButtonsClippedGuard = (blocked: boolean): void => {
      const buttons = dockEl.querySelectorAll<HTMLButtonElement>(
        '[data-testid^="question-allow-once-"], [data-testid^="question-allow-suggestion-"]',
      );
      for (const btn of buttons) {
        if (blocked) {
          btn.hidden = true;
          btn.setAttribute("aria-hidden", "true");
          btn.style.display = "none";
          btn.style.pointerEvents = "none";
          btn.setAttribute("data-clipped-hidden", "true");
        } else if (btn.getAttribute("data-clipped-hidden") === "true") {
          btn.hidden = false;
          btn.removeAttribute("aria-hidden");
          btn.style.display = "";
          btn.style.pointerEvents = "";
          btn.removeAttribute("data-clipped-hidden");
        }
      }
    };

    const syncVisibility = (synchronous: boolean): void => {
      if (disposed || measuring || dockRef.current === null) return;
      measuring = true;
      let next: ApprovalClippedNoticeKey | null;
      try {
        next = readNextNoticeKey().noticeKey;
      } finally {
        observers?.flush();
        measuring = false;
      }
      if (synchronous) {
        applyAllowButtonsClippedGuard(next !== null);
      }
      if (clippedRef.current !== next) {
        clippedRef.current = next;
        setClippedNoticeKey(next);
      }
    };

    const syncFromExternalEvent = (): void => {
      syncVisibility(true);
    };

    syncVisibility(false);
    observers = bindDockLayoutObservers(dockEl, questionId, syncFromExternalEvent);
    const unsubViewport = subscribeWindowViewport(syncFromExternalEvent);
    const unsubPointer = subscribeCoarsePointer(syncFromExternalEvent);
    const unsubFonts = bindFontLoadingListener(dockEl.ownerDocument, syncFromExternalEvent);

    return () => {
      disposed = true;
      observers.detach();
      unsubViewport();
      unsubPointer();
      unsubFonts();
    };
  }, [answerable, hasExpectedBody, questionId, allowOnceLabel, hasSuggestions, suggestionLabelsJoined, contentFingerprint]);

  return {
    dockRef,
    clippedNoticeKey: answerable ? clippedNoticeKey : null,
  };
}
