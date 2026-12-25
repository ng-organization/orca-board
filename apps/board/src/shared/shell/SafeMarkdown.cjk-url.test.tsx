// @vitest-environment happy-dom
import { PendingQuestionSchema } from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AskUserDockPanel } from "../../questions/AskUserDockPanel.tsx";
import { splitPlainTextHttpUrls } from "../../questions/plain-text-http-urls.ts";
import { SafeMarkdown } from "./SafeMarkdown.tsx";

const HTTP = ["http", "://"].join("");
const HTTPS = ["https", "://"].join("");
const HOST_A = ["a", "example", "invalid"].join(".");
const HOST_B = ["b", "example", "invalid"].join(".");
const HOST_WIKI = ["zh", "wiki", "example", "invalid"].join(".");

const URL_X = `${HTTPS}${HOST_A}/x`;
const URL_Y = `${HTTPS}${HOST_B}/y`;
const URL_PAGE = `${HTTPS}${HOST_A}/page`;
const URL_DOC = `${HTTPS}${HOST_A}/doc`;
const URL_SPEC = `${HTTPS}${HOST_A}/spec(v2)`;
const URL_ANGLE = `${HTTPS}${HOST_A}/angle`;
const URL_INLINE = `${HTTPS}${HOST_A}/inline`;
const URL_BLOCK = `${HTTPS}${HOST_A}/block`;
const URL_HANDBOOK = `${HTTPS}${HOST_A}/handbook`;
const URL_WIKI_CJK = `${HTTPS}${HOST_WIKI}/wiki/中文`;
const URL_SEARCH_CJK = `${HTTPS}${HOST_A}/search?q=中文`;
const URL_LOCALHOST_ROOT = `${HTTP}localhost:3000/`;
const URL_WIKI_C = `${HTTPS}${HOST_WIKI}/wiki/C`;

afterEach(() => {
  cleanup();
});

function renderSafeMarkdown(markdown: string): HTMLElement {
  const { container } = render(
    <SafeMarkdown content={t("zh-CN", "conversation.raw_text", { text: markdown })} locale="zh-CN" />,
  );
  const root = container.firstElementChild;
  if (!(root instanceof HTMLElement)) {
    throw new Error("SafeMarkdown root missing");
  }
  return root;
}

function renderAskCardQuestion(text: string): HTMLElement {
  const question = PendingQuestionSchema.parse({
    id: "q:cjk_url_parity",
    questionNumber: 1,
    source: "hook",
    answerableOnBoard: true,
    kind: "ask_user",
    agentId: "m1:t1",
    agentName: "假助手",
    provider: "claude_code",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    projectName: "fake-project",
    isWorkerRole: false,
    askedAt: "2026-12-25T06:00:00.000Z",
    askUser: {
      items: [
        {
          question: text,
          multiSelect: false,
          allowFreeText: false,
          options: [{ label: "确认" }],
        },
      ],
    },
  });
  if (question.askUser === undefined) throw new Error("missing askUser detail");
  const { container } = render(
    <AskUserDockPanel
      locale="zh-CN"
      question={question}
      detail={question.askUser}
      isSubmitting={false}
      quotes={[]}
      onRemoveQuote={() => undefined}
      onSubmitAnswer={() => undefined}
      onOpenTerminal={() => undefined}
    />,
  );
  const root = container.firstElementChild;
  if (!(root instanceof HTMLElement)) {
    throw new Error("AskUserDockPanel root missing");
  }
  return root;
}

function readAnchorHrefs(root: HTMLElement): readonly string[] {
  return Array.from(root.querySelectorAll("a")).map((anchor) => anchor.getAttribute("href") ?? "");
}

function readAnchorTexts(root: HTMLElement): readonly string[] {
  return Array.from(root.querySelectorAll("a")).map((anchor) => anchor.textContent);
}

