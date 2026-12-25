import type { Locator } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ResolvedBoardDist } from "../board-browser-test-fixture.ts";
import { expectCardFitsPhone, pickAndSubmit } from "../board-observed-claude-ask-1058-page-test-fixture.ts";
import { isAnswerPost, openConversation, press, type BoardDevice } from "../board-observed-question-keys-page-test-fixture.ts";
import {
  resolveObservedBoardDist,
  withObservedBoard,
  type FakeAiSpec,
} from "../board-observed-question-keys-test-fixture.ts";
import {
  FAKE_HOME_DIR,
  attachRecordedScreenSequence,
  buildWideClaudeStepScreen,
  buildWideClaudeSubmitScreen,
  measureRowOutsideListAfterResize,
  measureVisualLineLayout,
  openLocalizedBoardPage,
  pressLinkAndReturn,
  readCardAnchors,
  type AnchorSummary,
  type AttachedScreenSequence,
  type VisualLineLayout,
  type WideStepScreenSpec,
} from "./ask-card-links-and-newlines-test-fixture.ts";
import { waitPastDockCardSwapGuard } from "./dock-card-swap-guard-test-fixture.ts";
import { pullUntil, reportByHook } from "./stale-question-card-test-fixture.ts";

const JS_BAD_URL = `${["java", "script"].join("")}:alert(1)`;
const DATA_BAD_URL = "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==";
const FILE_BAD_URL = `file://${FAKE_HOME_DIR}/secret.txt`;

let boardDist: ResolvedBoardDist | null = null;

beforeAll(async () => {
  boardDist = await resolveObservedBoardDist();
});

afterAll(async () => {
  await boardDist?.cleanup();
});

const DEVICES: readonly BoardDevice[] = ["phone", "desktop"];

function idleHookClaude(address: string, name: string, pid: number): FakeAiSpec {
  return {
    address,
    name,
    pid,
    status: { state: "blocked", kind: "question", app: "claude-code", msg: "Waiting for answer" },
    conversation: [
      { type: "user", timestamp: "2026-12-25T06:00:00.000Z", message: { content: "先跟我确认演练参数。" } },
    ],
    screen: { kind: "text", text: "✻ Waiting for hook answer" },
  };
}

function expectOrderedLinesAndSingleBlankGap(layout: VisualLineLayout): void {
  const lineHeight = Math.max(10, layout.singleBefore.bottom - layout.singleBefore.top);
  expect(layout.singleAfter.top, "单次换行必须落到下一行，不能并成同一行").toBeGreaterThanOrEqual(
    layout.singleBefore.bottom - 2,
  );
  const singleGap = layout.singleAfter.top - layout.singleBefore.bottom;
  const blankLineGap = layout.blankAfter.top - layout.blankBefore.bottom;
  expect(blankLineGap, "连续空行处必须留出一行空行的垂直间距").toBeGreaterThanOrEqual(singleGap + lineHeight * 0.5);
  expect(blankLineGap, "连续多行空行最多留一行空行，不能叠出三四行空白").toBeLessThanOrEqual(singleGap + lineHeight * 2.2);
}

async function checkPhoneLayoutWhenNeeded(device: BoardDevice, card: Locator): Promise<void> {
  if (device !== "phone") return;
  await expectCardFitsPhone(card.page(), card);
}

async function checkDragSelectWhenNeeded(device: BoardDevice, row: Locator): Promise<void> {
  if (device !== "desktop") return;
  const page = row.page();
  const line = row.getByText("说明第一行");
  await line.scrollIntoViewIfNeeded();
  const box = await line.boundingBox();
  if (box === null) throw new Error("description has no box");
  await page.mouse.move(box.x + 2, box.y + 6);
  await page.mouse.down();
  await page.mouse.move(box.x + 50, box.y + 6, { steps: 6 });
  await page.mouse.up();
  expect(await page.evaluate("String(getSelection())"), "说明文字拖得选中").not.toBe("");
  expect(await row.getAttribute("data-selected"), "拖选说明文字不算选这一项").toBe("false");
}

