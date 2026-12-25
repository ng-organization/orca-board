// @vitest-environment happy-dom
import {
  PendingQuestionSchema,
  type AskUserOption,
  type AskUserQuestionItem,
  type PendingQuestion,
  type QuestionId,
  type SubmitQuestionAnswerPayload,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AskDraftStore } from "./ask-user-draft.ts";
import { AskUserDockPanel } from "./AskUserDockPanel.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const JS_URL = `${["java", "script"].join("")}:alert(1)`;
const JS_UPPER_URL = `${["Java", "Script"].join("")}:void(0)`;
const DATA_URL = "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==";
const FILE_URL = "file:///srv/fake-home/notes.txt";
const MAILTO_URL = "mailto:team@example.invalid";
const FTP_URL = "ftp://example.invalid/archive.tar.gz";

interface CardSpec {
  readonly id?: string;
  readonly source?: "hook" | "cli" | "observed";
  readonly answerableOnBoard?: boolean;
  readonly items: readonly AskUserQuestionItem[];
  readonly fallbackScreen?: string;
}

function makePendingAskCard(spec: CardSpec): PendingQuestion {
  const source = spec.source ?? "hook";
  const answerableOnBoard = spec.answerableOnBoard ?? true;
  return PendingQuestionSchema.parse({
    id: spec.id ?? "q:ask_links_card",
    questionNumber: 1,
    source,
    answerableOnBoard,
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
    ...(spec.fallbackScreen !== undefined ? { observedFallbackScreen: spec.fallbackScreen } : {}),
    askUser: { items: spec.items },
  });
}

function renderCard(
  spec: CardSpec,
  options?: {
    readonly locale?: Locale;
    readonly draftStore?: AskDraftStore;
    readonly onSubmitAnswer?: (questionId: QuestionId, answer: SubmitQuestionAnswerPayload) => void;
  },
): HTMLElement {
  const question = makePendingAskCard(spec);
  if (question.askUser === undefined) throw new Error("missing askUser detail");
  render(
    <AskUserDockPanel
      locale={options?.locale ?? "zh-CN"}
      question={question}
      detail={question.askUser}
      isSubmitting={false}
      quotes={[]}
      onRemoveQuote={() => undefined}
      onSubmitAnswer={options?.onSubmitAnswer ?? (() => undefined)}
      onOpenTerminal={() => undefined}
      draftStore={options?.draftStore}
    />,
  );
  return screen.getByTestId(`ask-user-dock-${question.id}`);
}

function keepsTextNodeNewlines(node: Node): boolean {
  const el = node.parentElement;
  if (el === null) return false;
  if (el.closest(".whitespace-pre, .whitespace-pre-wrap, .whitespace-pre-line, pre") !== null) {
    return true;
  }
  const inlineWhiteSpace = el.style.whiteSpace;
  return inlineWhiteSpace === "pre" || inlineWhiteSpace === "pre-wrap" || inlineWhiteSpace === "pre-line";
}

function collectVisualText(node: Node, root: HTMLElement, chunks: string[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    const raw = node.nodeValue ?? "";
    chunks.push(keepsTextNodeNewlines(node) ? raw.replace(/\r\n?/gu, "\n") : raw.replace(/\s+/gu, " "));
    return;
  }
  if (!(node instanceof HTMLElement)) return;
  if (node.tagName === "BR") {
    chunks.push("\n");
    return;
  }
  const isChildBlock = node !== root && (node.tagName === "DIV" || node.tagName === "P" || node.tagName === "LI");
  const prev = chunks.at(-1) ?? "";
  if (isChildBlock && chunks.length > 0 && !prev.endsWith("\n")) chunks.push("\n");
  if (isChildBlock && node.childNodes.length === 0) {
    chunks.push("\n");
    return;
  }
  for (const child of Array.from(node.childNodes)) collectVisualText(child, root, chunks);
}

/** 按浏览器空白折叠与显式换行规则读出元素实际呈现的分行文字；去掉保留换行样式或 `<br>` 会立刻退化成单行空格。 */
function readVisualText(root: HTMLElement): string {
  const chunks: string[] = [];
  collectVisualText(root, root, chunks);
  return chunks.join("");
}

