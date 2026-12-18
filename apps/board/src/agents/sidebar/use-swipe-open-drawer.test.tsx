// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { useRef, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useSwipeOpenDrawer } from "./use-swipe-open-drawer.ts";

interface SwipeSequenceInput {
  readonly target: EventTarget;
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  readonly durationMs?: number;
  readonly steps?: number;
}

function makeTouch(
  target: EventTarget,
  clientX: number,
  clientY: number,
  identifier = 1,
): Touch {
  return new Touch({ identifier, target, clientX, clientY });
}

function makeTimedTouchEvent(
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  touches: Touch[],
  changedTouches: Touch[],
  timeMs: number,
): TouchEvent {
  const event = new TouchEvent(type, {
    bubbles: true,
    cancelable: true,
    touches,
    changedTouches,
  });
  Object.defineProperty(event, "timeStamp", {
    configurable: true,
    value: timeMs,
  });
  return event;
}

function fireSingleTouchSwipe(input: SwipeSequenceInput): void {
  const steps = input.steps ?? 6;
  const durationMs = input.durationMs ?? 180;
  const baseMs = 1_000;
  const startTouch = makeTouch(input.target, input.fromX, input.fromY);
  input.target.dispatchEvent(
    makeTimedTouchEvent("touchstart", [startTouch], [startTouch], baseMs),
  );
  for (let step = 1; step <= steps; step += 1) {
    const ratio = step / steps;
    const x = input.fromX + (input.toX - input.fromX) * ratio;
    const y = input.fromY + (input.toY - input.fromY) * ratio;
    const moveTouch = makeTouch(input.target, x, y);
    input.target.dispatchEvent(
      makeTimedTouchEvent("touchmove", [moveTouch], [moveTouch], baseMs + durationMs * ratio),
    );
  }
  const endTouch = makeTouch(input.target, input.toX, input.toY);
  input.target.dispatchEvent(
    makeTimedTouchEvent("touchend", [], [endTouch], baseMs + durationMs),
  );
}

function defineScrollWidthMetrics(
  element: HTMLElement,
  clientWidth: number,
  scrollWidth: number,
): void {
  Object.defineProperty(element, "clientWidth", { configurable: true, value: clientWidth });
  Object.defineProperty(element, "scrollWidth", { configurable: true, value: scrollWidth });
}

function SwipeStageHarness(props: {
  readonly enabled: boolean;
  readonly onOpenDrawer: () => void;
}): ReactElement {
  const stageRef = useRef<HTMLDivElement>(null);
  useSwipeOpenDrawer({
    containerRef: stageRef,
    enabled: props.enabled,
    onOpenDrawer: props.onOpenDrawer,
  });

  return (
    <div ref={stageRef} data-testid="stage">
      <p data-testid="plain-text">普通对话消息段落</p>
      <div data-testid="terminal-screen-view">
        <div data-testid="terminal-live-screen">terminal line</div>
      </div>
      <div className="safe-markdown-code-block">
        <pre data-testid="code-pre">const wide = 1;</pre>
      </div>
      <div className="safe-markdown-table-wrap">
        <table>
          <tbody>
            <tr>
              <td data-testid="table-cell">cell</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div data-testid="file-diff-view">
        <div data-testid="diff-line">+added line</div>
      </div>
      <div data-testid="file-diff-group">
        <span data-testid="diff-group-child">diff group</span>
      </div>
      <div data-testid="custom-x-scroll" style={{ overflowX: "auto" }}>
        <span data-testid="custom-x-child">wide strip</span>
      </div>
      <div data-testid="non-overflow-x-auto" style={{ overflowX: "auto" }}>
        <span data-testid="non-overflow-child">fits inline</span>
      </div>
      <textarea data-testid="composer-input" defaultValue="draft" />
      <div data-testid="editable-node" contentEditable="true" suppressContentEditableWarning>editable</div>
      <div data-testid="slider-node" role="slider" aria-valuenow={50} />
      <div data-testid="explicit-ignore" data-base-ui-swipe-ignore="">ignored</div>
    </div>
  );
}

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  cleanup();
});

