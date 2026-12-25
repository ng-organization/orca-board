import { enMessages, zhCnMessages } from "@orca-board/i18n";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { ResolvedBoardDist } from "../board-browser-test-fixture.ts";
import { isAnswerPost } from "../board-observed-question-keys-page-test-fixture.ts";
import {
  resolveObservedBoardDist,
  withObservedBoard,
  type ObservedBoard,
} from "../board-observed-question-keys-test-fixture.ts";
import {
  CLIPPED_NOTICE_TEST_ID,
  DESKTOP_NORMAL,
  DESKTOP_SHORT,
  LANDSCAPE_KEYBOARD_VISIBLE_PX,
  PHONE_LANDSCAPE,
  PHONE_PORTRAIT,
  PORTRAIT_KEYBOARD_VISIBLE_PX,
  TABLET_LANDSCAPE,
  applyViewportPreset,
  buildHookApprovalPayload,
  computeWindowHeightForBodyPx,
  inspectApprovalDock,
  makeHookWaitingAi,
  makeScreenBashAi,
  pressCardTarget,
  resizeWindowHeight,
  sampleAllowFlapping,
  setSoftKeyboard,
  withApprovalBoardPage,
  type ApprovalDockInspection,
  type OpenApprovalSession,
  type ViewportPreset,
} from "./approval-body-visibility-test-fixture.ts";
import { pullUntil, reportByHook } from "./stale-question-card-test-fixture.ts";

// #1862 预写验收测试：批准卡正文（两条虚线之间，或命令/参数预览框）没滚动时露不满 4 整行（不到 4 行则未整段露全），
// 拿掉所有「允许」类按钮（question-allow-once-*、question-allow-suggestion-*），「拒绝」和「看终端画面」照旧能点，
// 提示元素（data-testid="approval-clipped-notice"）按情形给出中英文原句，不来回跳，恢复后真能批。

const COPY_TABLE = {
  rotate_portrait: {
    key: "approval_clipped.rotate_portrait",
    zh: "看不全原文，请竖过来再批，或回终端批",
    en: "The full request is not visible. Rotate to portrait, or approve in its terminal.",
  },
  hide_keyboard: {
    key: "approval_clipped.hide_keyboard",
    zh: "看不全原文，请收起键盘再批，或回终端批",
    en: "The full request is not visible. Hide the keyboard, or approve in its terminal.",
  },
  hide_keyboard_and_rotate: {
    key: "approval_clipped.hide_keyboard_and_rotate",
    zh: "看不全原文，请收起键盘、竖过来再批，或回终端批",
    en: "The full request is not visible. Hide the keyboard and rotate to portrait, or approve in its terminal.",
  },
  taller_window: {
    key: "approval_clipped.taller_window",
    zh: "看不全原文，请把窗口拉高，或回终端批",
    en: "The full request is not visible. Make the window taller, or approve in its terminal.",
  },
  terminal_only: {
    key: "approval_clipped.terminal_only",
    zh: "看不全原文，请回终端批",
    en: "The full request is not visible. Approve in its terminal.",
  },
} as const;

const SIX_LINE_COMMANDS: readonly string[] = [
  "pnpm --filter @orca-board/contract run build",
  "pnpm --filter @orca-board/i18n run build",
  "pnpm --filter @orca-board/board run build",
  "pnpm --filter @orca-board/server run build",
  "node tools/quality/check-style-tokens.ts",
  "rm -rf ./tmp/staging-release-cache",
];

const THREE_LINE_COMMANDS: readonly string[] = [
  "pnpm --filter @orca-board/contract run build",
  "pnpm --filter @orca-board/board run build",
  "node tools/quality/check-style-tokens.ts",
];

const SIX_LINE_INPUT_PREVIEW = [
  "{",
  '  "target": "production-edge-cluster",',
  '  "dryRun": false,',
  '  "pruneOldAssets": true,',
  '  "notifyChannels": ["release-log", "ops-oncall"],',
  '  "confirmDestructive": true',
  "}",
].join("\n");

const TWO_LINE_SUMMARY =
  "准备依次构建四个子包并清掉临时发布缓存目录，跑完会删掉 staging-release-cache 下的旧产物，请核对下面每一行命令。";

const FOUR_LINE_PORTRAIT_SUMMARY =
  "准备在发布分支跑完整的契约编译、看板静态打包与样式令牌核对脚本，核对无误后再清掉本机临时构建目录中的过期产物文件。";