function expectNoSingleQuestionProgress(text: string): void {
  expect(text).not.toContain("第 1 题 / 共 1 题");
  expect(text).not.toContain("Question 1 of 1");
}

function expectStepProgressValid(text: string, step: number, totalQuestions: number, browserLocale: "zh-CN" | "en-US"): void {
  expectNoSingleQuestionProgress(text);
  const zhMatch = /第\s*(\d+)\s*题\s*\/\s*共\s*(\d+)\s*题/u.exec(text);
  const enMatch = /Question\s+(\d+)\s+of\s+(\d+)/iu.exec(text);
  if (zhMatch !== null) {
    expect([Number(zhMatch[1]), Number(zhMatch[2])], `zh step ${String(step)}`).toEqual([step, totalQuestions]);
  }
  if (enMatch !== null) {
    expect([Number(enMatch[1]), Number(enMatch[2])], `en step ${String(step)}`).toEqual([step, totalQuestions]);
  }
  if (browserLocale === "zh-CN") {
    expect(enMatch).toBeNull();
  } else {
    expect(zhMatch).toBeNull();
  }
}

describe("浏览器端到端（手机触屏 .tap() 与电脑鼠标 .click()）：网址点开、换行显示、草稿保留与原文提交", () => {
  it.each(DEVICES)(
    "%s：题目和选项说明只认 http/https、排除后接中文标点右括号、保留换行最多一空行、点说明网址只开新页不选中不丢草稿、提交原文一字不差",
    async (device) => {
      const ai = idleHookClaude("t1", "claude-rehearsal", 183_001);
      const rawStep1Question = [
        "【首行】请先看https://example.invalid/handbook说明，以及（http://example.invalid/spec）和 (https://example.invalid/en-guide).",
        `紧接第二行：**不加粗** ${JS_BAD_URL} ${DATA_BAD_URL} ${FILE_BAD_URL}`,
        "",
        "",
        "",
        "【末行】确认选哪套演练方案？",
      ].join("\n");
      const rawStep1Opt0Desc = "【甲首】详见 https://example.invalid/opt-a，点我不选中。\n紧接甲二行\n\n\n\n【甲尾】收尾说明";
      const rawStep1Opt1Desc = "参考 [文档](https://example.invalid/opt-b) 与 file:///srv/fake-home/skip.txt";
      const rawStep2Question = "上线后通知哪几处？\n详见 https://example.invalid/notify。";

      await withObservedBoard([ai], boardDist?.distDir ?? "", async (board) => {
        const hook = await reportByHook(board, "m1:t1", {
          source: "hook",
          kind: "ask_user",
          askUser: {
            items: [
              {
                question: rawStep1Question,
                multiSelect: false,
                allowFreeText: true,
                options: [
                  { label: "稳妥方案（推荐）", recommended: true, description: rawStep1Opt0Desc },
                  { label: "快速方案", description: rawStep1Opt1Desc },
                ],
              },
              {
                question: rawStep2Question,
                multiSelect: true,
                allowFreeText: true,
                options: [
                  { label: "值班群", description: "群规 https://example.invalid/chat-rule！" },
                  { label: "周报归档", description: "模板 https://example.invalid/weekly；请核对" },
                ],
              },
            ],
          },
        });

        const hookPanelTestId = `ask-user-dock-${(await pullUntil(board, "m1:t1")).id}`;

        await openLocalizedBoardPage(board.server, device, "zh-CN", async (page) => {
          let answerPosts = 0;
          page.on("request", (req) => {
            if (req.method() === "POST" && /\/api\/questions\/[^/]+\/answer$/u.test(new URL(req.url()).pathname)) {
              answerPosts += 1;
            }
          });

          const view = await openConversation(page, device, "m1:t1", "claude-rehearsal");
          const card = view.getByTestId(hookPanelTestId);
          await card.getByText("稳妥方案（推荐）", { exact: true }).waitFor({ state: "visible" });
          expect(await card.getByText("第 1 题 / 共 2 题", { exact: true }).count()).toBe(1);

          await checkPhoneLayoutWhenNeeded(device, card);

          const hrefs: readonly AnchorSummary[] = await readCardAnchors(card);
          expect(hrefs).toEqual(
            [
              "https://example.invalid/handbook",
              "http://example.invalid/spec",
              "https://example.invalid/en-guide",
              "https://example.invalid/opt-a",
              "https://example.invalid/opt-b",
            ].map((url) => ({ text: url, href: url, target: "_blank", rel: "noopener noreferrer" })),
          );
          expect(await card.locator("strong, em, code").count()).toBe(0);

          const qLayout = await measureVisualLineLayout(page, hookPanelTestId, "【首行】", "\n紧接第二行：", "\n\n【末行】");
          expect(qLayout.innerText).toBe(rawStep1Question.replace(/\n{3,}/gu, "\n\n"));
          expectOrderedLinesAndSingleBlankGap(qLayout);

          const row0 = card.locator('[data-testid^="ask-option-"][data-testid$="-0-0"]');
          const row1 = card.locator('[data-testid^="ask-option-"][data-testid$="-0-1"]');
          const row0TestId = (await row0.getAttribute("data-testid")) ?? "";
          const descLayout = await measureVisualLineLayout(page, row0TestId, "【甲首】", "\n紧接甲二行", "\n\n【甲尾】");
          expect(descLayout.innerText).toContain(rawStep1Opt0Desc.replace(/\n{3,}/gu, "\n\n"));
          expectOrderedLinesAndSingleBlankGap(descLayout);

          const openedOptA = await pressLinkAndReturn(
            page,
            device,
            row0.getByRole("link", { name: "https://example.invalid/opt-a", exact: true }),
          );
          expect(openedOptA).toBe("https://example.invalid/opt-a");
          expect(await row0.getAttribute("data-selected")).toBe("false");
          expect(answerPosts).toBe(0);

          await press(device, row0.getByText("稳妥方案（推荐）", { exact: true }));
          expect(await row0.getAttribute("data-selected")).toBe("true");

          const openedOptB = await pressLinkAndReturn(
            page,
            device,
            row1.getByRole("link", { name: "https://example.invalid/opt-b", exact: true }),
          );
          expect(openedOptB).toBe("https://example.invalid/opt-b");
          expect(await row0.getAttribute("data-selected")).toBe("true");
          expect(await row1.getAttribute("data-selected")).toBe("false");
          expect(answerPosts).toBe(0);

          await press(device, card.getByRole("button", { name: "下一题", exact: true }));
          await card.getByText("第 2 题 / 共 2 题", { exact: true }).waitFor({ state: "visible" });

          const step2Row0 = card.locator('[data-testid^="ask-option-"][data-testid$="-1-0"]');
          const step2Row1 = card.locator('[data-testid^="ask-option-"][data-testid$="-1-1"]');
          await press(device, step2Row0.getByText("值班群", { exact: true }));
          const freeInput = card.locator('input[data-testid^="ask-freetext-"]');
          await press(device, freeInput);
          await freeInput.fill("还在写一半的备注");

          const openedWeekly = await pressLinkAndReturn(
            page,
            device,
            step2Row1.getByRole("link", { name: "https://example.invalid/weekly", exact: true }),
          );
          expect(openedWeekly).toBe("https://example.invalid/weekly");
          expect(await page.getByTestId("questions-error-banner").count()).toBe(0);
          expect(await step2Row0.getAttribute("data-selected")).toBe("true");
          expect(await step2Row1.getAttribute("data-selected")).toBe("false");
          expect(await freeInput.inputValue()).toBe("还在写一半的备注");
          expect(answerPosts).toBe(0);

          const answered = page.waitForResponse(isAnswerPost);
          await press(device, card.getByRole("button", { name: "提交", exact: true }));
          expect((await answered).status()).toBeLessThan(300);

          expect(await hook.outcome()).toMatchObject({
            status: "answered",
            answer: {
              kind: "ask_user",
              answers: [
                { question: rawStep1Question, selectedLabels: ["稳妥方案（推荐）"] },
                { question: rawStep2Question, selectedLabels: ["值班群"], freeText: "还在写一半的备注" },
              ],
              answersMap: {
                [rawStep1Question]: "稳妥方案（推荐）",
                [rawStep2Question]: "值班群, 还在写一半的备注",
              },
            },
          });
        });
      }, { homeDir: FAKE_HOME_DIR });
    },
  );
});

