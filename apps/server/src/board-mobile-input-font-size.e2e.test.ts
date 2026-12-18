import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { boxesOverlap, readComposerGeometry, settleFrames, withComposerBoard } from "./board-composer-test-fixture.ts";
import { ALPHA, BETA, issueHookToken, openConversation as openQuestionConversation, withQuestionsBoard } from "./board-conversation-questions-test-fixture.ts";
import { openSignedInBoard, seedNamedDevice } from "./board-devices-page-test-fixture.ts";
import { openDevicePage, withPairingBoard } from "./board-pairing-page-test-fixture.ts";
import { registerSeg5Question } from "./board-seg5-test-fixture.ts";
import { openConversation as openRenameConversation, withRenameBoard, type RenameLayout } from "./testing/board-rename-test-fixture.ts";
import { makeRepo } from "./testing/project-other-group-test-fixture.ts";

// #603 验收测试：手机宽度下所有可打字框与原生下拉选择框计算字号 ≥ 16px，通用样式兜底不误伤非文本输入，
// 不锁页面缩放，电脑宽度字号不回归，手机发话框布局与交互不回归。
const MIN_MOBILE_FONT_PX = 16;
const DESKTOP = { width: 1280, height: 800 } as const;
const MOBILE_390 = { width: 390, height: 844 } as const;
const MOBILE_360 = { width: 360, height: 740 } as const;
const SHORT_CODE_INPUT_NAME = /短码|配对码|short code|pairing code/iu;
const DEVICE_NAME_INPUT_NAME = /设备名|device name/iu;
const DEVICES_ENTRY_NAME = /设备|devices/iu;
const ADD_DEVICE_BUTTON_NAME = /加新设备|添加设备|配对新设备|新增设备|add device|pair.*device|new device/iu;
const RENAME_CONTROL = /改名|重命名|起名|rename/iu;

const APPROVAL_QUESTION = {
  source: "hook", kind: "approval",
  approval: { toolName: "Bash", summary: "Run mobile input check", command: "pnpm run lint", inputPreview: null, suggestions: [] },
} as const;

const FREE_TEXT_ASK_QUESTION = {
  source: "hook", kind: "ask_user",
  askUser: { items: [{ question: "Provide a note for the mobile check", multiSelect: false, allowFreeText: true, options: [{ label: "Done" }] }] },
} as const;

const MeasuredControlSchema = z.object({ label: z.string(), fontSize: z.number() });
type MeasuredControl = z.infer<typeof MeasuredControlSchema>;
const MeasuredControlsSchema = z.array(MeasuredControlSchema);
const ProbeResultsSchema = z.object({ typable: MeasuredControlsSchema, nonText: MeasuredControlsSchema });
const ViewportMetaSchema = z.array(z.string());
const ComposerBoxStateSchema = z.object({ height: z.number(), overflow: z.number(), focused: z.boolean() });

interface BrowserStyleTarget {
  readonly ownerDocument: { readonly defaultView: { readonly getComputedStyle: (el: BrowserStyleTarget) => { readonly fontSize: string } } | null };
}

const TYPABLE_SCAN_SCRIPT = `(() => {
  const nonText = new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]);
  const desc = (el) => {
    const tag = el.tagName.toLowerCase();
    const tid = el.getAttribute("data-testid");
    const cls = typeof el.className === "string" && el.className.trim() !== "" ? "." + el.className.trim().split(/\\s+/).join(".") : "";
    const typeAttr = tag === "input" ? "[type=" + (el.getAttribute("type") ?? "text") + "]" : "";
    return tag + typeAttr + (tid !== null ? '[data-testid="' + tid + '"]' : cls);
  };
  const out = [];
  for (const el of document.querySelectorAll("textarea, input, [contenteditable]")) {
    const tag = el.tagName.toLowerCase();
    if (tag === "input" && nonText.has((el.getAttribute("type") ?? "text").toLowerCase())) continue;
    if (tag !== "input" && tag !== "textarea" && el.getAttribute("contenteditable") === "false") continue;
    out.push({ label: desc(el), fontSize: parseFloat(getComputedStyle(el).fontSize) });
  }
  return out;
})()`;

const smallControls = (controls: readonly MeasuredControl[]): readonly MeasuredControl[] => controls.filter((c) => c.fontSize < MIN_MOBILE_FONT_PX);

