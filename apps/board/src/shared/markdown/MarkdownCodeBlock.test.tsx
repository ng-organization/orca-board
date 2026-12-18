// @vitest-environment happy-dom
import { t } from "@orca-board/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SafeMarkdown } from "../shell/SafeMarkdown.tsx";
import { extractPreCodeMeta } from "./MarkdownCodeBlock.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("extractPreCodeMeta", () => {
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
});

describe("SafeMarkdown + MarkdownCodeBlock actions", () => {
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
});
