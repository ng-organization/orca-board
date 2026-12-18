import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import type { Browser, Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { closeBoardWindow, freshLoginUrl, startBoardServer, withServerAndBrowser } from "./board-composer-slash-picker-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import { boxOf, readLeftColumnBox } from "./board-shell-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #644 U7 + #698 决定第 86 条验收测试（底部叫停确认 AlertDialog、排队消息末尾右侧气泡、#613 手机安全区与键盘弹起、电脑 1280×800 不回归）。
const MOBILE = { width: 390, height: 844 } as const;
const DESKTOP = { width: 1280, height: 800 } as const;
const AGENT_ID = "m1:t1";
const AGENT_NAME = "u7-worker";
const SAFE_TOP_PX = 59;
const SAFE_BOTTOM_PX = 34;
const KEYBOARD_OPEN_HEIGHT = 520;
const DESKTOP_CONTENT_MAX_PX = 760;
const QUEUED_TEXT = "顺便核对一下电脑端左栏常开时的正文宽度";
const INTERRUPT_PATH_RE = /^\/api\/agents\/[^/]+\/interrupt$/u;
const SEND_PATH_RE = /^\/api\/agents\/[^/]+\/messages$/u;

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });
const SideButtonSchema = z.object({ index: z.number(), side: z.enum(["left", "right"]), name: z.string(), disabled: z.boolean() });
const InterruptPayloadSchema = z.object({ confirmed: z.boolean().optional() });
const HcLogSchema = z.object({ method: z.string() });
const MobileQueuedMetricsSchema = z.object({
  innerHeight: z.number(), scrollHeight: z.number(), scrollWidth: z.number(), clientWidth: z.number(), scrollY: z.number(),
  headerTop: z.number(), headerBottom: z.number(), composerTop: z.number(), lastBottom: z.number(),
  trayCount: z.number(), composerHasQueued: z.boolean(), isLastInBlocks: z.boolean(),
  blocksBox: BoxSchema, inputBox: BoxSchema, textareaBox: BoxSchema,
  queuedBox: BoxSchema.nullable(), queuedLabelBox: BoxSchema.nullable(),
});

function buildConversationLines(): string {
  const born = Date.parse("2026-12-10T09:00:00.000Z");
  const lines: string[] = [];
  for (let i = 1; i <= 10; i += 1) {
    lines.push(JSON.stringify({ type: "user", timestamp: new Date(born + i * 2_000).toISOString(), message: { content: `U7 历史问题 ${String(i)}` } }));
    lines.push(JSON.stringify({ type: "assistant", timestamp: new Date(born + i * 2_000 + 1_000).toISOString(), message: { content: [{ type: "text", text: `U7 历史回复 ${String(i)}` }] } }));
  }
  return `${lines.join("\n")}\n`;
}