it("triggers onOpenDrawer for standard right swipe (>= 56px) and fast flick (>= 32px, >= 0.45px/ms)", () => {
  const onOpen = vi.fn();
  render(<SwipeStageHarness enabled onOpenDrawer={onOpen} />);
  const plain = screen.getByTestId("plain-text");

  fireSingleTouchSwipe({
    target: plain,
    fromX: 40,
    fromY: 200,
    toX: 104,
    toY: 204,
    durationMs: 320,
  });
  expect(onOpen).toHaveBeenCalledTimes(1);

  fireSingleTouchSwipe({
    target: plain,
    fromX: 50,
    fromY: 240,
    toX: 86,
    toY: 242,
    durationMs: 60,
  });
  expect(onOpen).toHaveBeenCalledTimes(2);
});

it("ignores slight right movement (< 25px), slow short swipe, left swipe, vertical scroll drift, multi-touch, and touchcancel", () => {
  const onOpen = vi.fn();
  render(<SwipeStageHarness enabled onOpenDrawer={onOpen} />);
  const plain = screen.getByTestId("plain-text");

  // Slight right shift (< 25px)
  fireSingleTouchSwipe({ target: plain, fromX: 100, fromY: 220, toX: 120, toY: 220 });
  // Short slow right shift (36px over 240ms -> 0.15px/ms < 0.45px/ms, < 56px)
  fireSingleTouchSwipe({ target: plain, fromX: 100, fromY: 220, toX: 136, toY: 220, durationMs: 240 });
  // Left swipe
  fireSingleTouchSwipe({ target: plain, fromX: 200, fromY: 220, toX: 90, toY: 220 });
  // Vertical scroll with slight rightward jitter
  fireSingleTouchSwipe({ target: plain, fromX: 160, fromY: 240, toX: 176, toY: 460 });
  // Diagonal drag failing dx > |dy| * 1.5
  fireSingleTouchSwipe({ target: plain, fromX: 80, fromY: 200, toX: 140, toY: 245 });
  expect(onOpen).not.toHaveBeenCalled();

  // Two-finger start
  const t1 = makeTouch(plain, 40, 180, 1);
  const t2 = makeTouch(plain, 90, 180, 2);
  plain.dispatchEvent(makeTimedTouchEvent("touchstart", [t1, t2], [t1, t2], 1_000));
  const t1Moved = makeTouch(plain, 160, 180, 1);
  const t2Moved = makeTouch(plain, 210, 180, 2);
  plain.dispatchEvent(makeTimedTouchEvent("touchmove", [t1Moved, t2Moved], [t1Moved], 1_080));
  plain.dispatchEvent(makeTimedTouchEvent("touchend", [], [t1Moved], 1_120));
  expect(onOpen).not.toHaveBeenCalled();

  // Second finger joins mid-gesture
  plain.dispatchEvent(makeTimedTouchEvent("touchstart", [t1], [t1], 2_000));
  plain.dispatchEvent(makeTimedTouchEvent("touchmove", [makeTouch(plain, 70, 180, 1)], [t1], 2_040));
  plain.dispatchEvent(makeTimedTouchEvent("touchmove", [t1Moved, t2Moved], [t2Moved], 2_080));
  plain.dispatchEvent(makeTimedTouchEvent("touchend", [], [t1Moved], 2_120));
  expect(onOpen).not.toHaveBeenCalled();

  // touchcancel aborts active swipe
  plain.dispatchEvent(makeTimedTouchEvent("touchstart", [t1], [t1], 3_000));
  plain.dispatchEvent(makeTimedTouchEvent("touchmove", [t1Moved], [t1Moved], 3_060));
  plain.dispatchEvent(makeTimedTouchEvent("touchcancel", [], [t1Moved], 3_090));
  plain.dispatchEvent(makeTimedTouchEvent("touchend", [], [t1Moved], 3_110));
  expect(onOpen).not.toHaveBeenCalled();
});

