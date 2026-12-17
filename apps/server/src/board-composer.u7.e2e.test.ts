import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ListAgentSlashCommandsOutput } from "@orca-board/contract";
import type { Browser, Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  PICKER_COMMANDS,
  closeBoardWindow,
  fakeHcSource,
  freshLoginUrl,
  startBoardServer,
  withServerAndBrowser,
} from "./board-composer-slash-picker-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { boxOf } from "./board-shell-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #644 U7 验收测试（加号菜单、发送/停止合一键、删页头停止键、删底部工作提示行）：
// 仅从外面看得到的位置、角色、文字与可点状态验收，不绑定内部组件实现细节。
const MOBILE = { width: 390, height: 844 } as const;
const SLASH_PATH_RE = /^\/api\/agents\/[^/]+\/slash-commands$/u;
const READ_PATH_RE = /^\/api\/agents\/[^/]+\/read$/u;
const AI_LINE = "U7_COMPOSER_CONVERSATION_READY";
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const AGENTS = [
  { address: "t1", id: "m1:t1", name: "u7-worker", state: "working" as const },
  { address: "t2", id: "m1:t2", name: "u7-idle", state: "idle" as const },
  { address: "t3", id: "m1:t3", name: "u7-done", state: "done" as const },
] as const;

const SideButtonSchema = z.object({
  index: z.number(),
  side: z.enum(["left", "right"]),
  name: z.string(),
  disabled: z.boolean(),
});
type SideButton = z.infer<typeof SideButtonSchema>;

const HeaderStopCheckSchema = z.object({
  hasStopTestId: z.boolean(),
  stopButtonNames: z.array(z.string()),
});

const isStopName = (name: string): boolean => /叫停|停止|stop|interrupt/iu.test(name) && !/发送|send/iu.test(name);
const isSendName = (name: string): boolean => /发送|send/iu.test(name) && !/叫停|停止|stop|interrupt/iu.test(name);

function buildTerminals(workDir: string): readonly Record<string, unknown>[] {
  const born = Date.parse("2026-12-10T09:00:00.000Z");
  return AGENTS.map((agent, idx) => ({
    address: agent.address, name: agent.name, labels: {}, parent: null, argv: ["claude"],
    cwd: workDir, state: "live", created_ms: born + idx * 1_000, status_ms: born + 10_000 + idx * 1_000,
    title: "", turn: 1, reported: true, pid: process.pid,
    status: { state: agent.state, app: "claude-code" },
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  }));
}

async function bootU7ComposerServer(rootDir: string): Promise<RunningServer> {
  const workDir = join(rootDir, "u7-repo");
  mkdirSync(workDir, { recursive: true });
  const hcBin = join(rootDir, "fake-hc-u7-composer");
  writeFileSync(hcBin, fakeHcSource(buildTerminals(workDir)), { encoding: "utf8", mode: 0o755 });
  chmodSync(hcBin, 0o755);
  const convFile = join(rootDir, "sess-u7-composer.jsonl");
  const lines = [
    { type: "user", timestamp: "2026-12-10T09:00:01.000Z", message: { content: "U7_OWNER_TURN" } },
    { type: "assistant", timestamp: "2026-12-10T09:00:02.000Z", message: { content: [{ type: "text", text: AI_LINE }] } },
  ];
  writeFileSync(convFile, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
  return startBoardServer(rootDir, {
    hcBin, convFile, sessionId: "sess-u7-composer", hcSession: "isolated-u7-composer-e2e",
  });
}

async function openMobilePage(browser: Browser, server: RunningServer, blockMarkRead = false): Promise<Page> {
  const context = await browser.newContext({ viewport: { ...MOBILE }, locale: "zh-CN" });
  const slashBody: ListAgentSlashCommandsOutput = {
    supported: true, commands: [...PICKER_COMMANDS], fetchedAt: "2026-12-10T09:00:00.000Z",
  };
  await context.route((url) => SLASH_PATH_RE.test(decodeURIComponent(url.pathname)), (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify(slashBody),
  }));
  if (blockMarkRead) {
    await context.route((url) => READ_PATH_RE.test(decodeURIComponent(url.pathname)), (route) =>
      route.request().method() === "POST" ? route.abort() : route.continue(),
    );
  }
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  await page.goto(await freshLoginUrl(server));
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  return page;
}

async function switchToAgent(page: Page, agentId: string, agentName: string): Promise<void> {
  await openAgentConversation(page, agentId);
  await page.getByTestId("conversation-view").locator("header").getByText(agentName).first().waitFor({ state: "visible", timeout: 5_000 });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });
}

