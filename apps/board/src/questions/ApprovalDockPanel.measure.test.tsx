// @vitest-environment happy-dom
import { PendingQuestionSchema } from "@orca-board/contract";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApprovalDockPanel } from "./ApprovalDockPanel.tsx";

const QUESTION_ID = "q:measure_sync_01";

class FakeResizeObserver {
  private readonly cb: ResizeObserverCallback;
  static instances: FakeResizeObserver[] = [];

  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    FakeResizeObserver.instances.push(this);
  }

  observe(): void {
    return;
  }

  unobserve(): void {
    return;
  }

  disconnect(): void {
    return;
  }

  trigger(): void {
    this.cb([], this);
  }
}

function makeQuestion() {
  return PendingQuestionSchema.parse({
    id: QUESTION_ID,
    questionNumber: 1,
    source: "hook",
    answerableOnBoard: true,
    kind: "approval",
    agentId: "m1:t2",
    agentName: "hook-agent",
    provider: "claude_code",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    projectName: "orca-board",
    isWorkerRole: false,
    askedAt: "2026-12-26T10:00:00.000Z",
    approval: {
      toolName: "Bash",
      summary: "运行构建脚本",
      command: "line1\nline2\nline3\nline4\nline5\nline6",
      inputPreview: null,
      suggestions: [],
    },
  });
}

function rect(top: number, left: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    top,
    left,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

function stubLayoutGeometry(state: { laidOut: boolean; boxHeight: number }): () => void {
  const protoGetRectDesc = Object.getOwnPropertyDescriptor(Element.prototype, "getBoundingClientRect");
  const scrollHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
  const clientHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  const origRO = globalThis.ResizeObserver;
  FakeResizeObserver.instances = [];
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);

  Object.defineProperty(Element.prototype, "getBoundingClientRect", {
    configurable: true,
    value(this: Element): DOMRect {
      if (!state.laidOut) return rect(0, 0, 0, 0);
      const testId = this.getAttribute("data-testid");
      if (testId === "approval-dock") return rect(0, 0, 400, 300);
      if (testId === `approval-dock-${QUESTION_ID}`) return rect(0, 0, 400, 260);
      if (testId === "question-command-text") return rect(40, 0, 360, state.boxHeight);
      return rect(0, 0, 360, 20);
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement): number {
      return this.getAttribute("data-testid") === "question-command-text" ? 160 : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement): number {
      return this.getAttribute("data-testid") === "question-command-text" ? state.boxHeight : 0;
    },
  });

  return () => {
    if (protoGetRectDesc !== undefined) {
      Object.defineProperty(Element.prototype, "getBoundingClientRect", protoGetRectDesc);
    }
    if (scrollHeightDesc !== undefined) {
      Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeightDesc);
    }
    if (clientHeightDesc !== undefined) {
      Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeightDesc);
    }
    vi.stubGlobal("ResizeObserver", origRO);
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("卡宽高从 0 变成已排版且露不够时，尺寸通知回调返回瞬间允许按钮已不在", () => {
  const layout = { laidOut: false, boxHeight: 30 };
  const restore = stubLayoutGeometry(layout);
  try {
    const question = makeQuestion();
    if (question.approval === undefined) throw new Error("missing approval");
    render(
      <ApprovalDockPanel
        locale="zh-CN"
        question={question}
        detail={question.approval}
        isSubmitting={false}
        quotes={[]}
        onRemoveQuote={() => undefined}
        onSubmitAnswer={() => undefined}
        onOpenTerminal={() => undefined}
      />,
    );
    expect(screen.queryByTestId(`question-allow-once-${QUESTION_ID}`)).not.toBeNull();

    layout.laidOut = true;
    layout.boxHeight = 30;
    for (const observer of FakeResizeObserver.instances) {
      observer.trigger();
    }
    const allowBtn = screen.queryByTestId(`question-allow-once-${QUESTION_ID}`);
    expect(allowBtn === null || (allowBtn.hasAttribute("hidden") && allowBtn.style.display === "none")).toBe(true);
  } finally {
    restore();
  }
});

it("卡宽高从 0 变成已排版且露够时，尺寸通知回调返回瞬间允许按钮在", () => {
  const layout = { laidOut: false, boxHeight: 160 };
  const restore = stubLayoutGeometry(layout);
  try {
    const question = makeQuestion();
    if (question.approval === undefined) throw new Error("missing approval");
    render(
      <ApprovalDockPanel
        locale="zh-CN"
        question={question}
        detail={question.approval}
        isSubmitting={false}
        quotes={[]}
        onRemoveQuote={() => undefined}
        onSubmitAnswer={() => undefined}
        onOpenTerminal={() => undefined}
      />,
    );
    layout.laidOut = true;
    layout.boxHeight = 160;
    for (const observer of FakeResizeObserver.instances) {
      observer.trigger();
    }
    expect(screen.queryByTestId(`question-allow-once-${QUESTION_ID}`)).not.toBeNull();
  } finally {
    restore();
  }
});
