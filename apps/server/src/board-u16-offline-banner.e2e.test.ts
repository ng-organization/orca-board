import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { goOffline, goOnline, settleRendering, visibleTerminalIds } from "./board-offline-notice-test-fixture.ts";
import type { OfflineProxy } from "./board-offline-proxy-test-fixture.ts";
import { readLeftColumnBox } from "./board-shell-test-fixture.ts";
import { U15_SAFE_BOTTOM_PX, U15_SAFE_TOP_PX, assertViewportMetaUnlocked } from "./board-u15-test-fixture.ts";
import {
  U16_DESKTOP,
  U16_MOBILE,
  U16_WORKING_AGENT_ID,
  boxesOverlap,
  injectSafeAreaInsets,
  openU16Conversation,
  readConversationLayout,
  readStageRoleBanners,
  withU16Board,
  type U16Locale,
  type U16StageBanner,
  type U16Viewport,
} from "./board-u16-test-fixture.ts";

// #653 U16 验收测试（验收项 1：整站断网细横幅与输入框置灰 + 401 凭证失效 + 验收项 3：#613 安全区与桌面不回归）。

const OFFLINE_ZH_TEXT = "连接已断开，正在重连…";
const HAN_RE = /[\u4e00-\u9fff]/u;
const EN_OFFLINE_RE = /reconnect|disconnect|offline|connection/iu;

function assertOfflineBannerText(banner: U16StageBanner, locale: U16Locale, tag: string): void {
  if (locale === "zh-CN") {
    expect.soft(banner.text, `${tag}: 中文断网横幅应含「${OFFLINE_ZH_TEXT}」`).toContain(OFFLINE_ZH_TEXT);
    return;
  }
  expect.soft(banner.text, `${tag}: 英文断网横幅不含汉字`).not.toMatch(HAN_RE);
  expect.soft(banner.text, `${tag}: 英文断网横幅走词典且表达断线重连`).toMatch(EN_OFFLINE_RE);
}

async function assertDisconnectedConversation(page: Page, locale: U16Locale, tag: string): Promise<U16StageBanner> {
  await expect.poll(async () => (await readStageRoleBanners(page, "status")).length, {
    message: `${tag}: 断网后出现 role="status" 细横幅`, timeout: 5_000,
  }).toBeGreaterThan(0);
  const banners = await readStageRoleBanners(page, "status");
  const banner = banners[0];
  expect(banner, `${tag}: 应存在可见断网横幅`).toBeDefined();
  if (banner === undefined) throw new Error("missing offline banner");
  const layout = await readConversationLayout(page);

  assertOfflineBannerText(banner, locale, tag);
  expect.soft(banner.box.top, `${tag}: 断网横幅紧贴在页头下方`).toBeGreaterThanOrEqual(layout.headerBox.bottom - 1);
  expect.soft(banner.box.bottom, `${tag}: 断网横幅位于消息滚动区上方`).toBeLessThanOrEqual(layout.scrollBox.top + 2);
  expect.soft(banner.box.height, `${tag}: 断网横幅应为细条而非整屏遮挡`).toBeLessThan(120);
  expect.soft(layout.ownerVisible && layout.aiVisible, `${tag}: 已有对话消息仍可见`).toBe(true);
  if (layout.ownerBox !== null) expect.soft(boxesOverlap(banner.box, layout.ownerBox), `${tag}: 横幅不遮挡主人消息`).toBe(false);
  if (layout.aiBox !== null) expect.soft(boxesOverlap(banner.box, layout.aiBox), `${tag}: 横幅不遮挡 AI 回复`).toBe(false);

  expect.soft(layout.textareaDisabled, `${tag}: 断网时输入框 composer-textarea 应禁用`).toBe(true);
  expect.soft(layout.plusDisabled, `${tag}: 断网时加号按钮应禁用`).toBe(true);
  expect.soft(layout.rightActionCount, `${tag}: 断网时右侧发送/停止键仍在`).toBeGreaterThan(0);
  expect.soft(layout.rightActionDisabled, `${tag}: 断网时右侧发送/停止键应禁用`).toBe(true);
  expect.soft(layout.lockBannerCount, `${tag}: 整站断网不出现 composer-lock-banner 锁住说明条`).toBe(0);
  expect.soft(layout.composerText, `${tag}: 整站断网不出现「对应电脑连不上」`).not.toMatch(/对应电脑连不上|unreachable/iu);
  return banner;
}

