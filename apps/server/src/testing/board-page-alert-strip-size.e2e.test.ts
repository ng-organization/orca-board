import { t } from "@orca-board/i18n";
import { expect, it } from "vitest";
import { z } from "zod";
import { DESKTOP, IPHONE, withSummaryBoard, type SceneNames, type SummaryDevice } from "./board-page-alert-summary-test-fixture.ts";
import { aiSays, ownerSays } from "./board-wide-layout-scrollbar-test-fixture.ts";

// 真浏览器：顶部提醒条的大小与底色/焦点框边界。手机上按钮热区放大到 44，电脑上照旧。
// - 电脑 1280×800 用鼠标：多个 AI 照旧显示整句，这一条占的高跟放大按钮以前一样，
//   鼠标停在两个按钮上、以及键盘焦点时，看得见的底色和焦点框都不许涂出卡片上下边，状态词跟图标同色，整句里别的字颜色照旧；
// - 手机 390×844 触屏：两个按钮热区到 44×44，按住和键盘焦点时看得见的底色和焦点框也都不许涂出卡片上下边，个数跟图标同色；
// - 「开启提醒」那一行的按钮：安卓手机 390×844 到 44 高，宽屏照旧 36。

const NAMES: SceneNames = { viewed: "对接", w1: "样式回归工人-超长标题", w2: "接口工人", w3: "手机回归工人", e1: "发布工人" };
const LAST_LINE = "最新回复最后一行";
const CONVERSATION = [ownerSays(1, "核对提醒条的大小。"), aiSays(2, `**已记下。**手机放大、电脑照旧。${LAST_LINE}。`)];
const WAIT = { timeout: 8_000, interval: 100 } as const;
const MIN_HIT_PX = 44;
/** 放大手机按钮以前，电脑上整条占 32px；留 2px 余量。 */
const DESKTOP_STRIP_MAX_PX = 34;
/** 放大手机按钮以前，「开启提醒」按钮高 36px，宽屏上照旧。 */
const WIDE_PUSH_BUTTON_PX = 36;

const PaintedSchema = z.object({
  painted: z.number(),
  bgSpill: z.number(),
  outlined: z.number(),
  outlineSpill: z.number(),
  stripHeight: z.number(),
});
const CountColorsSchema = z.array(z.object({ status: z.string(), count: z.string(), icon: z.string() }));

/** 每个状态词或个数的颜色，和它前面那个图标的颜色（图标是琥珀、是红，另有测试量）。 */
const READ_COUNT_COLORS = `[...document.querySelectorAll('[data-testid="page-alert-summary"] [data-summary-status]')].filter((el) => el.getBoundingClientRect().height > 0).map((el) => {
  const status = el.getAttribute("data-summary-status");
  const icon = el.closest('[data-testid="page-alert-summary"]').querySelector(".status-dot--" + status);
  return { status, count: getComputedStyle(el).color, icon: getComputedStyle(icon).color };
})`;

/** 电脑整句里每一段字（不含状态词）的颜色是哪一档：主要、次要，都不是就写原值。 */
const READ_PLAIN_TONES = `(() => {
  const open = [...document.querySelectorAll('[data-testid="page-alert-summary-open"]')].find((el) => el.getBoundingClientRect().height > 0);
  const probe = open.appendChild(document.createElement("i"));
  const tones = ["primary", "secondary"].map((tone) => { probe.style.color = "var(--color-text-" + tone + ")"; return [getComputedStyle(probe).color, tone]; });
  probe.remove();
  const walker = document.createTreeWalker(open, NodeFilter.SHOW_TEXT);
  const parts = [];
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
    if (n.data.trim() === "" || n.parentElement.closest("[data-summary-status]") !== null) continue;
    const color = getComputedStyle(n.parentElement).color;
    parts.push([n.data.trim(), new Map(tones).get(color) ?? color]);
  }
  return parts;
})()`;

/** 卡片里涂了底色、画了轮廓框的元素各几处，以及最多超出卡片上下边多少像素；整条占多高。 */
const READ_PAINT = `(() => {
  const card = [...document.querySelectorAll('[data-testid="page-alert-summary"]')].find((el) => el.getBoundingClientRect().height > 0);
  const box = card.getBoundingClientRect();
  const nodes = [...card.querySelectorAll("*")];
  const filled = nodes.filter((el) => !/^(transparent|rgba\\(.*, 0\\))$/.test(getComputedStyle(el).backgroundColor)).map((el) => el.getBoundingClientRect());
  const outlineRects = nodes.flatMap((el) => {
    const cs = getComputedStyle(el);
    const width = parseFloat(cs.outlineWidth);
    if (cs.outlineStyle === "none" || !(width > 0)) return [];
    const offset = parseFloat(cs.outlineOffset) || 0;
    const extra = width + offset;
    const r = el.getBoundingClientRect();
    return [{ top: r.top - extra, bottom: r.bottom + extra }];
  });
  return {
    painted: filled.length,
    bgSpill: Math.max(0, ...filled.map((r) => Math.max(box.top - r.top, r.bottom - box.bottom))),
    outlined: outlineRects.length,
    outlineSpill: Math.max(0, ...outlineRects.map((r) => Math.max(box.top - r.top, r.bottom - box.bottom))),
    stripHeight: card.closest('[role="region"]').getBoundingClientRect().height,
  };
})()`;