const EXTRA_LONG_PORTRAIT_SUMMARY = [...Array(14).keys()]
  .map((idx) => `第 ${String(idx + 1)} 段前置背景说明：核对发布清单、比对依赖哈希、检查静态资源映射与回滚预案后才执行下方命令。`)
  .join("");

const EXTRA_LONG_SCREEN_SUBTITLE: readonly string[] = [...Array(16).keys()].map(
  (idx) => `Step ${String(idx + 1)}: verify release manifest checksums and rollback snapshot before running`,
);

const FOUR_LINE_SCREEN_SUBTITLE: readonly string[] = [
  "Build contract and board bundles in release mode,",
  "verify style tokens across generated stylesheets,",
  "archive build logs into temporary staging folder,",
  "and clean stale cache directories afterwards.",
];

const SUGGESTION_LABEL = "本次会话都允许发布构建命令";

let boardDist: ResolvedBoardDist | null = null;

beforeAll(async () => {
  boardDist = await resolveObservedBoardDist();
});

afterAll(async () => {
  await boardDist?.cleanup();
});

async function bootScreenBashBoard(
  descriptionLines: readonly string[],
  commandLines: readonly string[],
  run: (ctx: { readonly board: ObservedBoard; readonly questionId: string; readonly agentName: string }) => Promise<void>,
): Promise<void> {
  const ai = makeScreenBashAi({
    address: "t1",
    name: "claude-screen-box",
    pid: 186_201,
    descriptionLines,
    commandLines,
  });
  await withObservedBoard([ai], boardDist?.distDir ?? "", async (board) => {
    const card = await pullUntil(board, "m1:t1");
    await run({ board, questionId: card.id, agentName: ai.name });
  });
}

async function bootHookApprovalBoard(
  opts: {
    readonly summary: string;
    readonly command: string | null;
    readonly inputPreview?: string | null;
    readonly suggestionLabel?: string | null;
  },
  run: (ctx: {
    readonly board: ObservedBoard;
    readonly questionId: string;
    readonly agentName: string;
    readonly waitOutcome: () => Promise<unknown>;
  }) => Promise<void>,
): Promise<void> {
  const ai = makeHookWaitingAi("t2", "claude-hook-cmd", 186_202);
  await withObservedBoard([ai], boardDist?.distDir ?? "", async (board) => {
    const hook = await reportByHook(board, "m1:t2", buildHookApprovalPayload(opts));
    const card = await pullUntil(board, "m1:t2");
    await run({ board, questionId: card.id, agentName: ai.name, waitOutcome: hook.outcome });
  });
}

async function approveScreenCardAndExpectYes(
  session: OpenApprovalSession,
  board: ObservedBoard,
  questionId: string,
): Promise<void> {
  const answered = session.page.waitForResponse(isAnswerPost);
  await pressCardTarget(session.device, session.card.getByTestId(`question-allow-once-${questionId}`));
  expect((await answered).status()).toBeLessThan(300);
  expect(board.core.outcome("t1")).toEqual({ index: 0, label: "Yes", freeText: false });
}

async function submitHookButtonAndReadOutcome(
  session: OpenApprovalSession,
  buttonTestId: string,
  waitOutcome: () => Promise<unknown>,
): Promise<unknown> {
  const pendingWait = waitOutcome();
  await pressCardTarget(session.device, session.card.getByTestId(buttonTestId));
  return pendingWait;
}

async function measureThresholdPairOnDesktop(
  page: Page,
  questionId: string,
  passTargetLines: number,
  passPadPx: number,
  failTargetLines: number,
): Promise<{ readonly pass: ApprovalDockInspection; readonly fail: ApprovalDockInspection }> {
  const base = await inspectApprovalDock(page, questionId);
  const passWindowH = computeWindowHeightForBodyPx(
    DESKTOP_NORMAL.height,
    base,
    Math.ceil(passTargetLines * base.lineHeight + passPadPx),
  );
  await resizeWindowHeight(page, DESKTOP_NORMAL.width, passWindowH);
  const pass = await inspectApprovalDock(page, questionId);

  const failWindowH = computeWindowHeightForBodyPx(
    DESKTOP_NORMAL.height,
    base,
    Math.floor(failTargetLines * base.lineHeight + 3),
  );
  await resizeWindowHeight(page, DESKTOP_NORMAL.width, failWindowH);
  const fail = await inspectApprovalDock(page, questionId);
  return { pass, fail };
}