async function scanTypableFontSizes(page: Page): Promise<readonly MeasuredControl[]> {
  await settleFrames(page);
  return MeasuredControlsSchema.parse(await page.evaluate(TYPABLE_SCAN_SCRIPT));
}

async function readFontSize(page: Page, selector: string): Promise<number> {
  await settleFrames(page);
  return z.number().parse(await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (el === null) throw new Error("missing element: " + ${JSON.stringify(selector)});
    return parseFloat(getComputedStyle(el).fontSize);
  })()`));
}

async function readLocatorFontSize(locator: Locator): Promise<number> {
  return z.number().parse(await locator.evaluate((el: BrowserStyleTarget) => {
    const view = el.ownerDocument.defaultView;
    if (view === null) throw new Error("missing defaultView");
    return Number.parseFloat(view.getComputedStyle(el).fontSize);
  }));
}

function renameRepoLayout(root: string): RenameLayout {
  return {
    terminals: [
      { address: "t1", name: "alpha-ai", cwd: makeRepo(join(root, "alpha-remote"), "https://github.com/example-org/alpha-remote.git") },
      { address: "t2", name: "beta-ai", cwd: makeRepo(join(root, "beta-remote"), "https://github.com/example-org/beta-remote.git") },
    ],
  };
}

async function openRenameInput(page: Page, agentId: string): Promise<Locator> {
  const row = page.locator(`aside.board-sidebar [role="treeitem"][data-terminal-id="${agentId}"]`);
  await row.hover({ timeout: 5_000 });
  await row.getByRole("button", { name: RENAME_CONTROL }).and(page.locator(':not([data-testid^="agent-open-"])')).first().click({ timeout: 4_000 });
  const input = page.getByTestId(`agent-rename-input-${agentId}`);
  await input.waitFor({ state: "visible", timeout: 5_000 });
  return input;
}

async function openMobileBottomEntry(page: Page, testId: "issues-open-button" | "ci-open-button"): Promise<void> {
  await settleFrames(page);
  const direct = page.getByTestId(testId).filter({ visible: true }).first();
  const drawerTrigger = page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first();
  await page.locator(`[data-testid="${testId}"], [data-testid="mobile-drawer-trigger"]`).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 });
  if ((await direct.count()) > 0) {
    await direct.click();
    return;
  }
  await drawerTrigger.click({ timeout: 5_000 });
  const inDrawer = page.getByTestId("mobile-drawer-content").getByTestId(testId).filter({ visible: true }).first();
  await inDrawer.waitFor({ state: "visible", timeout: 5_000 });
  await inDrawer.click();
  await expect.poll(() => page.getByTestId("mobile-drawer-content").filter({ visible: true }).count(), { timeout: 5_000 }).toBe(0);
}

async function readComposerBoxState(page: Page): Promise<z.infer<typeof ComposerBoxStateSchema>> {
  await settleFrames(page);
  return ComposerBoxStateSchema.parse(await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="composer-textarea"]');
    if (el === null) throw new Error("missing composer-textarea");
    return { height: el.getBoundingClientRect().height, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, focused: document.activeElement === el };
  })()`));
}

