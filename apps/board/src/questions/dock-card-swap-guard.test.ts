// @vitest-environment happy-dom
import { AgentIdSchema, type AgentId, type PendingQuestion } from "@orca-board/contract";
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { useDockCardSwapGuard } from "./dock-card-swap-guard.ts";

const AGENT_ONE = AgentIdSchema.parse("m1:t1");
const AGENT_TWO = AgentIdSchema.parse("m1:t2");

interface QueuedFrame {
  readonly id: number;
  readonly callback: FrameRequestCallback;
}

interface ControlledFrameEnv {
  nowMs: number;
  visibility: DocumentVisibilityState;
  nextFrameId: number;
  pending: Map<number, QueuedFrame>;
  snapshotPending: () => QueuedFrame[];
  runFrames: (frames: readonly QueuedFrame[]) => void;
  flushNextFrameWave: () => number;
  flushTwoFrameWaves: () => void;
}

function makeApprovalQuestion(
  agentId: AgentId,
  id: string,
  command: string,
): PendingQuestion {
  return {
    id,
    questionNumber: 1,
    source: "hook",
    answerableOnBoard: true,
    kind: "approval",
    agentId,
    agentName: "worker",
    provider: "claude_code",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    projectName: "orca-board",
    isWorkerRole: false,
    askedAt: "2026-12-26T10:00:00.000Z",
    approval: {
      toolName: "Bash",
      summary: `Run ${command}`,
      command,
      inputPreview: null,
      suggestions: [],
    },
  };
}

function GuardHarness({
  agentId,
  question,
  onAction,
}: {
  readonly agentId: AgentId;
  readonly question: PendingQuestion | null;
  readonly onAction: () => void;
}) {
  const guard = useDockCardSwapGuard(agentId, question);
  return createElement(
    "div",
    guard,
    createElement(
      "button",
      { type: "button", "data-testid": "guard-action", onClick: onAction },
      "Allow",
    ),
  );
}

function setupControlledEnv(): ControlledFrameEnv {
  const env: ControlledFrameEnv = {
    nowMs: 1_000,
    visibility: "visible",
    nextFrameId: 1,
    pending: new Map(),
    snapshotPending: () => [...env.pending.values()],
    runFrames: (frames) => {
      act(() => {
        for (const frame of frames) {
          env.pending.delete(frame.id);
          frame.callback(env.nowMs);
        }
      });
    },
    flushNextFrameWave: () => {
      const wave = [...env.pending.values()];
      if (wave.length === 0) return 0;
      env.runFrames(wave);
      return wave.length;
    },
    flushTwoFrameWaves: () => {
      env.flushNextFrameWave();
      env.flushNextFrameWave();
    },
  };
  return env;
}

function pressPointerAndClick(
  button: HTMLElement,
  timeStamp: number,
  onAction: ReturnType<typeof vi.fn<() => void>>,
): { readonly blocked: boolean } {
  const before = onAction.mock.calls.length;
  const pointerDown = new Event("pointerdown", { bubbles: true, cancelable: true });
  Object.defineProperty(pointerDown, "button", { configurable: true, value: 0 });
  Object.defineProperty(pointerDown, "timeStamp", { configurable: true, value: timeStamp });
  act(() => {
    button.dispatchEvent(pointerDown);
  });

  const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
  Object.defineProperty(clickEvent, "pointerType", { configurable: true, value: "touch" });
  Object.defineProperty(clickEvent, "timeStamp", { configurable: true, value: timeStamp });
  act(() => {
    button.dispatchEvent(clickEvent);
  });

  const after = onAction.mock.calls.length;
  return { blocked: clickEvent.defaultPrevented && after === before };
}

function pressKeyAndVirtualClick(
  button: HTMLElement,
  key: string,
  timeStamp: number,
  onAction: ReturnType<typeof vi.fn<() => void>>,
): { readonly blocked: boolean } {
  const before = onAction.mock.calls.length;
  const keyDown = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  act(() => {
    button.dispatchEvent(keyDown);
  });

  const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 });
  Object.defineProperty(clickEvent, "pointerType", { configurable: true, value: "" });
  Object.defineProperty(clickEvent, "timeStamp", { configurable: true, value: timeStamp });
  act(() => {
    button.dispatchEvent(clickEvent);
  });

  const after = onAction.mock.calls.length;
  return { blocked: clickEvent.defaultPrevented || after === before };
}