it("电脑 1280×800：照旧显示整句，提醒条不比原来高，悬停和键盘焦点时底色和框都不超出卡片；状态词跟图标同色", async () => {
  expect.hasAssertions();
  await withSummaryBoard({ device: DESKTOP, scheme: "dark", names: NAMES, conversation: CONVERSATION, lastText: LAST_LINE }, async ({ page, fire }) => {
    for (const key of ["w1", "e1"] as const) await fire(key);
    await expect.poll(() => page.locator('[data-testid="page-alert-summary"] [data-summary-status]').filter({ visible: true }).count(), { message: "写着等你、出错两个状态词", ...WAIT }).toBe(2);
    const expectedSentence = `${t("zh-CN", "board.page_alert_summary_lead", { count: 1 })}${t("zh-CN", "board.status_waiting")}${t("zh-CN", "board.page_alert_summary_more", { count: 1 })}${t("zh-CN", "board.status_error")}`;
    expect.soft((await page.getByTestId("page-alert-summary-open").filter({ visible: true }).innerText()).trim(), "电脑宽度照旧显示整句").toBe(expectedSentence);

    const colors = CountColorsSchema.parse(await page.evaluate(READ_COUNT_COLORS));
    expect.soft(colors.map(({ status, count }) => [status, count]), "状态词跟自己的图标同色（第 85 条）").toEqual(colors.map(({ status, icon }) => [status, icon]));
    expect.soft(await page.evaluate(READ_PLAIN_TONES), "整句里别的字照旧：前半句主要色，后半句的个数次要色").toEqual([
      [t("zh-CN", "board.page_alert_summary_lead", { count: 1 }).trim(), "primary"],
      [t("zh-CN", "board.page_alert_summary_more", { count: 1 }).trim(), "secondary"],
    ]);

    const hoverSpills: Record<string, number> = {};
    const focusBgSpills: Record<string, number> = {};
    const focusOutlineSpills: Record<string, number> = {};
    let stripHeight = 0;

    for (const part of ["page-alert-summary-open", "page-alert-summary-dismiss"] as const) {
      const target = page.getByTestId(part).filter({ visible: true });
      await target.hover();
      await expect.poll(async () => PaintedSchema.parse(await page.evaluate(READ_PAINT)).painted, { message: `鼠标停在 ${part} 上有底色`, ...WAIT }).toBe(1);
      const hoverSeen = PaintedSchema.parse(await page.evaluate(READ_PAINT));
      hoverSpills[part] = Math.round(hoverSeen.bgSpill);
      stripHeight = hoverSeen.stripHeight;

      await page.mouse.move(0, 0);
      await page.keyboard.press("Shift");
      await target.focus();
      await expect.poll(async () => PaintedSchema.parse(await page.evaluate(READ_PAINT)).outlined, { message: `键盘焦点在 ${part} 上有焦点框`, ...WAIT }).toBe(1);
      const focusSeen = PaintedSchema.parse(await page.evaluate(READ_PAINT));
      focusBgSpills[part] = Math.round(focusSeen.bgSpill);
      focusOutlineSpills[part] = Math.round(focusSeen.outlineSpill);
    }

    expect.soft(hoverSpills, "悬停底色涂出卡片的像素").toEqual({ "page-alert-summary-open": 0, "page-alert-summary-dismiss": 0 });
    expect.soft(focusBgSpills, "焦点底色涂出卡片的像素").toEqual({ "page-alert-summary-open": 0, "page-alert-summary-dismiss": 0 });
    expect.soft(focusOutlineSpills, "焦点框超出卡片的像素").toEqual({ "page-alert-summary-open": 0, "page-alert-summary-dismiss": 0 });
    expect.soft(stripHeight, "电脑上整条占的高").toBeLessThanOrEqual(DESKTOP_STRIP_MAX_PX);
  });
});

