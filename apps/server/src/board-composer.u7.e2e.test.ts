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
import { openFileChooser, settleFrames } from "./board-composer-test-fixture.ts";
import { openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #644 U7 验收测试（归并两次重复起服，idle/done 表驱动）：加号菜单两项与联动、发送/停止合一键、删页头停止键与底部工作提示行。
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

const SideButtonSchema = z.object({ index: z.number(), side: z.enum(["left", "right"]), name: z.string(), disabled: z.boolean() });
type SideButton = z.infer<typeof SideButtonSchema>;
const HeaderStopCheckSchema = z.object({ hasStopTestId: z.boolean(), stopButtonNames: z.array(z.string()) });

const isStopName = (name: string): boolean => /叫停|停止|stop|interrupt/iu.test(name) && !/发送|send/iu.test(name);
const isSendName = (name: string): boolean => /发送|send/iu.test(name) && !/叫停|停止|stop|interrupt/iu.test(name);

async function bootU7ComposerServer(rootDir: string): Promise<RunningServer> {
  const workDir = join(rootDir, "u7-repo");
  mkdirSync(workDir, { recursive: true });
  const born = Date.parse("2026-12-10T09:00:00.000Z");
  const terminals = AGENTS.map((agent, idx) => ({
    address: agent.address, name: agent.name, labels: {}, parent: null, argv: ["claude"],
    cwd: workDir, state: "live", created_ms: born + idx * 1_000, status_ms: born + 10_000 + idx * 1_000,
    title: "", turn: 1, reported: true, pid: process.pid,
    status: { state: agent.state, app: "claude-code" },
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  }));
  const hcBin = join(rootDir, "fake-hc-u7-composer");
  writeFileSync(hcBin, fakeHcSource(terminals), { encoding: "utf8", mode: 0o755 });
  chmodSync(hcBin, 0o755);
  const convFile = join(rootDir, "sess-u7-composer.jsonl");
  const lines = [
    { type: "user", timestamp: "2026-12-10T09:00:01.000Z", message: { content: "U7_OWNER_TURN" } },
    { type: "assistant", timestamp: "2026-12-10T09:00:02.000Z", message: { content: [{ type: "text", text: AI_LINE }] } },
  ];
  writeFileSync(convFile, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
  return startBoardServer(rootDir, { hcBin, convFile, sessionId: "sess-u7-composer", hcSession: "isolated-u7-composer-e2e" });
}

async function openMobilePage(browser: Browser, server: RunningServer): Promise<Page> {
  const context = await browser.newContext({ viewport: { ...MOBILE }, locale: "zh-CN" });
  const slashBody: ListAgentSlashCommandsOutput = { supported: true, commands: [...PICKER_COMMANDS], fetchedAt: "2026-12-10T09:00:00.000Z" };
  await context.route((url) => SLASH_PATH_RE.test(decodeURIComponent(url.pathname)), (route) => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify(slashBody),
  }));
  await context.route((url) => READ_PATH_RE.test(decodeURIComponent(url.pathname)), (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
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
    const cap = document.querySelector('[data-testid="message-composer"] .composer-capsule'), ta = document.querySelector('[data-testid="composer-textarea"]');
    if (cap === null || ta === null) throw new Error("missing composer capsule or textarea");
    const tr = ta.getBoundingClientRect(), cr = cap.getBoundingClientRect(), midX = (cr.left + cr.right) / 2;
    const norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim(), out = [];
    Array.from(cap.querySelectorAll("button")).forEach((btn, index) => {
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || getComputedStyle(btn).visibility === "hidden" || r.top < tr.bottom - 2) return;
      const side = (r.left + r.right) / 2 >= midX ? "right" : "left";
      out.push({ index, side, name: norm(btn.getAttribute("aria-label") || btn.getAttribute("title") || btn.textContent || ""), disabled: btn.disabled });
    });
    return out;
  })()`);
  return z.array(SideButtonSchema).parse(raw);
}

async function attachButton(page: Page): Promise<Locator> {
  const left = (await readComposerSideButtons(page)).filter((b) => b.side === "left");
  expect(left.length, "输入框下方左侧应恰好有两个按钮（粘贴、加附件）").toBe(2);
  return page.getByTestId("message-composer").locator(".composer-capsule button").nth(left[1]?.index ?? 1);
}

async function readSingleRightButton(page: Page): Promise<SideButton> {
  const right = (await readComposerSideButtons(page)).filter((b) => b.side === "right");
  expect(right.length, "输入框下方右侧应恰好只有一个操作按钮").toBe(1);
  return right[0] ?? { index: -1, side: "right", name: "", disabled: true };
}

async function verifyActionButtonsAndCleanHeader(page: Page): Promise<void> {
  await switchToAgent(page, "m1:t1", "u7-worker");
  const headerCheck = HeaderStopCheckSchema.parse(await page.evaluate(`(() => {
    const header = document.querySelector('[data-testid="conversation-view"] header');
    if (header === null) throw new Error("missing conversation header");
    const norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
    const stopButtonNames = Array.from(header.querySelectorAll('button, [role="button"]'))
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; })
      .map((el) => norm(el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || ""))
      .filter((name) => /叫停|停止|stop|interrupt/iu.test(name));
    return { hasStopTestId: header.querySelector('[data-testid="stop-agent-button"]') !== null, stopButtonNames };
  })()`));
  expect(headerCheck.hasStopTestId, "页头不再渲染 stop-agent-button").toBe(false);
  expect(headerCheck.stopButtonNames, "页头不再有叫停按钮").toEqual([]);
  expect(await page.getByTestId("composer-working-hint").count(), "输入框下方不再渲染 composer-working-hint").toBe(0);
  expect(await page.getByTestId("message-composer").innerText(), "输入框下方无工作提示").not.toMatch(/AI 正在处理中|直接送进终端|currently working/iu);

  const emptyWorking = await readSingleRightButton(page);
  expect(isStopName(emptyWorking.name) && !emptyWorking.disabled, "空框干活时右侧为可点停止键").toBe(true);
  const textarea = page.getByTestId("composer-textarea");
  await textarea.pressSequentially("好");
  await expect.poll(async () => { const b = await readSingleRightButton(page); return isSendName(b.name) && !b.disabled; }, { message: "干活时打字切换为可点发送键", timeout: 2_000 }).toBe(true);
  await textarea.press("Backspace");
  await expect.poll(async () => { const b = await readSingleRightButton(page); return isStopName(b.name) && !b.disabled; }, { message: "干活时删空恢复为可点停止键", timeout: 2_000 }).toBe(true);

  for (const [id, name, label] of [["m1:t2", "u7-idle", "idle"], ["m1:t3", "u7-done", "done"]] as const) {
    await switchToAgent(page, id, name);
    const emptyBtn = await readSingleRightButton(page);
    expect.soft(isSendName(emptyBtn.name) && emptyBtn.disabled, `${label} 空框右侧为禁用发送键`).toBe(true);
    await textarea.pressSequentially("好");
    await expect.poll(async () => { const b = await readSingleRightButton(page); return isSendName(b.name) && !b.disabled; }, { message: `${label} 打字后右侧切换为可点发送键`, timeout: 2_000 }).toBe(true);
    await textarea.fill("");
    await expect.poll(async () => { const b = await readSingleRightButton(page); return isSendName(b.name) && b.disabled; }, { message: `${label} 删空后右侧恢复为禁用发送键`, timeout: 2_000 }).toBe(true);
  }
}

async function verifyAttachAndSlashInteractions(page: Page): Promise<void> {
  await switchToAgent(page, "m1:t1", "u7-worker");
  expect(await page.getByTestId("composer-plus-button").count(), "旧加号菜单按钮已移除").toBe(0);
  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("/");
  const listbox = page.locator('[role="listbox"]').filter({ visible: true }).first();
  await listbox.waitFor({ state: "visible", timeout: 3_000 });
  await expect.poll(() => listbox.locator('[role="option"]').count(), { timeout: 3_000 }).toBeGreaterThan(0);
  expect(await listbox.innerText()).toContain("/grilling");
  await page.keyboard.press("Escape");
  await textarea.fill("");

  const attach = await attachButton(page);
  const fileChooser = await openFileChooser(page, () => attach.click(), { timeout: 3_000 });
  await fileChooser.setFiles({ name: "u7-preview.png", mimeType: "image/png", buffer: TINY_PNG });
  await page.getByTestId("message-composer").getByText("u7-preview.png").waitFor({ state: "visible", timeout: 5_000 });
}

it("#644 U7 验收 1、2（#1015 适配）：合一键在 working/idle/done 状态切换、删页头停止键与工作提示行、打 / 选技能与加附件预览", async () => {
  await withServerAndBrowser("orca-u7-composer-", bootU7ComposerServer, async (server, browser) => {
    const page = await openMobilePage(browser, server);
    try {
      await verifyActionButtonsAndCleanHeader(page);
      await verifyAttachAndSlashInteractions(page);
      expect(await page.getByTestId("message-composer").locator("img").filter({ visible: true }).count(), "图片进入预览条").toBeGreaterThanOrEqual(1);
    } finally {
      await closeBoardWindow({ context: page.context() });
    }
  });
});
