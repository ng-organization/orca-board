import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  clearComposer,
  commandList,
  gate,
  readComposer,
  readOptions,
  typeInComposer,
} from "./board-composer-slash-picker-page-test-fixture.ts";
import { PICKER_COMMANDS } from "./board-composer-slash-picker-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { readLeftColumnBox } from "./board-shell-test-fixture.ts";
import {
  U19_DESKTOP,
  U19_KEYBOARD_HEIGHT,
  U19_MOBILE,
  U19_PROJECT_NAME,
  U19_SAFE_BOTTOM_PX,
  U19_SAFE_TOP_PX,
  assertU19MobileSafeViewport,
  readU19PickerPanelGeometry,
  setU19SafeAndViewport,
  withU19Board,
  type U19FilesAnswer,
} from "./board-u19-test-fixture.ts";

const SLASH_NAMES = PICKER_COMMANDS.map((c) => c.name);
const EDGE_TOLERANCE_PX = 2;

const SlashHeaderSchema = z.object({
  hasTitleBeforeRefresh: z.boolean(),
  titleText: z.string(),
  refreshText: z.string(),
  refreshRightAligned: z.boolean(),
});

const FileOptionVisualSchema = z.object({
  optionCount: z.number(),
  activeBg: z.string(),
  inactiveBg: z.string(),
  dirColor: z.string(),
  nameColor: z.string(),
  nameFullyInside: z.boolean(),
  visibleListboxes: z.number(),
});

async function readSlashHeader(page: Page): Promise<z.infer<typeof SlashHeaderSchema>> {
  await settleFrames(page);
  return SlashHeaderSchema.parse(await page.evaluate(`(() => {
    const listbox = Array.from(document.querySelectorAll('[role="listbox"]')).find((el) => el.checkVisibility());
    const ta = document.querySelector('[data-testid="composer-textarea"]');
    if (!listbox || !ta) throw new Error("missing listbox or textarea");
    let panel = listbox;
    for (let el = listbox; el !== null && el !== document.body && !el.contains(ta); el = el.parentElement) {
      const s = getComputedStyle(el);
      if (s.backgroundColor !== "rgba(0, 0, 0, 0)" || s.boxShadow !== "none") panel = el;
    }
    const lbTop = listbox.getBoundingClientRect().top;
    const panelRect = panel.getBoundingClientRect();
    const btns = Array.from(panel.querySelectorAll("button")).filter((b) => b.checkVisibility());
    const refreshBtn = btns.find((b) => /刷新|refresh/iu.test((b.innerText || b.getAttribute("aria-label") || "").trim())) ?? null;
    if (!refreshBtn) return { hasTitleBeforeRefresh: false, titleText: "", refreshText: "", refreshRightAligned: false };
    const rRect = refreshBtn.getBoundingClientRect();
    const titleNode = Array.from(panel.querySelectorAll("span, div, p, h2, h3")).find((el) => {
      if (!el.checkVisibility() || el.contains(refreshBtn) || refreshBtn.contains(el) || listbox.contains(el)) return false;
      const txt = (el.textContent ?? "").replace(/\\s+/g, " ").trim();
      const r = el.getBoundingClientRect();
      return txt.length > 0 && r.bottom <= lbTop + 4 && r.right <= rRect.left + 4;
    }) ?? null;
    return {
      hasTitleBeforeRefresh: titleNode !== null,
      titleText: titleNode !== null ? (titleNode.textContent ?? "").replace(/\\s+/g, " ").trim() : "",
      refreshText: (refreshBtn.innerText || refreshBtn.textContent || "").trim(),
      refreshRightAligned: rRect.left > panelRect.left + panelRect.width / 2,
    };
  })()`));
}

