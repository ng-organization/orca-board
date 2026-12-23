import type { Page } from "playwright-core";
import { beforeAll, expect, it } from "vitest";
import { settleFrames } from "../board-composer-test-fixture.ts";
import {
  U15_DESKTOP, U15_MOBILE, U15_SAFE_BOTTOM_PX, isLocatorFocused, readFontSizePx, setMockVisualViewportHeight, setSafeAreaInsets,
} from "../board-u15-test-fixture.ts";
import {
  buildAskpassPage, canReveal, cardOf, measure, readCardFrame, readPaintedTexts, readTraces, withAskpassPage,
  type AskpassPageBuild, type AskpassPageRequest,
} from "./board-askpass-card-page-test-fixture.ts";
import { contrastRatio } from "./board-page-alert-summary-1157-page-test-fixture.ts";

// 密码审批卡（AskpassApprovalHost）要真排版、真焦点、真按键的部分：验收标准第 1、3、4、5、6、10、11、12、13 条。
// 电脑 1280px 用鼠标和键盘；iPhone 390px 开 hasTouch、一律 .tap()。其余在 apps/board/src/questions/questions.askpass-*.test.tsx。
//
// 对照 iPhone 常见坑：第 1 条（字号）、第 3 条（安全区只让一次）、第 4 条（键盘开着时内容再变）、第 7 条（手指）在这里测；
// 第 2、5、6、8 条（独立窗口高度、选字菜单、切后台、状态栏）这张卡不涉及。
// 真机核对项：点密码框页面不放大；系统密码填充能用；键盘弹起时卡片不跳。

const APPROVE = "批准执行";
const REJECT = "拒绝";
const PASSWORD = "假密码-Pa ss$1";
const KEYBOARD_VISIBLE_HEIGHT = 508;
const PHONE = { viewport: { ...U15_MOBILE }, hasTouch: true, isMobile: true } as const;
const DESKTOP = { viewport: { ...U15_DESKTOP } } as const;
const LONG_ARGV: readonly string[] = [
  "FIRST_ARG_MARK", "--archive", "--delete", "--exclude", "node modules/缓存 目录", "--exclude", "*.log",
  ...Array.from({ length: 14 }, (_, i) => `/srv/demo/发版 素材/第 ${String(i + 1)} 批 "final" build/asset-bundle-${String(i + 1)}.tar.zst`),
  "--chown=deploy:deploy", "/srv/demo/backup/it's the last one/LAST_ARG_MARK",
];
const REASON = "把 14 批发版素材同步到备份盘（用 rsync，会删掉目标里多余的文件），做完「构建服务」要重启；只影响本机，不碰 production 环境。";

let build: AskpassPageBuild | null = null;
beforeAll(async () => { build = await buildAskpassPage(); });
function sharedBuild(): AskpassPageBuild {
  if (build === null) throw new Error("askpass page not built");
  return build;
}

function request(requestId: string, overrides: Partial<AskpassPageRequest> = {}): AskpassPageRequest {
  const now = Date.now();
  return {
    requestId, program: "sudo", argv: ["installer", "-target", "/"], cwd: "/srv/demo/项目 A", reason: "安装构建工具。", terminalLabel: "claude-构建",
    prompt: "Password:", attempt: 1, requestedAt: new Date(now).toISOString(), expiresAt: new Date(now + 55_000).toISOString(), ...overrides,
  };
}
const longRequest = (requestId: string): AskpassPageRequest => request(requestId, { argv: LONG_ARGV, reason: REASON });

const passwordOf = (page: Page): ReturnType<Page["locator"]> => cardOf(page).locator('input[type="password"]');
const buttonOf = (page: Page, name: string): ReturnType<Page["locator"]> => cardOf(page).getByRole("button", { name, exact: true });

/** 输入框和两个按钮都在屏幕看得见的那一截里，没被别的东西盖住。 */
async function expectControlsVisible(page: Page, visibleHeight: number, when: string): Promise<void> {
  for (const [name, locator] of [["密码框", passwordOf(page)], [APPROVE, buttonOf(page, APPROVE)], [REJECT, buttonOf(page, REJECT)]] as const) {
    const box = await measure(locator);
    expect.soft(box.top, `${when}：${name} 顶边`).toBeGreaterThanOrEqual(0);
    expect.soft(box.bottom, `${when}：${name} 底边不超过 ${String(visibleHeight)}px`).toBeLessThanOrEqual(visibleHeight + 1);
    expect.soft(box.uncovered, `${when}：${name} 没被盖住`).toBe(true);
  }
}

