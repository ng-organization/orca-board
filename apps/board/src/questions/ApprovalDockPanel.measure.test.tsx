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

const FIELD_LINE_HEIGHT_PX = 20;
const FIELD_BOX_TOP_PX = 40;

interface BrokenValueHeight {
  readonly key: string;
  readonly height: number;
}

interface FieldLineSpanLayout {
  readonly span: Element;
  readonly top: number;
  readonly height: number;
}

function layoutFieldSpans(box: Element, brokenValue: BrokenValueHeight | null): {
  readonly bySpan: Map<Element, FieldLineSpanLayout>;
  readonly fieldBottomByKey: Map<string, number>;
  readonly byValue: Map<Element, { readonly top: number; readonly height: number }>;
} {
  const byValue = new Map<Element, { readonly top: number; readonly height: number }>();
  const bySpan = new Map<Element, FieldLineSpanLayout>();
  const fieldBottomByKey = new Map<string, number>();
  let cursorTop = FIELD_BOX_TOP_PX;

  const fields = [...box.querySelectorAll(":scope > [data-field-key]")].filter(
    (el) => el.getAttribute("data-field-key") !== "file_path",
  );
  for (const field of fields) {
    const valueEl = field.querySelector('[data-field-value="true"]');
    if (valueEl === null) continue;
    const spans = [...valueEl.children].filter((child) => child.tagName === "SPAN");
    const lastIdx = spans.length - 1;
    const valueTop = cursorTop;
    let fieldBottom = cursorTop;
    for (const [idx, span] of spans.entries()) {
      const isTrailingEmpty = idx === lastIdx && span.textContent.length === 0;
      const height = isTrailingEmpty ? 0 : FIELD_LINE_HEIGHT_PX;
      bySpan.set(span, { span, top: cursorTop, height });
      cursorTop += height;
      fieldBottom = cursorTop;
    }
    const key = field.getAttribute("data-field-key");
    const measuredHeight = brokenValue !== null && brokenValue.key === key ? brokenValue.height : cursorTop - valueTop;
    byValue.set(valueEl, { top: valueTop, height: measuredHeight });
    if (key !== null) fieldBottomByKey.set(key, fieldBottom);
  }
  return { bySpan, fieldBottomByKey, byValue };
}

