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
  FIELDS_BOX_CLIP_JS,
  LANDSCAPE_KEYBOARD_VISIBLE_PX,
  PHONE_LANDSCAPE,
  PHONE_PORTRAIT,
  PHONE_SE_PORTRAIT,
  PORTRAIT_KEYBOARD_VISIBLE_PX,
  SE_PORTRAIT_KEYBOARD_VISIBLE_PX,
  TABLET_LANDSCAPE,
  VISIBLE_FIELD_BODY_LINES_JS,
  applyViewportPreset,
  buildExpectedSessionPermissionRule,
  buildHookApprovalPayload,
  computeWindowHeightForBodyPx,
  inspectApprovalDock,
  makeHookWaitingAi,
  makeScreenBashAi,
  pressCardTarget,
  readViewportEventCount,
  resizeWindowHeight,
  resumeWithStaleViewport,
  sampleAllowFlapping,
  scrollApprovalBodyBox,
  setSoftKeyboard,
  setUpperSqueezeBanner,
  withApprovalBoardPage,
  zoomPage,
  type ApprovalDockInspection,
  type HookApprovalPayloadOptions,
  type OpenApprovalSession,
  type ViewportPreset,
} from "./approval-body-visibility-test-fixture.ts";
import { pullUntil, reportByHook } from "./stale-question-card-test-fixture.ts";

// #1862 预写验收测试（第 2 轮修订）：
// 按文字的行算门槛，原文框上下内边距不算露出来的部分，按未滚动位置量；露不满 4 整行（正文本来不到 4 行则未整段露全）时
// 拿掉所有「允许」类按钮，提示按情形给出中英文原句；横着单行不折行与无原文框照旧能点；框自己被挤矮、滚动后重算、长说明、
// 375×667 弹键盘剩 330、路径无关与长「允许并应用」恢复后点击命中及 updatedPermissions 全部逐条把关。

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

const VALID_ZH_NOTICES: ReadonlySet<string> = new Set(Object.values(COPY_TABLE).map((entry) => entry.zh));

// 每条均不超过 24 个半角字符，在 375×667 与 390×844 竖屏虚线框（含引导符与竖线前缀）及原文框内均单行不折行。
const EIGHT_LINE_COMMANDS: readonly string[] = [
  "pnpm run build:types",
  "pnpm run build:i18n",
  "pnpm run build:host",
  "pnpm run build:board",
  "pnpm run build:srv",
  "pnpm run check:style",
  "pnpm run check:arch",
  "rm -rf ./tmp/staging",
];

const SIX_LINE_COMMANDS: readonly string[] = EIGHT_LINE_COMMANDS.slice(0, 6);
const FOUR_LINE_COMMANDS: readonly string[] = EIGHT_LINE_COMMANDS.slice(0, 4);
const THREE_LINE_COMMANDS: readonly string[] = EIGHT_LINE_COMMANDS.slice(0, 3);
const SHORT_SCREEN_SUBTITLE: readonly string[] = ["Archive release dist artifacts and prune temporary staging cache"];

const SIX_LINE_INPUT_PREVIEW = [
  "{",
  '  "env": "staging",',
  '  "dryRun": false,',
  '  "prune": true,',
  '  "confirm": true',
  "}",
].join("\n");

const SINGLE_LINE_LONG_JSON_PREVIEW = JSON.stringify({
  file_path: "/workspace/release/deploy-manifest.json",
  encoding: "utf-8",
  content:
    "version=2026.12.25;bundles=contract,i18n,host-runtime,board,server,cli;verify_checksums=sha256;rollout_stage=canary-west-2;fallback_snapshot=release-2026-12-24-stable;notify_channels=release-audit,ops-handoff;strict_token_gate=enabled",
});

const TWO_LINE_SUMMARY =
  "准备依次构建子包并清掉临时发布缓存目录，跑完会删掉 staging-release-cache 下的旧产物，请核对下面每一行命令。";

// 四个不能从中间断开的长词，每个都超过行宽一半、不到一整行：不管机器上装了哪些字体，都正好一词一行、折成 4 行。
const FOUR_LINE_PORTRAIT_SUMMARY =
  "verify_contract_bundles_ok compile_board_and_i18n_ok archive_staging_logs_done prune_stale_build_caches";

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

// 单条说明在 390×844 竖屏虚线框（约 35–37 等宽字符/行）内自然折成 4 视觉行；去掉虚线前空行后正好计 4 行。
const PORTRAIT_WRAPPED_SCREEN_SUBTITLE: readonly string[] = [
  "Verify contract and board release bundles, validate generated stylesheet-token ruleset, archive staging build logs, and prune.",
];

const SUGGESTION_LABEL = "本次会话都允许发布构建命令";

const LONG_PORTRAIT_SUGGESTION_LABEL =
  "本次会话始终放行发布流水线里的契约编译、多语言词典完整性核对、宿主运行时产物打包、看板静态资源构建、服务端接口类型检查、样式令牌扫描、目录结构门禁核验以及临时发布缓存目录清理命令";

const STANDARD_SIX_LINE_HOOK: HookApprovalPayloadOptions = {
  summary: TWO_LINE_SUMMARY,
  command: SIX_LINE_COMMANDS.join("\n"),
  suggestionLabel: SUGGESTION_LABEL,
};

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

async function withScreenBashPage(
  preset: ViewportPreset,
  descriptionLines: readonly string[],
  commandLines: readonly string[],
  run: (ctx: {
    readonly board: ObservedBoard;
    readonly questionId: string;
    readonly agentName: string;
    readonly session: OpenApprovalSession;
  }) => Promise<void>,
  locale: "zh-CN" | "en" = "zh-CN",
): Promise<void> {
  await bootScreenBashBoard(descriptionLines, commandLines, async ({ board, questionId, agentName }) => {
    await withApprovalBoardPage(
      board.server,
      { boardToken: board.boardToken, preset, locale, agentId: "m1:t1", agentName, questionId },
      async (session) => {
        await run({ board, questionId, agentName, session });
      },
    );
  });
}

