import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  closeBoardWindow,
  freshLoginUrl,
  startBoardServer,
  withServerAndBrowser,
} from "./board-composer-slash-picker-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { openAgentConversation } from "./board-conversation-u5-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #698 验收测试（决定第 86 条）：排队的话改成右侧无边框气泡排在对话最后、气泡下写「排队中」、
// 删掉输入框上方排队小卡、AI 继续输出时仍保持在最后、390×844 模拟键盘弹起仍在可见区、
// AI 读到后挪回真实位置并改写「已读」且整页仅保留一份。

const MOBILE_390 = { width: 390, height: 844 } as const;
const KEYBOARD_OPEN_HEIGHT = 520;
const AGENT_ID = "m1:t1";
const CLAUDE_SID = "00000000-0000-4000-8000-000000000698";
const NORMAL_OWNER_MSG = "先帮我检查一下现有状态色配置";
const AI_INITIAL_MSG = "好的，我正在核对 tokens 与页面组件。";
const QUEUED_MSG = "顺便把排队消息气泡在手机键盘弹起时的可见性也核对一下";
const AI_MID_TURN_MSG = "我已经跑完前半段样式检查，正在继续整理结果。";
const AI_AFTER_READ_MSG = "已读到你的补充要求，键盘弹起下的气泡可见性一并核对完毕。";

const BoxSchema = z.object({
  left: z.number(),
  top: z.number(),
  right: z.number(),
  bottom: z.number(),
  width: z.number(),
  height: z.number(),
});

const BubbleInfoSchema = z.object({
  found: z.boolean(),
  box: BoxSchema.nullable(),
  bg: z.string(),
  bordered: z.boolean(),
  queuedLabelBox: BoxSchema.nullable(),
  readLabelBox: BoxSchema.nullable(),
});

const QueueBubbleProbeSchema = z.object({
  trayCount: z.number(),
  composerHasQueuedText: z.boolean(),
  composerHasQueuedWord: z.boolean(),
  pageMatches: z.number(),
  blocksMatches: z.number(),
  pageQueuedWordCount: z.number(),
  scrollWidth: z.number(),
  innerWidth: z.number(),
  headerBottom: z.number(),
  composerTop: z.number(),
  blocksBox: BoxSchema,
  normalOwner: BubbleInfoSchema,
  target: BubbleInfoSchema,
  orderOk: z.boolean(),
  isLastInBlocks: z.boolean(),
});
type QueueBubbleProbe = z.infer<typeof QueueBubbleProbeSchema>;