it("验收第 1 条：390×844 与 360×740 对话页（拒绝批准后恢复的发话框/测量框及底部答题区「其他」输入框）所有可打字框字号 ≥ 16px", async () => {
  let approvalId = "", askId = "";
  await withQuestionsBoard("zh-CN", async (server) => {
    approvalId = await registerSeg5Question(server, issueHookToken(server, ALPHA), APPROVAL_QUESTION);
    askId = await registerSeg5Question(server, issueHookToken(server, BETA), FREE_TEXT_ASK_QUESTION);
  }, async ({ page }) => {
    await openQuestionConversation(page, ALPHA);
    const denyBtn = page.getByTestId(`question-deny-${approvalId}`);
    await denyBtn.waitFor({ state: "visible" });
    await denyBtn.click();
    await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
    for (const viewport of [MOBILE_390, MOBILE_360]) {
      await page.setViewportSize(viewport);
      const tag = `${String(viewport.width)}×${String(viewport.height)}`;
      expect.soft(await readFontSize(page, '[data-testid="composer-textarea"]'), `${tag} 发话框 ≥ 16px`).toBeGreaterThanOrEqual(MIN_MOBILE_FONT_PX);
      expect.soft(await readFontSize(page, ".composer-textarea--measure"), `${tag} 发话框测量框 ≥ 16px`).toBeGreaterThanOrEqual(MIN_MOBILE_FONT_PX);
      const all = await scanTypableFontSizes(page);
      expect(all.length, `${tag} 发话态至少检出 2 个可打字框`).toBeGreaterThanOrEqual(2);
      expect(smallControls(all), `${tag} 发话态存在字号 < 16px 的可打字框`).toEqual([]);
    }
    await page.setViewportSize(DESKTOP);
    await openQuestionConversation(page, BETA);
    const askSelector = `[data-testid="ask-freetext-${askId}-0"]`;
    await page.locator(askSelector).waitFor({ state: "visible" });
    for (const viewport of [MOBILE_390, MOBILE_360]) {
      await page.setViewportSize(viewport);
      const tag = `${String(viewport.width)}×${String(viewport.height)}`;
      expect.soft(await readFontSize(page, askSelector), `${tag} 底部答题区「其他」输入框 ≥ 16px`).toBeGreaterThanOrEqual(MIN_MOBILE_FONT_PX);
      expect(smallControls(await scanTypableFontSizes(page)), `${tag} 答题态存在字号 < 16px 的可打字框`).toEqual([]);
    }
  });
});

it("验收第 2 条（配对页与设备页）：手机宽度下配对页（390×844、360×740）与设备页含加新设备面板（390×844）所有可打字框字号 ≥ 16px", async () => {
  await withPairingBoard(async (env) => {
    await seedNamedDevice(env, { name: "Desk Pad", pairedAgoDays: 5, lastUsedAgoDays: 1 });
    for (const viewport of [MOBILE_390, MOBILE_360]) {
      const target = await openDevicePage(env.browser, "iphone_standalone", { locale: "zh-CN", viewport });
      try {
        await target.page.goto(`${env.origin}/`);
        const codeInput = target.page.getByRole("textbox", { name: SHORT_CODE_INPUT_NAME });
        const nameInput = target.page.getByRole("textbox", { name: DEVICE_NAME_INPUT_NAME });
        await codeInput.waitFor({ state: "visible", timeout: 5_000 });
        await nameInput.waitFor({ state: "visible", timeout: 5_000 });
        const tag = `${String(viewport.width)}×${String(viewport.height)} 配对页`;
        expect.soft(await readLocatorFontSize(codeInput), `${tag} 短码输入框 ≥ 16px`).toBeGreaterThanOrEqual(MIN_MOBILE_FONT_PX);
        expect.soft(await readLocatorFontSize(nameInput), `${tag} 设备名输入框 ≥ 16px`).toBeGreaterThanOrEqual(MIN_MOBILE_FONT_PX);
        expect(smallControls(await scanTypableFontSizes(target.page)), `${tag} 所有可打字框 ≥ 16px`).toEqual([]);
      } finally { await target.close(); }
    }

    const devicesTarget = await openSignedInBoard(env, { profile: "android_chrome", locale: "zh-CN", viewport: MOBILE_390 });
    try {
      const entry = devicesTarget.page.getByRole("button", { name: DEVICES_ENTRY_NAME })
        .or(devicesTarget.page.getByRole("link", { name: DEVICES_ENTRY_NAME }))
        .or(devicesTarget.page.getByRole("tab", { name: DEVICES_ENTRY_NAME })).first();
      await entry.click();
      await expect.poll(async () => (await devicesTarget.page.locator("body").innerText()).includes("Desk Pad"), { message: "390px 设备页列出预置设备", timeout: 5_000 }).toBe(true);
      expect(smallControls(await scanTypableFontSizes(devicesTarget.page)), "390px 设备页所有可打字框 ≥ 16px").toEqual([]);
      await devicesTarget.page.getByRole("button", { name: ADD_DEVICE_BUTTON_NAME }).first().click();
      await expect.poll(async () => (await devicesTarget.readCreatedPairings()).length, { message: "390px 加新设备面板生成配对信息", timeout: 5_000 }).toBeGreaterThanOrEqual(1);
      expect(smallControls(await scanTypableFontSizes(devicesTarget.page)), "390px 加新设备面板所有可打字框 ≥ 16px").toEqual([]);
    } finally { await devicesTarget.close(); }
  });
});