async function bootHookApprovalBoard(
  opts: HookApprovalPayloadOptions,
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

async function withHookApprovalPage(
  preset: ViewportPreset,
  opts: HookApprovalPayloadOptions,
  run: (ctx: {
    readonly board: ObservedBoard;
    readonly questionId: string;
    readonly agentName: string;
    readonly waitOutcome: () => Promise<unknown>;
    readonly session: OpenApprovalSession;
  }) => Promise<void>,
  locale: "zh-CN" | "en" = "zh-CN",
): Promise<void> {
  await bootHookApprovalBoard(opts, async ({ board, questionId, agentName, waitOutcome }) => {
    await withApprovalBoardPage(
      board.server,
      { boardToken: board.boardToken, preset, locale, agentId: "m1:t2", agentName, questionId },
      async (session) => {
        await run({ board, questionId, agentName, waitOutcome, session });
      },
    );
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

async function submitHookAllowOnceAndExpectCleanAllow(
  session: OpenApprovalSession,
  questionId: string,
  waitOutcome: () => Promise<unknown>,
): Promise<void> {
  const outcome = await submitHookButtonAndReadOutcome(session, `question-allow-once-${questionId}`, waitOutcome);
  expect(outcome).toMatchObject({
    status: "answered",
    answer: { kind: "approval", decision: "allow", updatedPermissions: [] },
  });
}

/** 按单子第二部分：给点一侧取正好 targetLines 行（ceil），不给点一侧取 targetLines 行差 2 像素（floor）。 */
async function measureThresholdPairOnDesktop(
  page: Page,
  questionId: string,
  targetLines: number,
): Promise<{
  readonly passWindowH: number;
  readonly failWindowH: number;
  readonly pass: ApprovalDockInspection;
  readonly fail: ApprovalDockInspection;
}> {
  const base = await inspectApprovalDock(page, questionId);
  const first = base.blocks[0];
  if (first === undefined) throw new Error("missing body block for threshold pair");
  const passTargetPx = Math.min(targetLines * base.lineHeight, first.unclippedContentSpace);
  const failTargetPx = Math.min(targetLines * base.lineHeight, first.totalBodyHeight) - 2;

  const passWindowH = computeWindowHeightForBodyPx(DESKTOP_NORMAL.height, base, passTargetPx, "ceil");
  await resizeWindowHeight(page, DESKTOP_NORMAL.width, passWindowH);
  const pass = await inspectApprovalDock(page, questionId);

  const failWindowH = computeWindowHeightForBodyPx(DESKTOP_NORMAL.height, base, failTargetPx, "floor");
  await resizeWindowHeight(page, DESKTOP_NORMAL.width, failWindowH);
  const fail = await inspectApprovalDock(page, questionId);
  return { passWindowH, failWindowH, pass, fail };
}

function assertDesktopThresholdPairOutcome(
  pair: { readonly pass: ApprovalDockInspection; readonly fail: ApprovalDockInspection },
  expectedSuggestionCount: number,
): void {
  expect(pair.pass.meetsThreshold).toBe(true);
  expect({
    once: pair.pass.allowOnceCount,
    sug: pair.pass.allowSuggestionCount,
    notice: pair.pass.clippedNoticeCount,
  }).toEqual({
    once: 1,
    sug: expectedSuggestionCount,
    notice: 0,
  });
  expect(pair.fail.enabledAllowCount).toBe(0);
  expect(pair.fail.clippedNoticeCount).toBe(1);
  expect(pair.fail.clippedNoticeText).toBe(COPY_TABLE.taller_window.zh);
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
  await withScreenBashPage(
    PHONE_LANDSCAPE,
    SHORT_SCREEN_SUBTITLE,
    SIX_LINE_COMMANDS,
    async ({ board, questionId, session }) => {
      const { page, view, card, device } = session;
      const metrics = await inspectApprovalDock(page, questionId);
      expect(metrics.boxKind).toBe("screen_box");
      expect(metrics.allowOnceCount, "横屏露不够时拿掉 question-allow-once-*").toBe(0);
      expect(metrics.allowSuggestionCount, "横屏露不够时不出现任何 question-allow-suggestion-*").toBe(0);
      expect(metrics.enabledAllowCount).toBe(0);
      expect(metrics.clippedNoticeCount, `显示 ${CLIPPED_NOTICE_TEST_ID} 提示`).toBe(1);
      expect(metrics.clippedNoticeText).toBe(COPY_TABLE.rotate_portrait.zh);
      expect(metrics.denyVisible, "拒绝按钮照旧画出来能点").toBe(true);
      expect(metrics.viewTerminalVisible, "看终端画面按钮照旧画出来能点").toBe(true);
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
});

it("手机横屏（触屏 844×390）：带 question-command-text、question-input-preview 与允许并应用的批准卡同样拿掉全部允许类按钮，拒绝照旧生效", async () => {
  await withHookApprovalPage(
    PHONE_LANDSCAPE,
    { ...STANDARD_SIX_LINE_HOOK, inputPreview: SIX_LINE_INPUT_PREVIEW },
    async ({ questionId, waitOutcome, session }) => {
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
});

interface NoticeScenario {
  readonly label: string;
  readonly preset: ViewportPreset;
  readonly keyboardPx: number | null;
  readonly payload: HookApprovalPayloadOptions;
  readonly copyKey: keyof typeof COPY_TABLE;
}

const PORTRAIT_BLOCKED_LONG_PATH =
  `/workspace/${"nested-release-package/".repeat(22)}manifest.json`;

const SIXTY_LINE_WRITE_CONTENT = [...Array(60).keys()]
  .map((idx) => `export const line_${String(idx + 1).padStart(2, "0")} = ${String(idx + 1)};`)
  .join("\n");

const TWO_LINE_DESKTOP_WRITE_PATH =
  `/workspace/release/packages/approval-card-visibility/${"very-long-segment-".repeat(6)}deploy-manifest.json`;

const HOOK_PORTRAIT_KB_AND_LANDSCAPE_NOTICE_SCENARIOS: readonly NoticeScenario[] = [
  {
    label: "手机横屏（无键盘）",
    preset: PHONE_LANDSCAPE,
    keyboardPx: null,
    payload: STANDARD_SIX_LINE_HOOK,
    copyKey: "rotate_portrait",
  },
  {
    label: "竖屏 390×844 弹着键盘剩 420",
    preset: PHONE_PORTRAIT,
    keyboardPx: PORTRAIT_KEYBOARD_VISIBLE_PX,
    payload: STANDARD_SIX_LINE_HOOK,
    copyKey: "hide_keyboard",
  },
  {
    label: "竖屏 375×667 弹着键盘只剩 330（小于屏宽 375）",
    preset: PHONE_SE_PORTRAIT,
    keyboardPx: SE_PORTRAIT_KEYBOARD_VISIBLE_PX,
    payload: STANDARD_SIX_LINE_HOOK,
    copyKey: "hide_keyboard",
  },
];

const HOOK_COMBO_DESKTOP_AND_TERMINAL_ONLY_SCENARIOS: readonly NoticeScenario[] = [
  {
    label: "横屏又弹着键盘",
    preset: PHONE_LANDSCAPE,
    keyboardPx: LANDSCAPE_KEYBOARD_VISIBLE_PX,
    payload: STANDARD_SIX_LINE_HOOK,
    copyKey: "hide_keyboard_and_rotate",
  },
  {
    label: "电脑窗口拉得太矮（鼠标）",
    preset: DESKTOP_SHORT,
    keyboardPx: null,
    payload: STANDARD_SIX_LINE_HOOK,
    copyKey: "taller_window",
  },
  {
    label: "竖屏下文件路径过长把正文顶出框外（放最高也露不满 4 行）",
    preset: PHONE_PORTRAIT,
    keyboardPx: null,
    payload: {
      toolName: "Write",
      summary: "写入发布构建产物清单",
      command: null,
      inputPreview: JSON.stringify({
        file_path: PORTRAIT_BLOCKED_LONG_PATH,
        content: SIX_LINE_COMMANDS.join("\n"),
      }),
      suggestionLabel: SUGGESTION_LABEL,
    },
    copyKey: "terminal_only",
  },
];

async function assertHookNoticeScenarios(
  scenarios: readonly NoticeScenario[],
  locale: "zh-CN" | "en",
): Promise<void> {
  const langField = locale === "zh-CN" ? "zh" : "en";
  for (const scenario of scenarios) {
    await withHookApprovalPage(
      scenario.preset,
      scenario.payload,
      async ({ questionId, session }) => {
        await setSoftKeyboard(session.page, scenario.keyboardPx);
        const metrics = await inspectApprovalDock(session.page, questionId);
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
      locale,
    );
  }
}

it.each(["zh-CN", "en"] as const)(
  "受限情形（钩子卡：横屏无键盘、竖屏 390×844 与 375×667 弹键盘只剩 330 低于屏宽）在 %s 界面下各自显示对应原句",
  async (locale) => {
    expect.hasAssertions();
    await assertHookNoticeScenarios(HOOK_PORTRAIT_KB_AND_LANDSCAPE_NOTICE_SCENARIOS, locale);
  },
);

it.each(["zh-CN", "en"] as const)(
  "受限情形（钩子卡：横屏又弹键盘、电脑矮窗口、竖屏文件路径过长露不满 4 行）在 %s 界面下各自显示对应原句",
  async (locale) => {
    expect.hasAssertions();
    await assertHookNoticeScenarios(HOOK_COMBO_DESKTOP_AND_TERMINAL_ONLY_SCENARIOS, locale);
  },
);

it("平常竖屏（390×844）说明特别长的钩子卡：说明限高后正文仍露够，两个允许按钮照常可点、无提示", async () => {
  await withHookApprovalPage(
    PHONE_PORTRAIT,
    { ...STANDARD_SIX_LINE_HOOK, summary: EXTRA_LONG_PORTRAIT_SUMMARY },
    async ({ questionId, session }) => {
      const metrics = await inspectApprovalDock(session.page, questionId);
      expect({
        enabledAllow: metrics.enabledAllowCount,
        denyVisible: metrics.denyVisible,
        notice: metrics.clippedNoticeText,
      }).toEqual({
        enabledAllow: 2,
        denyVisible: true,
        notice: null,
      });
    },
  );
});

it.each(["zh-CN", "en"] as const)(
  "受限情形（虚线框 ApprovalScreenBox：375×667 竖屏弹键盘只剩 330 低于屏宽与平常竖屏长说明）在 %s 界面下各自显示对应原句",
  async (locale) => {
    const langField = locale === "zh-CN" ? "zh" : "en";
    await withScreenBashPage(
      PHONE_SE_PORTRAIT,
      SHORT_SCREEN_SUBTITLE,
      SIX_LINE_COMMANDS,
      async ({ questionId, session }) => {
        await setSoftKeyboard(session.page, SE_PORTRAIT_KEYBOARD_VISIBLE_PX);
        const seMetrics = await inspectApprovalDock(session.page, questionId);
        expect(seMetrics.keyboardOpenClass).toBe(true);
        expect(seMetrics.enabledAllowCount).toBe(0);
        expect(seMetrics.clippedNoticeText, "375×667 竖屏弹键盘剩 330 不能误判成横屏").toBe(
          COPY_TABLE.hide_keyboard[langField],
        );
      },
      locale,
    );

    await withScreenBashPage(
      PHONE_PORTRAIT,
      EXTRA_LONG_SCREEN_SUBTITLE,
      SIX_LINE_COMMANDS,
      async ({ questionId, session }) => {
        const metrics = await inspectApprovalDock(session.page, questionId);
        expect(metrics.boxKind).toBe("screen_box");
        expect(metrics.enabledAllowCount).toBe(0);
        expect(metrics.clippedNoticeText).toBe(COPY_TABLE.terminal_only[langField]);
      },
      locale,
    );
  },
);

async function measureExtraLongScreenBoxNotice(
  preset: ViewportPreset,
  keyboardPx: number | null,
): Promise<ApprovalDockInspection> {
  const captured: ApprovalDockInspection[] = [];
  await withScreenBashPage(preset, EXTRA_LONG_SCREEN_SUBTITLE, SIX_LINE_COMMANDS, async ({ questionId, session }) => {
    await setSoftKeyboard(session.page, keyboardPx);
    captured.push(await inspectApprovalDock(session.page, questionId));
  });
  const first = captured[0];
  if (first === undefined) throw new Error("failed to inspect extra-long screen box");
  return first;
}

it("长说明（框放到最高也露不满 4 行）· 手机横屏（844×390）：提示请回终端批而非竖过来", async () => {
  const m = await measureExtraLongScreenBoxNotice(PHONE_LANDSCAPE, null);
  expect({ allow: m.enabledAllowCount, meets: m.meetsThreshold, notice: m.clippedNoticeText }).toEqual({
    allow: 0,
    meets: false,
    notice: COPY_TABLE.terminal_only.zh,
  });
});

it("长说明（框放到最高也露不满 4 行）· 竖屏弹着键盘（390×844 弹键盘）：提示请回终端批而非收起键盘", async () => {
  const m = await measureExtraLongScreenBoxNotice(PHONE_PORTRAIT, PORTRAIT_KEYBOARD_VISIBLE_PX);
  expect({ kb: m.keyboardOpenClass, allow: m.enabledAllowCount, notice: m.clippedNoticeText }).toEqual({
    kb: true,
    allow: 0,
    notice: COPY_TABLE.terminal_only.zh,
  });
});

it("长说明（框放到最高也露不满 4 行）· 电脑正常窗口（1280×800）：提示请回终端批而非拉高窗口", async () => {
  const m = await measureExtraLongScreenBoxNotice(DESKTOP_NORMAL, null);
  expect({ kind: m.boxKind, allow: m.enabledAllowCount, notice: m.clippedNoticeText }).toEqual({
    kind: "screen_box",
    allow: 0,
    notice: COPY_TABLE.terminal_only.zh,
  });
});

it("门槛（6 行正文）：ApprovalScreenBox 与命令原文框正好露 4 行时照旧能点，4 行差 2 像素立刻拿掉允许按钮（不含上下内边距）", async () => {
  await withScreenBashPage(DESKTOP_NORMAL, SHORT_SCREEN_SUBTITLE, SIX_LINE_COMMANDS, async ({ questionId, session }) => {
    const pair = await measureThresholdPairOnDesktop(session.page, questionId, 4);
    expect(pair.pass.minVisibleLines, "给点一侧正好 4 行（不含上下内边距）").toBeGreaterThanOrEqual(3.98);
    expect(pair.pass.minVisibleLines).toBeLessThan(4.15);
    assertDesktopThresholdPairOutcome(pair, 0);
  });

  await withHookApprovalPage(DESKTOP_NORMAL, STANDARD_SIX_LINE_HOOK, async ({ questionId, session }) => {
    const pair = await measureThresholdPairOnDesktop(session.page, questionId, 4);
    expect(pair.pass.minVisibleLines).toBeGreaterThanOrEqual(3.98);
    expect(pair.pass.minVisibleLines).toBeLessThan(4.15);
    assertDesktopThresholdPairOutcome(pair, 1);
  });
});

async function assertExactFourLineCardFullAndThreshold(params: {
  readonly board: ObservedBoard;
  readonly agentId: string;
  readonly agentName: string;
  readonly portraitPage: Page;
  readonly questionId: string;
  readonly expectedSuggestionCount: number;
}): Promise<void> {
  const { board, agentId, agentName, portraitPage, questionId, expectedSuggestionCount } = params;
  const fullPortrait = await inspectApprovalDock(portraitPage, questionId);
  const totalLines = fullPortrait.blocks[0]?.totalBodyLines ?? 0;
  expect(totalLines, "整段高度按行高（scrollHeight 减上下内边距）算正好 4 行").toBeGreaterThanOrEqual(3.95);
  expect(totalLines).toBeLessThan(4.08);
  expect(fullPortrait.meetsThreshold).toBe(true);
  expect({
    once: fullPortrait.allowOnceCount,
    sug: fullPortrait.allowSuggestionCount,
    notice: fullPortrait.clippedNoticeCount,
  }).toEqual({ once: 1, sug: expectedSuggestionCount, notice: 0 });

  await withApprovalBoardPage(
    board.server,
    { boardToken: board.boardToken, preset: DESKTOP_NORMAL, agentId, agentName, questionId },
    async (desktopSession) => {
      const pair = await measureThresholdPairOnDesktop(desktopSession.page, questionId, 4);
      assertDesktopThresholdPairOutcome(pair, expectedSuggestionCount);
    },
  );
}

it("门槛（正好 4 行正文）：整段 4 行露全时两种卡照旧能点；差 2 像素露不全就不给点", async () => {
  expect.hasAssertions();
  await withScreenBashPage(
    PHONE_PORTRAIT,
    SHORT_SCREEN_SUBTITLE,
    FOUR_LINE_COMMANDS,
    async ({ board, questionId, agentName, session }) => {
      await assertExactFourLineCardFullAndThreshold({
        board,
        agentId: "m1:t1",
        agentName,
        portraitPage: session.page,
        questionId,
        expectedSuggestionCount: 0,
      });
    },
  );

  await withHookApprovalPage(
    PHONE_PORTRAIT,
    { ...STANDARD_SIX_LINE_HOOK, command: FOUR_LINE_COMMANDS.join("\n") },
    async ({ board, questionId, agentName, session }) => {
      await assertExactFourLineCardFullAndThreshold({
        board,
        agentId: "m1:t2",
        agentName,
        portraitPage: session.page,
        questionId,
        expectedSuggestionCount: 1,
      });
    },
  );
});

it("门槛（正文本来不到 4 行，共 3 行）：3 行整段露全（即使虚线框下方提问句还在滚动区）照旧能点；3 行差 2 像素就不给点", async () => {
  expect.hasAssertions();
  await withScreenBashPage(DESKTOP_NORMAL, SHORT_SCREEN_SUBTITLE, THREE_LINE_COMMANDS, async ({ questionId, session }) => {
    const pair = await measureThresholdPairOnDesktop(session.page, questionId, 3);
    assertDesktopThresholdPairOutcome(pair, 0);
  });

  await withHookApprovalPage(
    DESKTOP_NORMAL,
    { ...STANDARD_SIX_LINE_HOOK, command: THREE_LINE_COMMANDS.join("\n") },
    async ({ questionId, session }) => {
      const pair = await measureThresholdPairOnDesktop(session.page, questionId, 3);
      assertDesktopThresholdPairOutcome(pair, 1);
    },
  );
});

async function assertNoFlappingInReboundTrap(page: Page, questionId: string): Promise<void> {
  const base = await inspectApprovalDock(page, questionId);
  const trapWindowH = computeWindowHeightForBodyPx(DESKTOP_NORMAL.height, base, 4 * base.lineHeight - 4, "floor");
  await resizeWindowHeight(page, DESKTOP_NORMAL.width, trapWindowH);

  const afterRemoval = await inspectApprovalDock(page, questionId);
  expect(afterRemoval.enabledAllowCount, "允许在时差 4px 不满 4 行，已拿掉允许按钮").toBe(0);
  expect(afterRemoval.minVisibleLines, "前提：拿掉允许按钮后原文框确实长高到超过 4 行").toBeGreaterThan(4);

  const firstSample = await sampleAllowFlapping(page, questionId, 16);
  expect(firstSample.mutationSawAllow, "16 帧内 MutationObserver 未见任何允许按钮闪现").toBe(false);
  expect(firstSample.maxVisibleAllowCount).toBe(0);
  expect(firstSample.minNoticeCount).toBe(1);

  await resizeWindowHeight(page, DESKTOP_NORMAL.width, trapWindowH + 2);
  const afterNudge = await inspectApprovalDock(page, questionId);
  expect(afterNudge.minVisibleLines, "微调 +2px 后拿掉按钮的框仍超过 4 行，而带按钮时仍差 2px").toBeGreaterThan(4);
  const secondSample = await sampleAllowFlapping(page, questionId, 12);
  expect(secondSample.mutationSawAllow, "微调高度仍处于允许在时不足 4 行区间，不来回跳").toBe(false);
  expect(secondSample.maxVisibleAllowCount).toBe(0);
  expect(secondSample.minNoticeCount).toBe(1);
}

it("不来回跳：拿掉允许按钮后原文框实测确实高过 4 行，连续多帧与 +2px 微调下允许按钮也不会冒出来", async () => {
  expect.hasAssertions();
  await withHookApprovalPage(DESKTOP_NORMAL, STANDARD_SIX_LINE_HOOK, async ({ questionId, session }) => {
    await assertNoFlappingInReboundTrap(session.page, questionId);
  });

  await withScreenBashPage(DESKTOP_NORMAL, SHORT_SCREEN_SUBTITLE, SIX_LINE_COMMANDS, async ({ questionId, session }) => {
    await assertNoFlappingInReboundTrap(session.page, questionId);
  });
});

it("平常竖屏（390×844）钩子卡与虚线框卡说明折 4 行（去掉空行后）照样能点；电脑（1280×800）与平板横屏（1180×820）露得够时圆点、排法和按钮都不变", async () => {
  await withHookApprovalPage(
    PHONE_PORTRAIT,
    { ...STANDARD_SIX_LINE_HOOK, summary: FOUR_LINE_PORTRAIT_SUMMARY },
    async ({ questionId, waitOutcome, session }) => {
      const portrait = await inspectApprovalDock(session.page, questionId);
      expect(portrait.explanationVisualLines, "前提：竖屏钩子卡说明确实折到了 4 行").toBeGreaterThanOrEqual(3.95);
      expect(portrait.meetsThreshold, "正文仍露够 4 整行").toBe(true);
      expect({
        once: portrait.allowOnceCount,
        sug: portrait.allowSuggestionCount,
        notice: portrait.clippedNoticeCount,
        dot: portrait.hasTopLeftAmberDot,
      }).toEqual({ once: 1, sug: 1, notice: 0, dot: true });
      expect(portrait.pageScrollWidth).toBeLessThanOrEqual(portrait.pageClientWidth + 1);
      await submitHookAllowOnceAndExpectCleanAllow(session, questionId, waitOutcome);
    },
  );

  await withScreenBashPage(
    PHONE_PORTRAIT,
    PORTRAIT_WRAPPED_SCREEN_SUBTITLE,
    SIX_LINE_COMMANDS,
    async ({ board, questionId, session }) => {
      const screenPortrait = await inspectApprovalDock(session.page, questionId);
      expect(screenPortrait.boxKind).toBe("screen_box");
      expect(
        screenPortrait.explanationVisualLines,
        "前提：竖屏虚线框单段说明去掉空行后确实折成 4 行",
      ).toBeGreaterThanOrEqual(3.95);
      expect(screenPortrait.explanationVisualLines, "虚线前空行未计入说明行数").toBeLessThan(4.5);
      expect({
        meets: screenPortrait.meetsThreshold,
        once: screenPortrait.allowOnceCount,
        notice: screenPortrait.clippedNoticeCount,
        dot: screenPortrait.hasTopLeftAmberDot,
      }).toEqual({ meets: true, once: 1, notice: 0, dot: true });
      await approveScreenCardAndExpectYes(session, board, questionId);
    },
  );

  for (const preset of [DESKTOP_NORMAL, TABLET_LANDSCAPE] as const) {
    await withScreenBashPage(preset, FOUR_LINE_SCREEN_SUBTITLE, SIX_LINE_COMMANDS, async ({ board, questionId, session }) => {
      const metrics = await inspectApprovalDock(session.page, questionId);
      expect(metrics.explanationVisualLines, "前提：电脑与平板虚线框去掉空行后说明为 4 行").toBeGreaterThanOrEqual(
        3.95,
      );
      expect(metrics.explanationVisualLines).toBeLessThan(4.5);
      expect({
        meets: metrics.meetsThreshold,
        notice: metrics.clippedNoticeCount,
        dot: metrics.hasTopLeftAmberDot,
        btns: metrics.visibleButtonTexts,
      }).toEqual({
        meets: true,
        notice: 0,
        dot: true,
        btns: ["允许这一次", "拒绝", "看终端画面"],
      });
      await approveScreenCardAndExpectYes(session, board, questionId);
    });
  }
});

it("单行超长 JSON 参数（#1873）：结构化参数折行显示，竖屏照常能点，横屏 844×390 露不够 4 行时拿掉允许并提示竖过来", async () => {
  await withHookApprovalPage(
    PHONE_PORTRAIT,
    {
      toolName: "Write",
      summary: "写入发布构建产物清单 deploy-manifest.json",
      command: null,
      inputPreview: SINGLE_LINE_LONG_JSON_PREVIEW,
      suggestionLabel: SUGGESTION_LABEL,
    },
    async ({ questionId, waitOutcome, session }) => {
      const expectations: readonly {
        readonly preset: ViewportPreset;
        readonly label: string;
        readonly expected: {
          readonly once: number;
          readonly sug: number;
          readonly notice: number;
          readonly noticeText: string | null;
        };
      }[] = [
        {
          preset: PHONE_PORTRAIT,
          label: "竖屏 390×844",
          expected: { once: 1, sug: 1, notice: 0, noticeText: null },
        },
        {
          preset: PHONE_LANDSCAPE,
          label: "横屏 844×390",
          expected: { once: 0, sug: 0, notice: 1, noticeText: COPY_TABLE.rotate_portrait.zh },
        },
      ];
      for (const { preset, label, expected } of expectations) {
        await applyViewportPreset(session.page, preset);
        const m = await inspectApprovalDock(session.page, questionId);
        const block = m.blocks[0];
        expect(m.boxKind, label).toBe("pre_blocks");
        expect(block?.totalBodyLines, `${label}：结构化 JSON 参数现在会折行显示`).toBeGreaterThan(1.5);
        expect(block?.scrollWidth ?? 0, `${label}：折行后不再横向滚动`).toBeLessThanOrEqual(
          (block?.clientWidth ?? 0) + 1,
        );
        expect(
          {
            once: m.allowOnceCount,
            sug: m.allowSuggestionCount,
            notice: m.clippedNoticeCount,
            noticeText: m.clippedNoticeText,
          },
          label,
        ).toEqual(expected);
      }
      await applyViewportPreset(session.page, PHONE_PORTRAIT);
      await submitHookAllowOnceAndExpectCleanAllow(session, questionId, waitOutcome);
    },
  );
});

it("没有原文框的卡：command 和 inputPreview 都为空时，横屏、弹键盘与矮窗口下照旧能点、无提示", async () => {
  const checks: readonly { readonly preset: ViewportPreset; readonly kb: number | null }[] = [
    { preset: PHONE_PORTRAIT, kb: null },
    { preset: PHONE_LANDSCAPE, kb: null },
    { preset: PHONE_PORTRAIT, kb: PORTRAIT_KEYBOARD_VISIBLE_PX },
    { preset: DESKTOP_SHORT, kb: null },
  ];
  await withHookApprovalPage(
    PHONE_PORTRAIT,
    {
      toolName: "mcp__release__promote",
      summary: "触发发布流水线切换线上流量",
      command: null,
      inputPreview: null,
      suggestionLabel: SUGGESTION_LABEL,
    },
    async ({ questionId, waitOutcome, session }) => {
      for (const check of checks) {
        await applyViewportPreset(session.page, check.preset);
        await setSoftKeyboard(session.page, check.kb);
        const m = await inspectApprovalDock(session.page, questionId);
        expect({
          kind: m.boxKind,
          blockCount: m.blocks.length,
          once: m.allowOnceCount,
          sug: m.allowSuggestionCount,
          notice: m.clippedNoticeCount,
        }).toEqual({ kind: "none", blockCount: 0, once: 1, sug: 1, notice: 0 });
      }
      await applyViewportPreset(session.page, PHONE_LANDSCAPE);
      await submitHookAllowOnceAndExpectCleanAllow(session, questionId, waitOutcome);
    },
  );
});

async function assertSqueezeWithoutWindowEvents(
  page: Page,
  questionId: string,
  expectedAllowCount: number,
): Promise<void> {
  const baseline = await inspectApprovalDock(page, questionId);
  const first = baseline.blocks[0];
  if (first === undefined) throw new Error("missing body block for squeeze check");
  expect(baseline.enabledAllowCount).toBe(expectedAllowCount);
  expect(baseline.clippedNoticeCount).toBe(0);

  const eventsBefore = await readViewportEventCount(page);
  const squeezeHeight = Math.ceil(baseline.scrollWrapHeight + (first.unclippedContentSpace - 2 * baseline.lineHeight));
  // 先放一条 1 像素的，再只把它撑高：第二步没有新增元素，只有盯着框大小的实现才知道。
  await setUpperSqueezeBanner(page, 1);
  expect((await inspectApprovalDock(page, questionId)).enabledAllowCount).toBe(expectedAllowCount);
  await setUpperSqueezeBanner(page, squeezeHeight);

  expect(await readViewportEventCount(page), "全程未触发任何 window / visualViewport 事件").toBe(eventsBefore);
  const squeezed = await inspectApprovalDock(page, questionId);
  expect(squeezed.enabledAllowCount, "只听窗口变化不观察框尺寸的实现此处必红").toBe(0);
  expect(squeezed.clippedNoticeCount).toBe(1);
  expect(VALID_ZH_NOTICES.has(squeezed.clippedNoticeText ?? "")).toBe(true);

  await setUpperSqueezeBanner(page, null);
  expect(await readViewportEventCount(page), "拿走上方占位块同样未发任何窗口事件").toBe(eventsBefore);
  const restored = await inspectApprovalDock(page, questionId);
  expect(restored.enabledAllowCount, "拿走上方占位块后允许按钮恢复").toBe(expectedAllowCount);
  expect(restored.clippedNoticeCount).toBe(0);
}

it("窗口没变、框自己变矮：不发任何窗口事件，让卡上方多出一块把原文框挤矮后拿掉允许并出提示，拿走后按钮回来", async () => {
  expect.hasAssertions();
  await withScreenBashPage(DESKTOP_NORMAL, SHORT_SCREEN_SUBTITLE, SIX_LINE_COMMANDS, async ({ questionId, session }) => {
    await assertSqueezeWithoutWindowEvents(session.page, questionId, 1);
  });

  await withHookApprovalPage(DESKTOP_NORMAL, STANDARD_SIX_LINE_HOOK, async ({ questionId, session }) => {
    await assertSqueezeWithoutWindowEvents(session.page, questionId, 2);
  });
});

async function assertScrollToBottomKeepsAllowButtons(
  page: Page,
  questionId: string,
  expectedAllowCount: number,
): Promise<void> {
  const base = await inspectApprovalDock(page, questionId);
  const enoughH = computeWindowHeightForBodyPx(DESKTOP_NORMAL.height, base, 4.3 * base.lineHeight, "ceil");
  await resizeWindowHeight(page, DESKTOP_NORMAL.width, enoughH);
  expect((await inspectApprovalDock(page, questionId)).enabledAllowCount).toBe(expectedAllowCount);

  const bottomScroll = await scrollApprovalBodyBox(page, questionId, "to_bottom");
  expect(bottomScroll.scrollTop).toBeGreaterThan(30);
  await resizeWindowHeight(page, DESKTOP_NORMAL.width, enoughH + 1);
  const afterBottom = await inspectApprovalDock(page, questionId);
  expect(afterBottom.enabledAllowCount, "露得够时滚到底再触发重算按钮还在").toBe(expectedAllowCount);
  expect(afterBottom.clippedNoticeCount).toBe(0);
}

it("滚动过以后重算：露不够时滚到正文再触发重算仍然不给点；露得够时滚到底再触发重算按钮还在", async () => {
  await withScreenBashPage(DESKTOP_NORMAL, FOUR_LINE_SCREEN_SUBTITLE, SIX_LINE_COMMANDS, async ({ questionId, session }) => {
    const { page } = session;
    const base = await inspectApprovalDock(page, questionId);
    const shortH = computeWindowHeightForBodyPx(DESKTOP_NORMAL.height, base, 2 * base.lineHeight, "floor");
    await resizeWindowHeight(page, DESKTOP_NORMAL.width, shortH);
    expect((await inspectApprovalDock(page, questionId)).enabledAllowCount).toBe(0);

    const scrolled = await scrollApprovalBodyBox(page, questionId, "to_body");
    expect(scrolled.scrollTop).toBeGreaterThan(60);
    expect(scrolled.currentlyPaintedLines, "滚过标题说明后当前框内已画出超过 4 行正文").toBeGreaterThanOrEqual(4);

    await resizeWindowHeight(page, DESKTOP_NORMAL.width, shortH + 1);
    const afterRecalc = await inspectApprovalDock(page, questionId);
    expect(afterRecalc.meetsThreshold, "按未滚动位置算仍不足 4 行").toBe(false);
    expect(afterRecalc.enabledAllowCount, "不管滚动位置直接量当前可见区的实现此处必红").toBe(0);
    expect(afterRecalc.clippedNoticeCount).toBe(1);
  });

  await withScreenBashPage(DESKTOP_NORMAL, SHORT_SCREEN_SUBTITLE, EIGHT_LINE_COMMANDS, async ({ questionId, session }) => {
    await assertScrollToBottomKeepsAllowButtons(session.page, questionId, 1);
  });

  await withHookApprovalPage(
    DESKTOP_NORMAL,
    { ...STANDARD_SIX_LINE_HOOK, command: EIGHT_LINE_COMMANDS.join("\n") },
    async ({ questionId, session }) => {
      await assertScrollToBottomKeepsAllowButtons(session.page, questionId, 2);
    },
  );
});

async function assertRecoveredScreenCardButtonsHittable(page: Page, questionId: string): Promise<void> {
  const recovered = await inspectApprovalDock(page, questionId);
  expect(
    {
      meets: recovered.meetsThreshold,
      notice: recovered.clippedNoticeCount,
      allow: recovered.allowOnceHittable,
      deny: recovered.denyHittable,
      terminal: recovered.viewTerminalHittable,
    },
    "恢复后允许、拒绝、看终端画面中心均在可见视口内且 elementFromPoint 命中自身",
  ).toEqual({ meets: true, notice: 0, allow: true, deny: true, terminal: true });
}

it("照提示恢复后按钮回来、中心在视口内且无遮挡、真能批（允许并应用校验 updatedPermissions 规则）：竖过来、收起键盘、拉高窗口", async () => {
  await withScreenBashPage(
    PHONE_LANDSCAPE,
    SHORT_SCREEN_SUBTITLE,
    SIX_LINE_COMMANDS,
    async ({ board, questionId, session }) => {
      await setSoftKeyboard(session.page, LANDSCAPE_KEYBOARD_VISIBLE_PX);
      const bothBlocked = await inspectApprovalDock(session.page, questionId);
      expect(bothBlocked.enabledAllowCount).toBe(0);
      expect(bothBlocked.clippedNoticeText).toBe(COPY_TABLE.hide_keyboard_and_rotate.zh);

      await setSoftKeyboard(session.page, null);
      const stillLandscape = await inspectApprovalDock(session.page, questionId);
      expect(stillLandscape.enabledAllowCount, "只收起键盘、仍横屏时依然露不够，不能提前放行").toBe(0);
      expect(stillLandscape.clippedNoticeText).toBe(COPY_TABLE.rotate_portrait.zh);

      await applyViewportPreset(session.page, PHONE_PORTRAIT);
      await assertRecoveredScreenCardButtonsHittable(session.page, questionId);

      await setSoftKeyboard(session.page, PORTRAIT_KEYBOARD_VISIBLE_PX);
      expect((await inspectApprovalDock(session.page, questionId)).enabledAllowCount).toBe(0);
      await setSoftKeyboard(session.page, null);
      await assertRecoveredScreenCardButtonsHittable(session.page, questionId);

      await applyViewportPreset(session.page, DESKTOP_SHORT);
      expect((await inspectApprovalDock(session.page, questionId)).enabledAllowCount).toBe(0);
      await resizeWindowHeight(session.page, DESKTOP_NORMAL.width, DESKTOP_NORMAL.height);
      await assertRecoveredScreenCardButtonsHittable(session.page, questionId);

      await approveScreenCardAndExpectYes(session, board, questionId);
    },
  );

  const fullCommand = SIX_LINE_COMMANDS.join("\n");
  const hookRecoveryCases: readonly {
    readonly startPreset: ViewportPreset;
    readonly setupBlocked: (page: Page) => Promise<void>;
    readonly recover: (page: Page) => Promise<void>;
    readonly buttonSuffix: "allow-suggestion" | "allow-once";
    readonly expectedPermissions: readonly Record<string, unknown>[];
  }[] = [
    {
      startPreset: PHONE_PORTRAIT,
      setupBlocked: (page) => setSoftKeyboard(page, PORTRAIT_KEYBOARD_VISIBLE_PX),
      recover: (page) => setSoftKeyboard(page, null),
      buttonSuffix: "allow-suggestion",
      expectedPermissions: [buildExpectedSessionPermissionRule(fullCommand)],
    },
    {
      startPreset: DESKTOP_SHORT,
      setupBlocked: () => Promise.resolve(),
      recover: (page) => resizeWindowHeight(page, DESKTOP_NORMAL.width, DESKTOP_NORMAL.height),
      buttonSuffix: "allow-once",
      expectedPermissions: [],
    },
  ];

  for (const item of hookRecoveryCases) {
    await withHookApprovalPage(item.startPreset, STANDARD_SIX_LINE_HOOK, async ({ questionId, waitOutcome, session }) => {
      await item.setupBlocked(session.page);
      expect((await inspectApprovalDock(session.page, questionId)).enabledAllowCount).toBe(0);

      await item.recover(session.page);
      const recovered = await inspectApprovalDock(session.page, questionId);
      expect({
        once: recovered.allowOnceHittable,
        sug: recovered.allowSuggestionHittable,
        deny: recovered.denyHittable,
        notice: recovered.clippedNoticeCount,
      }).toEqual({ once: true, sug: true, deny: true, notice: 0 });

      const btnId =
        item.buttonSuffix === "allow-suggestion"
          ? `question-allow-suggestion-${questionId}-0`
          : `question-allow-once-${questionId}`;
      const outcome = await submitHookButtonAndReadOutcome(session, btnId, waitOutcome);
      expect(outcome).toMatchObject({
        status: "answered",
        answer: {
          kind: "approval",
          decision: "allow",
          updatedPermissions: item.expectedPermissions,
        },
      });
    });
  }
});

async function assertThreeWayHeightConsistency(
  board: ObservedBoard,
  agentId: string,
  agentName: string,
  questionId: string,
  expectedAllowCount: number,
): Promise<void> {
  let passH = 0;
  let failH = 0;

  await withApprovalBoardPage(
    board.server,
    { boardToken: board.boardToken, preset: DESKTOP_NORMAL, agentId, agentName, questionId },
    async ({ page }) => {
      const pair = await measureThresholdPairOnDesktop(page, questionId, 4);
      passH = pair.passWindowH;
      failH = pair.failWindowH;

      await resizeWindowHeight(page, DESKTOP_NORMAL.width, DESKTOP_NORMAL.height);
      await resizeWindowHeight(page, DESKTOP_NORMAL.width, passH);
      const passFromHigh = await inspectApprovalDock(page, questionId);

      await resizeWindowHeight(page, DESKTOP_NORMAL.width, DESKTOP_SHORT.height);
      let failFromLow: ApprovalDockInspection | null = null;
      for (const stepH of [failH - 6, failH - 2, failH]) {
        await resizeWindowHeight(page, DESKTOP_NORMAL.width, stepH);
        const inspected = await inspectApprovalDock(page, questionId);
        expect(inspected.enabledAllowCount).toBe(0);
        failFromLow = inspected;
      }
      if (failFromLow === null) throw new Error("missing failFromLow inspection");

      await resizeWindowHeight(page, DESKTOP_NORMAL.width, passH);
      const passFromLow = await inspectApprovalDock(page, questionId);

      await resizeWindowHeight(page, DESKTOP_NORMAL.width, DESKTOP_NORMAL.height);
      await resizeWindowHeight(page, DESKTOP_NORMAL.width, failH);
      const failFromHigh = await inspectApprovalDock(page, questionId);

      expect(
        {
          high: { allow: passFromHigh.enabledAllowCount, notice: passFromHigh.clippedNoticeCount },
          low: { allow: passFromLow.enabledAllowCount, notice: passFromLow.clippedNoticeCount },
        },
        "刚好够 4 行高度：从高处降下来与从低处慢慢变大结果一致，按钮回来",
      ).toEqual({
        high: { allow: expectedAllowCount, notice: 0 },
        low: { allow: expectedAllowCount, notice: 0 },
      });
      expect(
        {
          high: { allow: failFromHigh.enabledAllowCount, notice: failFromHigh.clippedNoticeCount },
          low: { allow: failFromLow.enabledAllowCount, notice: failFromLow.clippedNoticeCount },
        },
        "差 2px 高度：从高处降下来与从低处升上来结果一致",
      ).toEqual({
        high: { allow: 0, notice: 1 },
        low: { allow: 0, notice: 1 },
      });
    },
  );

  for (const directCase of [
    { height: passH, allow: expectedAllowCount, notice: 0, tag: "直接以刚好够高度打开" },
    { height: failH, allow: 0, notice: 1, tag: "直接以差 2px 高度打开" },
  ]) {
    await withApprovalBoardPage(
      board.server,
      { boardToken: board.boardToken, preset: { ...DESKTOP_NORMAL, height: directCase.height }, agentId, agentName, questionId },
      async ({ page }) => {
        const direct = await inspectApprovalDock(page, questionId);
        expect({ allow: direct.enabledAllowCount, notice: direct.clippedNoticeCount }, directCase.tag).toEqual({
          allow: directCase.allow,
          notice: directCase.notice,
        });
      },
    );
  }
}

it("同一高度从高处来、从低处慢慢变大、直接打开三次结果一致（虚线框 ApprovalScreenBox）", async () => {
  expect.hasAssertions();
  await bootScreenBashBoard(SHORT_SCREEN_SUBTITLE, SIX_LINE_COMMANDS, async ({ board, questionId, agentName }) => {
    await assertThreeWayHeightConsistency(board, "m1:t1", agentName, questionId, 1);
  });
});

it("同一高度从高处来、从低处慢慢变大、直接打开三次结果一致（命令原文框钩子卡）", async () => {
  expect.hasAssertions();
  await bootHookApprovalBoard(STANDARD_SIX_LINE_HOOK, async ({ board, questionId, agentName }) => {
    await assertThreeWayHeightConsistency(board, "m1:t2", agentName, questionId, 2);
  });
});

it("允许并应用文字很长在竖屏折多行时横屏转竖屏后按钮照样回来", async () => {
  const fullCommand = SIX_LINE_COMMANDS.join("\n");
  await withHookApprovalPage(
    PHONE_LANDSCAPE,
    { summary: TWO_LINE_SUMMARY, command: fullCommand, suggestionLabel: LONG_PORTRAIT_SUGGESTION_LABEL },
    async ({ questionId, waitOutcome, session }) => {
      const landscape = await inspectApprovalDock(session.page, questionId);
      expect(landscape.enabledAllowCount).toBe(0);
      expect(landscape.clippedNoticeText).toBe(COPY_TABLE.rotate_portrait.zh);

      await applyViewportPreset(session.page, PHONE_PORTRAIT);
      const portrait = await inspectApprovalDock(session.page, questionId);
      expect(portrait.allowSuggestionVisualLines, "超长允许并应用在竖屏确实折成多行").toBeGreaterThanOrEqual(3.95);
      expect(portrait.meetsThreshold).toBe(true);
      expect({
        once: portrait.allowOnceHittable,
        sug: portrait.allowSuggestionHittable,
        deny: portrait.denyHittable,
        notice: portrait.clippedNoticeCount,
      }).toEqual({ once: true, sug: true, deny: true, notice: 0 });

      const outcome = await submitHookButtonAndReadOutcome(
        session,
        `question-allow-suggestion-${questionId}-0`,
        waitOutcome,
      );
      expect(outcome).toMatchObject({
        status: "answered",
        answer: {
          kind: "approval",
          decision: "allow",
          updatedPermissions: [buildExpectedSessionPermissionRule(fullCommand)],
        },
      });
    },
  );
});

const SWEEP_STOPS: readonly {
  readonly name: string;
  readonly preset: ViewportPreset;
  readonly keyboardPx: number | null;
}[] = [
  { name: "phone-landscape", preset: PHONE_LANDSCAPE, keyboardPx: null },
  { name: "phone-landscape-kb", preset: PHONE_LANDSCAPE, keyboardPx: LANDSCAPE_KEYBOARD_VISIBLE_PX },
  { name: "phone-portrait-kb", preset: PHONE_PORTRAIT, keyboardPx: PORTRAIT_KEYBOARD_VISIBLE_PX },
  { name: "phone-se-portrait-kb-330", preset: PHONE_SE_PORTRAIT, keyboardPx: SE_PORTRAIT_KEYBOARD_VISIBLE_PX },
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
          `${tag}@${stop.name}: allow=${String(m.enabledAllowCount)} lines=${m.minVisibleLines.toFixed(2)} notice=${String(m.clippedNoticeCount)}`,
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

  await withScreenBashPage(PHONE_PORTRAIT, SHORT_SCREEN_SUBTITLE, SIX_LINE_COMMANDS, async ({ questionId, session }) => {
    screenSweep = await sweepViewportStops(session.page, questionId, "screen_box");
  });

  await withHookApprovalPage(
    DESKTOP_NORMAL,
    { ...STANDARD_SIX_LINE_HOOK, inputPreview: SIX_LINE_INPUT_PREVIEW },
    async ({ questionId, session }) => {
      preSweep = await sweepViewportStops(session.page, questionId, "pre_blocks");
    },
  );

  expect(screenSweep.allowed, "ApprovalScreenBox 扫过的视口覆盖了放行态").toBeGreaterThan(0);
  expect(screenSweep.blocked, "ApprovalScreenBox 扫过的视口覆盖了拦截态").toBeGreaterThan(0);
  expect(preSweep.allowed, "命令原文框扫过的视口覆盖了放行态").toBeGreaterThan(0);
  expect(preSweep.blocked, "命令原文框扫过的视口覆盖了拦截态").toBeGreaterThan(0);
  expect([...screenSweep.violations, ...preSweep.violations], "任何时候只要允许按钮可见可点，正文此刻都已露够门槛").toEqual([]);
});

it("命令和参数两个原文框：命令露全、参数露不够 4 行时，允许按钮同样拿掉", async () => {
  await withHookApprovalPage(
    DESKTOP_NORMAL,
    {
      ...STANDARD_SIX_LINE_HOOK,
      command: EIGHT_LINE_COMMANDS.slice(0, 2).join("\n"),
      inputPreview: SIX_LINE_INPUT_PREVIEW,
    },
    async ({ questionId, session }) => {
      let last = await inspectApprovalDock(session.page, questionId);
      expect(last.enabledAllowCount).toBe(2);
      let blocked = false;
      for (let height = DESKTOP_NORMAL.height - 6; height > DESKTOP_SHORT.height; height -= 6) {
        await resizeWindowHeight(session.page, DESKTOP_NORMAL.width, height);
        const next = await inspectApprovalDock(session.page, questionId);
        if (next.enabledAllowCount === 0) {
          blocked = true;
          break;
        }
        last = next;
      }
      expect(blocked, "继续缩小后确实拿掉了允许按钮").toBe(true);
      const [commandLines = 0, previewLines = 0] = last.blocks.map((block) => block.visibleLines);
      expect(commandLines, "最后还给点的那一刻，命令两行露全").toBeGreaterThanOrEqual(1.95);
      expect(commandLines).toBeLessThan(2.5);
      expect(previewLines, "参数此刻刚好还够 4 行").toBeGreaterThanOrEqual(3.95);
      expect(previewLines).toBeLessThan(4.5);
    },
  );
});

async function readAllowAndNotice(
  page: Page,
  questionId: string,
): Promise<{ readonly allow: number; readonly notice: string | null }> {
  const m = await inspectApprovalDock(page, questionId);
  return { allow: m.enabledAllowCount, notice: m.clippedNoticeText };
}

it.each([
  { label: "电脑正常窗口", preset: DESKTOP_NORMAL, expected: { allow: 2, notice: null } },
  { label: "手机竖屏", preset: PHONE_PORTRAIT, expected: { allow: 2, notice: null } },
  {
    label: "手机横屏本来就露不够",
    preset: PHONE_LANDSCAPE,
    expected: { allow: 0, notice: COPY_TABLE.rotate_portrait.zh },
  },
] as const)("双指放大不改变给不给点和提示：$label", async ({ preset, expected }) => {
  await withHookApprovalPage(preset, STANDARD_SIX_LINE_HOOK, async ({ questionId, session }) => {
    const { page } = session;
    expect(await readAllowAndNotice(page, questionId), "放大以前").toEqual(expected);
    const zoom = await zoomPage(page, 3, preset.touch);
    expect(zoom.scale, "前提：页面确实放大了").toBeGreaterThan(2.5);
    expect(zoom.visibleHeight, "前提：看得见的只剩一小块").toBeLessThan(zoom.layoutHeight / 2);
    expect(await readAllowAndNotice(page, questionId), "放大以后").toEqual(expected);
  });
});

it("手机切后台再回来，键盘已收、可见高度还是旧值：排法已恢复整屏，允许按钮跟着回来", async () => {
  await withHookApprovalPage(PHONE_PORTRAIT, STANDARD_SIX_LINE_HOOK, async ({ questionId, session }) => {
    const { page } = session;
    await setSoftKeyboard(page, PORTRAIT_KEYBOARD_VISIBLE_PX);
    expect((await readAllowAndNotice(page, questionId)).allow, "前提：键盘弹着时不给点").toBe(0);

    await resumeWithStaleViewport(page);
    expect(await page.evaluate("window.visualViewport.height"), "前提：可见高度还停在旧值").toBe(
      PORTRAIT_KEYBOARD_VISIBLE_PX,
    );
    const shellHeight = (await page.locator(".board-shell").boundingBox())?.height ?? 0;
    expect(shellHeight, "前提：看板已经按整屏排").toBeGreaterThan(PHONE_PORTRAIT.height - 2);
    expect(await readAllowAndNotice(page, questionId)).toEqual({ allow: 2, notice: null });
  });
});

const SE_LANDSCAPE: ViewportPreset = { ...PHONE_LANDSCAPE, width: 667, height: 375, safeBottom: 0, scaleFactor: 2 };
// 浏览器自己的地址栏和工具栏占掉一截，竖屏页面高 664 是推算值，不是真机量的。
const PHONE_BROWSER_PORTRAIT: ViewportPreset = { ...PHONE_PORTRAIT, height: 664, safeTop: 0, safeBottom: 0 };

it.each([
  { label: "主屏幕打开的 390×844", landscape: PHONE_LANDSCAPE, portrait: PHONE_PORTRAIT, longChars: [260, 320] },
  { label: "浏览器里打开、竖屏只有 664 高", landscape: PHONE_LANDSCAPE, portrait: PHONE_BROWSER_PORTRAIT, longChars: [200, 260] },
  { label: "小屏 375×667", landscape: SE_LANDSCAPE, portrait: PHONE_SE_PORTRAIT, longChars: [140, 200] },
])("横屏只要提示竖过来，竖过来就真能批，不管说明多长：$label", async ({ landscape, portrait, longChars }) => {
  const broken: string[] = [];
  const results: { readonly before: unknown; readonly after: unknown }[] = [];
  for (const chars of [20, ...longChars]) {
    const summary = "清理发布缓存并重建".repeat(40).slice(0, chars);
    const inputPreview = JSON.stringify({ command: STANDARD_SIX_LINE_HOOK.command, description: summary });
    await withHookApprovalPage(
      landscape,
      { ...STANDARD_SIX_LINE_HOOK, summary, inputPreview },
      async ({ questionId, session }) => {
        const before = await readAllowAndNotice(session.page, questionId);
        await applyViewportPreset(session.page, portrait);
        const after = await readAllowAndNotice(session.page, questionId);
        if (before.notice === COPY_TABLE.rotate_portrait.zh && after.allow === 0) {
          broken.push(`${String(chars)} 字：横屏说竖过来，竖过来却说「${after.notice ?? ""}」`);
        }
        results.push({ before, after });
      },
    );
  }
  expect(results[0], "说明短时照旧提示竖过来，竖过来能批").toEqual({
    before: { allow: 0, notice: COPY_TABLE.rotate_portrait.zh },
    after: { allow: 2, notice: null },
  });
  expect(broken).toEqual([]);
});

it("手机横屏（844×390）、一行短说明、没有允许并应用按钮的 60 行 Write 卡：不给点允许，有原提示", async () => {
  await withHookApprovalPage(
    PHONE_LANDSCAPE,
    {
      toolName: "Write",
      summary: "写入发布脚本",
      command: null,
      inputPreview: JSON.stringify({
        file_path: "/workspace/release/deploy.ts",
        content: SIXTY_LINE_WRITE_CONTENT,
      }),
      suggestionLabel: null,
    },
    async ({ questionId, session }) => {
      const m = await inspectApprovalDock(session.page, questionId);
      expect({
        once: m.allowOnceCount,
        sug: m.allowSuggestionCount,
        enabled: m.enabledAllowCount,
        noticeCount: m.clippedNoticeCount,
        noticeText: m.clippedNoticeText,
      }).toEqual({
        once: 0,
        sug: 0,
        enabled: 0,
        noticeCount: 1,
        noticeText: COPY_TABLE.rotate_portrait.zh,
      });
    },
  );
});

it("文件路径长到折成两行、框内高度只够露出路径和标签：不给点允许", async () => {
  await withHookApprovalPage(
    DESKTOP_NORMAL,
    {
      toolName: "Write",
      summary: "写入发布清单",
      command: null,
      inputPreview: JSON.stringify({
        file_path: TWO_LINE_DESKTOP_WRITE_PATH,
        content: SIX_LINE_COMMANDS.join("\n"),
      }),
      suggestionLabel: SUGGESTION_LABEL,
    },
    async ({ questionId, session }) => {
      const { page } = session;
      const raw: unknown = await page.evaluate(`(() => {
        const card = document.querySelector('[data-testid="approval-dock-${questionId}"]');
        const box = card?.querySelector('[data-fields-box="true"]');
        const pathVal = box?.querySelector('[data-field-key="file_path"] [data-field-value="true"]');
        const bodyVal = box?.querySelector('[data-field-key="content"] [data-field-value="true"]');
        if (!box || !pathVal || !bodyVal) throw new Error("missing fields box elements");
        const boxSt = getComputedStyle(box);
        const padTop = Number.parseFloat(boxSt.paddingTop) || 0;
        const borderTop = Number.parseFloat(boxSt.borderTopWidth) || 0;
        const lh = Number.parseFloat(getComputedStyle(pathVal).lineHeight) || 20.8;
        const pathLines = pathVal.getBoundingClientRect().height / lh;
        const boxContentTop = box.getBoundingClientRect().top + borderTop + padTop;
        const headerOffsetH = bodyVal.getBoundingClientRect().top - boxContentTop;
        return { pathLines, headerOffsetH };
      })()`);
      if (typeof raw !== "object" || raw === null) throw new Error("invalid layout metrics");
      const pathLines = Number(Reflect.get(raw, "pathLines"));
      const headerOffsetH = Number(Reflect.get(raw, "headerOffsetH"));

      expect(pathLines, "前提：文件路径确实折成两行").toBeGreaterThanOrEqual(1.8);
      expect(headerOffsetH, "前提：路径加标签高度已接近或超过 4 行").toBeGreaterThan(70);

      const baseline = await inspectApprovalDock(page, questionId);
      const startHeight = Math.max(
        200,
        Math.min(DESKTOP_NORMAL.height, Math.ceil(DESKTOP_NORMAL.height - baseline.scrollWrapHeight)),
      );
      const stepPx = 10;
      const maxSteps = 40;
      let m = baseline;
      let reached = (m.blocks[0]?.visibleLines ?? 0) < 0.5;
      let currentHeight = startHeight;
      for (let step = 0; !reached && step < maxSteps; step += 1) {
        if (step > 0) currentHeight -= stepPx;
        if (currentHeight < 200) break;
        await resizeWindowHeight(page, DESKTOP_NORMAL.width, currentHeight);
        m = await inspectApprovalDock(page, questionId);
        reached = (m.blocks[0]?.visibleLines ?? 0) < 0.5;
      }
      expect(
        reached,
        `前提：逐步收窗口高度至 ${String(currentHeight)}px 仍未将正文收到 0.5 行以内（visibleLines=${String(m.blocks[0]?.visibleLines ?? -1)}，headerOffsetH=${String(headerOffsetH)}，scrollWrapHeight=${String(baseline.scrollWrapHeight)}）`,
      ).toBe(true);
      expect(m.blocks[0]?.visibleLines ?? 0, "正文露出不足 1 行").toBeLessThan(0.5);
      expect({
        enabled: m.enabledAllowCount,
        noticeCount: m.clippedNoticeCount,
        noticeText: m.clippedNoticeText,
      }).toEqual({
        enabled: 0,
        noticeCount: 1,
        noticeText: COPY_TABLE.taller_window.zh,
      });
    },
  );
});

const LAST_FIELD_FULLY_VISIBLE_JS = String.raw`(() => {
  ${FIELDS_BOX_CLIP_JS}
  const last = [...box.querySelectorAll(":scope > [data-field-key]")].at(-1).getBoundingClientRect();
  return last.height > 0 && last.top >= clipTop - 1 && last.bottom <= clipBottom + 1;
})()`;

it.each([
  {
    label: "电脑拉矮窗口、旧内容一行",
    preset: DESKTOP_NORMAL,
    oldString: "const line_1 = 0;",
    heights: [460, 448, 436, 424, 412, 400, 388],
    shrink: async (page: Page, height: number) => resizeWindowHeight(page, DESKTOP_NORMAL.width, height),
  },
  {
    label: "电脑拉矮窗口、旧内容一行且末尾带换行",
    preset: DESKTOP_NORMAL,
    oldString: "const line_1 = 0;\n",
    heights: [460, 448, 444, 438, 432, 426, 400],
    shrink: async (page: Page, height: number) => resizeWindowHeight(page, DESKTOP_NORMAL.width, height),
  },
  {
    label: "手机竖屏弹键盘、旧内容一行且末尾带换行",
    preset: PHONE_PORTRAIT,
    oldString: "const line_1 = 0;\n",
    heights: [540, 520, 510, 500, 490, 480, 470],
    shrink: async (page: Page, height: number) => setSoftKeyboard(page, height),
  },
  {
    label: "手机竖屏弹键盘、旧内容为空",
    preset: PHONE_PORTRAIT,
    oldString: "",
    heights: [540, 520, 510, 500, 490, 480, 470],
    shrink: async (page: Page, height: number) => setSoftKeyboard(page, height),
  },
])("改文件的卡（$label）：给点允许时，旧内容加新内容真露出来的正文至少 4 整行，段名和分隔线不算", async ({ preset, oldString, heights, shrink }) => {
  await withHookApprovalPage(
    preset,
    {
      toolName: "Edit",
      summary: "/workspace/release/deploy.ts",
      command: null,
      inputPreview: JSON.stringify({
        file_path: "/workspace/release/deploy.ts",
        old_string: oldString,
        new_string: SIXTY_LINE_WRITE_CONTENT,
        replace_all: false,
      }),
      suggestionLabel: null,
    },
    async ({ questionId, session }) => {
      const samples: { readonly height: number; readonly allowed: boolean; readonly bodyLines: number }[] = [];
      for (const height of heights) {
        await shrink(session.page, height);
        const { enabledAllowCount } = await inspectApprovalDock(session.page, questionId);
        const bodyLines = Number(await session.page.evaluate(VISIBLE_FIELD_BODY_LINES_JS));
        samples.push({ height, allowed: enabledAllowCount > 0, bodyLines: Math.round(bodyLines * 100) / 100 });
      }
      expect(samples[0]?.allowed, "前提：最高的那一档给点").toBe(true);
      expect(samples.at(-1)?.allowed, "前提：最矮的那一档不给点").toBe(false);
      expect(samples.filter((s) => s.allowed && s.bodyLines < 3.95), "给点允许、正文却露不满 4 行的高度").toEqual([]);
    },
  );
});

it("命令和参数两个原文框：命令滚到底以后窗口矮了 1 像素，正在看的位置不往回跳", async () => {
  const command = [...Array(12).keys()].map((idx) => `pnpm run step:${String(idx)}`).join("\n");
  await withHookApprovalPage(
    DESKTOP_NORMAL,
    {
      summary: "依次构建",
      command,
      inputPreview: JSON.stringify({ command, description: "依次构建".repeat(40) }),
      suggestionLabel: SUGGESTION_LABEL,
    },
    async ({ questionId, session }) => {
      const { page } = session;
      await resizeWindowHeight(page, DESKTOP_NORMAL.width, 500);
      const before = Number(
        await page.evaluate(`(() => {
          const el = document.querySelector('[data-testid="question-command-text"]');
          el.scrollTop = el.scrollHeight;
          return el.scrollTop;
        })()`),
      );
      expect(before, "前提：命令框确实能往下滚").toBeGreaterThan(60);
      await resizeWindowHeight(page, DESKTOP_NORMAL.width, 499);
      expect((await inspectApprovalDock(page, questionId)).enabledAllowCount, "前提：矮 1 像素照旧给点").toBe(2);
      const after = Number(await page.evaluate(`document.querySelector('[data-testid="question-command-text"]').scrollTop`));
      expect(after, "滚动位置没有被重算吃掉").toBeGreaterThanOrEqual(before - 1);
    },
  );
});

it("一项都认不出的参数（手机竖屏 390×844）：退回显示原文，也自动折行、不用左右拖", async () => {
  const inputPreview = JSON.stringify({
    notebook_path: "/workspace/release/notes.ipynb",
    new_source: "print('release manifest checksum verified for every bundle in the canary stage')".repeat(4),
  });
  await withHookApprovalPage(
    PHONE_PORTRAIT,
    { toolName: "NotebookEdit", summary: "改笔记本里的一格", command: null, inputPreview, suggestionLabel: null },
    async ({ questionId, session }) => {
      const block = (await inspectApprovalDock(session.page, questionId)).blocks[0];
      expect(await session.card.getByTestId("question-command-text").textContent(), "原文一字不少").toBe(inputPreview);
      expect(block?.totalBodyLines ?? 0, "长原文折成多行").toBeGreaterThan(4);
      expect(block?.scrollWidth ?? Infinity, "不用左右拖").toBeLessThanOrEqual((block?.clientWidth ?? 0) + 1);
    },
  );
});

it.each([
  { label: "整个文件写成空的", toolName: "Write", params: { content: "" } },
  { label: "一行删成空的", toolName: "Edit", params: { old_string: "assertReleaseApproved(input);", new_string: "" } },
])("$label：正文不足 4 行又有空的一段，给点允许时那一段的段名也要露全", async ({ toolName, params }) => {
  const filePath = "/workspace/release/deploy.ts";
  await withHookApprovalPage(
    PHONE_PORTRAIT,
    {
      toolName,
      summary: filePath,
      command: null,
      inputPreview: JSON.stringify({ file_path: filePath, ...params }),
      suggestionLabel: null,
    },
    async ({ questionId, session }) => {
      const samples: { readonly height: number; readonly allowed: boolean; readonly lastFieldVisible: boolean }[] = [];
      for (const height of [520, 440, 380, 340, 300]) {
        await setSoftKeyboard(session.page, height);
        const { enabledAllowCount } = await inspectApprovalDock(session.page, questionId);
        const lastFieldVisible = (await session.page.evaluate(LAST_FIELD_FULLY_VISIBLE_JS)) === true;
        samples.push({ height, allowed: enabledAllowCount > 0, lastFieldVisible });
      }
      expect(samples[0], "前提：最高的那一档露全、给点").toEqual({ height: 520, allowed: true, lastFieldVisible: true });
      expect(samples.filter((s) => s.allowed && !s.lastFieldVisible), "给点允许、却看不到那一段是空的").toEqual([]);
    },
  );
});

it("电脑上文件路径长到框拉到最高也露不满 4 行正文：提示回终端批，不叫人白拉窗口", async () => {
  await withHookApprovalPage(
    DESKTOP_NORMAL,
    {
      toolName: "Write",
      summary: "写入发布构建产物清单",
      command: null,
      inputPreview: JSON.stringify({
        file_path: PORTRAIT_BLOCKED_LONG_PATH.repeat(3),
        content: SIXTY_LINE_WRITE_CONTENT,
      }),
      suggestionLabel: null,
    },
    async ({ questionId, session }) => {
      const { enabledAllowCount, clippedNoticeText } = await inspectApprovalDock(session.page, questionId);
      expect({ enabledAllowCount, clippedNoticeText }).toEqual({
        enabledAllowCount: 0,
        clippedNoticeText: COPY_TABLE.terminal_only.zh,
      });
    },
  );
});

it("命令和按项分开排的参数两个框（电脑 1280×600）：各保 4 行正文，照常给点", async () => {
  await withHookApprovalPage(
    DESKTOP_NORMAL,
    {
      toolName: "Edit",
      summary: "改发布脚本",
      command: SIXTY_LINE_WRITE_CONTENT,
      inputPreview: JSON.stringify({
        file_path: "/workspace/release/deploy.ts",
        old_string: "const line_1 = 0;",
        new_string: SIXTY_LINE_WRITE_CONTENT,
      }),
      suggestionLabel: null,
    },
    async ({ questionId, session }) => {
      await resizeWindowHeight(session.page, DESKTOP_NORMAL.width, 600);
      const { enabledAllowCount, blocks } = await inspectApprovalDock(session.page, questionId);
      expect(enabledAllowCount).toBe(1);
      expect(blocks).toHaveLength(2);
      expect(Math.min(...blocks.map((block) => block.visibleLines))).toBeGreaterThanOrEqual(3.95);
    },
  );
});

it("只有框里的字变大、别处都不动：露不满 4 行就收走允许，字变回来又给", async () => {
  await withHookApprovalPage(
    DESKTOP_NORMAL,
    {
      toolName: "Write",
      summary: "/workspace/release/deploy.ts",
      command: null,
      inputPreview: JSON.stringify({ file_path: "/workspace/release/deploy.ts", content: SIXTY_LINE_WRITE_CONTENT }),
      suggestionLabel: null,
    },
    async ({ questionId, session }) => {
      const readAllowCount = async (): Promise<number> => (await inspectApprovalDock(session.page, questionId)).enabledAllowCount;
      expect(await readAllowCount(), "前提：字没变大时给点").toBe(1);
      await session.page.evaluate(`(() => {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync('[data-fields-box="true"]{font-size:50px!important;line-height:80px!important}');
        document.adoptedStyleSheets = [sheet];
      })()`);
      await expect.poll(readAllowCount).toBe(0);
      expect(Number(await session.page.evaluate(VISIBLE_FIELD_BODY_LINES_JS)), "前提：真露出来的正文不满 4 行").toBeLessThan(3.95);
      await session.page.evaluate("document.adoptedStyleSheets = []; 0");
      await expect.poll(readAllowCount).toBe(1);
    },
  );
});

const THREE_LINES_WITH_TRAILING_NEWLINE = "openGate();\nrunChecks();\ncloseGate();\n";
const CRLF_WITH_BLANK_LINE = "openGate();\r\n\r\ncloseGate();\r\n";

it.each([
  { label: "电脑平常窗口（1280×800）：旧内容三行、末尾带换行", preset: DESKTOP_NORMAL, oldString: THREE_LINES_WITH_TRAILING_NEWLINE },
  { label: "手机竖屏（390×844）：旧内容三行、末尾带换行", preset: PHONE_PORTRAIT, oldString: THREE_LINES_WITH_TRAILING_NEWLINE },
  { label: "电脑平常窗口（1280×800）：旧内容用回车加换行、中间一行是空的", preset: DESKTOP_NORMAL, oldString: CRLF_WITH_BLANK_LINE },
  { label: "手机竖屏（390×844）：旧内容用回车加换行、中间一行是空的", preset: PHONE_PORTRAIT, oldString: CRLF_WITH_BLANK_LINE },
])("$label，新内容很长：真露出来的正文够 4 行，照常给点允许", async ({ preset, oldString }) => {
  await withHookApprovalPage(
    preset,
    {
      toolName: "Edit",
      summary: "/workspace/release/deploy.ts",
      command: null,
      inputPreview: JSON.stringify({
        file_path: "/workspace/release/deploy.ts",
        old_string: oldString,
        new_string: SIXTY_LINE_WRITE_CONTENT,
      }),
      suggestionLabel: null,
    },
    async ({ questionId, session }) => {
      const bodyLines = Number(await session.page.evaluate(VISIBLE_FIELD_BODY_LINES_JS));
      expect(bodyLines, "前提：真露出来的正文超过 4 行").toBeGreaterThan(4);
      const { enabledAllowCount, clippedNoticeText } = await inspectApprovalDock(session.page, questionId);
      expect({ enabledAllowCount, clippedNoticeText }).toEqual({ enabledAllowCount: 1, clippedNoticeText: null });
    },
  );
});