async function runOfflineCycle(
  page: Page,
  proxy: OfflineProxy,
  locale: U16Locale,
  viewport: U16Viewport,
): Promise<void> {
  const tag = `${String(viewport.width)}×${String(viewport.height)} ${locale}`;
  await openU16Conversation(page, U16_WORKING_AGENT_ID);

  expect.soft(await readStageRoleBanners(page, "status"), `${tag}: 连着时无断网横幅`).toEqual([]);
  const before = await readConversationLayout(page);
  expect.soft(before.textareaDisabled, `${tag}: 连着时输入框可输入`).toBe(false);
  expect.soft(before.plusDisabled, `${tag}: 连着时加号按钮可用`).toBe(false);
  expect.soft(before.rightActionDisabled, `${tag}: 连着时停止键可用`).toBe(false);

  await goOffline(page, proxy, 2);
  await assertDisconnectedConversation(page, locale, `${tag} 空输入断网`);

  await goOnline(page, proxy);
  await expect.poll(async () => (await readStageRoleBanners(page, "status")).length, {
    message: `${tag}: 恢复连接后断网横幅消失`, timeout: 10_000,
  }).toBe(0);
  await expect.poll(async () => (await readConversationLayout(page)).textareaDisabled, {
    message: `${tag}: 恢复连接后输入框恢复可用`, timeout: 5_000,
  }).toBe(false);
  const restored = await readConversationLayout(page);
  expect.soft(restored.plusDisabled, `${tag}: 恢复连接后加号恢复可用`).toBe(false);
  await page.getByTestId("composer-textarea").fill("online-draft");
  expect.soft(await page.getByTestId("composer-textarea").inputValue(), `${tag}: 恢复连接后能正常打字`).toBe("online-draft");
  expect.soft((await readConversationLayout(page)).rightActionDisabled, `${tag}: 打字后发送键可用`).toBe(false);

  await goOffline(page, proxy, 2);
  await assertDisconnectedConversation(page, locale, `${tag} 有草稿断网`);
  await goOnline(page, proxy);
  await expect.poll(async () => (await readStageRoleBanners(page, "status")).length, { timeout: 10_000 }).toBe(0);
}

async function assertClearedAfter401(page: Page, proxy: OfflineProxy, stage: string): Promise<void> {
  await expect.poll(() => proxy.unauthorizedEventReplies(), {
    message: `${stage}: 后台对事件流返回 401`, timeout: 10_000,
  }).toBeGreaterThan(0);
  await expect.poll(() => visibleTerminalIds(page), {
    message: `${stage}: 401 清掉对话列表内容`, timeout: 5_000,
  }).toEqual([]);
  await expect.poll(async () => page.getByTestId("auth-required").filter({ visible: true }).count(), {
    message: `${stage}: 401 回到配对页`, timeout: 5_000,
  }).toBeGreaterThan(0);
  expect.soft(await readStageRoleBanners(page, "status"), `${stage}: 401 后不显示断网横幅`).toEqual([]);
  await page.clock.fastForward(10 * 60_000);
  await settleRendering(page);
  expect.soft(await readStageRoleBanners(page, "status"), `${stage}: 401 过 10 分钟也不显示断网横幅`).toEqual([]);
}

it("#653 验收 1（390×844 中英与 1280×800 中文）：整站断网细横幅在页头正下方、消息可见、输入框与加号/发送/停止键置灰且不误显锁住条，恢复后消失", async () => {
  await withU16Board(async ({ proxy, openBoard }) => {
    const cases = [
      { viewport: U16_MOBILE, locale: "zh-CN" as const },
      { viewport: U16_MOBILE, locale: "en" as const },
      { viewport: U16_DESKTOP, locale: "zh-CN" as const },
    ];
    let completed = 0;
    for (const c of cases) {
      const page = await openBoard({ viewport: c.viewport, locale: c.locale, useClock: true });
      await runOfflineCycle(page, proxy, c.locale, c.viewport);
      completed += 1;
      await page.context().close();
    }
    expect(completed, "全部 3 组视口/语言均完成断网-恢复闭环").toBe(cases.length);
  });
});