function stubFieldsLineGeometry(boxHeight: number, brokenValue: BrokenValueHeight | null): {
  readonly restore: () => void;
} {
  const protoGetRectDesc = Object.getOwnPropertyDescriptor(Element.prototype, "getBoundingClientRect");
  const scrollHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
  const clientHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  const getComputedStyleOrig = globalThis.getComputedStyle;
  const createRangeDesc = Object.getOwnPropertyDescriptor(document, "createRange");
  const origRO = globalThis.ResizeObserver;
  FakeResizeObserver.instances = [];
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);

  const cachedByBox = new WeakMap<Element, ReturnType<typeof layoutFieldSpans>>();
  const getLayout = (el: Element): ReturnType<typeof layoutFieldSpans> | null => {
    const box = el.closest('[data-fields-box="true"]');
    if (box === null) return null;
    const existing = cachedByBox.get(box);
    if (existing !== undefined) return existing;
    const built = layoutFieldSpans(box, brokenValue);
    cachedByBox.set(box, built);
    return built;
  };

  vi.stubGlobal("getComputedStyle", (el: Element) => {
    const base = getComputedStyleOrig.call(globalThis, el);
    return new Proxy(base, {
      get(target, prop) {
        if (prop === "lineHeight") return `${String(FIELD_LINE_HEIGHT_PX)}px`;
        if (prop === "paddingTop" || prop === "paddingBottom") return "0px";
        if (prop === "borderTopWidth" || prop === "borderBottomWidth") return "0px";
        if (prop === "overflowY") {
          return el.getAttribute("data-fields-box") === "true" ? "auto" : "visible";
        }
        const value: unknown = Reflect.get(target, prop, target);
        return value;
      },
    });
  });

  Object.defineProperty(Element.prototype, "getBoundingClientRect", {
    configurable: true,
    value(this: Element): DOMRect {
      const testId = this.getAttribute("data-testid");
      if (testId === "approval-dock") return rect(0, 0, 400, 300);
      if (testId === `approval-dock-${QUESTION_ID}`) return rect(0, 0, 400, 260);
      if (testId === "question-command-text") return rect(FIELD_BOX_TOP_PX, 0, 360, boxHeight);

      const layout = getLayout(this);
      if (layout !== null) {
        const spanLayout = layout.bySpan.get(this);
        if (spanLayout !== undefined) {
          return rect(spanLayout.top, 0, spanLayout.height > 0 ? 360 : 0, spanLayout.height);
        }
        const valueLayout = layout.byValue.get(this);
        if (valueLayout !== undefined) return rect(valueLayout.top, 0, 360, valueLayout.height);
        const key = this.getAttribute("data-field-key");
        if (key !== null) {
          const bottom = layout.fieldBottomByKey.get(key) ?? FIELD_BOX_TOP_PX;
          return rect(FIELD_BOX_TOP_PX, 0, 360, Math.max(0, bottom - FIELD_BOX_TOP_PX));
        }
      }
      return rect(0, 0, 360, 20);
    },
  });

  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement): number {
      return this.getAttribute("data-testid") === "question-command-text" ? 200 : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement): number {
      return this.getAttribute("data-testid") === "question-command-text" ? boxHeight : 0;
    },
  });

  Object.defineProperty(document, "createRange", {
    configurable: true,
    value(this: Document) {
      let selected: Node | null = null;
      return {
        selectNodeContents(node: Node) {
          selected = node;
        },
        setStart(node: Node) {
          selected = node;
        },
        collapse() {
          return;
        },
        getClientRects() {
          if (selected instanceof Element) {
            const layout = getLayout(selected);
            const spanLayout = layout?.bySpan.get(selected);
            if (spanLayout !== undefined && spanLayout.height > 0) {
              return [rect(spanLayout.top, 0, 120, spanLayout.height)];
            }
          }
          return [];
        },
      };
    },
  });

  return {
    restore: () => {
      if (protoGetRectDesc !== undefined) {
        Object.defineProperty(Element.prototype, "getBoundingClientRect", protoGetRectDesc);
      }
      if (scrollHeightDesc !== undefined) {
        Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeightDesc);
      }
      if (clientHeightDesc !== undefined) {
        Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeightDesc);
      }
      if (createRangeDesc !== undefined) {
        Object.defineProperty(document, "createRange", createRangeDesc);
      } else {
        Reflect.deleteProperty(document, "createRange");
      }
      vi.stubGlobal("getComputedStyle", getComputedStyleOrig);
      vi.stubGlobal("ResizeObserver", origRO);
    },
  };
}

function renderFieldsCard(fields: Record<string, string>, boxHeight: number, brokenValue: BrokenValueHeight | null = null): {
  readonly allowVisible: boolean;
  readonly noticeVisible: boolean;
} {
  const stub = stubFieldsLineGeometry(boxHeight, brokenValue);
  try {
    const question = makeQuestion({
      command: null,
      inputPreview: JSON.stringify({ file_path: "/workspace/release/deploy.ts", ...fields }),
    });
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
    return {
      allowVisible: screen.queryByTestId(`question-allow-once-${QUESTION_ID}`) !== null,
      noticeVisible: screen.queryByTestId("approval-clipped-notice") !== null,
    };
  } finally {
    stub.restore();
  }
}

it.each([
  {
    label: "a 加一个换行算 1 行（真露 3.5 行不给点）",
    fields: { old_string: "a\n", new_string: "b\nc\nd\ne\nf" },
    boxHeight: 70,
    expectedAllow: false,
  },
  {
    label: "a 加两个换行算 2 行（真露 3.5 行不给点）",
    fields: { old_string: "a\n\n", new_string: "b\nc\nd\ne" },
    boxHeight: 70,
    expectedAllow: false,
  },
  {
    label: "整串只有一个换行算 1 行（真露 3.5 行不给点）",
    fields: { old_string: "\n", new_string: "b\nc\nd\ne" },
    boxHeight: 70,
    expectedAllow: false,
  },
  {
    label: "没有换行时露满 4 行照旧给点",
    fields: { old_string: "a", new_string: "b\nc\nd\ne" },
    boxHeight: 80,
    expectedAllow: true,
  },
  {
    label: "没有换行时只露 3.5 行照旧不给点",
    fields: { old_string: "a", new_string: "b\nc\nd\ne" },
    boxHeight: 70,
    expectedAllow: false,
  },
  {
    label: "两项以上各有末尾换行时各算各的末尾（真露 4 行照常给点）",
    fields: { old_string: "a\n", new_string: "b\n", extra: "c\nd\ne\nf" },
    boxHeight: 80,
    expectedAllow: true,
  },
  {
    label: "旧内容三行末尾带换行、新内容很长（真露 7 行照常给点）",
    fields: { old_string: "a\nb\nc\n", new_string: "d\ne\nf\ng\nh" },
    boxHeight: 140,
    expectedAllow: true,
  },
  {
    label: "中间的空行照算（a、空行、b、c 正好 4 行给点）",
    fields: { old_string: "a\n\nb", new_string: "c\nd\ne" },
    boxHeight: 80,
    expectedAllow: true,
  },
])("分项值行数判法：$label", ({ fields, boxHeight, expectedAllow }) => {
  const result = renderFieldsCard(fields, boxHeight);
  expect({
    allowVisible: result.allowVisible,
    noticeVisible: result.noticeVisible,
  }).toEqual({
    allowVisible: expectedAllow,
    noticeVisible: !expectedAllow,
  });
});