function appendJsonl(filePath: string, records: readonly Readonly<Record<string, unknown>>[]): void {
  appendFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

function writeWorkingFakeHc(rootDir: string, workDir: string): string {
  const now = Date.parse("2026-12-10T09:00:00.000Z");
  const terminal = {
    address: "t1", name: "queue-bubble-worker", labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
    created_ms: now, status_ms: now + 1_000, title: "", turn: 1, reported: true, pid: process.pid,
    status: { state: "working", app: "claude-code", msg: "Running checks" },
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  };
  const source = [
    "#!/usr/bin/env node",
    'import { createInterface } from "node:readline";',
    'if (process.argv[2] !== "connect") process.exit(2);',
    `const terminals = [${JSON.stringify(terminal)}];`,
    "const answers = {",
    '  "hello": () => ({ core: { id: "q698-core", name: "q698-host" } }),',
    '  "events.subscribe": () => ({ seq: 1, terminals }),',
    '  "terminal.list": () => ({ terminals, hidden_finished: 0, machines: [] }),',
    '  "machine.list": () => ({ machines: [] }),',
    '  "terminal.read": () => ({ text: "Q698_SCREEN", complete: true, how: "screen", why: null }),',
    '  "terminal.send": () => ({ started: false, status: "working", turn: 1 }),',
    '  "terminal.interrupt": () => ({ outcome: "stopped", key: "ctrl-c" }),',
    "};",
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    '  if (line.trim() === "") return;',
    "  const req = JSON.parse(line);",
    "  const fn = answers[req.method];",
    '  if (fn !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: fn(req.params) }) + "\\n");',
    "});",
  ].join("\n");
  const binPath = join(rootDir, "fake-hc-queue-698");
  writeFileSync(binPath, `${source}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

function seedConversationFile(convFile: string): void {
  const born = Date.parse("2026-12-10T09:00:00.000Z");
  const records: Readonly<Record<string, unknown>>[] = [];
  for (let i = 1; i <= 6; i += 1) {
    records.push(
      { type: "user", timestamp: new Date(born + i * 2_000).toISOString(), sessionId: CLAUDE_SID, isSidechain: false, message: { role: "user", content: `历史问题 ${String(i)}` } },
      { type: "assistant", timestamp: new Date(born + i * 2_000 + 1_000).toISOString(), sessionId: CLAUDE_SID, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: `历史回复 ${String(i)}：用于填充手机视口高度以检验键盘弹起滚底。` }] } },
    );
  }
  records.push(
    { type: "user", timestamp: "2026-12-10T09:00:40.000Z", sessionId: CLAUDE_SID, isSidechain: false, message: { role: "user", content: NORMAL_OWNER_MSG } },
    { type: "assistant", timestamp: "2026-12-10T09:00:45.000Z", sessionId: CLAUDE_SID, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: AI_INITIAL_MSG }] } },
  );
  writeFileSync(convFile, "", "utf8");
  appendJsonl(convFile, records);
}

async function openMobilePage(browser: Browser, server: RunningServer) {
  const context = await browser.newContext({ viewport: { ...MOBILE_390 }, locale: "zh-CN" });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  await page.goto(await freshLoginUrl(server));
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible" });
  await openAgentConversation(page, AGENT_ID);
  await page.getByText(AI_INITIAL_MSG).waitFor({ state: "visible" });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
  return { context, page };
}

async function simulateVisualViewportHeight(page: Page, height: number): Promise<void> {
  await page.evaluate(`((nextHeight) => {
    const vv = window.visualViewport;
    if (vv === null || vv === undefined) throw new Error("missing visualViewport");
    let st = window.__orca698VvState;
    if (st === undefined) {
      st = { height: window.innerHeight, offsetTop: 0 };
      window.__orca698VvState = st;
      Object.defineProperty(vv, "height", { configurable: true, get: () => st.height });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => st.offsetTop });
      Object.defineProperty(vv, "pageTop", { configurable: true, get: () => st.offsetTop });
    }
    st.height = nextHeight;
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  })(${String(height)})`);
  await settleFrames(page);
}

const QUEUE_BUBBLE_PROBE_SCRIPT = `((cfg) => {
  const norm = (s) => (s ?? "").replace(/\\s+/gu, " ").trim();
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
  const isClear = (c) => c === "transparent" || /^rgba\\(.*,\\s*0\\)$/.test(c);
  const hasBorder = (el) => { const s = getComputedStyle(el); return ["Top", "Right", "Bottom", "Left"].some((k) => (parseFloat(s["border" + k + "Width"]) || 0) > 0); };
  const isBefore = (a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  const isIgnored = (el) => ["textarea", "script", "style"].includes(el.tagName.toLowerCase()) || el.getAttribute("aria-hidden") === "true" || el.classList.contains("sr-only");
  const leafMatches = (root, text) => {
    const all = Array.from(root.querySelectorAll("*")).filter((el) => !isIgnored(el) && norm(el.textContent).includes(text));
    return all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
  };
  const view = document.querySelector('[data-testid="conversation-view"]');
  const blocks = document.querySelector('[data-testid="conversation-blocks"]');
  const composer = document.querySelector('[data-testid="message-composer"]');
  const header = document.querySelector('[data-testid="conversation-view"] header');
  if (!view || !blocks || !composer || !header) throw new Error("missing conversation landmarks");
  const inspectBubble = (needle) => {
    const match = leafMatches(blocks, needle)[0] ?? null;
    if (match === null) return { found: false, box: null, bg: "", bordered: false, queuedLabelBox: null, readLabelBox: null };
    let bubble = null;
    for (let cur = match; cur !== null && cur !== blocks; cur = cur.parentElement) {
      if (!isClear(getComputedStyle(cur).backgroundColor)) { bubble = cur; break; }
    }
    let container = match;
    while (container.parentElement !== null && container.parentElement !== blocks && container.tagName !== "ARTICLE") container = container.parentElement;
    const [qLabel, rLabel] = [leafMatches(container, "排队中")[0] ?? null, leafMatches(container, "已读")[0] ?? null];
    return {
      found: true, box: bubble !== null ? box(bubble) : null, bg: bubble !== null ? getComputedStyle(bubble).backgroundColor : "",
      bordered: bubble !== null ? hasBorder(bubble) : false,
      queuedLabelBox: qLabel !== null ? box(qLabel) : null, readLabelBox: rLabel !== null ? box(rLabel) : null,
    };
  };
  const targetNodes = leafMatches(blocks, cfg.queuedMsg);
  const markerNodes = cfg.orderedMarkers.map((m) => leafMatches(blocks, m)[0] ?? null);
  const orderOk = markerNodes.every((n) => n !== null) && markerNodes.every((n, i) => i === 0 || isBefore(markerNodes[i - 1], n));
  let isLastInBlocks = false;
  if (targetNodes[0] !== undefined) {
    let host = targetNodes[0];
    while (host.parentElement !== null && host.parentElement !== blocks) host = host.parentElement;
    const visibleChildren = Array.from(blocks.children).filter(
      (c) => c.getBoundingClientRect().height > 0 && c.getAttribute("data-testid") !== "conversation-live-activity",
    );
    isLastInBlocks = visibleChildren.at(-1) === host;
  }
  const composerText = norm(composer.textContent);
  return {
    trayCount: document.querySelectorAll('[data-testid="composer-queued-tray"]').length,
    composerHasQueuedText: composerText.includes(cfg.queuedMsg), composerHasQueuedWord: composerText.includes("排队中"),
    pageMatches: leafMatches(view, cfg.queuedMsg).length, blocksMatches: targetNodes.length,
    pageQueuedWordCount: leafMatches(view, "排队中").length,
    scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth,
    headerBottom: header.getBoundingClientRect().bottom, composerTop: composer.getBoundingClientRect().top,
    blocksBox: box(blocks), normalOwner: inspectBubble(cfg.normalOwnerMsg), target: inspectBubble(cfg.queuedMsg),
    orderOk, isLastInBlocks,
  };
})`;

async function probeQueuedBubble(
  page: Page,
  orderedMarkers: readonly string[],
): Promise<QueueBubbleProbe> {
  await settleFrames(page);
  const arg = JSON.stringify({ normalOwnerMsg: NORMAL_OWNER_MSG, queuedMsg: QUEUED_MSG, orderedMarkers });
  return QueueBubbleProbeSchema.parse(await page.evaluate(`${QUEUE_BUBBLE_PROBE_SCRIPT}(${arg})`));
}

function assertQueuedRightBubble(probe: QueueBubbleProbe, stage: string): void {
  expect(probe.trayCount, `${stage}: 输入框上方不应再有排队小卡`).toBe(0);
  expect(probe.composerHasQueuedText, `${stage}: composer 内不应包含排队消息文本`).toBe(false);
  expect(probe.composerHasQueuedWord, `${stage}: composer 内不应包含「排队中」`).toBe(false);
  expect(probe.pageMatches, `${stage}: 整页仅保留一份排队消息`).toBe(1);
  expect(probe.blocksMatches, `${stage}: 排队消息应出现在 conversation-blocks 内`).toBe(1);
  expect(probe.isLastInBlocks, `${stage}: 排队气泡应排在对话流最后`).toBe(true);
  expect(probe.orderOk, `${stage}: 排队气泡应位于之前 AI 回复之后`).toBe(true);
  expect(probe.target.box, `${stage}: 排队消息应有可见气泡底色`).not.toBeNull();
  expect(probe.normalOwner.box, `${stage}: 普通交办人消息应有可见气泡底色`).not.toBeNull();
  const tb = probe.target.box ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  const nb = probe.normalOwner.box ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  expect(probe.target.bordered, `${stage}: 排队气泡应无边框`).toBe(false);
  expect(probe.target.bg, `${stage}: 排队气泡底色应与普通交办人气泡一致`).toBe(probe.normalOwner.bg);
  expect(Math.abs(tb.right - nb.right), `${stage}: 排队气泡右沿应与普通交办人气泡贴右对齐`).toBeLessThanOrEqual(4);
  expect(tb.left, `${stage}: 排队气泡应靠右而非贴左`).toBeGreaterThan(probe.blocksBox.left + 20);
  expect(probe.target.queuedLabelBox, `${stage}: 气泡正下方应显示「排队中」`).not.toBeNull();
  expect(probe.target.readLabelBox, `${stage}: 排队中时不应显示「已读」`).toBeNull();
  const ql = probe.target.queuedLabelBox ?? { left: 0, top: -999, right: 0, bottom: 0, width: 0, height: 0 };
  expect(ql.top, `${stage}: 「排队中」应位于气泡下方`).toBeGreaterThanOrEqual(tb.bottom - 2);
  expect(Math.abs(ql.right - tb.right), `${stage}: 「排队中」应与气泡右沿对齐`).toBeLessThanOrEqual(8);
}

it("#698 决定第 86 条：排队的话以右侧无边框气泡排在最后并带「排队中」，AI 新输出后仍在最后，键盘弹起可见，读到后落位改「已读」", async () => {
  let convFile = "";
  await withServerAndBrowser("orca-698-queue-", async (rootDir) => {
    const workDir = join(rootDir, "queue-repo");
    mkdirSync(workDir, { recursive: true });
    convFile = join(rootDir, "sess-queue-698.jsonl");
    seedConversationFile(convFile);
    return startBoardServer(rootDir, {
      hcBin: writeWorkingFakeHc(rootDir, workDir), convFile,
      sessionId: "sess-queue-698", hcSession: "isolated-queue-698-e2e",
    });
  }, async (server, browser) => {
    const win = await openMobilePage(browser, server);
    try {
      await win.page.getByTestId("composer-textarea").fill(QUEUED_MSG);
      await Promise.all([
        win.page.waitForResponse((res) => decodeURIComponent(new URL(res.url()).pathname) === `/api/agents/${AGENT_ID}/messages` && res.ok()),
        win.page.getByTestId("composer-send-button").click(),
      ]);
      assertQueuedRightBubble(await probeQueuedBubble(win.page, [AI_INITIAL_MSG, QUEUED_MSG]), "发完排队消息后");

      appendJsonl(convFile, [
        { type: "queue-operation", operation: "enqueue", timestamp: "2026-12-10T09:01:02.000Z", sessionId: CLAUDE_SID, content: QUEUED_MSG },
        { type: "assistant", timestamp: "2026-12-10T09:01:05.000Z", sessionId: CLAUDE_SID, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: AI_MID_TURN_MSG }] } },
      ]);
      await win.page.getByText(AI_MID_TURN_MSG).waitFor({ state: "visible" });
      assertQueuedRightBubble(await probeQueuedBubble(win.page, [AI_INITIAL_MSG, AI_MID_TURN_MSG, QUEUED_MSG]), "AI 新回复后");

      await simulateVisualViewportHeight(win.page, KEYBOARD_OPEN_HEIGHT);
      const kbProbe = await probeQueuedBubble(win.page, [AI_INITIAL_MSG, AI_MID_TURN_MSG, QUEUED_MSG]);
      expect(kbProbe.scrollWidth, "390px 键盘弹起无横向溢出").toBeLessThanOrEqual(kbProbe.innerWidth + 1);
      const kbBox = kbProbe.target.box ?? { left: 0, top: -999, right: 0, bottom: 999, width: 0, height: 0 };
      const kbLabel = kbProbe.target.queuedLabelBox ?? { left: 0, top: -999, right: 0, bottom: 999, width: 0, height: 0 };
      expect(kbBox.top, "键盘弹起时最后一条排队气泡不顶出页头").toBeGreaterThanOrEqual(kbProbe.headerBottom - 2);
      expect(kbBox.bottom, "键盘弹起时最后一条排队气泡在输入框上方可见").toBeLessThanOrEqual(kbProbe.composerTop + 2);
      expect(kbLabel.bottom, "键盘弹起时「排队中」标签位于 520px 可见视口内").toBeLessThanOrEqual(KEYBOARD_OPEN_HEIGHT + 2);
      await simulateVisualViewportHeight(win.page, MOBILE_390.height);

      appendJsonl(convFile, [
        { type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", content: QUEUED_MSG, timestamp: "2026-12-10T09:01:10.000Z", sessionId: CLAUDE_SID },
        { type: "attachment", timestamp: "2026-12-10T09:01:10.100Z", isSidechain: false, sessionId: CLAUDE_SID, attachment: { type: "queued_command", prompt: QUEUED_MSG, origin: { kind: "human" }, commandMode: "prompt", timestamp: "2026-12-10T09:01:02.000Z" } },
        { type: "assistant", timestamp: "2026-12-10T09:01:12.000Z", sessionId: CLAUDE_SID, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: AI_AFTER_READ_MSG }] } },
      ]);
      await win.page.getByText(AI_AFTER_READ_MSG).waitFor({ state: "visible" });

      const settled = await probeQueuedBubble(win.page, [AI_MID_TURN_MSG, QUEUED_MSG, AI_AFTER_READ_MSG]);
      expect(settled.trayCount, "读到后仍无排队小卡").toBe(0);
      expect(settled.pageMatches, "读到后整页仅保留一份").toBe(1);
      expect(settled.blocksMatches, "读到后对话流中保留一份").toBe(1);
      expect(settled.pageQueuedWordCount, "读到后整页不再出现「排队中」").toBe(0);
      expect(settled.orderOk, "读到后从最后挪回真实被读到的位置（位于后续 AI 回复之前）").toBe(true);
      expect(settled.target.readLabelBox, "读到后气泡正下方标签变为「已读」").not.toBeNull();
      const settledBox = settled.target.box ?? { left: 0, top: 0, right: 0, bottom: 999, width: 0, height: 0 };
      const readBox = settled.target.readLabelBox ?? { left: 0, top: -999, right: 0, bottom: 0, width: 0, height: 0 };
      expect(readBox.top, "「已读」位于气泡下方").toBeGreaterThanOrEqual(settledBox.bottom - 2);
    } finally {
      await closeBoardWindow(win);
    }
  });
});