async function readComposerSideButtons(page: Page): Promise<readonly SideButton[]> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const composer = document.querySelector('[data-testid="message-composer"]');
    const ta = document.querySelector('[data-testid="composer-textarea"]');
    if (composer === null || ta === null) throw new Error("missing composer or textarea");
    const tr = ta.getBoundingClientRect();
    const norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
    const out = [];
    Array.from(composer.querySelectorAll("button")).forEach((btn, index) => {
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || getComputedStyle(btn).visibility === "hidden") return;
      const cy = (r.top + r.bottom) / 2;
      if (cy < tr.top - 12 || cy > tr.bottom + 12) return;
      const side = r.right <= tr.left + 4 ? "left" : r.left >= tr.right - 4 ? "right" : null;
      if (side === null) return;
      const name = norm(btn.getAttribute("aria-label") || btn.getAttribute("title") || btn.textContent || "");
      out.push({ index, side, name, disabled: btn.disabled });
    });
    return out;
  })()`);
  return z.array(SideButtonSchema).parse(raw);
}

async function leftPlusButton(page: Page): Promise<Locator> {
  const left = (await readComposerSideButtons(page)).filter((b) => b.side === "left");
  expect(left.length, "输入框左侧应恰好有一个加号按钮").toBe(1);
  return page.getByTestId("message-composer").locator("button").nth(left[0]?.index ?? 0);
}

async function readSingleRightButton(page: Page): Promise<SideButton> {
  const right = (await readComposerSideButtons(page)).filter((b) => b.side === "right");
  expect(right.length, "输入框右侧应恰好只有一个操作按钮").toBe(1);
  return right[0] ?? { index: -1, side: "right", name: "", disabled: true };
}

async function isActiveOnLeftPlusButton(page: Page): Promise<boolean> {
  return z.boolean().parse(await page.evaluate(`(() => {
    const composer = document.querySelector('[data-testid="message-composer"]');
    const ta = document.querySelector('[data-testid="composer-textarea"]');
    const active = document.activeElement;
    if (composer === null || ta === null || active === null || !composer.contains(active)) return false;
    return active.tagName === "BUTTON" && active.getBoundingClientRect().right <= ta.getBoundingClientRect().left + 4;
  })()`));
}

async function openPlusMenu(page: Page): Promise<Locator> {
  const trigger = await leftPlusButton(page);
  await trigger.click();
  const menu = page.locator('[role="menu"]').filter({ visible: true }).first();
  await menu.waitFor({ state: "visible", timeout: 3_000 });
  return menu;
}

async function waitForMenusClosed(page: Page): Promise<void> {
  await expect.poll(
    () => page.locator('[role="menu"]').filter({ visible: true }).count(),
    { message: "加号菜单应关闭", timeout: 3_000 },
  ).toBe(0);
}

async function readHeaderStopCheck(page: Page): Promise<z.infer<typeof HeaderStopCheckSchema>> {
  const raw: unknown = await page.evaluate(`(() => {
    const header = document.querySelector('[data-testid="conversation-view"] header');
    if (header === null) throw new Error("missing conversation header");
    const norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
    const stopButtonNames = Array.from(header.querySelectorAll('button, [role="button"]'))
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; })
      .map((el) => norm(el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || ""))
      .filter((name) => /叫停|停止|stop|interrupt/iu.test(name));
    return { hasStopTestId: header.querySelector('[data-testid="stop-agent-button"]') !== null, stopButtonNames };
  })()`);
  return HeaderStopCheckSchema.parse(raw);
}

async function assertIdleLikeRightButton(page: Page, label: string): Promise<void> {
  const textarea = page.getByTestId("composer-textarea");
  const emptyBtn = await readSingleRightButton(page);
  expect.soft(isSendName(emptyBtn.name), `${label} 空框右侧应为发送键，实测「${emptyBtn.name}」`).toBe(true);
  expect.soft(emptyBtn.disabled, `${label} 空框时发送键应禁用`).toBe(true);

  await textarea.pressSequentially("好");
  await expect.poll(async () => {
    const b = await readSingleRightButton(page);
    return isSendName(b.name) && !b.disabled;
  }, { message: `${label} 打字后发送键可点`, timeout: 2_000 }).toBe(true);

  await textarea.fill("");
  await expect.poll(async () => {
    const b = await readSingleRightButton(page);
    return isSendName(b.name) && b.disabled;
  }, { message: `${label} 删空后发送键恢复禁用`, timeout: 2_000 }).toBe(true);
}

it("#644 U7 验收 1（加号菜单 补画 3-1）：点加号只出「加图片」「选技能」两项，可 Esc/点外关闭，分别联动选技能弹层与上传图片预览条", async () => {
  await withServerAndBrowser("orca-u7-plus-", bootU7ComposerServer, async (server, browser) => {
    const page = await openMobilePage(browser, server);
    try {
      await switchToAgent(page, "m1:t1", "u7-worker");
      const menu = await openPlusMenu(page);
      const items = menu.locator('[role="menuitem"]').filter({ visible: true });
      const texts = (await items.allInnerTexts()).map((s) => s.replace(/\s+/gu, " ").trim());
      expect(texts.length, `加号菜单应恰好只有两项，实测 ${JSON.stringify(texts)}`).toBe(2);
      expect(texts[0] ?? "", "第一项为「加图片」").toMatch(/^加图片$/u);
      expect(texts[1] ?? "", "第二项为「选技能」（可附带 / 键标）").toMatch(/^选技能(?:\s*\/)?$/u);
      expect(texts.join(" "), "菜单不得包含「选文件」").not.toContain("选文件");
      const menuBox = await boxOf(menu);
      expect.soft(menuBox.left >= 0 && menuBox.right <= MOBILE.width + 1, "加号菜单不横向溢出").toBe(true);

      await page.keyboard.press("Escape");
      await waitForMenusClosed(page);
      await expect.poll(() => isActiveOnLeftPlusButton(page), { message: "按 Esc 关菜单后焦点回到加号按钮", timeout: 2_000 }).toBe(true);

      await openPlusMenu(page);
      await page.mouse.click(24, Math.round(MOBILE.height / 2));
      await waitForMenusClosed(page);

      const menuForSkill = await openPlusMenu(page);
      await menuForSkill.locator('[role="menuitem"]').filter({ hasText: /选技能/u }).first().click();
      await waitForMenusClosed(page);
      const listbox = page.locator('[role="listbox"]').filter({ visible: true }).first();
      await listbox.waitFor({ state: "visible", timeout: 3_000 });
      await expect.poll(() => listbox.locator('[role="option"]').count(), { message: "选技能后弹出技能列表", timeout: 3_000 }).toBeGreaterThan(0);
      expect(await listbox.innerText(), "技能列表包含模拟技能").toContain("/grilling");
      await page.keyboard.press("Escape");
      await page.getByTestId("composer-textarea").fill("");

      const menuForImage = await openPlusMenu(page);
      const [fileChooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 3_000 }),
        menuForImage.locator('[role="menuitem"]').filter({ hasText: /加图片/u }).first().click(),
      ]);
      await waitForMenusClosed(page);
      await fileChooser.setFiles({ name: "u7-preview.png", mimeType: "image/png", buffer: TINY_PNG });
      await page.getByTestId("message-composer").getByText("u7-preview.png").waitFor({ state: "visible", timeout: 5_000 });
      expect(await page.getByTestId("message-composer").locator("img").filter({ visible: true }).count(), "图片进入预览条").toBeGreaterThanOrEqual(1);
    } finally {
      await closeBoardWindow({ context: page.context() });
    }
  });
});

it("#644 U7 验收 2（合一键、删页头停止键与底部工作提示行）：干活空框为停止键、打字变发送键、删空变回停止键；空闲/待查看仅显示发送键", async () => {
  await withServerAndBrowser("orca-u7-action-", bootU7ComposerServer, async (server, browser) => {
    const page = await openMobilePage(browser, server, true);
    try {
      await switchToAgent(page, "m1:t1", "u7-worker");
      const headerCheck = await readHeaderStopCheck(page);
      expect(headerCheck.hasStopTestId, "页头不再渲染 stop-agent-button").toBe(false);
      expect(headerCheck.stopButtonNames, "页头不再有叫停按钮").toEqual([]);
      expect(await page.getByTestId("composer-working-hint").count(), "输入框下方不再渲染 composer-working-hint").toBe(0);
      const composerText = await page.getByTestId("message-composer").innerText();
      expect(composerText, "输入框下方不再出现 AI 正在处理中提示").not.toMatch(/AI 正在处理中|直接送进终端|currently working/iu);

      const emptyWorking = await readSingleRightButton(page);
      expect(isStopName(emptyWorking.name), `空框且干活时右侧应为停止键，实测「${emptyWorking.name}」`).toBe(true);
      expect(emptyWorking.disabled, "空框且干活时停止键应可点").toBe(false);

      const textarea = page.getByTestId("composer-textarea");
      await textarea.pressSequentially("好");
      await expect.poll(async () => {
        const b = await readSingleRightButton(page);
        return isSendName(b.name) && !b.disabled;
      }, { message: "打 1 个字后立即切换为可点发送键（停止键消失）", timeout: 2_000 }).toBe(true);

      await textarea.press("Backspace");
      await expect.poll(async () => {
        const b = await readSingleRightButton(page);
        return isStopName(b.name) && !b.disabled;
      }, { message: "删空后立即切换回可点停止键", timeout: 2_000 }).toBe(true);

      await switchToAgent(page, "m1:t2", "u7-idle");
      await assertIdleLikeRightButton(page, "idle");

      await switchToAgent(page, "m1:t3", "u7-done");
      await assertIdleLikeRightButton(page, "done");
    } finally {
      await closeBoardWindow({ context: page.context() });
    }
  });
});