it("ignores swipes starting in terminal screen, code blocks, tables, file diffs, horizontal scrollers, and interactive controls", () => {
  const onOpen = vi.fn();
  render(<SwipeStageHarness enabled onOpenDrawer={onOpen} />);

  defineScrollWidthMetrics(screen.getByTestId("custom-x-scroll"), 240, 620);
  defineScrollWidthMetrics(screen.getByTestId("non-overflow-x-auto"), 240, 240);

  const blockedTestIds = [
    "terminal-live-screen",
    "terminal-screen-view",
    "code-pre",
    "table-cell",
    "diff-line",
    "diff-group-child",
    "custom-x-child",
    "composer-input",
    "editable-node",
    "slider-node",
    "explicit-ignore",
  ] as const;

  for (const testId of blockedTestIds) {
    fireSingleTouchSwipe({
      target: screen.getByTestId(testId),
      fromX: 40,
      fromY: 180,
      toX: 160,
      toY: 182,
    });
  }
  expect(onOpen).not.toHaveBeenCalled();

  // Non-overflowing overflow-x:auto ancestor (scrollWidth <= clientWidth + 1) still permits swipe
  fireSingleTouchSwipe({
    target: screen.getByTestId("non-overflow-child"),
    fromX: 40,
    fromY: 180,
    toX: 160,
    toY: 182,
  });
  expect(onOpen).toHaveBeenCalledTimes(1);
});

it("ignores swipes when non-collapsed text selection exists or visible menu/dialog/listbox overlay is open", () => {
  const onOpen = vi.fn();
  render(<SwipeStageHarness enabled onOpenDrawer={onOpen} />);
  const plain = screen.getByTestId("plain-text");

  // Active text selection blocks swipe (protects U19 quote selection)
  const range = document.createRange();
  range.selectNodeContents(plain);
  const sel = document.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  expect(sel?.isCollapsed).toBe(false);
  fireSingleTouchSwipe({ target: plain, fromX: 40, fromY: 180, toX: 160, toY: 180 });
  expect(onOpen).not.toHaveBeenCalled();

  sel?.removeAllRanges();

  let allowedCount = 0;
  for (const role of ["menu", "dialog", "alertdialog", "listbox"] as const) {
    const overlay = document.createElement("div");
    overlay.setAttribute("role", role);
    document.body.appendChild(overlay);
    fireSingleTouchSwipe({ target: plain, fromX: 40, fromY: 180, toX: 160, toY: 180 });
    expect(onOpen).toHaveBeenCalledTimes(allowedCount);

    // Closed overlay with data-closed does not block swipe
    overlay.setAttribute("data-closed", "");
    fireSingleTouchSwipe({ target: plain, fromX: 40, fromY: 180, toX: 160, toY: 180 });
    allowedCount += 1;
    expect(onOpen).toHaveBeenCalledTimes(allowedCount);
    overlay.remove();
  }
});

it("does not trigger when disabled (desktop wide viewport or drawer open) and cleans up all listeners on unmount", () => {
  const onOpen = vi.fn();
  const addSpy = vi.spyOn(HTMLElement.prototype, "addEventListener");
  const removeSpy = vi.spyOn(HTMLElement.prototype, "removeEventListener");

  const { rerender, unmount } = render(
    <SwipeStageHarness enabled={false} onOpenDrawer={onOpen} />,
  );
  const plain = screen.getByTestId("plain-text");
  fireSingleTouchSwipe({ target: plain, fromX: 40, fromY: 180, toX: 160, toY: 180 });
  expect(onOpen).not.toHaveBeenCalled();

  rerender(<SwipeStageHarness enabled onOpenDrawer={onOpen} />);
  const touchEventNames = ["touchstart", "touchmove", "touchend", "touchcancel"] as const;
  for (const eventName of touchEventNames) {
    expect(addSpy.mock.calls.some((call) => call[0] === eventName)).toBe(true);
  }

  unmount();
  for (const eventName of touchEventNames) {
    expect(removeSpy.mock.calls.some((call) => call[0] === eventName)).toBe(true);
  }
  fireSingleTouchSwipe({ target: plain, fromX: 40, fromY: 180, toX: 160, toY: 180 });
  expect(onOpen).not.toHaveBeenCalled();
});