it("验收第 2 条（工单/CI 筛选框与手机起名框）：390×844 下项目筛选 <select> 与 .agent-rename-input 计算字号 ≥ 16px", async () => {
  await withRenameBoard(renameRepoLayout, async ({ boot, open }) => {
    const page = await open(await boot());
    await page.setViewportSize(MOBILE_390);
    await openMobileBottomEntry(page, "issues-open-button");
    const issuesSelect = page.getByTestId("sidebar-issues-page").locator("select").first();
    await issuesSelect.waitFor({ state: "visible", timeout: 5_000 });
    expect.soft(await readLocatorFontSize(issuesSelect), "390px 工单页项目筛选 <select> ≥ 16px").toBeGreaterThanOrEqual(MIN_MOBILE_FONT_PX);

    await openMobileBottomEntry(page, "ci-open-button");
    const ciSelect = page.getByTestId("sidebar-ci-page").locator("select").first();
    await ciSelect.waitFor({ state: "visible", timeout: 5_000 });
    expect.soft(await readLocatorFontSize(ciSelect), "390px CI 页项目筛选 <select> ≥ 16px").toBeGreaterThanOrEqual(MIN_MOBILE_FONT_PX);

    await page.setViewportSize(DESKTOP);
    await openRenameConversation(page, "m1:t1");
    expect.soft(await readLocatorFontSize(await openRenameInput(page, "m1:t1")), "桌面 1280×800 真实起名框跟随 AI 名为 15px（< 16px，照决定第 78 条）").toBe(15);

    await page.setViewportSize(MOBILE_390);
    await settleFrames(page);
    const mobileRenameFont = z.number().parse(await page.evaluate(`(() => {
      const live = document.querySelector('[data-testid="agent-rename-input-m1:t1"]');
      if (live !== null) return parseFloat(getComputedStyle(live).fontSize);
      const probe = document.createElement("input");
      probe.type = "text"; probe.className = "agent-rename-input";
      document.body.appendChild(probe);
      const px = parseFloat(getComputedStyle(probe).fontSize);
      probe.remove();
      return px;
    })()`));
    expect(mobileRenameFont, "390×844 下起名框 .agent-rename-input 计算字号 ≥ 16px").toBeGreaterThanOrEqual(MIN_MOBILE_FONT_PX);
  });
});

it("验收第 3 条（通用样式兜底）：390×844 下动态插入的无 class 文本输入框与小字号类名输入框均 ≥ 16px，非文本输入不被误改", async () => {
  await withComposerBoard({ viewport: MOBILE_390, locales: ["zh-CN"] }, async ({ page }) => {
    expect.soft(await readFontSize(page, '[data-testid="composer-image-input"]'), "现有文件上传框 input[type=file] 不被强改为 ≥ 16px").toBeLessThan(MIN_MOBILE_FONT_PX);
    const probes = ProbeResultsSchema.parse(await page.evaluate(`(() => {
      const host = document.createElement("div");
      const make = (tag, attrs) => { const el = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); host.appendChild(el); return el; };
      const typableNodes = [
        ["input[type=text]", make("input", { type: "text" })], ["input[type=search]", make("input", { type: "search" })],
        ["input(default)", make("input", {})], ["textarea", make("textarea", {})], ["select", make("select", {})],
        ["div[contenteditable=true]", make("div", { contenteditable: "true" })],
        ["input.agent-rename-input", make("input", { type: "text", class: "agent-rename-input" })],
      ];
      const nonTextNodes = [
        ["input[type=file]", make("input", { type: "file" })], ["input[type=checkbox]", make("input", { type: "checkbox" })],
        ["input[type=radio]", make("input", { type: "radio" })], ["input[type=hidden]", make("input", { type: "hidden" })],
      ];
      document.body.appendChild(host);
      const read = ([label, el]) => ({ label, fontSize: parseFloat(getComputedStyle(el).fontSize) });
      const result = { typable: typableNodes.map(read), nonText: nonTextNodes.map(read) };
      host.remove();
      return result;
    })()`));
    expect(smallControls(probes.typable), "动态插入的可打字元素均应 ≥ 16px").toEqual([]);
    expect(probes.nonText.filter((item) => item.fontSize >= MIN_MOBILE_FONT_PX), "非文本输入（file/checkbox/radio/hidden）不应被强改为 ≥ 16px").toEqual([]);
  });
});

