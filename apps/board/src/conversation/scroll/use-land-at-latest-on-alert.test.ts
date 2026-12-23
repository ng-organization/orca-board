// @vitest-environment happy-dom
import { AgentIdSchema } from "@orca-board/contract";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { questionFocus } from "../../questions/question-focus.ts";
import { useLandAtLatestOnAlert } from "./use-land-at-latest-on-alert.ts";

const LATEST = 900;
const FRAME_MS = 16;

beforeEach(() => { vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] }); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function openList() {
  const list = document.createElement("div");
  const jumpToLatest = vi.fn(() => { list.scrollTop = LATEST; });
  const view = renderHook(() => { useLandAtLatestOnAlert({ current: list }, jumpToLatest); });
  return {
    list, jumpToLatest, unmount: view.unmount,
    tapAlert: () => { questionFocus.followAlert({ agentId: AgentIdSchema.parse("m1:t1"), focus: "waiting", questionId: null }); },
    /** 惯性又把列表带走一截。 */
    coast: () => {
      list.scrollTop -= 30;
      vi.advanceTimersByTime(FRAME_MS);
    },
    held: () => list.style.overflowY === "hidden",
  };
}

it("惯性还在走就一直拉回最新处，停稳了才放开", () => {
  const { list, tapAlert, coast, held } = openList();
  tapAlert();
  for (let frame = 0; frame < 5; frame += 1) {
    coast();
    expect([list.scrollTop, held()]).toEqual([LATEST, true]);
  }
  vi.advanceTimersByTime(FRAME_MS * 4);

  expect([list.scrollTop, held()]).toEqual([LATEST, false]);
});

it.each(["touchstart", "pointerdown", "wheel"])("人又伸手去滑（%s）：马上放开，不再往下拉", (hand) => {
  const { list, jumpToLatest, tapAlert, coast, held } = openList();
  tapAlert();
  list.dispatchEvent(new Event(hand));
  expect(held()).toBe(false);
  jumpToLatest.mockClear();
  coast();

  expect(jumpToLatest).not.toHaveBeenCalled();
  expect(list.scrollTop).toBe(LATEST - 30);
});

it("中途换 AI、对话卸掉：样式还原，不再往下拉", () => {
  const { list, tapAlert, coast, held, unmount } = openList();
  tapAlert();
  unmount();
  expect(held()).toBe(false);
  coast();

  expect(list.scrollTop).toBe(LATEST - 30);
});

it("一直停不下来也不会一直按着", () => {
  const { tapAlert, coast, held } = openList();
  tapAlert();
  for (let frame = 0; frame < 30; frame += 1) coast();

  expect(held()).toBe(false);
});