it("手机 390×844：两个按钮热区到 44×44，按住和键盘焦点时底色和框都不超出卡片上下边框", async () => {
  expect.hasAssertions();
  await withSummaryBoard({ device: IPHONE, scheme: "dark", names: NAMES, conversation: CONVERSATION, lastText: LAST_LINE }, async ({ page, fire }) => {
    for (const key of ["w1", "e1"] as const) await fire(key);
    await expect.poll(() => page.locator('[data-testid="page-alert-summary"] [data-summary-status]').filter({ visible: true }).count(), { message: "写着等你、出错两个个数", ...WAIT }).toBe(2);
    const colors = CountColorsSchema.parse(await page.evaluate(READ_COUNT_COLORS));
    expect.soft(colors.map(({ status, count }) => [status, count]), "个数跟自己的图标同色（第 85 条）").toEqual(colors.map(({ status, icon }) => [status, icon]));

    const activeSpills: Record<string, number> = {};
    const focusBgSpills: Record<string, number> = {};
    const focusOutlineSpills: Record<string, number> = {};

    for (const part of ["page-alert-summary-open", "page-alert-summary-dismiss"] as const) {
      const target = page.getByTestId(part).filter({ visible: true });
      const box = await target.boundingBox();
      expect.soft(box?.height ?? 0, `${part} 热区高度 >= 44px`).toBeGreaterThanOrEqual(MIN_HIT_PX);
      expect.soft(box?.width ?? 0, `${part} 热区宽度 >= 44px`).toBeGreaterThanOrEqual(MIN_HIT_PX);

      // 触屏没有悬停样式，改为移到按钮中心按住量底色，再移出按钮松开，避免触发点击（打开抽屉或关掉提醒条）。
      const centerX = (box?.x ?? 0) + (box?.width ?? 0) / 2;
      const centerY = (box?.y ?? 0) + (box?.height ?? 0) / 2;
      await page.mouse.move(centerX, centerY);
      await page.mouse.down();
      try {
        await expect.poll(async () => PaintedSchema.parse(await page.evaluate(READ_PAINT)).painted, { message: `按住 ${part} 时有底色`, ...WAIT }).toBe(1);
        const activeSeen = PaintedSchema.parse(await page.evaluate(READ_PAINT));
        activeSpills[part] = Math.round(activeSeen.bgSpill);
      } finally {
        await page.mouse.move(0, 0);
        await page.mouse.up();
      }

      await page.keyboard.press("Shift");
      await target.focus();
      await expect.poll(async () => PaintedSchema.parse(await page.evaluate(READ_PAINT)).outlined, { message: `键盘焦点在 ${part} 上有焦点框`, ...WAIT }).toBe(1);
      const focusSeen = PaintedSchema.parse(await page.evaluate(READ_PAINT));
      focusBgSpills[part] = Math.round(focusSeen.bgSpill);
      focusOutlineSpills[part] = Math.round(focusSeen.outlineSpill);
    }

    expect.soft(activeSpills, "手机按住底色涂出卡片的像素").toEqual({ "page-alert-summary-open": 0, "page-alert-summary-dismiss": 0 });
    expect.soft(focusBgSpills, "手机焦点底色涂出卡片的像素").toEqual({ "page-alert-summary-open": 0, "page-alert-summary-dismiss": 0 });
    expect.soft(focusOutlineSpills, "手机焦点框超出卡片的像素").toEqual({ "page-alert-summary-open": 0, "page-alert-summary-dismiss": 0 });
  });
});

/** 安卓手机：在浏览器里直接能开提醒；iPhone 要先加到主屏幕，登录就被引导页拦住，摆不出这一行。 */
const ANDROID: SummaryDevice = {
  touch: true,
  context: { ...IPHONE.context, userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36" },
};
/** 这一行只在能装手机提醒的设备上出，电脑浏览器摆不出；大小只看屏宽，拿横放的平板量宽屏那一档。 */
const ANDROID_WIDE: SummaryDevice = { touch: true, context: { ...ANDROID.context, viewport: DESKTOP.context.viewport ?? null } };
const PERMISSION_NOT_ASKED = `Object.defineProperty(Notification, "permission", { configurable: true, get: () => "default" });`;

it.each([
  { label: "手机 390×844 触屏：「开启提醒」那一行的按钮到 44 高", device: ANDROID, fits: (px: number) => px >= MIN_HIT_PX },
  { label: "宽屏 1280×800（安卓平板横放）：「开启提醒」那一行的按钮照旧 36 高", device: ANDROID_WIDE, fits: (px: number) => px === WIDE_PUSH_BUTTON_PX },
])("$label", async ({ device, fits }) => {
  expect.hasAssertions();
  await withSummaryBoard({ device, scheme: "dark", names: NAMES, conversation: CONVERSATION, lastText: LAST_LINE }, async ({ page }) => {
    await page.addInitScript(PERMISSION_NOT_ASKED);
    await page.reload();
    // 刷新后快照加载中会先在 NarrowListChrome 挂载一次提醒区，恢复上次对话时卸载并重挂到 ConversationView；等对话恢复稳后再量。
    await page.getByTestId("conversation-view").getByText(LAST_LINE).first().waitFor({ state: "visible", ...WAIT });
    const button = page.getByTestId("push-enable-prompt").getByRole("button", { name: t("zh-CN", "board.push_enable_button") }).filter({ visible: true }).first();
    await expect.poll(async () => fits((await button.boundingBox())?.height ?? 0), { message: "开启提醒按钮的高", ...WAIT }).toBe(true);
    await expect.poll(async () => (await button.boundingBox())?.width ?? 0, { message: "开启提醒按钮的宽 >= 44px", ...WAIT }).toBeGreaterThanOrEqual(MIN_HIT_PX);
  });
});