async function readFileOptionVisuals(page: Page, targetFileName: string): Promise<z.infer<typeof FileOptionVisualSchema>> {
  await settleFrames(page);
  return FileOptionVisualSchema.parse(await page.evaluate(`((fileName) => {
    const listboxes = Array.from(document.querySelectorAll('[role="listbox"]')).filter((el) => el.checkVisibility());
    const listbox = listboxes[0];
    if (!listbox) throw new Error("no visible file listbox");
    const opts = Array.from(listbox.querySelectorAll('[role="option"]'));
    const active = opts.find((el) => el.getAttribute("aria-selected") === "true") ?? opts[0] ?? null;
    const inactive = opts.find((el) => el !== active) ?? null;
    const target = opts.find((el) => (el.textContent ?? "").includes(fileName)) ?? active;
    if (!target) throw new Error("missing file option");
    const spans = Array.from(target.querySelectorAll("span")).filter((s) => s.childElementCount === 0 && (s.textContent ?? "").trim().length > 0);
    const dirSpan = spans.find((s) => (s.textContent ?? "").includes("/")) ?? null;
    const nameSpan = spans.find((s) => (s.textContent ?? "").trim() === fileName) ?? null;
    const optRect = target.getBoundingClientRect();
    const nameRect = nameSpan ? nameSpan.getBoundingClientRect() : null;
    return {
      optionCount: opts.length,
      activeBg: active ? getComputedStyle(active).backgroundColor : "",
      inactiveBg: inactive ? getComputedStyle(inactive).backgroundColor : "",
      dirColor: dirSpan ? getComputedStyle(dirSpan).color : "",
      nameColor: nameSpan ? getComputedStyle(nameSpan).color : "",
      nameFullyInside: nameRect !== null && nameRect.width > 0 && nameRect.left >= optRect.left - 1 && nameRect.right <= optRect.right + 1,
      visibleListboxes: listboxes.length,
    };
  })(${JSON.stringify(targetFileName)})`));
}

function assertOverscrollContain(overscroll: string, overscrollY: string, label: string): void {
  const hasContain = overscroll.includes("contain") || overscrollY === "contain";
  expect(hasContain, `${label}: 可滚区域需具备 overscroll-behavior(-y): contain（实测 ${overscroll} / ${overscrollY}）`).toBe(true);
}