function readDictionaryEntry(dict: object, key: string): unknown {
  const val: unknown = Reflect.get(dict, key);
  return val;
}

it("词典键与五种受限情形中英文原句一一对应（approval_clipped.*）", () => {
  const actual = Object.fromEntries(
    Object.entries(COPY_TABLE).map(([name, row]) => [
      name,
      {
        zh: readDictionaryEntry(zhCnMessages, row.key),
        en: readDictionaryEntry(enMessages, row.key),
      },
    ]),
  );
  const expected = Object.fromEntries(
    Object.entries(COPY_TABLE).map(([name, row]) => [name, { zh: row.zh, en: row.en }]),
  );
  expect(actual).toEqual(expected);
});

it("手机横屏（触屏 844×390）：看板认出的虚线框（ApprovalScreenBox）露不够 4 行时看不到任何允许按钮，提示竖过来，看终端画面和拒绝照旧能点", async () => {
  await bootScreenBashBoard(
    ["Archive release dist artifacts and prune temporary staging cache"],
    SIX_LINE_COMMANDS,
    async ({ board, questionId, agentName }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: PHONE_LANDSCAPE, agentId: "m1:t1", agentName, questionId },
        async ({ page, view, card, device }) => {
          const metrics = await inspectApprovalDock(page, questionId);
          expect(metrics.boxKind).toBe("screen_box");
          expect(metrics.allowOnceCount, "横屏露不够时拿掉 question-allow-once-*").toBe(0);
          expect(metrics.allowSuggestionCount, "横屏露不够时不出现任何 question-allow-suggestion-*").toBe(0);
          expect(metrics.enabledAllowCount).toBe(0);
          expect(metrics.clippedNoticeCount, `显示 ${CLIPPED_NOTICE_TEST_ID} 提示`).toBe(1);
          expect(metrics.clippedNoticeText).toBe(COPY_TABLE.rotate_portrait.zh);
          expect(metrics.denyVisible, "拒绝按钮照旧能点").toBe(true);
          expect(metrics.viewTerminalVisible, "看终端画面按钮照旧能点").toBe(true);
          expect(metrics.pageScrollWidth).toBeLessThanOrEqual(metrics.pageClientWidth + 1);

          await pressCardTarget(device, card.getByTestId("approval-view-terminal-button"));
          await view.getByTestId("terminal-live-screen").waitFor({ state: "visible" });
          await pressCardTarget(device, view.getByTestId("conversation-subpage-back"));
          await card.waitFor({ state: "visible" });

          const answered = page.waitForResponse(isAnswerPost);
          await pressCardTarget(device, card.getByTestId(`question-deny-${questionId}`));
          expect((await answered).status()).toBeLessThan(300);
          expect(board.core.outcome("t1")).toEqual({ index: 1, label: "No", freeText: false });
        },
      );
    },
  );
});

it("手机横屏（触屏 844×390）：带 question-command-text、question-input-preview 与允许并应用的批准卡同样拿掉全部允许类按钮，拒绝照旧生效", async () => {
  await bootHookApprovalBoard(
    {
      summary: TWO_LINE_SUMMARY,
      command: SIX_LINE_COMMANDS.join("\n"),
      inputPreview: SIX_LINE_INPUT_PREVIEW,
      suggestionLabel: SUGGESTION_LABEL,
    },
    async ({ board, questionId, agentName, waitOutcome }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: PHONE_LANDSCAPE, agentId: "m1:t2", agentName, questionId },
        async (session) => {
          const metrics = await inspectApprovalDock(session.page, questionId);
          expect(metrics.boxKind).toBe("pre_blocks");
          expect(metrics.blocks.map((b) => b.testId)).toEqual(["question-command-text", "question-input-preview"]);
          expect(metrics.allowOnceCount, "question-allow-once-* 已拿掉").toBe(0);
          expect(metrics.allowSuggestionCount, "question-allow-suggestion-*（允许并应用）一并拿掉").toBe(0);
          expect(metrics.clippedNoticeCount).toBe(1);
          expect(metrics.clippedNoticeText).toBe(COPY_TABLE.rotate_portrait.zh);
          expect(metrics.denyVisible).toBe(true);

          const outcome = await submitHookButtonAndReadOutcome(session, `question-deny-${questionId}`, waitOutcome);
          expect(outcome).toMatchObject({
            status: "answered",
            answer: { kind: "approval", decision: "deny" },
          });
        },
      );
    },
  );
});