function findDeepestContainer(scope: HTMLElement, startMark: string, endMark: string): HTMLElement {
  const candidates = [scope, ...Array.from(scope.querySelectorAll<HTMLElement>("*"))].filter(
    (el) => el.textContent.includes(startMark) && el.textContent.includes(endMark),
  );
  const deepest = candidates.at(-1);
  if (deepest === undefined) {
    throw new Error(`missing container holding "${startMark}" .. "${endMark}"`);
  }
  return deepest;
}

function readAnchorSummary(scope: HTMLElement): readonly {
  readonly text: string;
  readonly href: string | null;
  readonly target: string | null;
  readonly rel: string | null;
}[] {
  return Array.from(scope.querySelectorAll("a")).map((anchor) => ({
    text: anchor.textContent,
    href: anchor.getAttribute("href"),
    target: anchor.getAttribute("target"),
    rel: anchor.getAttribute("rel"),
  }));
}

function normalizeExpectedCollapsedNewlines(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n").replace(/\n{3,}/gu, "\n\n");
}

function expectAskLinkInvariants(scope: HTMLElement, expectedUrls: readonly string[]): void {
  const anchors = readAnchorSummary(scope);
  expect(anchors).toEqual(
    expectedUrls.map((url) => ({
      text: url,
      href: url,
      target: "_blank",
      rel: "noopener noreferrer",
    })),
  );
  for (const anchor of anchors) {
    expect(anchor.href ?? "").toMatch(/^https?:\/\//u);
  }
  expect(scope.querySelector("strong, em, code, del, h1, h2, h3, h4, h5, h6, blockquote, img, table")).toBeNull();
}

function expectFreeTextPreservedWhenMultiSelect(
  dock: HTMLElement,
  multiSelect: boolean,
  expectedValue: string,
): void {
  if (!multiSelect) return;
  expect(within(dock).getByTestId<HTMLInputElement>("ask-freetext-q:click_link_guard-0").value).toBe(expectedValue);
}

function collectSingleCardProgressProblems(
  entry: { readonly name: string; readonly spec: CardSpec },
  locale: Locale,
): readonly string[] {
  cleanup();
  const dock = renderCard(entry.spec, { locale });
  const text = dock.textContent;
  const problems: string[] = [];
  if (/第\s*\d+\s*题/u.test(text)) problems.push(`${entry.name}: unexpected zh progress in "${text}"`);
  if (/Question\s+\d+\s+of\s+\d+/iu.test(text)) problems.push(`${entry.name}: unexpected en progress in "${text}"`);
  const wantedHint = locale === "zh-CN" ? "可多选" : "Select one or more";
  if (entry.spec.items[0]?.multiSelect === true && !text.includes(wantedHint)) {
    problems.push(`${entry.name}: missing multiSelect hint "${wantedHint}"`);
  }
  return problems;
}

const URL_BOUNDARY_CASES: readonly {
  readonly name: string;
  readonly text: string;
  readonly expectedUrls: readonly string[];
}[] = [
  {
    name: "https 与 http 网址带查询串和锚点",
    text: "先看 https://example.invalid/run?step=1&mode=dry#check 再看 http://example.invalid/plain/status",
    expectedUrls: ["https://example.invalid/run?step=1&mode=dry#check", "http://example.invalid/plain/status"],
  },
  {
    name: "网址后紧跟中文汉字",
    text: "请先打开https://example.invalid/handbook阅读说明，或点http://example.invalid/faq核对细节",
    expectedUrls: ["https://example.invalid/handbook", "http://example.invalid/faq"],
  },
  {
    name: "网址后紧跟中文标点与全角右括号",
    text: "参考 https://example.invalid/a，以及 https://example.invalid/b。还有（https://example.invalid/c）和 https://example.invalid/d；完毕！",
    expectedUrls: [
      "https://example.invalid/a",
      "https://example.invalid/b",
      "https://example.invalid/c",
      "https://example.invalid/d",
    ],
  },
  {
    name: "网址后紧跟英文标点与未配对半角右括号",
    text: "See (https://example.invalid/en-one), https://example.invalid/en-two; https://example.invalid/en-three: https://example.invalid/en-four? Yes https://example.invalid/en-five! End https://example.invalid/en-six.",
    expectedUrls: [
      "https://example.invalid/en-one",
      "https://example.invalid/en-two",
      "https://example.invalid/en-three",
      "https://example.invalid/en-four",
      "https://example.invalid/en-five",
      "https://example.invalid/en-six",
    ],
  },
  {
    name: "网址自身含配对圆括号且外层包半角右括号",
    text: "接口变更见 (https://example.invalid/spec(v2))。",
    expectedUrls: ["https://example.invalid/spec(v2)"],
  },
  {
    name: "Markdown 写法与其它协议混合时只认 http/https 且不当 Markdown 画",
    text: `**粗体原样** *斜体原样* \`代码原样\` [文档标题](https://example.invalid/md-raw) 对比 ${JS_URL} ${JS_UPPER_URL} ${DATA_URL} ${FILE_URL} ${MAILTO_URL} ${FTP_URL} https:///missing-host`,
    expectedUrls: ["https://example.invalid/md-raw"],
  },
  {
    name: "网址后紧跟弯引号、省略号、破折号、间隔号、书名号、花括号和加粗斜体记号",
    text: "看“https://example.invalid/q1”和‘https://example.invalid/q2’，https://example.invalid/q3……然后 https://example.invalid/q4——再看 https://example.invalid/q5·乙 **https://example.invalid/q6** ~~https://example.invalid/q7~~ _https://example.invalid/q8_ {https://example.invalid/q9} «https://example.invalid/q10»",
    expectedUrls: ["q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8", "q9", "q10"].map((page) => `https://example.invalid/${page}`),
  },
  {
    name: "网址中间本来就有的符号不误伤，前面紧贴半角冒号也认",
    text: "地址:https://example.invalid/a_(b)_c-d~e?x=1*2 再看 https://example.invalid/@user/notes 和 http://localhost:4517/run",
    expectedUrls: [
      "https://example.invalid/a_(b)_c-d~e?x=1*2",
      "https://example.invalid/@user/notes",
      "http://localhost:4517/run",
    ],
  },
  {
    name: "破折号、省略号、间隔号、弯引号后面紧跟英文或数字，也在标点前停",
    text: "看 https://example.invalid/r1——next 和 https://example.invalid/r2…v2 和 https://example.invalid/r3·B 和 “https://example.invalid/r4”next",
    expectedUrls: ["r1", "r2", "r3", "r4"].map((page) => `https://example.invalid/${page}`),
  },
];

describe("网址识别与安全边界", () => {
  it.each(URL_BOUNDARY_CASES)(
    "永远成立：题目与选项说明只把 http/https 认成新页链接，后接中文、标点、右括号留在链接外，不当 Markdown 画（$name）",
    ({ text, expectedUrls }) => {
      const qText = `【题首】${text}【题尾】`;
      const dText = `【说首】${text}【说尾】`;
      const dock = renderCard({
        items: [
          {
            question: qText,
            multiSelect: false,
            allowFreeText: true,
            options: [
              { label: "选项甲", description: dText },
              { label: "选项乙" },
            ],
          },
        ],
      });
      const questionEl = findDeepestContainer(dock, "【题首】", "【题尾】");
      const descEl = findDeepestContainer(dock, "【说首】", "【说尾】");

      expectAskLinkInvariants(questionEl, expectedUrls);
      expectAskLinkInvariants(descEl, expectedUrls);
      expect(questionEl.textContent).toBe(qText);
      expect(descEl.textContent).toBe(dText);
    },
  );

  it.each([
    { label: "javascript:", raw: `请勿点击 ${JS_URL} 这一段` },
    { label: "大小写混写 JavaScript:", raw: `请勿点击 ${JS_UPPER_URL} 这一段` },
    { label: "data:", raw: `内联数据 ${DATA_URL} 原样显示` },
    { label: "file:", raw: `本地路径 ${FILE_URL} 原样显示` },
    { label: "mailto:", raw: `邮件地址 ${MAILTO_URL} 原样显示` },
    { label: "ftp:", raw: `文件服务 ${FTP_URL} 原样显示` },
  ])("非 http/https 协议绝不变成链接（$label）", ({ raw }) => {
    const dock = renderCard({
      items: [
        {
          question: raw,
          multiSelect: false,
          allowFreeText: false,
          options: [{ label: "确认", description: raw }],
        },
      ],
    });
    expect(dock.querySelectorAll("a")).toHaveLength(0);
    expect(dock.textContent).toContain(raw);
  });

  it.each([
    { label: "路径里有双向覆写字符", url: "https://example.invalid/\u202emoc.dilavni" },
    { label: "主机名里有双向覆写字符", url: "https://trusted.invalid\u202e@example.invalid" },
    { label: "主机名前有零宽空格", url: "https://\u200bexample.invalid" },
    { label: "主机名里有软连字符", url: "https://ex\u00adample.invalid/path" },
    { label: "路径里有零宽空格", url: "https://example.invalid/a\u200bb" },
    { label: "路径里有 C1 控制符", url: "https://example.invalid/\u0085x" },
    { label: "主机名只有一个点", url: "https://./path" },
    { label: "主机名只有两个点", url: "https://../path" },
    { label: "主机名前带账号", url: "https://trusted.invalid@example.invalid/path" },
    { label: "主机名前只有 @", url: "https://@example.invalid/path" },
  ])("点开的地址会跟看到的不一样、或者根本打不开的，整段不做成链接（$label）", ({ url }) => {
    const dock = renderCard({
      items: [
        {
          question: `先看 ${url} 再定`,
          multiSelect: false,
          allowFreeText: false,
          options: [{ label: "确认", description: `说明 ${url} 到此` }],
        },
      ],
    });
    expect(readAnchorSummary(dock)).toEqual([]);
  });

  it.each([
    { label: "句点", beforeWrap: "https://docs.example.", expectedUrls: [] },
    { label: "问号", beforeWrap: "https://example.invalid/run?", expectedUrls: [] },
    { label: "冒号", beforeWrap: "http://localhost:", expectedUrls: [] },
    { label: "下划线", beforeWrap: "https://example.invalid/a_", expectedUrls: [] },
    { label: "右括号", beforeWrap: "https://example.invalid/a)", expectedUrls: [] },
    { label: "中文句号，网址在它前面已经完了", beforeWrap: "https://example.invalid/whole。", expectedUrls: ["https://example.invalid/whole"] },
  ])("网址断在折行处的不做成链接，断口前一个字是标点也一样（$label）", ({ beforeWrap, expectedUrls }) => {
    const head = `看 ${beforeWrap}`;
    const text = `${head} 4517/run 再定`;
    const dock = renderCard({
      source: "observed",
      items: [
        {
          question: text,
          questionWrapOffsets: [head.length],
          multiSelect: false,
          allowFreeText: false,
          options: [{ label: "确认", description: text, descriptionWrapOffsets: [head.length] }],
        },
      ],
    });
    expect(readAnchorSummary(dock).map((anchor) => anchor.href)).toEqual([...expectedUrls, ...expectedUrls]);
  });
});

/** 测试环境点链接会真去连网；这里只拦链接的默认打开动作，事件照常传到组件，误选仍查得出。真点得开由浏览器测试核。 */
function preventLinkNavigation(event: Event): void {
  if (event.target instanceof Element && event.target.closest("a") !== null) event.preventDefault();
}

describe("点击选项说明里的网址与返回后草稿保留", () => {
  beforeEach(() => {
    document.addEventListener("click", preventLinkNavigation, { capture: true });
  });
  afterEach(() => {
    document.removeEventListener("click", preventLinkNavigation, { capture: true });
  });

  it.each([
    { kindName: "单选卡", multiSelect: false },
    { kindName: "多选卡", multiSelect: true },
  ])(
    "永远成立（$kindName）：点选项说明里的网址只开网页，不选中也不取消选中任何选项，不提交，切走再回来选过的和写了一半的都在",
    async ({ multiSelect }) => {
      const user = userEvent.setup();
      const draftStore = new AskDraftStore();
      const onSubmit = vi.fn<(questionId: QuestionId, answer: SubmitQuestionAnswerPayload) => void>();
      const options: AskUserOption[] = [
        { label: "保留快照", description: "说明一：详见 https://example.invalid/opt-zero。" },
        { label: "增量归档", description: "说明二：详见 https://example.invalid/opt-one）" },
      ];
      const dock = renderCard(
        {
          id: "q:click_link_guard",
          items: [
            {
              question: "选择备份方式（https://example.invalid/overview）？",
              multiSelect,
              allowFreeText: true,
              options,
            },
          ],
        },
        { draftStore, onSubmitAnswer: onSubmit },
      );

      const row0 = within(dock).getByTestId("ask-option-q:click_link_guard-0-0");
      const row1 = within(dock).getByTestId("ask-option-q:click_link_guard-0-1");
      const link0 = within(row0).getByRole("link", { name: "https://example.invalid/opt-zero" });
      const link1 = within(row1).getByRole("link", { name: "https://example.invalid/opt-one" });

      expectAskLinkInvariants(row0, ["https://example.invalid/opt-zero"]);
      expectAskLinkInvariants(row1, ["https://example.invalid/opt-one"]);
      await user.click(link0);
      expect(row0.getAttribute("data-selected")).toBe("false");
      expect(row1.getAttribute("data-selected")).toBe("false");
      expect(onSubmit).not.toHaveBeenCalled();

      await user.click(within(row0).getByText("保留快照"));
      expect(row0.getAttribute("data-selected")).toBe("true");

      const freeTextInput = within(dock).getByTestId("ask-freetext-q:click_link_guard-0");
      if (multiSelect) {
        await user.type(freeTextInput, "写了一半的补充");
      }
      expectFreeTextPreservedWhenMultiSelect(dock, multiSelect, "写了一半的补充");

      await user.click(link1);
      act(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("blur"));
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
      });

      expect(row0.getAttribute("data-selected")).toBe("true");
      expect(row1.getAttribute("data-selected")).toBe("false");
      expect(onSubmit).not.toHaveBeenCalled();
      expectFreeTextPreservedWhenMultiSelect(dock, multiSelect, "写了一半的补充");
    },
  );

  it.each([
    { name: "只是多了折行", wide: "Run the full regression first and then switch over", narrow: "Run the full regression first and then switch over" },
    { name: "换行因为贴边分不清了", wide: "先跑完全部回归\n再切换过去", narrow: "先跑完全部回归 再切换过去" },
  ])("终端改了宽度，同一张卡重认一遍，选过的还在（$name）", async ({ wide, narrow }) => {
    const user = userEvent.setup();
    const draftStore = new AskDraftStore();
    const cardAt = (option: AskUserOption): CardSpec => ({
      id: "q:resized_terminal",
      source: "observed",
      items: [{ question: "什么时候切？", multiSelect: false, allowFreeText: false, options: [option, { label: "以后" }] }],
    });
    await user.click(within(renderCard(cardAt({ label: "现在", description: wide }), { draftStore })).getByText("现在"));
    cleanup();
    const narrowCard = cardAt({ label: "现在", description: narrow, descriptionWrapOffsets: [7] });
    draftStore.keepOnlyPending([makePendingAskCard(narrowCard)]);
    const dock = renderCard(narrowCard, { draftStore });
    expect(within(dock).getByTestId("ask-option-q:resized_terminal-0-0").getAttribute("data-selected")).toBe("true");
  });

  it("两道题的卡：第 1 题选好、第 2 题写了一半自由回答时点选项说明里的网址再切回，停在第 2 题且两题草稿都在", async () => {
    const user = userEvent.setup();
    const draftStore = new AskDraftStore();
    const onSubmit = vi.fn<(questionId: QuestionId, answer: SubmitQuestionAnswerPayload) => void>();
    const dock = renderCard(
      {
        id: "q:two_step_draft_keep",
        items: [
          {
            question: "第一步选哪个环境？",
            multiSelect: false,
            allowFreeText: true,
            options: [
              { label: "预发环境", description: "文档 https://example.invalid/staging" },
              { label: "正式环境", description: "文档 https://example.invalid/prod" },
            ],
          },
          {
            question: "第二步记在哪里？",
            multiSelect: false,
            allowFreeText: true,
            options: [
              { label: "变更日志", description: "模板 https://example.invalid/changelog。" },
              { label: "值班台账", description: "模板 https://example.invalid/ledger。" },
            ],
          },
        ],
      },
      { draftStore, onSubmitAnswer: onSubmit },
    );

    await user.click(within(dock).getByText("预发环境"));
    await user.click(within(dock).getByTestId("question-next-ask-q:two_step_draft_keep"));

    const step2Input = within(dock).getByTestId<HTMLInputElement>("ask-freetext-q:two_step_draft_keep-1");
    await user.type(step2Input, "半截台账说明");

    const step2Row0 = within(dock).getByTestId("ask-option-q:two_step_draft_keep-1-0");
    expectAskLinkInvariants(step2Row0, ["https://example.invalid/changelog"]);
    await user.click(within(step2Row0).getByRole("link", { name: "https://example.invalid/changelog" }));
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(step2Row0.getAttribute("data-selected")).toBe("false");
    expect(step2Input.value).toBe("半截台账说明");
    expect(onSubmit).not.toHaveBeenCalled();

    await user.click(within(dock).getByTestId("question-prev-ask-q:two_step_draft_keep"));
    expect(within(dock).getByTestId("ask-option-q:two_step_draft_keep-0-0").getAttribute("data-selected")).toBe("true");
  });
});