describe("浏览器端到端：选项整行都能点，屏幕上折断的网址不给点", () => {
  it.each(DEVICES)("%s：点选项行左右两边的留白也选中；视口变矮时，正在选的那一行整行露出来", async (device) => {
    const ai = idleHookClaude("t1", "claude-row-press", 183_021);
    await withObservedBoard([ai], boardDist?.distDir ?? "", async (board) => {
      await reportByHook(board, "m1:t1", {
        source: "hook",
        kind: "ask_user",
        askUser: {
          items: [
            {
              question: "先跑哪几项？",
              multiSelect: true,
              allowFreeText: false,
              options: ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬", "癸"].map((mark) => ({
                label: `项目${mark}`,
                description: "说明第一行\n说明第二行\n说明第三行",
              })),
            },
          ],
        },
      });
      await openLocalizedBoardPage(board.server, device, "zh-CN", async (page) => {
        const view = await openConversation(page, device, "m1:t1", "claude-row-press");
        const rows = view.getByTestId("ask-user-dock").locator('[data-testid^="ask-option-"]');
        await rows.first().waitFor({ state: "visible" });
        await waitPastDockCardSwapGuard(page);
        for (const [at, side] of (["left", "right"] as const).entries()) {
          const row = rows.nth(at);
          const box = await row.boundingBox();
          if (box === null) throw new Error("option row has no box");
          const position = { x: side === "left" ? 4 : box.width - 4, y: box.height / 2 };
          await (device === "phone" ? row.tap({ position }) : row.click({ position }));
          expect(await row.getAttribute("data-selected"), `点${side}边留白`).toBe("true");
        }
        await checkDragSelectWhenNeeded(device, rows.nth(2));
        const outside = await measureRowOutsideListAfterResize(page, (await rows.nth(6).getAttribute("data-testid")) ?? "");
        expect(outside.above, "行顶没被截").toBeLessThanOrEqual(1);
        expect(outside.below, "行底没被截").toBeLessThanOrEqual(1);
      });
    }, { homeDir: FAKE_HOME_DIR });
  });

  it("分步卡和最后的提交页没有原文可对时，正好断在折行处的网址不做成链接，没断的照样能点", async () => {
    const cutInQuestion = `https://example.invalid/${"q".repeat(88)}`;
    const cutInDescription = `https://example.invalid/${"d".repeat(85)}`;
    const screen = buildWideClaudeStepScreen({
      tabsLine: "演练环境 ✔   告警渠道   Submit",
      questionLines: [cutInQuestion, "rest/of/path"],
      multiSelect: false,
      options: [
        { label: "甲", descriptionLines: ["见下面", cutInDescription, "rest/of/path"] },
        { label: "乙", descriptionLines: ["见 https://example.invalid/whole"] },
      ],
    });
    const ai: FakeAiSpec = {
      address: "t1",
      name: "claude-cut-link",
      pid: 183_022,
      status: { state: "blocked", kind: "question", app: "claude-code", msg: "answer: 上一题？ (一 · 二)" },
      conversation: [
        { type: "user", timestamp: "2026-12-25T06:05:00.000Z", message: { content: "分两步问我。" } },
      ],
      screen: { kind: "text", text: screen },
    };
    const submitPageAi: FakeAiSpec = {
      ...ai,
      address: "t2",
      name: "claude-cut-link-submit",
      pid: 183_023,
      screen: {
        kind: "text",
        text: buildWideClaudeSubmitScreen("演练环境 ✔   告警渠道 ✔", [
          `演练环境:  https://example.invalid/${"s".repeat(80)}`,
          "rest/of/path",
          "告警渠道:  https://example.invalid/whole",
        ]),
      },
    };
    await withObservedBoard([ai, submitPageAi], boardDist?.distDir ?? "", async (board) => {
      await openLocalizedBoardPage(board.server, "phone", "zh-CN", async (page) => {
        const submitView = await openConversation(page, "phone", "m1:t2", "claude-cut-link-submit");
        const submitDock = submitView.getByTestId("ask-user-dock");
        await submitDock.getByText("Submit answers", { exact: true }).waitFor({ state: "visible" });
        const submitHrefs = (await readCardAnchors(submitDock)).map((anchor) => anchor.href);
        const view = await openConversation(page, "phone", "m1:t1", "claude-cut-link");
        const dock = view.getByTestId("ask-user-dock");
        await dock.getByText("乙", { exact: true }).waitFor({ state: "visible" });
        expect((await readCardAnchors(dock)).map((anchor) => anchor.href)).toEqual(["https://example.invalid/whole"]);
        expect(submitHrefs, "最后的提交页").toEqual(["https://example.invalid/whole"]);
      });
    }, { homeDir: FAKE_HOME_DIR });
  });
});