const FIVE_NOTICE_SCENARIOS: readonly {
  readonly label: string;
  readonly preset: ViewportPreset;
  readonly keyboardPx: number | null;
  readonly extraLongExplanation: boolean;
  readonly copyKey: keyof typeof COPY_TABLE;
}[] = [
  {
    label: "手机横屏（无键盘）",
    preset: PHONE_LANDSCAPE,
    keyboardPx: null,
    extraLongExplanation: false,
    copyKey: "rotate_portrait",
  },
  {
    label: "竖屏弹着键盘",
    preset: PHONE_PORTRAIT,
    keyboardPx: PORTRAIT_KEYBOARD_VISIBLE_PX,
    extraLongExplanation: false,
    copyKey: "hide_keyboard",
  },
  {
    label: "横屏又弹着键盘",
    preset: PHONE_LANDSCAPE,
    keyboardPx: LANDSCAPE_KEYBOARD_VISIBLE_PX,
    extraLongExplanation: false,
    copyKey: "hide_keyboard_and_rotate",
  },
  {
    label: "电脑窗口拉得太矮（鼠标）",
    preset: DESKTOP_SHORT,
    keyboardPx: null,
    extraLongExplanation: false,
    copyKey: "taller_window",
  },
  {
    label: "平常竖屏但说明特别长",
    preset: PHONE_PORTRAIT,
    keyboardPx: null,
    extraLongExplanation: true,
    copyKey: "terminal_only",
  },
];

it.each(["zh-CN", "en"] as const)(
  "五种受限情形在 %s 界面下各自显示表里对应原句，且两种卡（ApprovalScreenBox 与命令原文框）在竖屏长说明下都给出回终端批",
  async (locale) => {
    const langField = locale === "zh-CN" ? "zh" : "en";
    for (const scenario of FIVE_NOTICE_SCENARIOS) {
      const summary = scenario.extraLongExplanation ? EXTRA_LONG_PORTRAIT_SUMMARY : TWO_LINE_SUMMARY;
      await bootHookApprovalBoard(
        { summary, command: SIX_LINE_COMMANDS.join("\n"), suggestionLabel: SUGGESTION_LABEL },
        async ({ board, questionId, agentName }) => {
          await withApprovalBoardPage(
            board.server,
            { preset: scenario.preset, locale, agentId: "m1:t2", agentName, questionId },
            async ({ page }) => {
              await setSoftKeyboard(page, scenario.keyboardPx);
              const metrics = await inspectApprovalDock(page, questionId);
              expect(
                {
                  scenario: scenario.label,
                  keyboardOpen: metrics.keyboardOpenClass,
                  enabledAllow: metrics.enabledAllowCount,
                  denyVisible: metrics.denyVisible,
                  notice: metrics.clippedNoticeText,
                },
                `${locale} · ${scenario.label}`,
              ).toEqual({
                scenario: scenario.label,
                keyboardOpen: scenario.keyboardPx !== null,
                enabledAllow: 0,
                denyVisible: true,
                notice: COPY_TABLE[scenario.copyKey][langField],
              });
            },
          );
        },
      );
    }

    await bootScreenBashBoard(EXTRA_LONG_SCREEN_SUBTITLE, SIX_LINE_COMMANDS, async ({ board, questionId, agentName }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: PHONE_PORTRAIT, locale, agentId: "m1:t1", agentName, questionId },
        async ({ page }) => {
          const metrics = await inspectApprovalDock(page, questionId);
          expect(metrics.boxKind).toBe("screen_box");
          expect(metrics.enabledAllowCount).toBe(0);
          expect(metrics.clippedNoticeText).toBe(COPY_TABLE.terminal_only[langField]);
        },
      );
    });
  },
);

