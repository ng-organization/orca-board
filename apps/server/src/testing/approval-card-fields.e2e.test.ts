import { zhCnMessages } from "@orca-board/i18n";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { ResolvedBoardDist } from "../board-browser-test-fixture.ts";
import { isAnswerPost } from "../board-observed-question-keys-page-test-fixture.ts";
import { resolveObservedBoardDist, withObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import {
  DESKTOP_NORMAL,
  PHONE_LANDSCAPE,
  PHONE_PORTRAIT,
  applyViewportPreset,
  buildHookApprovalPayload,
  inspectApprovalDock,
  makeHookWaitingAi,
  makeScreenBashAi,
  pressCardTarget,
  withApprovalBoardPage,
  type HookApprovalPayloadOptions,
  type OpenApprovalSession,
  type ViewportPreset,
} from "./approval-body-visibility-test-fixture.ts";
import {
  FABRICATED_EDIT_PATH,
  FABRICATED_LAST_LINE_MARKER,
  FABRICATED_NEW_LINE,
  FABRICATED_OLD_LINE,
  FABRICATED_UNKNOWN_KEY,
  FABRICATED_UNKNOWN_VALUE,
  buildEditWithUnknownJson,
  buildSixtyLineWriteJson,
  inspectFieldCardLayout,
} from "./approval-card-fields-test-fixture.ts";
import { pullUntil, reportByHook } from "./stale-question-card-test-fixture.ts";

function buildLongExplanation(): string {
  return [
    "准备新建队列分批写入模块，将原本逐条同步落盘改为带上限的批量写入与原子重命名。",
    "此次改动会在队列目录写入临时分片文件，并在写满 32 条或累计 64 KiB 后触发一次 fsync 与重命名。",
    "同时保留对异常退出的保护，确保进程中断时不会留下半截或损坏的目标文件。",
  ].join("").repeat(6).slice(0, 700);
}

let boardDist: ResolvedBoardDist | null = null;

beforeAll(async () => {
  boardDist = await resolveObservedBoardDist();
});

afterAll(async () => {
  await boardDist?.cleanup();
});

async function withHookFieldCardPage(
  preset: ViewportPreset,
  opts: HookApprovalPayloadOptions,
  run: (ctx: {
    readonly questionId: string;
    readonly waitOutcome: () => Promise<unknown>;
    readonly session: OpenApprovalSession;
  }) => Promise<void>,
): Promise<void> {
  const ai = makeHookWaitingAi("t2", "queue-writer-ai", 187_301);
  await withObservedBoard([ai], boardDist?.distDir ?? "", async (board) => {
    const hook = await reportByHook(board, "m1:t2", buildHookApprovalPayload(opts));
    const card = await pullUntil(board, "m1:t2");
    await withApprovalBoardPage(
      board.server,
      { boardToken: board.boardToken, preset, locale: "zh-CN", agentId: "m1:t2", agentName: ai.name, questionId: card.id },
      async (session) => {
        await run({ questionId: card.id, waitOutcome: hook.outcome, session });
      },
    );
  });
}

it("不变量：任何视口下参数文字都能滚着看到、一个不少；长说明下拒绝按钮整个在屏幕里且点得到", async () => {
  const write = buildSixtyLineWriteJson();
  const longSummary = buildLongExplanation();
  await withHookFieldCardPage(
    PHONE_PORTRAIT,
    { toolName: "Write", summary: longSummary, command: null, inputPreview: write.inputPreview },
    async ({ questionId, session }) => {
      for (const preset of [PHONE_PORTRAIT, PHONE_LANDSCAPE, DESKTOP_NORMAL] as const) {
        await applyViewportPreset(session.page, preset);
        const layout = await inspectFieldCardLayout(session.page, questionId, FABRICATED_LAST_LINE_MARKER);
        const tag = `${String(preset.width)}x${String(preset.height)}`;
        expect(layout.bodyText, `${tag} 必须保留文件名`).toContain(write.filePath);
        expect(layout.bodyText, `${tag} 必须保留最后一行标记`).toContain(FABRICATED_LAST_LINE_MARKER);
        expect(layout.scrolledToBottom, `${tag} 内容框能上下滚到底`).toBe(true);
        expect(layout.denyInViewport, `${tag} 拒绝按钮整个在屏幕里`).toBe(true);
        expect(layout.denyHittable, `${tag} 拒绝按钮中心点不被遮挡`).toBe(true);
      }
    },
  );
});

it("写 60 行文件（手机竖屏 390×844）：不用左右拖、上下滚得到底，先文件与分隔线再要写的内容，不露 JSON 符号", async () => {
  const write = buildSixtyLineWriteJson();
  await withHookFieldCardPage(
    PHONE_PORTRAIT,
    { toolName: "Write", summary: "写入队列分批模块 packet-writer.ts", command: null, inputPreview: write.inputPreview },
    async ({ questionId, session }) => {
      const layout = await inspectFieldCardLayout(session.page, questionId, FABRICATED_LAST_LINE_MARKER);
      expect(layout.pageScrollWidth, "整页不横向溢出").toBeLessThanOrEqual(layout.pageClientWidth + 1);
      expect(layout.bodyScrollWidth, "手机竖着不用左右拖").toBeLessThanOrEqual(layout.bodyClientWidth + 1);
      expect(layout.scrolledToBottom, "上下能滚到底").toBe(true);
      expect(layout.lastMarkerVisibleInBox, "滚到底后能看到第 60 行").toBe(true);
      expect(layout.hasDivider, "文件与要写的内容之间有分隔线").toBe(true);
      expect(layout.bodyText).toContain("文件");
      expect(layout.bodyText).toContain(write.filePath);
      expect(layout.bodyText).toContain("要写的内容");
      expect(layout.bodyText).toContain("\n");
      expect(layout.bodyText).not.toContain('{"file_path"');
      expect(layout.bodyText).not.toContain('"content":');
      expect(layout.bodyText).not.toContain("\\n");
    },
  );
});

it("改文件与认不出的参数（手机竖屏 390×844）：一项一段有名字，认不出的原文折行不藏掉", async () => {
  await withHookFieldCardPage(
    PHONE_PORTRAIT,
    { toolName: "Edit", summary: "调整重试退避策略", command: null, inputPreview: buildEditWithUnknownJson() },
    async ({ questionId, session }) => {
      const layout = await inspectFieldCardLayout(session.page, questionId);
      expect(layout.bodyScrollWidth, "含认不出参数时同样不横拖").toBeLessThanOrEqual(layout.bodyClientWidth + 1);
      expect(layout.hasDivider).toBe(true);
      expect(layout.bodyText).toContain("文件");
      expect(layout.bodyText).toContain("旧内容");
      expect(layout.bodyText).toContain("新内容");
      expect(layout.bodyText).toContain(FABRICATED_EDIT_PATH);
      expect(layout.bodyText).toContain(FABRICATED_OLD_LINE);
      expect(layout.bodyText).toContain(FABRICATED_NEW_LINE);
      expect(layout.bodyText).toContain(FABRICATED_UNKNOWN_KEY);
      expect(layout.bodyText).toContain(FABRICATED_UNKNOWN_VALUE);
      expect(layout.bodyText).not.toContain('"old_string"');
      expect(layout.bodyText).not.toContain('"new_string"');
      expect(layout.bodyText).not.toContain("\\n");
    },
  );
});

it("约 700 字说明：最多露 5 行并在框里滚，390×844 与 844×390 下拒绝都整个在屏幕里且真能点下去", async () => {
  const write = buildSixtyLineWriteJson();
  const longSummary = buildLongExplanation();
  for (const preset of [PHONE_PORTRAIT, PHONE_LANDSCAPE] as const) {
    await withHookFieldCardPage(
      preset,
      { toolName: "Write", summary: longSummary, command: null, inputPreview: write.inputPreview },
      async ({ questionId, waitOutcome, session }) => {
        const layout = await inspectFieldCardLayout(session.page, questionId);
        expect(layout.explanationVisualLines, "说明最多露 5 行").toBeLessThanOrEqual(5.15);
        expect(layout.explanationScrollHeight, "长说明在框里可滚").toBeGreaterThan(layout.explanationClientHeight + 1);
        expect(["auto", "scroll"]).toContain(layout.explanationOverflowY);
        expect(layout.denyInViewport, "拒绝整个在屏幕内").toBe(true);
        expect(layout.denyHittable, "拒绝点得到").toBe(true);

        const pending = waitOutcome();
        await pressCardTarget(session.device, session.card.getByTestId(`question-deny-${questionId}`));
        expect(await pending).toMatchObject({ status: "answered", answer: { kind: "approval", decision: "deny" } });
      },
    );
  }
});

it("手机横屏 844×390 内容露不满 4 整行：不给点允许、留原来那句提示，竖回 390×844 后允许恢复且判法不变", async () => {
  const write = buildSixtyLineWriteJson();
  const longSummary = buildLongExplanation();
  const expectedNotice = zhCnMessages["approval_clipped.rotate_portrait"];
  await withHookFieldCardPage(
    PHONE_LANDSCAPE,
    { toolName: "Write", summary: longSummary, command: null, inputPreview: write.inputPreview },
    async ({ questionId, waitOutcome, session }) => {
      const landscape = await inspectApprovalDock(session.page, questionId);
      expect(landscape.enabledAllowCount, "横屏露不满 4 整行时不给点允许").toBe(0);
      expect(landscape.clippedNoticeCount).toBe(1);
      expect(landscape.clippedNoticeText).toBe(expectedNotice);
      expect(landscape.denyHittable).toBe(true);

      await applyViewportPreset(session.page, PHONE_PORTRAIT);
      const portrait = await inspectApprovalDock(session.page, questionId);
      expect(portrait.enabledAllowCount).toBe(1);
      expect(portrait.clippedNoticeCount).toBe(0);
      expect(portrait.allowOnceHittable).toBe(true);

      const pending = waitOutcome();
      await pressCardTarget(session.device, session.card.getByTestId(`question-allow-once-${questionId}`));
      expect(await pending).toMatchObject({
        status: "answered",
        answer: { kind: "approval", decision: "allow", updatedPermissions: [] },
      });
    },
  );
});

it("电脑 1280×800 与终端认出来的批准卡样子不变，点允许仍走原逻辑", async () => {
  const ai = makeScreenBashAi({
    address: "t1",
    name: "claude-screen-unchanged",
    pid: 187_302,
    descriptionLines: ["Inspect temporary staging folder"],
    commandLines: ["ls -la ./tmp/staging", "wc -l ./tmp/staging/manifest.txt"],
  });
  await withObservedBoard([ai], boardDist?.distDir ?? "", async (board) => {
    const card = await pullUntil(board, "m1:t1");
    await withApprovalBoardPage(
      board.server,
      { boardToken: board.boardToken, preset: DESKTOP_NORMAL, locale: "zh-CN", agentId: "m1:t1", agentName: ai.name, questionId: card.id },
      async (session) => {
        const metrics = await inspectApprovalDock(session.page, card.id);
        expect(metrics.boxKind).toBe("screen_box");
        expect(metrics.hasTopLeftAmberDot).toBe(true);
        expect(metrics.visibleButtonTexts).toEqual(["允许这一次", "拒绝", "看终端画面"]);
        const answered = session.page.waitForResponse(isAnswerPost);
        await pressCardTarget(session.device, session.card.getByTestId(`question-allow-once-${card.id}`));
        expect((await answered).status()).toBeLessThan(300);
        expect(board.core.outcome("t1")).toEqual({ index: 0, label: "Yes", freeText: false });
      },
    );
  });
});