describe("浏览器端到端（手机与电脑 × 中英文）：屏幕认出的分步卡、提交页与记录里的多题卡题数显示", () => {
  const MATRIX: readonly {
    readonly device: BoardDevice;
    readonly browserLocale: "zh-CN" | "en-US";
    readonly submitButton: string;
    readonly recordedProgress: readonly [string, string];
  }[] = [
    {
      device: "phone",
      browserLocale: "zh-CN",
      submitButton: "提交",
      recordedProgress: ["第 1 题 / 共 2 题", "第 2 题 / 共 2 题"],
    },
    {
      device: "phone",
      browserLocale: "en-US",
      submitButton: "Submit",
      recordedProgress: ["Question 1 of 2", "Question 2 of 2"],
    },
    {
      device: "desktop",
      browserLocale: "zh-CN",
      submitButton: "提交",
      recordedProgress: ["第 1 题 / 共 2 题", "第 2 题 / 共 2 题"],
    },
    {
      device: "desktop",
      browserLocale: "en-US",
      submitButton: "Submit",
      recordedProgress: ["Question 1 of 2", "Question 2 of 2"],
    },
  ];

  it.each(MATRIX)(
    "$device / $browserLocale：从屏幕认出的两道题与最后提交页都不出现「第 1 题 / 共 1 题」，提交页不写成一道题，记录里两道题照旧",
    async ({ device, browserLocale, submitButton, recordedProgress }) => {
      const step1Spec: WideStepScreenSpec = {
        tabsLine: "演练环境   告警渠道   Submit",
        questionLines: ["第一步先发到哪里？", "说明 https://example.invalid/step-one。"],
        multiSelect: false,
        options: [
          { label: "预发环境", descriptionLines: ["地址 https://example.invalid/staging"] },
          { label: "正式环境", descriptionLines: ["地址 https://example.invalid/prod"] },
        ],
      };
      const step1Screen = buildWideClaudeStepScreen(step1Spec);
      const step2Screen = buildWideClaudeStepScreen({
        tabsLine: "演练环境 ✔   告警渠道   Submit",
        questionLines: ["第二步通知哪些地方？"],
        multiSelect: true,
        options: [
          { label: "值班群", descriptionLines: ["即时通知"] },
          { label: "邮件日报", descriptionLines: ["次日汇总"] },
        ],
      });
      const submitScreen = buildWideClaudeSubmitScreen("演练环境 ✔   告警渠道 ✔", [
        "演练环境:  正式环境",
        "告警渠道:  值班群",
      ]);
      const answeredScreen = "● Answered Claude's questions\n\n✻ Working… (esc to interrupt)";

      const screenStepsAi: FakeAiSpec = {
        address: "t1",
        name: "claude-screen-steps",
        pid: 183_011,
        status: {
          state: "blocked",
          kind: "question",
          app: "claude-code",
          msg: "answer: 第一步先发到哪里？ 说明 https://example.invalid/step-one。 (预发环境 · 正式环境)",
        },
        conversation: [
          { type: "user", timestamp: "2026-12-25T06:05:00.000Z", message: { content: "分两步问我演练环境与告警渠道。" } },
        ],
        screen: { kind: "text", text: step1Screen },
      };

      const recordedMultiAi: FakeAiSpec = {
        address: "t2",
        name: "claude-recorded-multi",
        pid: 183_012,
        status: { state: "blocked", kind: "question", app: "claude-code", msg: "Waiting for multi-question answer" },
        conversation: [
          { type: "user", timestamp: "2026-12-25T06:05:00.000Z", message: { content: "问我两道归档题。" } },
          {
            type: "assistant",
            timestamp: "2026-12-25T06:05:10.000Z",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "toolu_rec_multi",
                  name: "AskUserQuestion",
                  input: {
                    questions: [
                      {
                        question: "归档保留几天？",
                        header: "保留期",
                        multiSelect: false,
                        options: [{ label: "七天" }, { label: "三十天" }],
                      },
                      {
                        question: "归档压不压缩？",
                        header: "压缩",
                        multiSelect: false,
                        options: [{ label: "压缩" }, { label: "原样" }],
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
        screen: { kind: "text", text: "  Ask  保留期   压缩   Submit" },
      };

      await withObservedBoard([screenStepsAi, recordedMultiAi], boardDist?.distDir ?? "", async (board) => {
        const sequence: AttachedScreenSequence = attachRecordedScreenSequence(board, "t1", [
          step1Screen,
          step2Screen,
          submitScreen,
          answeredScreen,
        ]);

        await openLocalizedBoardPage(board.server, device, browserLocale, async (page) => {
          const recView = await openConversation(page, device, "m1:t2", "claude-recorded-multi");
          const recDock = recView.getByTestId("ask-user-dock");
          await recDock.getByText(recordedProgress[0], { exact: true }).waitFor({ state: "visible" });
          expect(await recDock.getByText(recordedProgress[1], { exact: true }).count()).toBe(1);

          const stepsView = await openConversation(page, device, "m1:t1", "claude-screen-steps");
          const step1Card = stepsView.getByTestId(`ask-user-dock-${(await pullUntil(board, "m1:t1")).id}`);
          await step1Card.getByText("正式环境", { exact: true }).waitFor({ state: "visible" });
          await waitPastDockCardSwapGuard(page);
          await checkPhoneLayoutWhenNeeded(device, step1Card);

          expectStepProgressValid(await step1Card.innerText(), 1, 2, browserLocale);
          expect(
            await step1Card.getByRole("link", { name: "https://example.invalid/step-one", exact: true }).getAttribute("href"),
          ).toBe("https://example.invalid/step-one");
          expect(await pickAndSubmit(page, device, step1Card, ["正式环境"], submitButton)).toBeLessThan(300);

          const stepsDock = stepsView.getByTestId("ask-user-dock");
          await stepsDock.getByText("值班群", { exact: true }).waitFor({ state: "visible" });
          await waitPastDockCardSwapGuard(page);
          expectStepProgressValid(await stepsDock.innerText(), 2, 2, browserLocale);
          expect(await pickAndSubmit(page, device, stepsDock, ["值班群"], submitButton)).toBeLessThan(300);

          await stepsDock.getByText("Submit answers", { exact: true }).waitFor({ state: "visible" });
          await waitPastDockCardSwapGuard(page);
          const submitPageText = await stepsDock.innerText();
          expect(submitPageText, "最后的提交页不写成一道题（中文）").not.toMatch(/第\s*\d+\s*题/u);
          expect(submitPageText, "最后的提交页不写成一道题（英文）").not.toMatch(/Question\s+\d+\s+of\s+\d+/iu);

          expect(await pickAndSubmit(page, device, stepsDock, ["Submit answers"], submitButton)).toBeLessThan(300);
          await vi.waitFor(() => {
            expect(sequence.taken()).toEqual([
              { stop: 1, ticked: [] },
              { stop: 3, ticked: [0] },
              { stop: 0, ticked: [] },
            ]);
          });
          expect(sequence.stray()).toEqual([]);
        });
      }, { homeDir: FAKE_HOME_DIR });
    },
  );
});