it("门槛（6 行正文）：ApprovalScreenBox 与命令原文框露得出 4 整行时照旧能点，少 1 行（只露 3 行）立刻拿掉允许按钮", async () => {
  await bootScreenBashBoard(
    ["Verify build outputs before pruning temporary cache"],
    SIX_LINE_COMMANDS,
    async ({ board, questionId, agentName }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: DESKTOP_NORMAL, agentId: "m1:t1", agentName, questionId },
        async ({ page }) => {
          const { pass, fail } = await measureThresholdPairOnDesktop(page, questionId, 4, 4, 3);
          expect(pass.minContentVisibleLines, "正好露满 4 整行（第 5–6 行在滚动区）").toBeGreaterThanOrEqual(4);
          expect(pass.minContentVisibleLines).toBeLessThan(5);
          expect(pass.allowOnceCount, "露满 4 整行照旧能点允许").toBe(1);
          expect(pass.clippedNoticeCount).toBe(0);
          expect(fail.enabledAllowCount, "少 1 行（只够露 3 行）就不给点允许").toBe(0);
          expect(fail.clippedNoticeText).toBe(COPY_TABLE.taller_window.zh);
        },
      );
    },
  );

  await bootHookApprovalBoard(
    { summary: TWO_LINE_SUMMARY, command: SIX_LINE_COMMANDS.join("\n"), suggestionLabel: SUGGESTION_LABEL },
    async ({ board, questionId, agentName }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: DESKTOP_NORMAL, agentId: "m1:t2", agentName, questionId },
        async ({ page }) => {
          const { pass, fail } = await measureThresholdPairOnDesktop(page, questionId, 4, 4, 3);
          expect(pass.minContentVisibleLines).toBeGreaterThanOrEqual(4);
          expect(pass.minContentVisibleLines).toBeLessThan(5);
          expect({ once: pass.allowOnceCount, sug: pass.allowSuggestionCount, notice: pass.clippedNoticeCount }).toEqual({
            once: 1,
            sug: 1,
            notice: 0,
          });
          expect(fail.enabledAllowCount).toBe(0);
          expect(fail.clippedNoticeText).toBe(COPY_TABLE.taller_window.zh);
        },
      );
    },
  );
});

it("门槛（正文本来不到 4 行，共 3 行）：3 行整段露全（即使虚线框下方提问句还在滚动区）照旧能点；少 1 行只露 2 行就不给点", async () => {
  await bootScreenBashBoard(
    ["Run three-step verification"],
    THREE_LINE_COMMANDS,
    async ({ board, questionId, agentName }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: DESKTOP_NORMAL, agentId: "m1:t1", agentName, questionId },
        async ({ page }) => {
          const { pass, fail } = await measureThresholdPairOnDesktop(page, questionId, 3, 10, 2);
          expect(pass.meetsStrictContentThreshold, "两条虚线之间 3 行已整段露全").toBe(true);
          expect(pass.allowOnceCount, "不到 4 行但整段露全照旧能点").toBe(1);
          expect(pass.clippedNoticeCount).toBe(0);
          expect(fail.enabledAllowCount, "3 行正文只露出 2 行时不给点").toBe(0);
          expect(fail.clippedNoticeText).toBe(COPY_TABLE.taller_window.zh);
        },
      );
    },
  );

  await bootHookApprovalBoard(
    { summary: TWO_LINE_SUMMARY, command: THREE_LINE_COMMANDS.join("\n"), suggestionLabel: SUGGESTION_LABEL },
    async ({ board, questionId, agentName }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: DESKTOP_NORMAL, agentId: "m1:t2", agentName, questionId },
        async ({ page }) => {
          const { pass, fail } = await measureThresholdPairOnDesktop(page, questionId, 3, 4, 2);
          expect(pass.meetsStrictContentThreshold).toBe(true);
          expect(pass.allowOnceCount).toBe(1);
          expect(pass.allowSuggestionCount).toBe(1);
          expect(fail.enabledAllowCount).toBe(0);
          expect(fail.clippedNoticeCount).toBe(1);
        },
      );
    },
  );
});

async function assertNoFlappingAtThreeLineTrap(page: Page, questionId: string): Promise<void> {
  const base = await inspectApprovalDock(page, questionId);
  const trapWindowH = computeWindowHeightForBodyPx(
    DESKTOP_NORMAL.height,
    base,
    Math.floor(3 * base.lineHeight + 3),
  );
  await resizeWindowHeight(page, DESKTOP_NORMAL.width, trapWindowH);
  const firstSample = await sampleAllowFlapping(page, questionId, 16);
  expect(firstSample.mutationSawAllow, "16 帧内 MutationObserver 未见任何允许按钮闪现").toBe(false);
  expect(firstSample.maxVisibleAllowCount).toBe(0);
  expect(firstSample.minNoticeCount).toBe(1);

  await resizeWindowHeight(page, DESKTOP_NORMAL.width, trapWindowH + 2);
  const secondSample = await sampleAllowFlapping(page, questionId, 12);
  expect(secondSample.mutationSawAllow, "微调高度仍处于允许在时不足 4 行区间，不来回跳").toBe(false);
  expect(secondSample.maxVisibleAllowCount).toBe(0);
  expect(secondSample.minNoticeCount).toBe(1);
}