describe("点选项的标题和说明，效果一样；读屏软件念得到说明", () => {
  it.each([
    { kindName: "单选卡：再点一次还是选中", multiSelect: false, afterSecondPress: "true" },
    { kindName: "多选卡：再点一次取消", multiSelect: true, afterSecondPress: "false" },
  ])("$kindName", async ({ multiSelect, afterSecondPress }) => {
    const user = userEvent.setup();
    for (const target of ["灰度放行", "先放十分之一流量"]) {
      cleanup();
      const dock = renderCard({
        id: "q:press_twice",
        items: [
          {
            question: "怎么放行？",
            multiSelect,
            allowFreeText: false,
            options: [{ label: "灰度放行", description: "先放十分之一流量" }, { label: "全量放行" }],
          },
        ],
      });
      const row = within(dock).getByTestId("ask-option-q:press_twice-0-0");
      await user.click(within(row).getByText(target));
      expect(row.getAttribute("data-selected"), `点「${target}」一次`).toBe("true");
      await user.click(within(row).getByText(target));
      expect(row.getAttribute("data-selected"), `点「${target}」两次`).toBe(afterSecondPress);
    }
  });

  it("选项的名字或描述里带着说明文字", () => {
    const dock = renderCard({
      items: [
        {
          question: "怎么放行？",
          multiSelect: false,
          allowFreeText: false,
          options: [{ label: "灰度放行", description: "先放十分之一流量" }, { label: "全量放行" }],
        },
      ],
    });
    const radio = within(dock).getByRole<HTMLInputElement>("radio", { name: /灰度放行/u });
    const describedBy = (radio.getAttribute("aria-describedby") ?? "").split(/\s+/u).filter((id) => id.length > 0);
    const spoken = [
      ...Array.from(radio.labels ?? [], (label) => label.textContent),
      ...describedBy.map((id) => document.getElementById(id)?.textContent ?? ""),
    ].join(" ");
    expect(spoken).toContain("先放十分之一流量");
  });
});