it("#653 验收 1（401 凭证失效）：断网重连收 401 与连着断开重连收 401 均不显示断网横幅并清掉内容回配对页", async () => {
  let verifiedScenarios = 0;
  await withU16Board(async ({ proxy, openBoard }) => {
    const mobile = await openBoard({ viewport: U16_MOBILE, locale: "zh-CN", useClock: true });
    await openU16Conversation(mobile, U16_WORKING_AGENT_ID);
    await goOffline(mobile, proxy, 2);
    await assertDisconnectedConversation(mobile, "zh-CN", "401 前对照");
    proxy.rejectCredential();
    await goOnline(mobile, proxy);
    await assertClearedAfter401(mobile, proxy, "离线重连 401");
    verifiedScenarios += 1;
    await mobile.context().close();
  });

  await withU16Board(async ({ proxy, openBoard }) => {
    const desktop = await openBoard({ viewport: U16_DESKTOP, locale: "zh-CN", useClock: true });
    await openU16Conversation(desktop, U16_WORKING_AGENT_ID);
    proxy.rejectCredential();
    proxy.dropEvents();
    await assertClearedAfter401(desktop, proxy, "在线断流重连 401");
    verifiedScenarios += 1;
    await desktop.context().close();
  });
  expect(verifiedScenarios, "两种 401 场景均完成验证").toBe(2);
});

it("#653 验收 3（断网横幅态 #613 安全区、锁视口与 1280×800 桌面不回归）：390×844 页头顶边仍在 59–79px、底边 34–50px、不锁缩放；1280×800 左栏常开无溢出", async () => {
  await withU16Board(async ({ proxy, openBoard }) => {
    const mobile = await openBoard({ viewport: U16_MOBILE, locale: "zh-CN", useClock: true });
    await openU16Conversation(mobile, U16_WORKING_AGENT_ID);
    await assertViewportMetaUnlocked(mobile);
    await injectSafeAreaInsets(mobile, U15_SAFE_TOP_PX, U15_SAFE_BOTTOM_PX);
    await goOffline(mobile, proxy, 2);
    const mBanner = await assertDisconnectedConversation(mobile, "zh-CN", "390×844 安全区断网");
    await mobile.evaluate("window.scrollTo(0, 200)");
    const mLayout = await readConversationLayout(mobile);
    const mGap = mLayout.innerHeight - mLayout.lastBottom;

    expect.soft(mLayout.scrollHeight, "断网时 390×844 锁视口 scrollHeight <= innerHeight + 1").toBeLessThanOrEqual(mLayout.innerHeight + 1);
    expect.soft(mLayout.scrollWidth, "断网时 390×844 无横向溢出").toBeLessThanOrEqual(mLayout.clientWidth + 1);
    expect.soft(mLayout.scrollY, "断网时 390×844 文档不纵向滚动").toBeLessThanOrEqual(1);
    expect.soft(mLayout.headerBox.top, `断网时页头顶边（${mLayout.headerBox.top.toFixed(1)}px）仍在 59–79px`).toBeGreaterThanOrEqual(U15_SAFE_TOP_PX - 0.5);
    expect.soft(mLayout.headerBox.top, `断网时页头顶边（${mLayout.headerBox.top.toFixed(1)}px）仍在 59–79px`).toBeLessThanOrEqual(U15_SAFE_TOP_PX + 20 + 0.5);
    expect.soft(mBanner.box.top, "断网横幅在页头下方而非顶在页头上面").toBeGreaterThanOrEqual(mLayout.headerBox.bottom - 1);
    expect.soft(mGap, `断网时底部内容离屏底（${mGap.toFixed(1)}px）在 34–50px`).toBeGreaterThanOrEqual(U15_SAFE_BOTTOM_PX - 0.5);
    expect.soft(mGap, `断网时底部内容离屏底（${mGap.toFixed(1)}px）在 34–50px`).toBeLessThanOrEqual(U15_SAFE_BOTTOM_PX + 16 + 0.5);
    await goOnline(mobile, proxy);
    await mobile.context().close();

    const desktop = await openBoard({ viewport: U16_DESKTOP, locale: "zh-CN", useClock: true });
    await openU16Conversation(desktop, U16_WORKING_AGENT_ID);
    await goOffline(desktop, proxy, 2);
    await assertDisconnectedConversation(desktop, "zh-CN", "1280×800 断网");
    const sidebar = await readLeftColumnBox(desktop);
    const dLayout = await readConversationLayout(desktop);
    expect.soft(sidebar, "1280×800 断网时左栏常开").not.toBeNull();
    expect.soft(dLayout.headerBox.left, "1280×800 断网时主区在左栏右侧").toBeGreaterThanOrEqual((sidebar?.right ?? Number.POSITIVE_INFINITY) - 1);
    expect.soft(dLayout.scrollWidth, "1280×800 断网时无横向溢出").toBeLessThanOrEqual(dLayout.clientWidth + 1);
    expect.soft(dLayout.scrollHeight, "1280×800 断网时无纵向溢出").toBeLessThanOrEqual(dLayout.innerHeight + 1);
    await goOnline(desktop, proxy);
    await desktop.context().close();
  });
});