it.each([
  { label: "只有这一段，高是 0", fields: { content: "a\nb\nc\nd\ne" }, brokenValue: { key: "content", height: 0 } },
  { label: "只有这一段，高不是数", fields: { content: "a\nb\nc\nd\ne" }, brokenValue: { key: "content", height: Number.NaN } },
  { label: "后面还有一段正常的，高是 0", fields: { old_string: "a", new_string: "b\nc" }, brokenValue: { key: "old_string", height: 0 } },
])("分项框里有一段有字却量不出高度（$label）：框再高也不给点允许", ({ fields, brokenValue }) => {
  expect(renderFieldsCard(fields, 200), "前提：高度正常时照常给点").toEqual({ allowVisible: true, noticeVisible: false });
  cleanup();
  expect(renderFieldsCard(fields, 200, brokenValue)).toEqual({ allowVisible: false, noticeVisible: true });
});

it("重新量之前先放开之前藏起来的允许按钮再量：按钮一放出来框变矮就不给点", () => {
  const layout = { laidOut: false, boxHeight: 30 };
  const restore = stubLayoutGeometry(layout);
  const protoGetRectDesc = Object.getOwnPropertyDescriptor(Element.prototype, "getBoundingClientRect");
  const state: {
    btn: HTMLButtonElement | null;
    measuredWhileHidden: boolean;
    watchHidden: boolean;
  } = { btn: null, measuredWhileHidden: false, watchHidden: false };
  Object.defineProperty(Element.prototype, "getBoundingClientRect", {
    configurable: true,
    value(this: Element): DOMRect {
      if (!layout.laidOut) return rect(0, 0, 0, 0);
      const testId = this.getAttribute("data-testid");
      if (testId === "approval-dock") return rect(0, 0, 400, 300);
      if (testId === `approval-dock-${QUESTION_ID}`) return rect(0, 0, 400, 260);
      if (testId === "question-command-text") {
        const currentBtn = state.btn;
        const isBtnHidden =
          currentBtn !== null && (currentBtn.hasAttribute("hidden") || currentBtn.style.display === "none");
        if (state.watchHidden && isBtnHidden) {
          state.measuredWhileHidden = true;
          return rect(40, 0, 360, 160);
        }
        return rect(40, 0, 360, layout.boxHeight);
      }
      return rect(0, 0, 360, 20);
    },
  });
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
    const allowBtn = screen.getByTestId(`question-allow-once-${QUESTION_ID}`);
    if (!(allowBtn instanceof HTMLButtonElement)) throw new Error("missing allow button");
    state.btn = allowBtn;

    layout.laidOut = true;
    layout.boxHeight = 30;
    for (const observer of FakeResizeObserver.instances) observer.trigger();
    expect(allowBtn.hidden, "前提：第一次测量已把允许按钮藏起来").toBe(true);
    expect(screen.queryByTestId("approval-clipped-notice"), "前提：尚未重画，提示节点还不在").toBeNull();

    state.watchHidden = true;
    for (const observer of FakeResizeObserver.instances) observer.trigger();
    expect(state.measuredWhileHidden, "重新量时必须先把藏起来的按钮放出来").toBe(false);
    expect({ hidden: allowBtn.hidden, display: allowBtn.style.display }).toEqual({
      hidden: true,
      display: "none",
    });
  } finally {
    if (protoGetRectDesc !== undefined) {
      Object.defineProperty(Element.prototype, "getBoundingClientRect", protoGetRectDesc);
    }
    restore();
  }
});