describe("换行照原文显示、连续空行最多留一行、交回文字一字不差", () => {
  it("只有空格、制表符的行也算空行：题目和说明里连着几行，最多留一行", () => {
    const dock = renderCard({
      items: [
        {
          question: "【题首】前一段\n \n\t\n  \n后一段【题尾】",
          multiSelect: false,
          allowFreeText: false,
          options: [{ label: "确认", description: "【说首】前一段\r\n \r\n\t \r\n后一段【说尾】" }],
        },
      ],
    });
    const linesOf = (el: HTMLElement): readonly string[] => readVisualText(el).split("\n").map((line) => line.trim());
    expect(linesOf(findDeepestContainer(dock, "【题首】", "【题尾】"))).toEqual(["【题首】前一段", "", "后一段【题尾】"]);
    expect(linesOf(findDeepestContainer(dock, "【说首】", "【说尾】"))).toEqual(["【说首】前一段", "", "后一段【说尾】"]);
  });

  const CARD_MODES: readonly {
    readonly name: string;
    readonly source: "hook" | "cli" | "observed";
    readonly answerableOnBoard: boolean;
    readonly multiSelect: boolean;
    readonly extraItem: boolean;
  }[] = [
    { name: "看板钩子起的单选单题卡", source: "hook", answerableOnBoard: true, multiSelect: false, extraItem: false },
    { name: "命令行起的单选两题卡", source: "cli", answerableOnBoard: true, multiSelect: false, extraItem: true },
    { name: "手动起的可答多选卡", source: "observed", answerableOnBoard: true, multiSelect: true, extraItem: false },
    { name: "手动起的只读单题卡", source: "observed", answerableOnBoard: false, multiSelect: false, extraItem: false },
    { name: "手动起的只读多题卡", source: "observed", answerableOnBoard: false, multiSelect: true, extraItem: true },
  ];

  it.each(CARD_MODES)(
    "永远成立（$name）：题目和选项说明保留原文换行，连续两行以上空行最多留一行，里的网址仍可点开",
    ({ source, answerableOnBoard, multiSelect, extraItem }) => {
      const rawQuestion =
        "【题首】请先核对步骤（https://example.invalid/steps）：\n1. 先跑静态检查\n2. 再看回归结果\n\n\n\n选哪一个执行？【题尾】";
      const rawDesc =
        "【说首】第一行说明 https://example.invalid/detail，附参数。\n紧接第二行\r\n\r\n\r\n隔一空行收尾【说尾】";
      const firstItem: AskUserQuestionItem = {
        question: rawQuestion,
        multiSelect,
        allowFreeText: source !== "observed",
        options: [
          { label: "方案一", description: rawDesc },
          { label: "方案二" },
        ],
      };
      const secondItem: AskUserQuestionItem = {
        question: "第二题补充确认？",
        multiSelect: false,
        allowFreeText: false,
        options: [{ label: "确认" }],
      };
      const dock = renderCard({
        source,
        answerableOnBoard,
        items: extraItem ? [firstItem, secondItem] : [firstItem],
      });

      const questionEl = findDeepestContainer(dock, "【题首】", "【题尾】");
      const descEl = findDeepestContainer(dock, "【说首】", "【说尾】");

      expect(readVisualText(questionEl)).toBe(normalizeExpectedCollapsedNewlines(rawQuestion));
      expect(readVisualText(descEl)).toBe(normalizeExpectedCollapsedNewlines(rawDesc));
      expect(within(questionEl).getByRole("link", { name: "https://example.invalid/steps" }).getAttribute("href")).toBe(
        "https://example.invalid/steps",
      );
      expect(within(descEl).getByRole("link", { name: "https://example.invalid/detail" }).getAttribute("href")).toBe(
        "https://example.invalid/detail",
      );
    },
  );

  it("只改显示不改提交载荷：画面压掉多余空行并拆出链接后，提交给后台的题目与选项文字跟原始输入逐字严格一致", async () => {
    const user = userEvent.setup();
    const submitted: { questionId: QuestionId; answer: SubmitQuestionAnswerPayload }[] = [];
    const rawQuestion =
      "【题首】请先看 https://example.invalid/release（草案）。\n第二行条件\n\n\n\n最后确认选哪项？【题尾】";
    const rawLabel = "按原样合入（含 https://example.invalid/label-note）";
    const rawDesc = "【说首】说明第一行 https://example.invalid/desc。\n\n\n说明末行【说尾】";

    const dock = renderCard(
      {
        id: "q:exact_submit",
        items: [
          {
            question: rawQuestion,
            multiSelect: false,
            allowFreeText: true,
            options: [
              { label: rawLabel, description: rawDesc },
              { label: "暂缓" },
            ],
          },
        ],
      },
      {
        onSubmitAnswer: (questionId, answer) => {
          submitted.push({ questionId, answer });
        },
      },
    );

    expect(readVisualText(findDeepestContainer(dock, "【题首】", "【题尾】"))).toBe(
      normalizeExpectedCollapsedNewlines(rawQuestion),
    );
    await user.click(within(dock).getByText(rawLabel));
    await user.click(within(dock).getByTestId("question-submit-ask-q:exact_submit"));

    expect(submitted).toEqual([
      {
        questionId: "q:exact_submit",
        answer: {
          kind: "ask_user",
          answers: [{ question: rawQuestion, selectedLabels: [rawLabel] }],
        },
      },
    ]);
  });
});