it("不来回跳：拿掉两个允许按钮后原文框腾出高度变高到超过 4 行，连续多帧与微小尺寸抖动下允许按钮也不会冒出来", async () => {
  expect.hasAssertions();
  await bootHookApprovalBoard(
    { summary: TWO_LINE_SUMMARY, command: SIX_LINE_COMMANDS.join("\n"), suggestionLabel: SUGGESTION_LABEL },
    async ({ board, questionId, agentName }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: DESKTOP_NORMAL, agentId: "m1:t2", agentName, questionId },
        async ({ page }) => {
          await assertNoFlappingAtThreeLineTrap(page, questionId);
        },
      );
    },
  );

  await bootScreenBashBoard(
    ["Verify build outputs before pruning temporary cache"],
    SIX_LINE_COMMANDS,
    async ({ board, questionId, agentName }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: DESKTOP_NORMAL, agentId: "m1:t1", agentName, questionId },
        async ({ page }) => {
          await assertNoFlappingAtThreeLineTrap(page, questionId);
        },
      );
    },
  );
});

it("平常竖屏（390×844）说明折 4 行照样能点；电脑（1280×800）与平板横屏（1180×820）露得够时样子和按钮都不变", async () => {
  await bootHookApprovalBoard(
    { summary: FOUR_LINE_PORTRAIT_SUMMARY, command: SIX_LINE_COMMANDS.join("\n"), suggestionLabel: SUGGESTION_LABEL },
    async ({ board, questionId, agentName, waitOutcome }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: PHONE_PORTRAIT, agentId: "m1:t2", agentName, questionId },
        async (session) => {
          const portrait = await inspectApprovalDock(session.page, questionId);
          expect(portrait.explanationVisualLines, "前提：竖屏说明确实折到了至少 4 行").toBeGreaterThanOrEqual(3.8);
          expect(portrait.meetsStrictContentThreshold, "正文仍露够 4 整行").toBe(true);
          expect(portrait.allowOnceCount).toBe(1);
          expect(portrait.allowSuggestionCount).toBe(1);
          expect(portrait.clippedNoticeCount).toBe(0);
          expect(portrait.hasTopLeftAmberDot).toBe(true);
          expect(portrait.pageScrollWidth).toBeLessThanOrEqual(portrait.pageClientWidth + 1);

          const outcome = await submitHookButtonAndReadOutcome(
            session,
            `question-allow-once-${questionId}`,
            waitOutcome,
          );
          expect(outcome).toMatchObject({
            status: "answered",
            answer: { kind: "approval", decision: "allow" },
          });
        },
      );
    },
  );

  for (const preset of [DESKTOP_NORMAL, TABLET_LANDSCAPE] as const) {
    await bootScreenBashBoard(
      FOUR_LINE_SCREEN_SUBTITLE,
      SIX_LINE_COMMANDS,
      async ({ board, questionId, agentName }) => {
        await withApprovalBoardPage(
          board.server,
          { preset, agentId: "m1:t1", agentName, questionId },
          async (session) => {
            const metrics = await inspectApprovalDock(session.page, questionId);
            expect(metrics.explanationVisualLines).toBeGreaterThanOrEqual(3.8);
            expect(metrics.meetsStrictContentThreshold).toBe(true);
            expect(metrics.clippedNoticeCount).toBe(0);
            expect(metrics.hasTopLeftAmberDot).toBe(true);
            expect(metrics.visibleButtonTexts).toEqual(["允许这一次", "拒绝", "看终端画面"]);
            await approveScreenCardAndExpectYes(session, board, questionId);
          },
        );
      },
    );
  }
});