it("验收第 4 条（不锁页面缩放）：看板入口 HTML 的 <meta name=\"viewport\"> 不含 maximum-scale 与 user-scalable=no", async () => {
  await withComposerBoard({ viewport: MOBILE_390, locales: ["zh-CN"] }, async ({ page }) => {
    const contents = ViewportMetaSchema.parse(await page.evaluate(`(() => [...document.querySelectorAll('meta[name="viewport" i]')].map((el) => el.getAttribute("content") ?? ""))()`));
    expect(contents.length, "页面存在 <meta name=\"viewport\">").toBeGreaterThanOrEqual(1);
    for (const content of contents) {
      expect(content.trim().length, "viewport content 非空").toBeGreaterThan(0);
      expect(content, "viewport 不含 maximum-scale").not.toMatch(/maximum-scale/iu);
      expect(content, "viewport 不含 user-scalable=no/0").not.toMatch(/user-scalable\s*=\s*(?:no|0)\b/iu);
    }
  });
});

it("验收第 5 条（电脑宽度字号不回归）：1280×800 下对话输入框保持 16px、起名输入框跟随 AI 名为 15px（照决定第 78 条）", async () => {
  await withRenameBoard(renameRepoLayout, async ({ boot, open }) => {
    const page = await open(await boot());
    await page.setViewportSize(DESKTOP);
    await openRenameConversation(page, "m1:t1");
    await page.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });
    expect.soft(await readFontSize(page, '[data-testid="composer-textarea"]'), "1280×800 对话输入框保持 16px（照决定第 78 条）").toBe(16);
    expect.soft(await readFontSize(page, ".composer-textarea--measure"), "1280×800 对话测量框保持 16px（照决定第 78 条）").toBe(16);
    expect(await readLocatorFontSize(await openRenameInput(page, "m1:t1")), "1280×800 起名输入框保持 15px（照决定第 78 条）").toBe(15);
  });
});

it("验收第 6 条（手机发话框布局与交互不回归）：390×844 下发话框不越界不重叠无横向滚动，聚焦输入单行与多行能自动增高并发送", async () => {
  await withComposerBoard({ viewport: MOBILE_390, locales: ["zh-CN"] }, async (board) => {
    const { page } = board;
    const g = await readComposerGeometry(page);
    for (const [label, b] of [["发话框胶囊", g.capsule], ["加图按钮", g.addImage], ["输入框", g.textarea], ["发送按钮", g.send]] as const) {
      expect.soft(b.left, `${label}左沿不出屏`).toBeGreaterThanOrEqual(-0.5);
      expect.soft(b.right, `${label}右沿不出屏`).toBeLessThanOrEqual(MOBILE_390.width + 0.5);
    }
    expect.soft(boxesOverlap(g.addImage, g.textarea), "加图按钮与输入框不重叠").toBe(false);
    expect.soft(boxesOverlap(g.send, g.textarea), "发送按钮与输入框不重叠").toBe(false);
    expect.soft(boxesOverlap(g.addImage, g.send), "加图与发送按钮不重叠").toBe(false);

    const textarea = page.getByTestId("composer-textarea");
    const sendButton = page.getByTestId("composer-send-button");
    await textarea.click();
    await textarea.fill("手机单行消息");
    const singleLine = await readComposerBoxState(page);
    expect.soft(singleLine.focused, "点击后输入框已聚焦").toBe(true);
    expect.soft(singleLine.overflow, "输入单行后整页无横向溢出").toBeLessThanOrEqual(1);
    await sendButton.click();
    await expect.poll(() => board.sentToTerminal(), { message: "单行消息成功发送", timeout: 3_000 }).toEqual(["手机单行消息"]);

    const multiLineText = "第一行\n第二行\n第三行\n第四行";
    await textarea.click();
    await textarea.fill(multiLineText);
    const multiLine = await readComposerBoxState(page);
    expect.soft(multiLine.height, `多行高度（${multiLine.height.toFixed(1)}px）高于单行（${singleLine.height.toFixed(1)}px）`).toBeGreaterThan(singleLine.height + 0.5);
    expect.soft(multiLine.overflow, "输入多行后整页无横向溢出").toBeLessThanOrEqual(1);
    await sendButton.click();
    await expect.poll(() => board.sentToTerminal(), { message: "多行消息成功发送", timeout: 3_000 }).toEqual(["手机单行消息", multiLineText]);
  });
});
