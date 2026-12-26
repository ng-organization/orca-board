// @vitest-environment happy-dom
import { PendingQuestionSchema } from "@orca-board/contract";
import { act, cleanup, render, screen } from "@testing-library/react";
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

const SIX_LINE_COMMAND = "line1\nline2\nline3\nline4\nline5\nline6";

function makeQuestion(body: { readonly command: string | null; readonly inputPreview: string | null } = { command: SIX_LINE_COMMAND, inputPreview: null }) {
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
      command: body.command,
      inputPreview: body.inputPreview,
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
    const allowBtn = screen.getByTestId(`question-allow-once-${QUESTION_ID}`);
    expect({ hidden: allowBtn.hidden, display: allowBtn.style.display }).toEqual({ hidden: false, display: "" });
  } finally {
    restore();
  }
});

it("拦住以后还没重画又露够了：允许按钮马上放开，重画以后也还在", async () => {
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
    const readAllow = () => {
      const btn = screen.getByTestId(`question-allow-once-${QUESTION_ID}`);
      return {
        hidden: btn.hidden,
        ariaHidden: btn.getAttribute("aria-hidden"),
        display: btn.style.display,
        pointerEvents: btn.style.pointerEvents,
      };
    };
    const triggerAll = (): void => {
      for (const observer of FakeResizeObserver.instances) observer.trigger();
    };
    layout.laidOut = true;
    triggerAll();
    expect(readAllow().hidden, "前提：先被拦住").toBe(true);
    layout.boxHeight = 160;
    triggerAll();
    const open = { hidden: false, ariaHidden: null, display: "", pointerEvents: "" };
    expect(readAllow()).toEqual(open);
    await act(async () => Promise.resolve());
    expect(readAllow()).toEqual(open);
  } finally {
    restore();
  }
});

const FIELDS_ONLY = {
  command: null,
  inputPreview: JSON.stringify({ file_path: "/workspace/release/deploy.ts", content: "a\nb\nc\nd\ne" }),
};

it.each([
  { label: "原文框量出来高是 0", body: undefined, boxHeight: 0, damage: () => undefined },
  {
    label: "该有正文、框却不在",
    body: undefined,
    boxHeight: 160,
    damage: (box: HTMLElement) => { box.hidden = true; },
  },
  {
    label: "量的时候抛错",
    body: undefined,
    boxHeight: 160,
    damage: (box: HTMLElement) => {
      box.getBoundingClientRect = () => { throw new Error("measure failed"); };
    },
  },
  {
    label: "分项框里找不到值",
    body: FIELDS_ONLY,
    boxHeight: 160,
    damage: (box: HTMLElement) => {
      for (const el of box.querySelectorAll("[data-field-value]")) el.removeAttribute("data-field-value");
    },
  },
])("卡已经排版，$label：不给点允许", async ({ body, boxHeight, damage }) => {
  const layout = { laidOut: false, boxHeight };
  const restore = stubLayoutGeometry(layout);
  try {
    const question = makeQuestion(body);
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
    expect(screen.queryByTestId(`question-allow-once-${QUESTION_ID}`), "前提：还没排版时不判").not.toBeNull();
    damage(screen.getByTestId("question-command-text"));
    layout.laidOut = true;
    await act(async () => {
      for (const observer of FakeResizeObserver.instances) observer.trigger();
      await Promise.resolve();
    });
    expect(screen.queryByTestId(`question-allow-once-${QUESTION_ID}`)).toBeNull();
    expect(screen.getByTestId("approval-clipped-notice")).not.toBeNull();
  } finally {
    restore();
  }
});