async function expectLongCommandReadable(page: Page, visibleHeight: number): Promise<void> {
  await expectControlsVisible(page, visibleHeight, "长命令刚弹出");
  for (const marker of ["FIRST_ARG_MARK", "asset-bundle-7.tar", "LAST_ARG_MARK", "/srv/demo/项目 A", "production"]) {
    expect.soft(await canReveal(page, marker), `「${marker}」在卡里能滚到、看得见`).toBe(true);
    await expectControlsVisible(page, visibleHeight, `滚到「${marker}」后`);
  }
  expect.soft(await cardOf(page).innerText(), "不用省略号截断").not.toMatch(/asset-bundle-\d*(?:…|\.\.\.)/u);
  expect.soft(await passwordOf(page).getAttribute("autocomplete")).toBe("current-password");
  expect.soft(await readFontSizePx(passwordOf(page)), "密码框字号").toBeGreaterThanOrEqual(16);
  for (const name of [APPROVE, REJECT]) {
    const box = await measure(buttonOf(page, name));
    expect.soft(Math.min(box.width, box.height), `${name} 热区`).toBeGreaterThanOrEqual(44);
  }
}

it("验收 1、3、5、6 手机：长命令在卡内滚动、按钮一直看得见，字号与热区够大，贴底；用手指批准和拒绝", async () => {
  await withAskpassPage(sharedBuild(), PHONE, async ({ page, show, approvals, rejections, settleApproval }) => {
    await show([longRequest("req-a")]);
    await expectLongCommandReadable(page, U15_MOBILE.height);
    expect.soft((await readCardFrame(page)).ownsBottomEdge, "卡片贴着屏幕底边").toBe(true);

    await passwordOf(page).tap();
    await page.keyboard.insertText(PASSWORD);
    await buttonOf(page, APPROVE).tap();
    expect(await approvals()).toEqual([{ requestId: "req-a", text: PASSWORD, zeroed: false }]);
    await settleApproval(0, { ok: true });
    expect(await approvals()).toEqual([{ requestId: "req-a", text: PASSWORD, zeroed: true }]);

    await show([request("req-b")]);
    await buttonOf(page, REJECT).tap();
    expect(await rejections()).toEqual(["req-b"]);
    expect(await approvals(), "拒绝不算批准").toHaveLength(1);
  });
});

it("验收 1、3、13 电脑：长命令在卡内滚动、按钮一直看得见，卡片居中；深浅色偏好下文字对比度都够", async () => {
  await withAskpassPage(sharedBuild(), DESKTOP, async ({ page, show }) => {
    await show([longRequest("req-a"), request("req-b")]);
    await expectLongCommandReadable(page, U15_DESKTOP.height);
    const frame = await readCardFrame(page);
    expect.soft(Math.abs(frame.centerX - U15_DESKTOP.width / 2), "左右居中").toBeLessThanOrEqual(10);
    expect.soft(Math.abs(frame.centerY - U15_DESKTOP.height / 2), "上下居中").toBeLessThanOrEqual(U15_DESKTOP.height * 0.1);
    expect.soft(frame.width, "不铺满整个宽屏").toBeLessThan(U15_DESKTOP.width * 0.8);

    await passwordOf(page).fill(PASSWORD);
    for (const colorScheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await settleFrames(page);
      const faint = (await readPaintedTexts(page)).filter(({ fg, bg }) => contrastRatio(fg, bg) < 4.5).map(({ text }) => text);
      expect.soft(faint, `${colorScheme}：这些字对比度不到 4.5`).toEqual([]);
    }
  });
});

it("验收 4、5、12 电脑：空密码回车不提交；Esc 和选字时的回车不提交；回车只提交一次，密码不留痕迹", async () => {
  await withAskpassPage(sharedBuild(), DESKTOP, async ({ page, consoleTexts, show, approvals, rejections, settleApproval }) => {
    await show([request("req-a")]);
    const input = passwordOf(page);
    await input.click();
    await page.keyboard.press("Enter");
    expect(await approvals(), "空密码按回车").toEqual([]);

    await page.keyboard.insertText(PASSWORD);
    for (const init of [{ isComposing: true, keyCode: 229 }, { isComposing: false, keyCode: 229 }, { isComposing: true, keyCode: 13 }]) {
      for (const type of ["keydown", "keyup"]) await input.dispatchEvent(type, { key: "Enter", code: "Enter", ...init });
    }
    await settleFrames(page);
    expect(await approvals(), "选字时的回车").toEqual([]);
    await page.keyboard.press("Escape");
    await settleFrames(page);
    expect([await approvals(), await rejections()], "Esc 不等于批准也不等于拒绝").toEqual([[], []]);

    await show([request("req-b")]);
    await input.fill(PASSWORD);
    await page.keyboard.press("Enter");
    expect(await approvals()).toEqual([{ requestId: "req-b", text: PASSWORD, zeroed: false }]);
    expect(await input.inputValue(), "还没有结果，输入框已空").toBe("");
    if (await input.isEnabled()) await input.fill(PASSWORD);
    await page.keyboard.press("Enter");
    await settleFrames(page);
    expect(await approvals(), "提交中再按回车").toHaveLength(1);

    await settleApproval(0, { ok: false, reason: "network" });
    expect((await approvals())[0]?.zeroed, "失败了也清零").toBe(true);
    const { dump, databases } = await readTraces(page);
    const traces = `${dump}\n${consoleTexts.join("\n")}`;
    for (const form of [PASSWORD, encodeURIComponent(PASSWORD), Buffer.from(PASSWORD).toString("base64")]) expect.soft(traces).not.toContain(form);
    expect(databases, "没有建 IndexedDB").toBe(0);
  });
});