it("照提示恢复后按钮回来且真能批：横屏转回竖屏、竖屏收起键盘、横屏又弹键盘先收键盘再转竖屏、电脑拉高窗口", async () => {
  await bootScreenBashBoard(
    ["Archive release dist artifacts and prune temporary staging cache"],
    SIX_LINE_COMMANDS,
    async ({ board, questionId, agentName }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: PHONE_LANDSCAPE, agentId: "m1:t1", agentName, questionId },
        async (session) => {
          await setSoftKeyboard(session.page, LANDSCAPE_KEYBOARD_VISIBLE_PX);
          const bothBlocked = await inspectApprovalDock(session.page, questionId);
          expect(bothBlocked.enabledAllowCount).toBe(0);
          expect(bothBlocked.clippedNoticeText).toBe(COPY_TABLE.hide_keyboard_and_rotate.zh);

          await setSoftKeyboard(session.page, null);
          const stillLandscape = await inspectApprovalDock(session.page, questionId);
          expect(stillLandscape.enabledAllowCount, "只收起键盘、仍横屏时依然露不够，不能提前放行").toBe(0);
          expect(stillLandscape.clippedNoticeText).toBe(COPY_TABLE.rotate_portrait.zh);

          await applyViewportPreset(session.page, PHONE_PORTRAIT);
          const recovered = await inspectApprovalDock(session.page, questionId);
          expect(recovered.meetsStrictContentThreshold).toBe(true);
          expect(recovered.allowOnceCount, "转回竖屏后允许按钮恢复").toBe(1);
          expect(recovered.clippedNoticeCount).toBe(0);
          await approveScreenCardAndExpectYes(session, board, questionId);
        },
      );
    },
  );

  const hookRecoveryCases: readonly {
    readonly startPreset: ViewportPreset;
    readonly setupBlocked: (page: Page) => Promise<void>;
    readonly recover: (page: Page) => Promise<void>;
    readonly buttonSuffix: string;
    readonly expectedDecision: Record<string, unknown>;
  }[] = [
    {
      startPreset: PHONE_PORTRAIT,
      setupBlocked: (page) => setSoftKeyboard(page, PORTRAIT_KEYBOARD_VISIBLE_PX),
      recover: (page) => setSoftKeyboard(page, null),
      buttonSuffix: "allow-suggestion",
      expectedDecision: { kind: "approval", decision: "allow", selectedSuggestionIndexes: [0] },
    },
    {
      startPreset: DESKTOP_SHORT,
      setupBlocked: () => Promise.resolve(),
      recover: (page) => resizeWindowHeight(page, DESKTOP_NORMAL.width, DESKTOP_NORMAL.height),
      buttonSuffix: "allow-once",
      expectedDecision: { kind: "approval", decision: "allow" },
    },
  ];

  for (const item of hookRecoveryCases) {
    await bootHookApprovalBoard(
      { summary: TWO_LINE_SUMMARY, command: SIX_LINE_COMMANDS.join("\n"), suggestionLabel: SUGGESTION_LABEL },
      async ({ board, questionId, agentName, waitOutcome }) => {
        await withApprovalBoardPage(
          board.server,
          { preset: item.startPreset, agentId: "m1:t2", agentName, questionId },
          async (session) => {
            await item.setupBlocked(session.page);
            expect((await inspectApprovalDock(session.page, questionId)).enabledAllowCount).toBe(0);

            await item.recover(session.page);
            const recovered = await inspectApprovalDock(session.page, questionId);
            expect({
              once: recovered.allowOnceCount,
              sug: recovered.allowSuggestionCount,
              notice: recovered.clippedNoticeCount,
            }).toEqual({ once: 1, sug: 1, notice: 0 });

            const btnId =
              item.buttonSuffix === "allow-suggestion"
                ? `question-allow-suggestion-${questionId}-0`
                : `question-allow-once-${questionId}`;
            const outcome = await submitHookButtonAndReadOutcome(session, btnId, waitOutcome);
            expect(outcome).toMatchObject({ status: "answered", answer: item.expectedDecision });
          },
        );
      },
    );
  }
});