describe("工单 #1928：网址后面直接跟中文标点不吞进链接", () => {
  it.each([
    {
      name: "表格第一行：句号",
      input: `看 ${URL_X}。然后点`,
      expectedUrl: URL_X,
    },
    {
      name: "表格第二行：前贴汉字且后接逗号",
      input: `看${URL_X}，再点`,
      expectedUrl: URL_X,
    },
    {
      name: "表格第三行：全角括号包裹",
      input: `（${URL_X}）好`,
      expectedUrl: URL_X,
    },
  ])("表格前三行（$name）：链接停在中文标点前，标点和后面的字照平常文字显示", ({ input, expectedUrl }) => {
    const root = renderSafeMarkdown(input);
    expect(readAnchorHrefs(root)).toEqual([expectedUrl]);
    expect(readAnchorTexts(root)).toEqual([expectedUrl]);
    expect(root.textContent).toBe(input);
  });

  it("表格第四行：网址后有空格时正常停在空格前", () => {
    const input = `${URL_X} 好`;
    const root = renderSafeMarkdown(input);
    expect(readAnchorHrefs(root)).toEqual([URL_X]);
    expect(readAnchorTexts(root)).toEqual([URL_X]);
    expect(root.textContent).toBe(input);
  });

  it("网址本身带中文字（如维基百科中文条目）时整个网址是链接，不在汉字处切断", () => {
    const input = `详见 ${URL_WIKI_CJK}。下一句`;
    const root = renderSafeMarkdown(input);
    expect(readAnchorTexts(root)).toEqual([URL_WIKI_CJK]);
    expect(readAnchorHrefs(root)).toEqual([URL_WIKI_CJK]);
    expect(root.textContent).toBe(input);
  });

  it.each(["。", "，", "、", "；", "：", "！", "？", "）", "】", "」", "』", "》", "”"])(
    "遇到中文标点「%s」时链接立即停止，标点和后文照平常文字显示",
    (punct) => {
      const input = `看 ${URL_PAGE}${punct}后文`;
      const root = renderSafeMarkdown(input);
      expect(readAnchorHrefs(root)).toEqual([URL_PAGE]);
      expect(readAnchorTexts(root)).toEqual([URL_PAGE]);
      expect(root.textContent).toBe(input);
    },
  );

  it("[文字](网址) 和 <网址> 两种写明边界的写法照旧", () => {
    const mdRoot = renderSafeMarkdown(`[文档说明](${URL_DOC})和[带括号](${URL_SPEC})。后文`);
    expect(readAnchorTexts(mdRoot)).toEqual(["文档说明", "带括号"]);
    expect(readAnchorHrefs(mdRoot)).toEqual([URL_DOC, URL_SPEC]);
    expect(mdRoot.textContent).toBe("文档说明和带括号。后文");

    cleanup();
    const angleRoot = renderSafeMarkdown(`<${URL_ANGLE}>。后文`);
    expect(readAnchorTexts(angleRoot)).toEqual([URL_ANGLE]);
    expect(readAnchorHrefs(angleRoot)).toEqual([URL_ANGLE]);
    expect(angleRoot.textContent).toBe(`${URL_ANGLE}。后文`);
  });

  it("对话页和答题卡对同一句话认出来的网址完全一致", () => {
    const samples = [
      `看 ${URL_X}。然后点`,
      `看${URL_X}，再点`,
      `（${URL_X}）好`,
      `${URL_X} 好`,
      `详见 ${URL_WIKI_CJK}。下一句`,
    ];
    for (const sentence of samples) {
      cleanup();
      const mdHrefs = readAnchorHrefs(renderSafeMarkdown(sentence));
      const askSegments = splitPlainTextHttpUrls(sentence)
        .filter((segment) => segment.kind === "url")
        .map((segment) => segment.value);
      const askHrefs = readAnchorHrefs(renderAskCardQuestion(sentence));
      expect(askHrefs, `答题卡渲染与分词一致：${sentence}`).toEqual(askSegments);
      expect(mdHrefs, `对话页与答题卡一致：${sentence}`).toEqual(askHrefs);
    }
  });

  it("流式回话分几次追加渲染时，已经成链接的指向不变来变去", () => {
    const steps: readonly { readonly partial: string; readonly expected: readonly string[] }[] = [
      { partial: `看 ${URL_X}`, expected: [URL_X] },
      { partial: `看 ${URL_X}。`, expected: [URL_X] },
      { partial: `看 ${URL_X}。然后`, expected: [URL_X] },
      { partial: `看 ${URL_X}。然后点`, expected: [URL_X] },
      { partial: `看 ${URL_X}。然后看 ${URL_Y}`, expected: [URL_X, URL_Y] },
      { partial: `看 ${URL_X}。然后看 ${URL_Y}，再点`, expected: [URL_X, URL_Y] },
    ];
    const { container, rerender } = render(
      <SafeMarkdown content={t("zh-CN", "conversation.raw_text", { text: steps[0]?.partial ?? "" })} locale="zh-CN" />,
    );
    const root = container.firstElementChild;
    if (!(root instanceof HTMLElement)) {
      throw new Error("SafeMarkdown root missing");
    }
    expect(readAnchorHrefs(root)).toEqual([URL_X]);
    for (const step of steps.slice(1)) {
      rerender(<SafeMarkdown content={t("zh-CN", "conversation.raw_text", { text: step.partial })} locale="zh-CN" />);
      expect(readAnchorHrefs(root), `追加到「${step.partial}」时链接不能跳`).toEqual(step.expected);
    }
  });

  it("代码块和行内代码里的网址照旧不受影响", () => {
    const inlineRoot = renderSafeMarkdown(`行内 \`${URL_INLINE}。后文\` 保持原样`);
    expect(readAnchorHrefs(inlineRoot)).toEqual([]);
    expect(inlineRoot.querySelector("code")?.textContent).toBe(`${URL_INLINE}。后文`);

    cleanup();
    const blockRoot = renderSafeMarkdown(`\`\`\`text\n${URL_BLOCK}。后文\n\`\`\``);
    expect(readAnchorHrefs(blockRoot)).toEqual([]);
    expect(blockRoot.querySelector("pre code")?.textContent).toContain(`${URL_BLOCK}。后文`);
  });

  // 定法：网址后直接跟汉字时，仅紧跟在「前面已有一段路径」的 / 或 = 后面算网址的一部分；
  // 其余（含根路径 / 后）均在汉字前停；中文标点照旧停。
  it.each([
    {
      id: "①",
      name: "路径段后紧跟汉字（无斜杠）",
      input: `${URL_HANDBOOK}阅读说明`,
      expectedUrl: URL_HANDBOOK,
    },
    {
      id: "②",
      name: "非根斜杠后紧跟汉字",
      input: URL_WIKI_CJK,
      expectedUrl: URL_WIKI_CJK,
    },
    {
      id: "③",
      name: "等号后紧跟汉字",
      input: URL_SEARCH_CJK,
      expectedUrl: URL_SEARCH_CJK,
    },
    {
      id: "④",
      name: "根斜杠后紧跟汉字",
      input: `打开 ${URL_LOCALHOST_ROOT}看效果`,
      expectedUrl: URL_LOCALHOST_ROOT,
    },
    {
      id: "⑤",
      name: "非根斜杠汉字后接中文标点",
      input: `${URL_WIKI_CJK}，再看`,
      expectedUrl: URL_WIKI_CJK,
    },
    {
      id: "⑥",
      // 已知限度：/wiki/C语言 会断在「语」前
      name: "已知限度：非根斜杠后英文接汉字会断在汉字前",
      input: `${URL_WIKI_C}语言`,
      expectedUrl: URL_WIKI_C,
    },
  ])("网址后直接跟汉字定法 $id（$name）：对话页与答题卡一致", ({ input, expectedUrl }) => {
    const mdRoot = renderSafeMarkdown(input);
    const mdHrefs = readAnchorHrefs(mdRoot);
    const mdTexts = readAnchorTexts(mdRoot);
    expect(mdTexts).toEqual([expectedUrl]);
    expect(mdHrefs).toEqual([expectedUrl]);
    expect(mdRoot.textContent).toBe(input);

    const askSegments = splitPlainTextHttpUrls(input)
      .filter((segment) => segment.kind === "url")
      .map((segment) => segment.value);
    expect(askSegments).toEqual([expectedUrl]);

    const askRoot = renderAskCardQuestion(input);
    const askHrefs = readAnchorHrefs(askRoot);
    const askTexts = readAnchorTexts(askRoot);
    expect(askTexts).toEqual([expectedUrl]);
    expect(askHrefs).toEqual([expectedUrl]);
    expect(askRoot.textContent).toContain(input);
    expect(mdHrefs).toEqual(askHrefs);
  });
});
