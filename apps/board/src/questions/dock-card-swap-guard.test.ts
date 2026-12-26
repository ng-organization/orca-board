// @vitest-environment happy-dom
import type { AgentId, PendingQuestion } from "@orca-board/contract";
import { act, renderHook } from "@testing-library/react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useDockCardSwapGuard,
  type DockCardSwapGuardHandlers,
} from "./dock-card-swap-guard.ts";

const AGENT_ONE = "m1:t1" as AgentId;
const AGENT_TWO = "m1:t2" as AgentId;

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

function makePointerEvent(timeStamp: number): ReactPointerEvent<HTMLElement> {
  const nativeEvent = new Event("pointerdown", { bubbles: true, cancelable: true });
  Object.defineProperty(nativeEvent, "timeStamp", { configurable: true, value: timeStamp });
  const stub = {
    button: 0,
    nativeEvent,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
  return stub as Partial<ReactPointerEvent<HTMLElement>> as ReactPointerEvent<HTMLElement>;
}

function makeClickEvent(
  timeStamp: number,
  detail: number,
  pointerType: string,
): ReactMouseEvent<HTMLElement> {
  const nativeEvent = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(nativeEvent, "timeStamp", { configurable: true, value: timeStamp });
  Object.defineProperty(nativeEvent, "pointerType", { configurable: true, value: pointerType });
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();
  const stub = {
    detail,
    nativeEvent,
    preventDefault,
    stopPropagation,
  };
  return stub as Partial<ReactMouseEvent<HTMLElement>> as ReactMouseEvent<HTMLElement>;
}

function makeKeyDownEvent(key: string): ReactKeyboardEvent<HTMLElement> {
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();
  const stub = {
    key,
    preventDefault,
    stopPropagation,
  };
  return stub as Partial<ReactKeyboardEvent<HTMLElement>> as ReactKeyboardEvent<HTMLElement>;
}

function pressPointerAndClick(
  handlers: DockCardSwapGuardHandlers,
  timeStamp: number,
): { readonly blocked: boolean } {
  const pointerEvent = makePointerEvent(timeStamp);
  const clickEvent = makeClickEvent(timeStamp, 1, "touch");
  handlers.onPointerDownCapture(pointerEvent);
  handlers.onClickCapture(clickEvent);
  const preventCalled = vi.mocked(clickEvent.preventDefault).mock.calls.length > 0;
  const stopCalled = vi.mocked(clickEvent.stopPropagation).mock.calls.length > 0;
  return { blocked: preventCalled && stopCalled };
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

describe("useDockCardSwapGuard（受控双帧与单调时钟）", () => {
  let env: ControlledFrameEnv;
  let originalVisibilityDescriptor: PropertyDescriptor | undefined;
  let perfSpy: ReturnType<typeof vi.spyOn>;
  let rafSpy: ReturnType<typeof vi.spyOn>;
  let cafSpy: ReturnType<typeof vi.spyOn>;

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
    cafSpy.mockRestore();
    rafSpy.mockRestore();
    perfSpy.mockRestore();
    if (originalVisibilityDescriptor !== undefined) {
      Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
    }
  });

  it("画出来以前换第三张：卡 B 的旧两帧先跑完不能提前放行卡 C，等卡 C 自己的两帧跑完再满 500ms 才放行", () => {
    const cardA = makeApprovalQuestion(AGENT_ONE, "q:card_a", "pnpm step-a");
    const cardB = makeApprovalQuestion(AGENT_ONE, "q:card_b", "pnpm step-b");
    const cardC = makeApprovalQuestion(AGENT_ONE, "q:card_c", "pnpm step-c");

    const { result, rerender } = renderHook(
      ({ agentId, question }: { readonly agentId: AgentId; readonly question: PendingQuestion | null }) =>
        useDockCardSwapGuard(agentId, question),
      { initialProps: { agentId: AGENT_ONE, question: cardA } },
    );

    rerender({ agentId: AGENT_ONE, question: cardB });
    const staleBFirstWave = env.snapshotPending();

    env.nowMs = 1_050;
    rerender({ agentId: AGENT_ONE, question: cardC });
    const cFirstWave = env.snapshotPending();

    const beforeStaleIds = new Set(env.pending.keys());
    env.runFrames(staleBFirstWave);
    const staleBSecondWave = env.snapshotPending().filter((frame) => !beforeStaleIds.has(frame.id));
    env.runFrames(staleBSecondWave);

    env.nowMs = 1_600;
    expect(pressPointerAndClick(result.current, env.nowMs).blocked).toBe(true);

    env.nowMs = 2_000;
    env.runFrames(cFirstWave);
    env.flushNextFrameWave();
    expect(pressPointerAndClick(result.current, env.nowMs).blocked).toBe(true);

    env.nowMs = 2_499;
    expect(pressPointerAndClick(result.current, env.nowMs).blocked).toBe(true);

    env.nowMs = 2_500;
    expect(pressPointerAndClick(result.current, env.nowMs).blocked).toBe(false);
  });

  it("画出来以前切到别的 AI 再切回来：旧帧不能提前放行，切回 AI-1 看到的头一张一出现就能点", () => {
    const cardA = makeApprovalQuestion(AGENT_ONE, "q:a1_card_a", "pnpm a1-a");
    const cardB = makeApprovalQuestion(AGENT_ONE, "q:a1_card_b", "pnpm a1-b");
    const agentTwoFirst = makeApprovalQuestion(AGENT_TWO, "q:a2_card_1", "pnpm a2-1");

    const { result, rerender } = renderHook(
      ({ agentId, question }: { readonly agentId: AgentId; readonly question: PendingQuestion | null }) =>
        useDockCardSwapGuard(agentId, question),
      { initialProps: { agentId: AGENT_ONE, question: cardA } },
    );

    rerender({ agentId: AGENT_ONE, question: cardB });
    const staleBFirstWave = env.snapshotPending();

    env.nowMs = 1_050;
    rerender({ agentId: AGENT_TWO, question: agentTwoFirst });
    env.runFrames(staleBFirstWave);
    expect(pressPointerAndClick(result.current, env.nowMs).blocked).toBe(false);

    env.nowMs = 1_100;
    rerender({ agentId: AGENT_ONE, question: cardB });
    env.runFrames(staleBFirstWave);
    expect(pressPointerAndClick(result.current, env.nowMs).blocked).toBe(false);
  });

  it("页面在后台时换卡：rAF 暂停期间点了不算，回到前台跑完两帧后先不能点，满 500ms 才放行", () => {
    const cardA = makeApprovalQuestion(AGENT_ONE, "q:bg_a", "pnpm bg-a");
    const cardB = makeApprovalQuestion(AGENT_ONE, "q:bg_b", "pnpm bg-b");

    const { result, rerender } = renderHook(
      ({ agentId, question }: { readonly agentId: AgentId; readonly question: PendingQuestion | null }) =>
        useDockCardSwapGuard(agentId, question),
      { initialProps: { agentId: AGENT_ONE, question: cardA } },
    );

    env.visibility = "hidden";
    rerender({ agentId: AGENT_ONE, question: cardB });

    env.nowMs = 1_200;
    expect(pressPointerAndClick(result.current, env.nowMs).blocked).toBe(true);

    env.nowMs = 2_000;
    expect(pressPointerAndClick(result.current, env.nowMs).blocked).toBe(true);

    env.visibility = "visible";
    env.nowMs = 2_100;
    env.flushTwoFrameWaves();
    expect(pressPointerAndClick(result.current, env.nowMs).blocked).toBe(true);

    env.nowMs = 2_599;
    expect(pressPointerAndClick(result.current, env.nowMs).blocked).toBe(true);

    env.nowMs = 2_600;
    expect(pressPointerAndClick(result.current, env.nowMs).blocked).toBe(false);
  });

  it("画出来以前按回车或空格（detail: 0 虚拟点击）照常生效，不被拦截", () => {
    const cardA = makeApprovalQuestion(AGENT_ONE, "q:kbd_a", "pnpm kbd-a");
    const cardB = makeApprovalQuestion(AGENT_ONE, "q:kbd_b", "pnpm kbd-b");

    const { result, rerender } = renderHook(
      ({ agentId, question }: { readonly agentId: AgentId; readonly question: PendingQuestion | null }) =>
        useDockCardSwapGuard(agentId, question),
      { initialProps: { agentId: AGENT_ONE, question: cardA } },
    );

    rerender({ agentId: AGENT_ONE, question: cardB });

    const enterKeyEvent = makeKeyDownEvent("Enter");
    const enterClickEvent = makeClickEvent(env.nowMs, 0, "");
    result.current.onKeyDownCapture(enterKeyEvent);
    result.current.onClickCapture(enterClickEvent);
    expect(vi.mocked(enterClickEvent.preventDefault)).not.toHaveBeenCalled();
    expect(vi.mocked(enterClickEvent.stopPropagation)).not.toHaveBeenCalled();

    const spaceKeyEvent = makeKeyDownEvent(" ");
    const spaceClickEvent = makeClickEvent(env.nowMs, 0, "");
    result.current.onKeyDownCapture(spaceKeyEvent);
    result.current.onClickCapture(spaceClickEvent);
    expect(vi.mocked(spaceClickEvent.preventDefault)).not.toHaveBeenCalled();
    expect(vi.mocked(spaceClickEvent.stopPropagation)).not.toHaveBeenCalled();
  });
});
