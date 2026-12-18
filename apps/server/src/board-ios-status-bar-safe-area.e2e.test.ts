import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  U5_MOBILE,
  openAgentConversation,
  withU5Board,
  type U5TerminalSpec,
} from "./board-conversation-u5-test-fixture.ts";

// #707 验收测试：390×844 下核对响应 HTML 的 iOS 状态栏 meta 为 black，
// 且状态栏不透明时（safe-top=0px、safe-bottom=34px）对话页头与抽屉列表头不额外多出顶部留白，底部输入框仍让出 Home 条安全区。

const TERMINALS: readonly U5TerminalSpec[] = [
  { address: "t1", name: "status-bar-agent", project: "ios-status-bar-707", state: "working", provider: "claude-code" },
];

const SAFE_TOP_PX = 0;
const SAFE_BOTTOM_PX = 34;
const MAX_TOP_GAP_PX = 16;
const MIN_BOTTOM_GAP_PX = 34;
const MAX_BOTTOM_GAP_PX = 50;

const MetaCheckSchema = z.object({
  statusBarValues: z.array(z.string()),
  viewportValues: z.array(z.string()),
});

const ConversationMetricsSchema = z.object({
  headerTop: z.number(),
  composerBottom: z.number(),
  viewportHeight: z.number(),
});

it("#707 手机对话页响应 HTML 锁定状态栏为 black，且 safe-top=0 / safe-bottom=34 时页头、抽屉头与底部留白正常", async () => {
  await withU5Board({ terminals: TERMINALS, withSession: true }, async ({ openPage }) => {
    const page = await openPage({ viewport: U5_MOBILE, locale: "zh-CN" });
    await openAgentConversation(page, "m1:t1");

    const meta = MetaCheckSchema.parse(await page.evaluate(`(() => ({
      statusBarValues: [...document.querySelectorAll('meta[name="apple-mobile-web-app-status-bar-style" i]')].map((el) => el.getAttribute("content") ?? ""),
      viewportValues: [...document.querySelectorAll('meta[name="viewport" i]')].map((el) => el.getAttribute("content") ?? ""),
    }))()`));
    expect.soft(meta.statusBarValues, "响应 HTML 仅存在一个 apple-mobile-web-app-status-bar-style 且为 black").toEqual(["black"]);
    expect.soft(meta.viewportValues.length, "响应 HTML 存在 viewport meta").toBe(1);
    expect.soft(meta.viewportValues[0] ?? "", "viewport meta 保留 viewport-fit=cover").toMatch(/\bviewport-fit\s*=\s*cover\b/iu);

    await page.evaluate(`(() => {
      document.documentElement.style.setProperty("--space-safe-top", "${String(SAFE_TOP_PX)}px");
      document.documentElement.style.setProperty("--space-safe-bottom", "${String(SAFE_BOTTOM_PX)}px");
    })()`);
    await settleFrames(page);

    const conv = ConversationMetricsSchema.parse(await page.evaluate(`(() => {
      const header = document.querySelector('[data-testid="conversation-view"] header');
      const textarea = document.querySelector('[data-testid="composer-textarea"]');
      const action = document.querySelector('[data-testid="composer-send-button"], [data-testid="stop-agent-button"]');
      if (header === null || textarea === null || action === null) throw new Error("missing conversation header or composer");
      const capsule = textarea.closest(".composer-capsule") ?? textarea;
      const composerBottom = Math.max(
        capsule.getBoundingClientRect().bottom,
        textarea.getBoundingClientRect().bottom,
        action.getBoundingClientRect().bottom,
      );
      return {
        headerTop: header.getBoundingClientRect().top,
        composerBottom,
        viewportHeight: window.innerHeight,
      };
    })()`));

    expect.soft(conv.headerTop, `状态栏不透明时对话页头顶边（${conv.headerTop.toFixed(1)}px）不越出顶边`).toBeGreaterThanOrEqual(0);
    expect.soft(conv.headerTop, `状态栏不透明时对话页头顶边（${conv.headerTop.toFixed(1)}px）应紧贴顶部 ≤ ${String(MAX_TOP_GAP_PX)}px`).toBeLessThanOrEqual(MAX_TOP_GAP_PX);

    const bottomGap = conv.viewportHeight - conv.composerBottom;
    expect.soft(bottomGap, `底部输入框离屏底（${bottomGap.toFixed(1)}px）应 ≥ ${String(MIN_BOTTOM_GAP_PX)}px 让出 Home 条安全区`).toBeGreaterThanOrEqual(MIN_BOTTOM_GAP_PX - 0.5);
    expect.soft(bottomGap, `底部输入框离屏底（${bottomGap.toFixed(1)}px）应 ≤ ${String(MAX_BOTTOM_GAP_PX)}px 不多留白`).toBeLessThanOrEqual(MAX_BOTTOM_GAP_PX + 0.5);

    await page.getByTestId("mobile-drawer-trigger").click();
    const drawer = page.getByTestId("mobile-drawer-content");
    await drawer.waitFor({ state: "visible", timeout: 5_000 });
    await settleFrames(page);

    const drawerHeaderTop = z.number().parse(await page.evaluate(`(() => {
      const el = document.querySelector('[data-testid="mobile-drawer-content"] [data-testid="sidebar-header"]');
      if (el === null) throw new Error("missing drawer sidebar-header");
      return el.getBoundingClientRect().top;
    })()`));

    expect.soft(drawerHeaderTop, `抽屉列表头顶边（${drawerHeaderTop.toFixed(1)}px）不越出顶边`).toBeGreaterThanOrEqual(0);
    expect(drawerHeaderTop, `抽屉列表头顶边（${drawerHeaderTop.toFixed(1)}px）不应额外多出一截 ≤ ${String(MAX_TOP_GAP_PX)}px`).toBeLessThanOrEqual(MAX_TOP_GAP_PX);

    await page.context().close();
  });
});
