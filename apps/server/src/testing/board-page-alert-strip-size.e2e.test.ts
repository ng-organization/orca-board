import { t } from "@orca-board/i18n";
import { expect, it } from "vitest";
import { z } from "zod";
import { DESKTOP, IPHONE, withSummaryBoard, type SceneNames, type SummaryDevice } from "./board-page-alert-summary-test-fixture.ts";
import { aiSays, ownerSays } from "./board-wide-layout-scrollbar-test-fixture.ts";

// 真浏览器：顶部提醒条的大小。手机上按钮放大到 44，电脑上照旧。
// - 电脑 1280×800 用鼠标：这一条占的高跟放大按钮以前一样，鼠标停在两个按钮上，底色都不许涂到卡片外面，个数跟图标同色；
// - 手机用手指：「开启提醒」那一行的按钮也到 44 高。

const NAMES: SceneNames = { viewed: "对接", w1: "样式回归工人-超长标题", w2: "接口工人", w3: "手机回归工人", e1: "发布工人" };
const LAST_LINE = "最新回复最后一行";
const CONVERSATION = [ownerSays(1, "核对提醒条的大小。"), aiSays(2, `**已记下。**手机放大、电脑照旧。${LAST_LINE}。`)];
const WAIT = { timeout: 8_000, interval: 100 } as const;
const MIN_HIT_PX = 44;
/** 放大手机按钮以前，电脑上整条占 32px；留 2px 余量。 */
const DESKTOP_STRIP_MAX_PX = 34;

const PaintedSchema = z.object({ painted: z.number(), spill: z.number(), stripHeight: z.number() });
const CountColorsSchema = z.array(z.object({ status: z.string(), count: z.string(), icon: z.string() }));

/** 每个个数的颜色，和它前面那个图标的颜色（图标是琥珀、是红，另有测试量）。 */
const READ_COUNT_COLORS = `[...document.querySelectorAll('[data-testid="page-alert-summary"] [data-summary-status]')].filter((el) => el.getBoundingClientRect().height > 0).map((el) => {
  const status = el.getAttribute("data-summary-status");
  const icon = el.closest('[data-testid="page-alert-summary"]').querySelector(".status-dot--" + status);
  return { status, count: getComputedStyle(el).color, icon: getComputedStyle(icon).color };
})`;

/** 卡片里涂了底色的有几处、最多涂出卡片上下边多少像素；整条占多高。 */
const READ_PAINT = `(() => {
  const card = [...document.querySelectorAll('[data-testid="page-alert-summary"]')].find((el) => el.getBoundingClientRect().height > 0);
  const box = card.getBoundingClientRect();
  const filled = [...card.querySelectorAll("*")].filter((el) => !/^(transparent|rgba\\(.*, 0\\))$/.test(getComputedStyle(el).backgroundColor)).map((el) => el.getBoundingClientRect());
  return {
    painted: filled.length,
    spill: Math.max(0, ...filled.map((r) => Math.max(box.top - r.top, r.bottom - box.bottom))),
    stripHeight: card.closest('[role="region"]').getBoundingClientRect().height,
  };
})()`;

it("电脑 1280×800：提醒条不比原来高，鼠标停在打开区、关闭钮上，底色都不涂出卡片；个数跟图标同色", async () => {
  expect.hasAssertions();
  await withSummaryBoard({ device: DESKTOP, scheme: "dark", names: NAMES, conversation: CONVERSATION, lastText: LAST_LINE }, async ({ page, fire }) => {
    for (const key of ["w1", "e1"] as const) await fire(key);
    await expect.poll(() => page.locator('[data-testid="page-alert-summary"] [data-summary-status]').filter({ visible: true }).count(), { message: "写着等你、出错两个个数", ...WAIT }).toBe(2);
    const colors = CountColorsSchema.parse(await page.evaluate(READ_COUNT_COLORS));
    expect.soft(colors.map(({ status, count }) => [status, count]), "个数跟自己的图标同色（第 85 条）").toEqual(colors.map(({ status, icon }) => [status, icon]));
    const spills: Record<string, number> = {};
    let stripHeight = 0;
    for (const part of ["page-alert-summary-open", "page-alert-summary-dismiss"] as const) {
      await page.getByTestId(part).filter({ visible: true }).hover();
      await expect.poll(async () => PaintedSchema.parse(await page.evaluate(READ_PAINT)).painted, { message: `鼠标停在 ${part} 上有底色`, ...WAIT }).toBe(1);
      const seen = PaintedSchema.parse(await page.evaluate(READ_PAINT));
      spills[part] = Math.round(seen.spill);
      stripHeight = seen.stripHeight;
    }
    expect.soft(spills, "底色涂出卡片的像素").toEqual({ "page-alert-summary-open": 0, "page-alert-summary-dismiss": 0 });
    expect.soft(stripHeight, "电脑上整条占的高").toBeLessThanOrEqual(DESKTOP_STRIP_MAX_PX);
  });
});

/** 安卓手机：在浏览器里直接能开提醒；iPhone 要先加到主屏幕，登录就被引导页拦住，摆不出这一行。 */
const ANDROID: SummaryDevice = {
  touch: true,
  context: { ...IPHONE.context, userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36" },
};
const PERMISSION_NOT_ASKED = `Object.defineProperty(Notification, "permission", { configurable: true, get: () => "default" });`;

it("手机 390×844 触屏：「开启提醒」那一行的按钮到 44 高", async () => {
  expect.hasAssertions();
  await withSummaryBoard({ device: ANDROID, scheme: "dark", names: NAMES, conversation: CONVERSATION, lastText: LAST_LINE }, async ({ page }) => {
    await page.addInitScript(PERMISSION_NOT_ASKED);
    await page.reload();
    const button = page.getByTestId("push-enable-prompt").getByRole("button", { name: t("zh-CN", "board.push_enable_button") });
    await button.waitFor({ state: "visible", ...WAIT });
    const box = await button.boundingBox();
    expect(box?.height ?? 0, "开启提醒按钮的高").toBeGreaterThanOrEqual(MIN_HIT_PX);
    expect(box?.width ?? 0, "开启提醒按钮的宽").toBeGreaterThanOrEqual(MIN_HIT_PX);
  });
});