function renderGuard(
  agentId: AgentId,
  question: PendingQuestion | null,
  onAction: () => void,
) {
  return render(createElement(GuardHarness, { agentId, question, onAction }));
}

describe("useDockCardSwapGuard（受控双帧与单调时钟）", () => {
  let env: ControlledFrameEnv;
  let originalVisibilityDescriptor: PropertyDescriptor | undefined;
  let perfSpy: MockInstance<() => number> | null = null;
  let rafSpy: MockInstance<(callback: FrameRequestCallback) => number> | null = null;
  let cafSpy: MockInstance<(handle: number) => void> | null = null;

  beforeEach(() => {
    env = setupControlledEnv();
    originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => env.visibility,
    });
    perfSpy = vi.spyOn(performance, "now").mockImplementation(() => env.nowMs);
    rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = env.nextFrameId;
      env.nextFrameId += 1;
      env.pending.set(id, { id, callback: cb });
      return id;
    });
    cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      env.pending.delete(id);
    });
  });

  afterEach(() => {
    cleanup();
    cafSpy?.mockRestore();
    cafSpy = null;
    rafSpy?.mockRestore();
    rafSpy = null;
    perfSpy?.mockRestore();
    perfSpy = null;
    if (originalVisibilityDescriptor !== undefined) {
      Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
    }
  });

  it("画出来以前换第三张：卡 B 的旧两帧先跑完不能提前放行卡 C，等卡 C 自己的两帧跑完再满 500ms 才放行", () => {
    const onAction = vi.fn<() => void>();
    const cardA = makeApprovalQuestion(AGENT_ONE, "q:card_a", "pnpm step-a");
    const cardB = makeApprovalQuestion(AGENT_ONE, "q:card_b", "pnpm step-b");
    const cardC = makeApprovalQuestion(AGENT_ONE, "q:card_c", "pnpm step-c");

    const { rerender } = renderGuard(AGENT_ONE, cardA, onAction);
    const button = screen.getByTestId("guard-action");

    rerender(createElement(GuardHarness, { agentId: AGENT_ONE, question: cardB, onAction }));
    const staleBFirstWave = env.snapshotPending();

    env.nowMs = 1_050;
    rerender(createElement(GuardHarness, { agentId: AGENT_ONE, question: cardC, onAction }));
    const cFirstWave = env.snapshotPending();

    const beforeStaleIds = new Set(env.pending.keys());
    env.runFrames(staleBFirstWave);
    const staleBSecondWave = env.snapshotPending().filter((frame) => !beforeStaleIds.has(frame.id));
    env.runFrames(staleBSecondWave);

    env.nowMs = 1_600;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(true);

    env.nowMs = 2_000;
    env.runFrames(cFirstWave);
    env.flushNextFrameWave();
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(true);

    env.nowMs = 2_499;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(true);

    env.nowMs = 2_999;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(false);
  });

  it("画出来以前切到别的 AI 再切回来：旧帧不能提前放行，切回 AI-1 看到的头一张一出现就能点", () => {
    const onAction = vi.fn<() => void>();
    const cardA = makeApprovalQuestion(AGENT_ONE, "q:a1_card_a", "pnpm a1-a");
    const cardB = makeApprovalQuestion(AGENT_ONE, "q:a1_card_b", "pnpm a1-b");
    const agentTwoFirst = makeApprovalQuestion(AGENT_TWO, "q:a2_card_1", "pnpm a2-1");

    const { rerender } = renderGuard(AGENT_ONE, cardA, onAction);
    const button = screen.getByTestId("guard-action");

    rerender(createElement(GuardHarness, { agentId: AGENT_ONE, question: cardB, onAction }));
    const staleBFirstWave = env.snapshotPending();

    env.nowMs = 1_050;
    rerender(createElement(GuardHarness, { agentId: AGENT_TWO, question: agentTwoFirst, onAction }));
    env.runFrames(staleBFirstWave);
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(false);

    env.nowMs = 1_100;
    rerender(createElement(GuardHarness, { agentId: AGENT_ONE, question: cardB, onAction }));
    env.runFrames(staleBFirstWave);
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(false);
  });

  it("页面在后台时换卡：rAF 暂停期间点了不算，回到前台跑完两帧后先不能点，满 500ms 才放行", () => {
    const onAction = vi.fn<() => void>();
    const cardA = makeApprovalQuestion(AGENT_ONE, "q:bg_a", "pnpm bg-a");
    const cardB = makeApprovalQuestion(AGENT_ONE, "q:bg_b", "pnpm bg-b");

    const { rerender } = renderGuard(AGENT_ONE, cardA, onAction);
    const button = screen.getByTestId("guard-action");

    env.visibility = "hidden";
    rerender(createElement(GuardHarness, { agentId: AGENT_ONE, question: cardB, onAction }));

    env.nowMs = 1_200;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(true);

    env.nowMs = 2_000;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(true);

    env.visibility = "visible";
    env.nowMs = 2_100;
    env.flushTwoFrameWaves();
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(true);

    env.nowMs = 2_599;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(true);

    env.nowMs = 3_099;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(false);
  });

  it("不连点时两帧跑完满 500ms 放行，连点则会把保护期往后延 500ms", () => {
    const onAction = vi.fn<() => void>();
    const cardA = makeApprovalQuestion(AGENT_ONE, "q:burst_a", "pnpm burst-a");
    const cardB = makeApprovalQuestion(AGENT_ONE, "q:burst_b", "pnpm burst-b");
    const cardC = makeApprovalQuestion(AGENT_ONE, "q:burst_c", "pnpm burst-c");

    const { rerender } = renderGuard(AGENT_ONE, cardA, onAction);
    const button = screen.getByTestId("guard-action");

    rerender(createElement(GuardHarness, { agentId: AGENT_ONE, question: cardB, onAction }));
    env.flushTwoFrameWaves();

    env.nowMs = 1_500;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(false);

    rerender(createElement(GuardHarness, { agentId: AGENT_ONE, question: cardC, onAction }));
    env.nowMs = 2_000;
    env.flushTwoFrameWaves();

    env.nowMs = 2_499;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(true);

    env.nowMs = 2_500;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(true);

    env.nowMs = 2_999;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(true);

    env.nowMs = 3_499;
    expect(pressPointerAndClick(button, env.nowMs, onAction).blocked).toBe(false);
  });

  it("按下的时刻在画出来以前或画出来 500ms 以内、排队到 500ms 以后才处理的点击不算，按下的时刻满 500ms 的才算", () => {
    const onAction = vi.fn<() => void>();
    const cardA = makeApprovalQuestion(AGENT_ONE, "q:queued_a", "pnpm queued-a");
    const cardB = makeApprovalQuestion(AGENT_ONE, "q:queued_b", "pnpm queued-b");

    const { rerender } = renderGuard(AGENT_ONE, cardA, onAction);
    const button = screen.getByTestId("guard-action");

    rerender(createElement(GuardHarness, { agentId: AGENT_ONE, question: cardB, onAction }));
    env.nowMs = 2_000;
    env.flushTwoFrameWaves();

    env.nowMs = 2_900;
    expect(pressPointerAndClick(button, 1_900, onAction).blocked).toBe(true);
    expect(pressPointerAndClick(button, 2_100, onAction).blocked).toBe(true);
    expect(pressPointerAndClick(button, 2_700, onAction).blocked).toBe(false);
  });

  it("画出来以前按回车或空格（detail: 0 虚拟点击）照常生效，不被拦截", () => {
    const onAction = vi.fn<() => void>();
    const cardA = makeApprovalQuestion(AGENT_ONE, "q:kbd_a", "pnpm kbd-a");
    const cardB = makeApprovalQuestion(AGENT_ONE, "q:kbd_b", "pnpm kbd-b");

    const { rerender } = renderGuard(AGENT_ONE, cardA, onAction);
    const button = screen.getByTestId("guard-action");

    rerender(createElement(GuardHarness, { agentId: AGENT_ONE, question: cardB, onAction }));

    expect(pressKeyAndVirtualClick(button, "Enter", env.nowMs, onAction).blocked).toBe(false);
    expect(pressKeyAndVirtualClick(button, " ", env.nowMs, onAction).blocked).toBe(false);
  });
});