const SWEEP_STOPS: readonly {
  readonly name: string;
  readonly preset: ViewportPreset;
  readonly keyboardPx: number | null;
}[] = [
  { name: "phone-landscape", preset: PHONE_LANDSCAPE, keyboardPx: null },
  { name: "phone-landscape-kb", preset: PHONE_LANDSCAPE, keyboardPx: LANDSCAPE_KEYBOARD_VISIBLE_PX },
  { name: "phone-portrait-kb", preset: PHONE_PORTRAIT, keyboardPx: PORTRAIT_KEYBOARD_VISIBLE_PX },
  { name: "phone-portrait", preset: PHONE_PORTRAIT, keyboardPx: null },
  {
    name: "small-landscape-667x375",
    preset: { device: "phone", touch: true, width: 667, height: 375, safeTop: 0, safeBottom: 21, scaleFactor: 2 },
    keyboardPx: null,
  },
  {
    name: "tablet-portrait-768x1024",
    preset: { device: "phone", touch: true, width: 768, height: 1024, safeTop: 24, safeBottom: 20, scaleFactor: 2 },
    keyboardPx: null,
  },
  { name: "tablet-landscape", preset: TABLET_LANDSCAPE, keyboardPx: null },
  { name: "desktop-short-320", preset: DESKTOP_SHORT, keyboardPx: null },
  {
    name: "desktop-mid-430",
    preset: { device: "desktop", touch: false, width: 1280, height: 430, safeTop: 0, safeBottom: 0, scaleFactor: 1 },
    keyboardPx: null,
  },
  { name: "desktop-normal-800", preset: DESKTOP_NORMAL, keyboardPx: null },
];

async function sweepViewportStops(
  page: Page,
  questionId: string,
  tag: string,
): Promise<{ readonly allowed: number; readonly blocked: number; readonly violations: readonly string[] }> {
  const violations: string[] = [];
  let allowed = 0;
  let blocked = 0;
  for (const stop of SWEEP_STOPS) {
    await applyViewportPreset(page, stop.preset);
    await setSoftKeyboard(page, stop.keyboardPx);
    const m = await inspectApprovalDock(page, questionId);
    if (m.enabledAllowCount > 0) {
      allowed += 1;
      if (!m.meetsThreshold || m.clippedNoticeCount !== 0) {
        violations.push(
          `${tag}@${stop.name}: allow=${String(m.enabledAllowCount)} lines=${m.minPaddingVisibleLines.toFixed(2)} notice=${String(m.clippedNoticeCount)}`,
        );
      }
    } else {
      blocked += 1;
    }
  }
  return { allowed, blocked, violations };
}

it("跨视口不变量：不管什么视口和键盘高度，只要屏幕上有能点的允许类按钮，两种卡的正文此刻就一定露够了门槛", async () => {
  const emptySweep: { readonly allowed: number; readonly blocked: number; readonly violations: readonly string[] } = {
    allowed: 0,
    blocked: 0,
    violations: [],
  };
  let screenSweep = emptySweep;
  let preSweep = emptySweep;

  await bootScreenBashBoard(
    ["Archive release dist artifacts and prune temporary staging cache"],
    SIX_LINE_COMMANDS,
    async ({ board, questionId, agentName }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: PHONE_PORTRAIT, agentId: "m1:t1", agentName, questionId },
        async ({ page }) => {
          screenSweep = await sweepViewportStops(page, questionId, "screen_box");
        },
      );
    },
  );

  await bootHookApprovalBoard(
    {
      summary: TWO_LINE_SUMMARY,
      command: SIX_LINE_COMMANDS.join("\n"),
      inputPreview: SIX_LINE_INPUT_PREVIEW,
      suggestionLabel: SUGGESTION_LABEL,
    },
    async ({ board, questionId, agentName }) => {
      await withApprovalBoardPage(
        board.server,
        { preset: DESKTOP_NORMAL, agentId: "m1:t2", agentName, questionId },
        async ({ page }) => {
          preSweep = await sweepViewportStops(page, questionId, "pre_blocks");
        },
      );
    },
  );

  expect(screenSweep.allowed, "ApprovalScreenBox 扫过的视口覆盖了放行态").toBeGreaterThan(0);
  expect(screenSweep.blocked, "ApprovalScreenBox 扫过的视口覆盖了拦截态").toBeGreaterThan(0);
  expect(preSweep.allowed, "命令原文框扫过的视口覆盖了放行态").toBeGreaterThan(0);
  expect(preSweep.blocked, "命令原文框扫过的视口覆盖了拦截态").toBeGreaterThan(0);
  expect([...screenSweep.violations, ...preSweep.violations], "任何时候只要允许按钮可见可点，正文此刻都已露够门槛").toEqual([]);
});