it("验收 10 电脑：别的输入框正在打字时弹出，焦点不动、字不进密码框；没人在打字时自动聚焦密码框", async () => {
  await withAskpassPage(sharedBuild(), DESKTOP, async ({ page, show, approvals }) => {
    const elsewhere = page.locator("#elsewhere");
    await elsewhere.focus();
    await page.keyboard.type("half ");
    await show([request("req-a")]);
    await cardOf(page).waitFor({ state: "visible" });
    await settleFrames(page);
    await page.keyboard.type("typed");
    await show([request("req-b")]);
    await settleFrames(page);
    await page.keyboard.type(" words");
    expect(await elsewhere.inputValue()).toBe("half typed words");
    expect(await passwordOf(page).inputValue()).toBe("");
    expect(await isLocatorFocused(elsewhere)).toBe(true);
    expect(await approvals()).toEqual([]);

    await show([]);
    await cardOf(page).waitFor({ state: "detached" });
    await elsewhere.blur();
    await show([request("req-c")]);
    await expect.poll(() => isLocatorFocused(passwordOf(page)), { message: "自动聚焦密码框", timeout: 3_000 }).toBe(true);
  });
});

it("验收 10、11 手机：弹出时不自动弹键盘；键盘弹起、又来一条、倒计时走动、换到下一条，输入框和按钮都不被挡", async () => {
  await withAskpassPage(sharedBuild(), PHONE, async ({ page, show }) => {
    await show([longRequest("req-a")]);
    await cardOf(page).waitFor({ state: "visible" });
    await settleFrames(page);
    expect(await isLocatorFocused(passwordOf(page)), "手机不自动聚焦").toBe(false);

    await passwordOf(page).tap();
    await setMockVisualViewportHeight(page, KEYBOARD_VISIBLE_HEIGHT);
    await expectControlsVisible(page, KEYBOARD_VISIBLE_HEIGHT, "键盘弹起");
    await show([longRequest("req-a"), longRequest("req-b")]);
    await expectControlsVisible(page, KEYBOARD_VISIBLE_HEIGHT, "键盘开着又来一条");
    const before = await cardOf(page).innerText();
    await expect.poll(() => cardOf(page).innerText(), { message: "倒计时在走", timeout: 5_000 }).not.toBe(before);
    await expectControlsVisible(page, KEYBOARD_VISIBLE_HEIGHT, "倒计时变了");
    await show([{ ...longRequest("req-b"), attempt: 2 }]);
    await expectControlsVisible(page, KEYBOARD_VISIBLE_HEIGHT, "换到下一条、多一行密码不对");
    expect(await canReveal(page, "LAST_ARG_MARK"), "键盘开着也能滚到命令末尾").toBe(true);
    await setMockVisualViewportHeight(page, U15_MOBILE.height);
    await expectControlsVisible(page, U15_MOBILE.height, "键盘收起");
    expect((await readCardFrame(page)).ownsBottomEdge, "键盘收起后重新贴底").toBe(true);
  });
});

it("验收 11 手机：底部安全区只让一次", async () => {
  await withAskpassPage(sharedBuild(), PHONE, async ({ page, show }) => {
    await show([request("req-a")]);
    const gapBelowControls = async (): Promise<number> => {
      const boxes = await Promise.all([passwordOf(page), buttonOf(page, APPROVE), buttonOf(page, REJECT)].map(measure));
      return U15_MOBILE.height - Math.max(...boxes.map((box) => box.bottom));
    };
    await setSafeAreaInsets(page, 0, 0);
    const without = await gapBelowControls();
    await setSafeAreaInsets(page, 0, U15_SAFE_BOTTOM_PX);
    const withInset = await gapBelowControls();
    expect(withInset, "控件让开底部横条").toBeGreaterThanOrEqual(U15_SAFE_BOTTOM_PX - 1);
    expect(withInset - without, "没有让两次").toBeLessThanOrEqual(U15_SAFE_BOTTOM_PX + 1);
  });
});