function writeLoggingFakeHc(rootDir: string, workDir: string, callLog: string): string {
  const now = Date.parse("2026-12-10T09:00:00.000Z");
  const terminal = {
    address: "t1", name: AGENT_NAME, labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
    created_ms: now, status_ms: now + 1_000, title: "", turn: 1, reported: true, pid: process.pid,
    status: { state: "working", app: "claude-code" }, foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  };
  const source = [
    "#!/usr/bin/env node", 'import { appendFileSync } from "node:fs";', 'import { createInterface } from "node:readline";',
    'if (process.argv[2] !== "connect") process.exit(2);', `const terminals = [${JSON.stringify(terminal)}];`,
    `const log = (method) => appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({ method }) + "\\n");`,
    'const answers = { "hello": () => ({ core: { id: "u7-core", name: "u7-host" } }), "events.subscribe": () => ({ seq: 1, terminals }),',
    '  "terminal.list": () => ({ terminals, hidden_finished: 0, machines: [] }), "machine.list": () => ({ machines: [] }),',
    '  "terminal.read": () => ({ text: "U7_SCREEN", complete: true, how: "screen", why: null }),',
    '  "terminal.send": () => { log("terminal.send"); return { started: false, status: "working", turn: 1 }; },',
    '  "terminal.interrupt": () => { log("terminal.interrupt"); return { outcome: "stopped", key: "ctrl-c" }; } };',
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    '  if (line.trim() === "") return; const req = JSON.parse(line); const fn = answers[req.method];',
    '  if (fn !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: fn(req.params) }) + "\\n"); });',
  ].join("\n");
  const binPath = join(rootDir, "fake-hc-u7-stop-queued");
  writeFileSync(binPath, `${source}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

function countHcInterrupts(callLog: string): number {
  if (!existsSync(callLog)) return 0;
  return readFileSync(callLog, "utf8").split("\n").filter((l) => l.trim() !== "")
    .map((l) => parseJson(l, HcLogSchema)).filter((e) => e.method === "terminal.interrupt").length;
}

async function bootStopQueuedServer(rootDir: string, callLog: string): Promise<RunningServer> {
  const workDir = join(rootDir, "u7-repo");
  mkdirSync(workDir, { recursive: true });
  const convFile = join(rootDir, "sess-u7-stop-queued.jsonl");
  writeFileSync(convFile, buildConversationLines(), "utf8");
  return startBoardServer(rootDir, { hcBin: writeLoggingFakeHc(rootDir, workDir, callLog), convFile, sessionId: "sess-u7-stop-queued", hcSession: "isolated-u7-stop-queued-e2e" });
}

async function openTrackedPage(browser: Browser, server: RunningServer, viewport: { readonly width: number; readonly height: number }) {
  const context = await browser.newContext({ viewport: { ...viewport }, locale: "zh-CN" });
  const interruptBodies: z.infer<typeof InterruptPayloadSchema>[] = [];
  context.on("request", (req) => {
    if (req.method() !== "POST" || !INTERRUPT_PATH_RE.test(decodeURIComponent(new URL(req.url()).pathname))) return;
    interruptBodies.push(InterruptPayloadSchema.parse(req.postDataJSON()));
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  await page.goto(await freshLoginUrl(server));
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await openAgentConversation(page, AGENT_ID);
  await page.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });
  return { page, interruptBodies };
}

async function composerSideButton(page: Page, side: "left" | "right"): Promise<{ readonly locator: Locator; readonly name: string }> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`(() => {
    const composer = document.querySelector('[data-testid="message-composer"]'), ta = document.querySelector('[data-testid="composer-textarea"]');
    if (composer === null || ta === null) throw new Error("missing composer or textarea");
    const tr = ta.getBoundingClientRect(), norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim(), out = [];
    Array.from(composer.querySelectorAll("button")).forEach((btn, index) => {
      const r = btn.getBoundingClientRect(), cy = (r.top + r.bottom) / 2;
      if (r.width <= 0 || r.height <= 0 || getComputedStyle(btn).visibility === "hidden" || cy < tr.top - 12 || cy > tr.bottom + 12) return;
      const btnSide = r.right <= tr.left + 4 ? "left" : r.left >= tr.right - 4 ? "right" : null;
      if (btnSide !== null) out.push({ index, side: btnSide, name: norm(btn.getAttribute("aria-label") || btn.getAttribute("title") || btn.textContent || ""), disabled: btn.disabled });
    });
    return out;
  })()`);
  const found = z.array(SideButtonSchema).parse(raw).filter((b) => b.side === side);
  expect(found.length, `输入框${side === "left" ? "左侧" : "右侧"}应恰好只有一个按钮`).toBe(1);
  const picked = found[0] ?? { index: 0, side, name: "", disabled: true };
  return { locator: page.getByTestId("message-composer").locator("button").nth(picked.index), name: picked.name };
}

async function setSafeAndViewport(page: Page, opts: { readonly top?: number; readonly bottom?: number; readonly vvHeight?: number }): Promise<void> {
  await page.evaluate(`((opts) => {
    if (opts.top !== undefined) document.documentElement.style.setProperty("--space-safe-top", opts.top + "px");
    if (opts.bottom !== undefined) document.documentElement.style.setProperty("--space-safe-bottom", opts.bottom + "px");
    if (opts.vvHeight === undefined) return;
    const vv = window.visualViewport;
    if (!vv) throw new Error("missing visualViewport");
    let st = window.__orcaU7VvState;
    if (!st) {
      st = { height: window.innerHeight, offsetTop: 0 };
      window.__orcaU7VvState = st;
      Object.defineProperty(vv, "height", { configurable: true, get: () => st.height });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => st.offsetTop });
      Object.defineProperty(vv, "pageTop", { configurable: true, get: () => st.offsetTop });
    }
    st.height = opts.vvHeight;
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  })(${JSON.stringify(opts)})`);
  await settleFrames(page);
}

const READ_QUEUED_METRICS_SCRIPT = `((needle) => {
  const [d, header, blocks, composer, ta] = [
    document.documentElement, document.querySelector('[data-testid="conversation-view"] header'),
    document.querySelector('[data-testid="conversation-blocks"]'), document.querySelector('[data-testid="message-composer"]'),
    document.querySelector('[data-testid="composer-textarea"]'),
  ];
  if (!header || !blocks || !composer || !ta) throw new Error("missing conversation landmarks");
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
  const isClear = (c) => c === "transparent" || /^rgba\\(.*,\\s*0\\)$/.test(c);
  const tr = box(ta);
  const rowBtns = Array.from(composer.querySelectorAll("button")).filter((b) => {
    const r = b.getBoundingClientRect(), cy = (r.top + r.bottom) / 2;
    return r.width > 0 && r.height > 0 && cy >= tr.top - 12 && cy <= tr.bottom + 12;
  });
  let pill = ta.parentElement;
  while (pill !== null && pill !== composer && !rowBtns.every((b) => pill.contains(b))) pill = pill.parentElement;
  const inputBox = pill !== null && pill !== composer ? box(pill) : tr;
  const lastBottom = Math.max(inputBox.bottom, tr.bottom, ...rowBtns.map((b) => b.getBoundingClientRect().bottom));
  const norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
  const qArt = Array.from(blocks.querySelectorAll('article[data-testid^="outbound-msg-"], article[data-testid^="queued-msg-"]')).find((el) => norm(el.textContent).includes(needle)) ?? null;
  const bubble = qArt ? (Array.from(qArt.querySelectorAll("*")).find((el) => !isClear(getComputedStyle(el).backgroundColor)) ?? null) : null;
  const badge = qArt ? qArt.querySelector('[data-testid^="delivery-badge-"]') : null;
  const vis = Array.from(blocks.children).filter((c) => c.getBoundingClientRect().height > 0 && c.getAttribute("data-testid") !== "conversation-live-activity");
  const compTxt = norm(composer.textContent);
  return {
    innerHeight: window.innerHeight, scrollHeight: d.scrollHeight, scrollWidth: d.scrollWidth, clientWidth: d.clientWidth, scrollY: window.scrollY,
    headerTop: header.getBoundingClientRect().top, headerBottom: header.getBoundingClientRect().bottom,
    composerTop: composer.getBoundingClientRect().top, lastBottom,
    trayCount: document.querySelectorAll('[data-testid="composer-queued-tray"]').length,
    composerHasQueued: compTxt.includes("排队中") || compTxt.includes(needle),
    isLastInBlocks: qArt !== null && vis.at(-1) === qArt, blocksBox: box(blocks), inputBox, textareaBox: tr,
    queuedBox: bubble !== null ? box(bubble) : null,
    queuedLabelBox: badge !== null && norm(badge.textContent) === "排队中" ? box(badge) : null,
  };
})`;

async function readMobileQueuedMetrics(page: Page, queuedNeedle: string): Promise<z.infer<typeof MobileQueuedMetricsSchema>> {
  await settleFrames(page);
  return MobileQueuedMetricsSchema.parse(await page.evaluate(`${READ_QUEUED_METRICS_SCRIPT}(${JSON.stringify(queuedNeedle)})`));
}

async function verifyMobileQueuedAndKeyboard(page: Page): Promise<void> {
  await setSafeAndViewport(page, { top: SAFE_TOP_PX, bottom: SAFE_BOTTOM_PX });
  const baseM = await readMobileQueuedMetrics(page, QUEUED_TEXT);
  expect.soft(baseM.scrollWidth, "手机 390 宽无横向溢出").toBeLessThanOrEqual(baseM.clientWidth + 1);
  expect.soft(baseM.scrollHeight, "手机锁视口 scrollHeight <= innerHeight + 1").toBeLessThanOrEqual(baseM.innerHeight + 1);
  expect.soft(baseM.headerTop >= SAFE_TOP_PX - 0.5 && baseM.headerTop <= SAFE_TOP_PX + 20.5, `页头顶边 ${baseM.headerTop.toFixed(1)}px 在 59–79px`).toBe(true);
  const baseGap = baseM.innerHeight - baseM.lastBottom;
  expect.soft(baseGap >= SAFE_BOTTOM_PX - 0.5 && baseGap <= SAFE_BOTTOM_PX + 16.5, `底边距 ${baseGap.toFixed(1)}px 在 34–50px`).toBe(true);

  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill(QUEUED_TEXT);
  const sendBtn = await composerSideButton(page, "right");
  expect(sendBtn.name, "打字后右侧应为发送键").toMatch(/发送|send/iu);
  await Promise.all([page.waitForResponse((res) => SEND_PATH_RE.test(decodeURIComponent(new URL(res.url()).pathname)) && res.ok()), sendBtn.locator.click()]);

  await page.getByTestId("conversation-blocks").getByText("排队中").waitFor({ state: "visible", timeout: 5_000 });
  const queuedM = await readMobileQueuedMetrics(page, QUEUED_TEXT);
  const qBox = queuedM.queuedBox ?? { left: -999, top: -999, right: 999, bottom: 999, width: 0, height: 0 };
  const qLabel = queuedM.queuedLabelBox ?? { left: -999, top: -999, right: 999, bottom: 999, width: 0, height: 0 };
  expect(queuedM.trayCount, "输入框上方无旧排队小卡").toBe(0);
  expect(queuedM.composerHasQueued, "composer 内不含排队消息").toBe(false);
  expect(queuedM.queuedBox, "排队消息右侧气泡应可见").not.toBeNull();
  expect(queuedM.queuedLabelBox, "排队气泡正下方「排队中」应可见").not.toBeNull();
  expect(queuedM.isLastInBlocks, "排队气泡排在对话最后").toBe(true);
  expect(qBox.left, "排队气泡靠右对齐").toBeGreaterThan(queuedM.blocksBox.left + 20);
  expect(Math.abs(qBox.right - queuedM.blocksBox.right), "排队气泡贴右边缘").toBeLessThanOrEqual(4);
  expect(qLabel.top, "「排队中」位于气泡下方").toBeGreaterThanOrEqual(qBox.bottom - 2);
  expect(qBox.bottom, "排队气泡位于发话区上方").toBeLessThanOrEqual(queuedM.composerTop + 2);
  expect.soft(queuedM.scrollWidth, "排队气泡出现后无横向溢出").toBeLessThanOrEqual(queuedM.clientWidth + 1);

  await textarea.click();
  await setSafeAndViewport(page, { vvHeight: KEYBOARD_OPEN_HEIGHT });
  const kbM = await readMobileQueuedMetrics(page, QUEUED_TEXT);
  const kbQ = kbM.queuedBox ?? { left: -999, top: -999, right: 999, bottom: 999, width: 0, height: 0 };
  const kbLabel = kbM.queuedLabelBox ?? { left: -999, top: -999, right: 999, bottom: 999, width: 0, height: 0 };
  expect(kbM.inputBox.top >= 0 && kbM.inputBox.bottom <= KEYBOARD_OPEN_HEIGHT + 2, "键盘弹起时输入框在可见区内").toBe(true);
  expect(kbQ.top >= kbM.headerBottom - 2 && kbQ.bottom <= kbM.composerTop + 2, "键盘弹起时最后一条排队气泡在可见区内").toBe(true);
  expect(kbLabel.bottom, "键盘弹起时「排队中」标签在 520px 可见区内").toBeLessThanOrEqual(KEYBOARD_OPEN_HEIGHT + 2);
  expect.soft(kbM.scrollWidth, "键盘弹起时无横向溢出").toBeLessThanOrEqual(kbM.clientWidth + 1);

  await page.evaluate("if (document.activeElement instanceof HTMLElement) document.activeElement.blur()");
  await setSafeAndViewport(page, { vvHeight: MOBILE.height });
  const restM = await readMobileQueuedMetrics(page, QUEUED_TEXT);
  const restGap = restM.innerHeight - restM.lastBottom;
  expect.soft(restM.scrollHeight, "键盘收起后视口高度恢复").toBeLessThanOrEqual(MOBILE.height + 1);
  expect.soft(restM.scrollY, "键盘收起后 scrollY 恢复").toBeLessThanOrEqual(1);
  expect.soft(restGap >= SAFE_BOTTOM_PX - 0.5 && restGap <= SAFE_BOTTOM_PX + 16.5, `键盘收起后底边距 ${restGap.toFixed(1)}px 回到 34–50px`).toBe(true);
}

async function verifyDesktopNoRegression(page: Page): Promise<void> {
  const geo = z.object({ sw: z.number(), cw: z.number(), convW: z.number() }).parse(await page.evaluate(`({
    sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
    convW: document.querySelector('[data-testid="conversation-view"]')?.getBoundingClientRect().width ?? 0,
  })`));
  expect(geo.convW, `电脑端内容列宽 ${geo.convW.toFixed(1)}px <= 760px`).toBeLessThanOrEqual(DESKTOP_CONTENT_MAX_PX + 1);
  expect(geo.sw, "电脑端无横向溢出").toBeLessThanOrEqual(geo.cw + 1);

  await (await composerSideButton(page, "left")).locator.click();
  const menu = page.locator('[role="menu"]').filter({ visible: true }).first();
  await menu.waitFor({ state: "visible", timeout: 3_000 });
  const mBox = await boxOf(menu);
  expect(mBox.left >= 0 && mBox.right <= DESKTOP.width + 1 && mBox.top >= 0 && mBox.bottom <= DESKTOP.height + 1, "电脑端加号菜单无溢出").toBe(true);
  await page.keyboard.press("Escape");

  await (await composerSideButton(page, "right")).locator.click();
  const dialog = page.locator('[role="alertdialog"]').filter({ visible: true }).first();
  await dialog.waitFor({ state: "visible", timeout: 3_000 });
  const dlgBox = await boxOf(dialog);
  expect(dlgBox.left >= 0 && dlgBox.right <= DESKTOP.width + 1 && dlgBox.top >= 0 && dlgBox.bottom <= DESKTOP.height + 1, "电脑端叫停确认框无溢出").toBe(true);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
}

it("#644 U7 验收 3（底部叫停确认 AlertDialog）：点停止键从底部弹出，取消与 Esc 不发请求，确认只发一次 confirmed: true", async () => {
  let callLog = "";
  await withServerAndBrowser("orca-u7-stop-", (rootDir) => {
    callLog = join(rootDir, "hc-calls.jsonl");
    return bootStopQueuedServer(rootDir, callLog);
  }, async (server, browser) => {
    const { page, interruptBodies } = await openTrackedPage(browser, server, MOBILE);
    try {
      const stopBtn = await composerSideButton(page, "right");
      expect(stopBtn.name, "空框干活时右侧为停止键").toMatch(/叫停|停止|stop|interrupt/iu);
      await stopBtn.locator.click();
      const dialog = page.locator('[role="alertdialog"]').filter({ visible: true }).first();
      await dialog.waitFor({ state: "visible", timeout: 3_000 });
      const dBox = await boxOf(dialog);
      expect(dBox.top, "手机端叫停确认弹层位于视口下半区").toBeGreaterThanOrEqual(MOBILE.height / 2);
      expect(MOBILE.height - dBox.bottom, "手机端叫停确认弹层贴近视口底端").toBeLessThanOrEqual(80);
      expect(dBox.left >= 0 && dBox.right <= MOBILE.width + 1, "叫停确认弹层无横向溢出").toBe(true);

      const normalized = (await dialog.innerText()).replace(/\s+/gu, " ").trim();
      expect(normalized, "确认文案吻合设计稿").toMatch(new RegExp(`确认叫停\\s*${AGENT_NAME}\\s*？\\s*这会发送停止按键，不会杀掉进程。`, "u"));
      const confirmBtn = dialog.getByRole("button", { name: "确认叫停", exact: true });
      const cancelBtn = dialog.getByRole("button", { name: "取消", exact: true });
      await expect.poll(() => confirmBtn.count(), { timeout: 2_000 }).toBe(1);
      await expect.poll(() => cancelBtn.count(), { timeout: 2_000 }).toBe(1);

      await cancelBtn.click();
      await expect.poll(() => page.locator('[role="alertdialog"]').filter({ visible: true }).count(), { timeout: 3_000 }).toBe(0);
      await settleFrames(page);
      expect([interruptBodies.length, countHcInterrupts(callLog)], "点取消不发叫停请求").toEqual([0, 0]);

      await (await composerSideButton(page, "right")).locator.click();
      await dialog.waitFor({ state: "visible", timeout: 3_000 });
      await page.keyboard.press("Escape");
      await expect.poll(() => page.locator('[role="alertdialog"]').filter({ visible: true }).count(), { timeout: 3_000 }).toBe(0);
      await settleFrames(page);
      expect([interruptBodies.length, countHcInterrupts(callLog)], "按 Esc 不发叫停请求").toEqual([0, 0]);

      await (await composerSideButton(page, "right")).locator.click();
      await dialog.waitFor({ state: "visible", timeout: 3_000 });
      await confirmBtn.click();
      await expect.poll(() => page.locator('[role="alertdialog"]').filter({ visible: true }).count(), { timeout: 3_000 }).toBe(0);
      await expect.poll(() => interruptBodies.length, { message: "点「确认叫停」发一次请求", timeout: 3_000 }).toBe(1);
      expect(interruptBodies[0]?.confirmed, "叫停请求携带 confirmed: true").toBe(true);
      await expect.poll(() => countHcInterrupts(callLog), { message: "终端只收到一次叫停", timeout: 3_000 }).toBe(1);
      await settleFrames(page);
      expect(interruptBodies.length, "无重复叫停请求").toBe(1);
    } finally {
      await closeBoardWindow({ context: page.context() });
    }
  });
});

it("#644 U7 + #698 验收 4（排队消息末尾右侧气泡 + #613 手机安全区与键盘弹起 + 电脑 1280×800 不回归）", async () => {
  await withServerAndBrowser("orca-u7-queued-", (rootDir) => bootStopQueuedServer(rootDir, join(rootDir, "hc-calls.jsonl")), async (server, browser) => {
    const mobile = await openTrackedPage(browser, server, MOBILE);
    try { await verifyMobileQueuedAndKeyboard(mobile.page); } finally { await closeBoardWindow({ context: mobile.page.context() }); }
    const desktop = await openTrackedPage(browser, server, DESKTOP);
    try {
      expect(await readLeftColumnBox(desktop.page), "电脑 1280×800 左栏常开").not.toBeNull();
      await verifyDesktopNoRegression(desktop.page);
    } finally {
      await closeBoardWindow({ context: desktop.page.context() });
    }
  });
});