describe("题数进度显示（单题不写第 1 题 / 共 1 题、多题照旧、提交页不写成一道题）", () => {
  const SINGLE_ITEM_CARDS: readonly {
    readonly name: string;
    readonly spec: CardSpec;
  }[] = [
    {
      name: "看板钩子单选单题卡",
      spec: {
        id: "q:single_hook",
        source: "hook",
        answerableOnBoard: true,
        items: [{ question: "单题确认？", multiSelect: false, allowFreeText: true, options: [{ label: "是" }, { label: "否" }] }],
      },
    },
    {
      name: "从屏幕认出的多选当前那一题",
      spec: {
        id: "q:single_obs_multi",
        source: "observed",
        answerableOnBoard: true,
        items: [{ question: "通知哪些地方？", multiSelect: true, allowFreeText: false, options: [{ label: "值班群" }, { label: "周报" }] }],
      },
    },
    {
      name: "只读单题卡",
      spec: {
        id: "q:single_readonly",
        source: "observed",
        answerableOnBoard: false,
        items: [{ question: "手动单题？", multiSelect: false, allowFreeText: false, options: [{ label: "甲" }, { label: "乙" }] }],
      },
    },
    {
      name: "从屏幕认出的最后提交页",
      spec: {
        id: "q:steps_submit_page",
        source: "observed",
        answerableOnBoard: true,
        items: [
          {
            question: "目标环境:  预发\n告警渠道:  值班群",
            multiSelect: false,
            allowFreeText: false,
            options: [{ label: "Submit answers" }, { label: "Cancel" }],
          },
        ],
      },
    },
  ];

  const LOCALES: readonly Locale[] = ["zh-CN", "en"];

  it.each(LOCALES)(
    "永远成立（%s）：只有一题的卡和屏幕提交页都不出现「第 1 题 / 共 1 题」或任何题号计数，多选提示照留",
    (locale) => {
      const problems = SINGLE_ITEM_CARDS.flatMap((entry) => collectSingleCardProgressProblems(entry, locale));
      expect(problems).toEqual([]);
    },
  );

  const MULTI_PROGRESS_CASES: readonly {
    readonly locale: Locale;
    readonly expected: readonly string[];
  }[] = [
    { locale: "zh-CN", expected: ["第 1 题 / 共 3 题", "第 2 题 / 共 3 题", "第 3 题 / 共 3 题"] },
    { locale: "en", expected: ["Question 1 of 3", "Question 2 of 3", "Question 3 of 3"] },
  ];

  it.each(MULTI_PROGRESS_CASES)(
    "几道题的卡（$locale）：可答翻页卡和只读多题卡题数进度照旧显示",
    async ({ locale, expected }) => {
      const user = userEvent.setup();
      const threeItems: readonly AskUserQuestionItem[] = [
        { question: "第一问？", multiSelect: false, allowFreeText: false, options: [{ label: "一甲" }, { label: "一乙" }] },
        { question: "第二问？", multiSelect: true, allowFreeText: false, options: [{ label: "二甲" }, { label: "二乙" }] },
        { question: "第三问？", multiSelect: false, allowFreeText: false, options: [{ label: "三甲" }, { label: "三乙" }] },
      ];

      const answerableDock = renderCard({ id: "q:multi_three", source: "hook", answerableOnBoard: true, items: threeItems }, { locale });
      expect(within(answerableDock).getByText(expected[0] ?? "")).toBeTruthy();
      await user.click(within(answerableDock).getByText("一甲"));
      await user.click(within(answerableDock).getByTestId("question-next-ask-q:multi_three"));
      expect(within(answerableDock).getByText(expected[1] ?? "")).toBeTruthy();
      await user.click(within(answerableDock).getByText("二甲"));
      await user.click(within(answerableDock).getByTestId("question-next-ask-q:multi_three"));
      expect(within(answerableDock).getByText(expected[2] ?? "")).toBeTruthy();

      cleanup();
      const readOnlyDock = renderCard({ id: "q:multi_three_ro", source: "observed", answerableOnBoard: false, items: threeItems }, { locale });
      for (const progressText of expected) {
        expect(within(readOnlyDock).getByText(progressText)).toBeTruthy();
      }
    },
  );
});
