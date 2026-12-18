// @vitest-environment happy-dom
import { t } from "@orca-board/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { readTextFile } from "../../testing/style-checks/board-files-test-fixture.ts";
import { SafeMarkdown } from "../shell/SafeMarkdown.tsx";
import { extractPreCodeMeta } from "./MarkdownCodeBlock.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("extracts language tag and trims synthetic trailing newline from HAST pre node", () => {
  const meta = extractPreCodeMeta({
    type: "element",
    tagName: "pre",
    children: [
      {
        type: "element",
        tagName: "code",
        properties: { className: ["language-typescript"] },
        children: [{ type: "text", value: "const x = 1;\n" }],
      },
    ],
  });
  expect(meta).toEqual({
    language: "typescript",
    codeClassName: "language-typescript",
    rawCode: "const x = 1;\n",
    codeText: "const x = 1;",
  });
  expect(extractPreCodeMeta(null)).toEqual({
    language: "",
    codeClassName: undefined,
    rawCode: "",
    codeText: "",
  });
});

it("renders language label, copies code with Copied feedback, and invokes onQuoteCode", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const onQuoteCode = vi.fn<(codeText: string) => void>();

  render(
    <SafeMarkdown
      locale="zh-CN"
      codeBlockClassName="message-code-block"
      content={t("zh-CN", "conversation.raw_text", { text: "说明：\n\n```typescript\nexport const n = 42;\n```" })}
      onQuoteCode={onQuoteCode}
    />,
  );

  expect(screen.getByText("typescript")).toBeTruthy();
  expect(document.querySelector("pre.message-code-block")?.textContent).toBe("export const n = 42;\n");

  const quoteBtn = screen.getByTestId("code-block-quote-button");
  expect(quoteBtn.textContent).toBe("引用");
  fireEvent.click(quoteBtn);
  expect(onQuoteCode).toHaveBeenCalledWith("export const n = 42;");

  const copyBtn = screen.getByTestId("code-block-copy-button");
  expect(copyBtn.textContent).toBe("复制");
  await act(async () => {
    fireEvent.click(copyBtn);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith("export const n = 42;");
  expect(copyBtn.textContent).toBe("已复制");

  act(() => { vi.advanceTimersByTime(1_600); });
  expect(copyBtn.textContent).toBe("复制");
});

it("omits Quote button when onQuoteCode is absent and degrades safely without clipboard API", () => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  render(
    <SafeMarkdown
      locale="en"
      content={t("en", "conversation.raw_text", { text: "```\nplain block\n```" })}
    />,
  );
  expect(screen.queryByTestId("code-block-quote-button")).toBeNull();
  const copyBtn = screen.getByTestId("code-block-copy-button");
  expect(copyBtn.textContent).toBe("Copy");
  expect(() => { fireEvent.click(copyBtn); }).not.toThrow();
  expect(copyBtn.textContent).toBe("Copy");
});

it("keeps MarkdownCodeBlock DOM node mounted and preserves Copied state across SafeMarkdown rerenders", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const firstOnQuote = vi.fn<(codeText: string) => void>();
  const secondOnQuote = vi.fn<(codeText: string) => void>();

  const { container, rerender } = render(
    <SafeMarkdown
      locale="zh-CN"
      codeBlockClassName="message-code-block"
      content={t("zh-CN", "conversation.raw_text", { text: "前缀\n\n```ts\nconst keep = 1;\n```" })}
      onQuoteCode={firstOnQuote}
    />,
  );

  const initialWrapper = container.querySelector(".safe-markdown-code-block");
  const initialPre = container.querySelector("pre.message-code-block");
  await act(async () => {
    fireEvent.click(screen.getByTestId("code-block-copy-button"));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(screen.getByTestId("code-block-copy-button").textContent).toBe("已复制");

  rerender(
    <SafeMarkdown
      locale="zh-CN"
      codeBlockClassName="message-code-block"
      content={t("zh-CN", "conversation.raw_text", { text: "前缀\n\n```ts\nconst keep = 1;\n```\n\n流式追加段落" })}
      onQuoteCode={secondOnQuote}
    />,
  );

  expect(container.querySelector(".safe-markdown-code-block")).toBe(initialWrapper);
  expect(container.querySelector("pre.message-code-block")).toBe(initialPre);
  expect(screen.getByTestId("code-block-copy-button").textContent).toBe("已复制");

  fireEvent.click(screen.getByTestId("code-block-quote-button"));
  expect(firstOnQuote).not.toHaveBeenCalled();
  expect(secondOnQuote).toHaveBeenCalledWith("const keep = 1;");
});

it("does not leak reset timers when clipboard Promise resolves after component unmount", async () => {
  vi.useFakeTimers();
  let finishPendingCopy: () => void = () => undefined;
  const pendingCopy = new Promise<void>((done) => { finishPendingCopy = done; });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(() => pendingCopy) },
  });

  const rendered = render(
    <SafeMarkdown locale="zh-CN" content={t("zh-CN", "conversation.raw_text", { text: "```ts\nconst a = 1;\n```" })} />,
  );
  fireEvent.click(screen.getByTestId("code-block-copy-button"));
  rendered.unmount();

  await act(async () => {
    finishPendingCopy();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(vi.getTimerCount()).toBe(0);
});

it("resets copied state unconditionally when clipboard rejects with null or throws synchronously", async () => {
  vi.useFakeTimers();
  let mode: "ok" | "reject-null" | "sync-throw" = "ok";
  const writeText = vi.fn<(text: string) => Promise<void>>(() => {
    if (mode === "ok") return Promise.resolve();
    if (mode === "reject-null") {
      const rejectFn: unknown = Reflect.get(Promise, "reject");
      const rejected: unknown =
        typeof rejectFn === "function" ? Reflect.apply(rejectFn, Promise, [null]) : undefined;
      return rejected instanceof Promise ? rejected : Promise.resolve();
    }
    throw new Error("clipboard sync failure");
  });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

  render(
    <SafeMarkdown locale="zh-CN" content={t("zh-CN", "conversation.raw_text", { text: "```ts\nconst b = 2;\n```" })} />,
  );
  const copyBtn = screen.getByTestId("code-block-copy-button");
  await act(async () => {
    fireEvent.click(copyBtn);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(copyBtn.textContent).toBe("已复制");

  mode = "reject-null";
  await act(async () => {
    fireEvent.click(copyBtn);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(copyBtn.textContent).toBe("复制");

  mode = "ok";
  await act(async () => {
    fireEvent.click(copyBtn);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(copyBtn.textContent).toBe("已复制");

  mode = "sync-throw";
  await act(async () => {
    expect(() => { fireEvent.click(copyBtn); }).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(copyBtn.textContent).toBe("复制");
});

it("resets inner pre border and radius after .safe-markdown pre so issue detail code blocks do not render double borders", () => {
  const css = readTextFile(new URL(`file://${import.meta.dirname}/../shell/detail-view.css`));
  expect(css).not.toMatch(/\.safe-markdown\s+pre\.message-code-block\s*\{/u);
  const basePreIdx = css.indexOf(".safe-markdown pre {");
  const wrappedPreIdx = css.indexOf(".safe-markdown .safe-markdown-code-block pre");
  expect(basePreIdx).toBeGreaterThan(0);
  expect(wrappedPreIdx).toBeGreaterThan(basePreIdx);
});