async function assertSlashKeyboardAndKeyboardOpen(page: Page): Promise<void> {
  await typeInComposer(page, "/");
  await commandList(page).waitFor({ state: "visible" });
  const before = await readOptions(page, SLASH_NAMES);
  expect(before.options.length, "列出命令选项").toBeGreaterThanOrEqual(4);
  expect(before.highlightedIndex, "默认高亮第 1 条").toBe(0);

  await page.keyboard.press("ArrowDown");
  expect((await readOptions(page, SLASH_NAMES)).highlightedIndex, "ArrowDown 移到第 2 条").toBe(1);
  await page.keyboard.press("ArrowUp");
  expect((await readOptions(page, SLASH_NAMES)).highlightedIndex, "ArrowUp 移回第 1 条").toBe(0);

  const expectedFirst = before.options[0]?.name ?? "";
  await page.keyboard.press("Enter");
  await expect.poll(() => commandList(page).count(), { message: "回车选中后弹层关闭", timeout: 3_000 }).toBe(0);
  expect((await readComposer(page)).value, "回车选中写入命令").toContain(`/${expectedFirst}`);

  await clearComposer(page);
  await typeInComposer(page, "/");
  await commandList(page).waitFor({ state: "visible" });
  await setU19SafeAndViewport(page, { vvHeight: U19_KEYBOARD_HEIGHT });
  const kbGeo = await readU19PickerPanelGeometry(page);
  const sw = z.number().parse(await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"));
  expect(kbGeo.textarea.top >= 0 && kbGeo.textarea.bottom <= U19_KEYBOARD_HEIGHT + 2, "键盘弹起时输入框在 520px 可见区内").toBe(true);
  expect(kbGeo.panel.top >= 0 && kbGeo.panel.bottom <= U19_KEYBOARD_HEIGHT + 2, "键盘弹起时 / 弹层在 520px 可见区内").toBe(true);
  expect(kbGeo.panel.left >= -1 && kbGeo.panel.right <= U19_MOBILE.width + 1 && sw <= 1, "键盘弹起时 / 弹层不横向溢出").toBe(true);

  await setU19SafeAndViewport(page, { vvHeight: U19_MOBILE.height });
  await page.keyboard.press("Escape");
  await expect.poll(() => commandList(page).count(), { message: "Esc 关闭 / 弹层", timeout: 3_000 }).toBe(0);
}

it("#655 U19 验收 1（/ 选技能弹层 补画 3-2）：顶栏含标题与右上刷新、列命令/参数/内置/说明、方向键与回车、Esc、overscroll contain 与键盘弹起 520px 可见", async () => {
  await withU19Board({ viewport: U19_MOBILE, locale: "zh-CN" }, async ({ page, slashCalls }) => {
    await setU19SafeAndViewport(page, { top: U19_SAFE_TOP_PX, bottom: U19_SAFE_BOTTOM_PX });
    await typeInComposer(page, "/");
    await commandList(page).waitFor({ state: "visible" });

    const header = await readSlashHeader(page);
    expect(header.hasTitleBeforeRefresh, "顶栏左侧应有标题（位于刷新按钮左侧且在列表上方）").toBe(true);
    expect(header.titleText, "顶栏标题为技能与命令").toMatch(/技能与命令|技能|Skills/iu);
    expect(header.refreshText, "顶栏右侧含刷新按钮").toMatch(/刷新|Refresh/iu);
    expect(header.refreshRightAligned, "刷新按钮位于顶栏右侧").toBe(true);

    const geo = await readU19PickerPanelGeometry(page);
    assertOverscrollContain(geo.overscrollBehavior, geo.overscrollBehaviorY, "/ 选技能弹层");
    expect(geo.panelText, "包含命令名与参数提示").toContain("/code-review");
    expect(geo.panelText, "包含参数提示").toContain("[base]");
    expect(geo.panelText, "包含内置小标").toContain("内置");
    expect(geo.panelText, "包含命令说明").toContain("Clear history");

    const beforeRefresh = slashCalls().filter((c) => c.refresh).length;
    await page.getByRole("button", { name: /刷新|Refresh/iu }).first().click();
    await expect.poll(() => slashCalls().filter((c) => c.refresh).length, { message: "点刷新触发 refresh=true", timeout: 3_000 }).toBeGreaterThan(beforeRefresh);

    await clearComposer(page);
    await assertSlashKeyboardAndKeyboardOpen(page);
  });
});

function assertPanelStable(a: { readonly left: number; readonly right: number; readonly bottom: number }, b: { readonly left: number; readonly right: number; readonly bottom: number }, label: string): void {
  expect(Math.abs(a.left - b.left), `${label}: 弹层 left 保持一致`).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  expect(Math.abs(a.right - b.right), `${label}: 弹层 right 保持一致`).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
  expect(Math.abs(a.bottom - b.bottom), `${label}: 弹层 bottom 锚点保持一致`).toBeLessThanOrEqual(EDGE_TOLERANCE_PX);
}

it("#655 U19 验收 2（@ 选文件弹层 补画 3-3/3-4/3-5 与决定第 83 条）：顶栏「文件 · 项目名」、三态同弹层位置不变、继续打字不闪回读取中、目录浅灰文件名完整与方向键回车", async () => {
  const initialGate = gate<U19FilesAnswer>();
  const nextQueryGate = gate<U19FilesAnswer>();
  await withU19Board(
    {
      viewport: U19_MOBILE,
      locale: "zh-CN",
      filesAnswer: (call) => {
        if (call.index === 0) return initialGate.promise;
        if (call.query === "zznomatch") return nextQueryGate.promise;
        return "pass";
      },
    },
    async ({ page, filesCalls }) => {
      await typeInComposer(page, "@");
      await page.getByText("读取中").first().waitFor({ state: "visible" });
      const loadingGeo = await readU19PickerPanelGeometry(page);
      expect(loadingGeo.panel.bottom, "@ 弹层浮在输入框上方").toBeLessThanOrEqual(loadingGeo.textarea.top + 4);
      expect(loadingGeo.panelText, "读取中状态顶栏显示「文件 · <项目名>」").toMatch(new RegExp(`文件\\s*·\\s*${U19_PROJECT_NAME}`, "u"));

      initialGate.open("pass");
      await page.getByRole("option").filter({ hasText: "ComposerLockBanner.tsx" }).first().waitFor({ state: "visible" });
      const readyGeo = await readU19PickerPanelGeometry(page);
      expect(readyGeo.panelText, "有结果状态顶栏保留「文件 · <项目名>」").toMatch(new RegExp(`文件\\s*·\\s*${U19_PROJECT_NAME}`, "u"));
      assertPanelStable(loadingGeo.panel, readyGeo.panel, "读取中 -> 有结果");
      assertOverscrollContain(readyGeo.overscrollBehavior, readyGeo.overscrollBehaviorY, "@ 选文件弹层");

      const visuals = await readFileOptionVisuals(page, "ComposerLockBanner.tsx");
      expect(visuals.visibleListboxes, "仅单一弹层不另出卡片").toBe(1);
      expect(visuals.nameFullyInside, "文件名完整可见").toBe(true);
      expect(visuals.dirColor.length > 0 && visuals.dirColor !== visuals.nameColor, "目录浅灰且与文件名颜色区分").toBe(true);
      expect(visuals.activeBg !== visuals.inactiveBg, "选中行具备高亮背景").toBe(true);

      await page.keyboard.type("zznomatch");
      await expect.poll(() => filesCalls().some((c) => c.query === "zznomatch"), { message: "新查询请求已发出", timeout: 4_000 }).toBe(true);
      await settleFrames(page);
      expect(await page.getByRole("option").count(), "继续打字且新请求未回时保留上一次结果列表").toBeGreaterThanOrEqual(2);
      expect(await page.getByText("读取中").filter({ visible: true }).count(), "继续打字时绝不闪回「读取中…」").toBe(0);

      nextQueryGate.open({ files: [] });
      await page.getByText("没有匹配的文件").first().waitFor({ state: "visible" });
      const emptyGeo = await readU19PickerPanelGeometry(page);
      expect(emptyGeo.panelText, "无匹配状态顶栏仍保留「文件 · <项目名>」").toMatch(new RegExp(`文件\\s*·\\s*${U19_PROJECT_NAME}`, "u"));
      assertPanelStable(readyGeo.panel, emptyGeo.panel, "有结果 -> 无匹配");

      await clearComposer(page);
      await typeInComposer(page, "@");
      await page.getByRole("option").filter({ hasText: "ComposerInputBar.tsx" }).first().waitFor({ state: "visible" });
      await page.keyboard.press("ArrowDown");
      const selectedFile = ((await page.locator('[role="option"][aria-selected="true"]').first().textContent()) ?? "").trim().replace(/\s+/gu, "");
      await page.keyboard.press("Enter");
      await expect.poll(() => commandList(page).count(), { message: "回车选中文件后关闭弹层", timeout: 3_000 }).toBe(0);
      const escapedFile = selectedFile.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      expect((await readComposer(page)).value, "回车选中文件写入选中文件的完整绝对路径加空格（不含 @）").toMatch(
        new RegExp(`^(?:\\/[^@\\s]+\\/${U19_PROJECT_NAME}\\/${escapedFile}|"\\/[^@]+\\/${U19_PROJECT_NAME}\\/${escapedFile}") $`, "u"),
      );
    },
  );
});

it("#655 U19 验收 3（共用验收 #613 安全区与 1280×800 桌面不回归）：390×844 开 / 与 @ 弹层满足安全区不锁缩放，1280×800 左栏常开无溢出", async () => {
  await withU19Board({ viewport: U19_MOBILE, locale: "zh-CN" }, async ({ page }) => {
    await setU19SafeAndViewport(page, { top: U19_SAFE_TOP_PX, bottom: U19_SAFE_BOTTOM_PX });
    await typeInComposer(page, "/");
    await commandList(page).waitFor({ state: "visible" });
    await assertU19MobileSafeViewport(page, "390×844 打开 / 弹层");

    await clearComposer(page);
    await typeInComposer(page, "@");
    await page.getByRole("option").first().waitFor({ state: "visible" });
    await assertU19MobileSafeViewport(page, "390×844 打开 @ 弹层");
  });

  await withU19Board({ viewport: U19_DESKTOP, locale: "zh-CN" }, async ({ page }) => {
    const leftCol = await readLeftColumnBox(page);
    expect(leftCol, "1280×800 桌面左栏存在").not.toBeNull();
    expect(leftCol?.width ?? 0, "1280×800 桌面左栏常开").toBeGreaterThan(150);

    await typeInComposer(page, "/");
    await commandList(page).waitFor({ state: "visible" });
    const slashGeo = await readU19PickerPanelGeometry(page);
    expect(slashGeo.panel.left >= 0 && slashGeo.panel.right <= U19_DESKTOP.width + 1, "桌面 / 弹层不溢出").toBe(true);

    await clearComposer(page);
    await typeInComposer(page, "@");
    await page.getByRole("option").first().waitFor({ state: "visible" });
    const fileGeo = await readU19PickerPanelGeometry(page);
    expect(fileGeo.panel.left >= 0 && fileGeo.panel.right <= U19_DESKTOP.width + 1, "桌面 @ 弹层不溢出").toBe(true);

    const overflow = z.number().parse(await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"));
    expect(overflow, "1280×800 桌面零横向溢出").toBeLessThanOrEqual(1);
  });
});
