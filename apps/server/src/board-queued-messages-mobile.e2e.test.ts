import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import { chromium, type Browser, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  expandCollapsedProjects,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const MOBILE_390 = { width: 390, height: 844 } as const;
const AGENT_ID = "m1:t1";
const SESSION_ID = "sess-queue-mobile-1";
const CLAUDE_SID = "00000000-0000-4000-8000-000000000610";

const PASTED_LINES = [
  "第一行检查手机宽度自动换行并完整显示不会撑出横向滚动条",
  "第二行保留 <title>内部标签</title> 不被拆包误删",
  "第三行确认读到后按真实对话顺序落位显示且不重复",
  "第四行验证多行排队消息高度受控不撑爆手机视口",
] as const;
const MULTILINE_PREFIX = "多行排队说明：";
const PLAIN_MULTILINE = `${MULTILINE_PREFIX}\n${PASTED_LINES.join("\n")}`;
const CLAUDE_PASTED_PROMPT = `${MULTILINE_PREFIX}\n<pasted_content id="ab12">${PASTED_LINES.join("\n")}</pasted_content id="ab12">`;

const RectSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });

const MobileQueueProbeSchema = z.object({
  scrollWidth: z.number(), innerWidth: z.number(), innerHeight: z.number(),
  trayCount: z.number(), composerQueueMatches: z.number(),
  scrollRect: RectSchema, blocksRect: RectSchema, textareaRect: RectSchema, composerRect: RectSchema,
  inQueuedBubbleCount: z.number(), inSettledBlocksCount: z.number(), totalMatches: z.number(),
  badgeCount: z.number(), settledReadBadge: z.boolean(),
  queuedBubbleRect: RectSchema.nullable(), queuedBadgeRect: RectSchema.nullable(),
  queuedText: z.string().nullable(), blockText: z.string().nullable(), markerOrderOk: z.boolean(),
});
type MobileQueueProbe = z.infer<typeof MobileQueueProbeSchema>;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-board-610-mobile-e2e-"));
  tempDirs.push(dir);
  return dir;
}

function appendJsonl(filePath: string, records: readonly Readonly<Record<string, unknown>>[]): void {
  appendFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

function writeFakeHc(rootDir: string, workDir: string): string {
  const now = Date.parse("2026-12-10T09:00:00.000Z");
  const terminal = {
    address: "t1", name: "claude-worker", labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
    created_ms: now, status_ms: now + 1_000, title: "", turn: 1, reported: true, pid: process.pid,
    status: { state: "working", app: "claude-code", msg: "Running checks" },
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  };
  const source = [
    "#!/usr/bin/env node", 'import { createInterface } from "node:readline";', `const terminals = [${JSON.stringify(terminal)}];`,
    "const answers = {", '  "hello": () => ({ core: { id: "local-core", name: "local-host" } }),',
    '  "events.subscribe": () => ({ seq: 1, terminals }),', '  "terminal.list": () => ({ terminals, hidden_finished: 0, machines: [] }),',
    '  "machine.list": () => ({ machines: [] }),', '  "terminal.read": () => ({ text: "MOBILE_QUEUE_SCREEN", complete: true, how: "screen", why: null }),',
    '  "terminal.send": () => ({ started: false, status: "working", turn: 1 }),', '  "terminal.interrupt": () => ({ outcome: "stopped", key: "ctrl-c" }),',
    "};", 'createInterface({ input: process.stdin }).on("line", (line) => {',
    '  if (line.trim() === "") return; const req = JSON.parse(line); const fn = answers[req.method];',
    '  if (fn !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: fn(req.params) }) + "\\n");',
    "});",
  ].join("\n");
  const binPath = join(rootDir, "fake-hc-queue-610");
  writeFileSync(binPath, `${source}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

async function startMobileQueueServer(rootDir: string): Promise<{ readonly server: RunningServer; readonly convFile: string }> {
  const workDir = join(rootDir, "demo-repo");
  mkdirSync(workDir, { recursive: true });
  const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
  writeFileSync(convFile, "", "utf8");
  appendJsonl(convFile, [
    { type: "user", timestamp: "2026-12-10T09:00:01.000Z", sessionId: CLAUDE_SID, isSidechain: false, message: { role: "user", content: "初始任务说明" } },
    { type: "assistant", timestamp: "2026-12-10T09:00:02.000Z", sessionId: CLAUDE_SID, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "AI 初始任务进行中" }] } },
  ]);
  const sessionLocator: SessionLocatorPort = {
    locate: () => Promise.resolve({
      kind: "located",
      session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse(SESSION_ID), filePath: convFile, fullFilePath: null, fileExists: true },
    }),
  };
  const boardDist = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: boardDist, emptyOutDir: true } });
  const server = await bootWithBoardClock((now) => startServer({
    boardDistDir: boardDist, now, sessionLocator,
    configOptions: {
      env: {
        ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: writeFakeHc(rootDir, workDir),
        HC_SESSION: "isolated-board-queue-610-e2e", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
  }));
  return { server, convFile };
}

async function openMobileConversation(browser: Browser, server: RunningServer): Promise<Page> {
  const context = await browser.newContext({ viewport: { ...MOBILE_390 }, locale: "zh-CN" });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const code = await mintBoardPairingCode(server);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await expandCollapsedProjects(page);
  await page.getByTestId("project-list").getByTestId(`agent-open-${AGENT_ID}`).click();
  await page.getByText("AI 初始任务进行中").waitFor({ state: "visible" });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible" });
  return page;
}

const MOBILE_QUEUE_PROBE_SCRIPT = `((cfg) => {
  const norm = (s) => (s ?? "").replace(/\\r\\n/gu, "\\n").trim();
  const rectOf = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
  const isBefore = (a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  const isClearBg = (c) => c === "transparent" || /^rgba\\(.*,\\s*0\\)$/.test(c);
  const isIgnored = (el) => ["textarea", "script", "style"].includes(el.tagName.toLowerCase()) || el.getAttribute("aria-hidden") === "true" || el.classList.contains("sr-only");
  const leafMatches = (root, text) => {
    const all = Array.from(root.querySelectorAll("*")).filter((el) => !isIgnored(el) && norm(el.textContent).includes(text));
    return all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
  };
  const [view, scroll, blocks, textarea, composer] = [
    document.querySelector('[data-testid="conversation-view"]'), document.querySelector('[data-testid="conversation-scroll"]'),
    document.querySelector('[data-testid="conversation-blocks"]'), document.querySelector('[data-testid="composer-textarea"]'),
    document.querySelector('[data-testid="message-composer"]'),
  ];
  if (!view || !scroll || !blocks || !textarea || !composer) throw new Error("missing conversation landmarks");
  const isQueuedArt = (el) => {
    const art = el.closest("article"); const tid = art ? (art.getAttribute("data-testid") ?? "") : "";
    return art !== null && blocks.contains(art) && (tid.startsWith("outbound-msg-") || tid.startsWith("queued-msg-"));
  };
  const matches = leafMatches(view, cfg.needle);
  const inQueued = matches.filter(isQueuedArt);
  const inSettled = matches.filter((el) => { const slot = el.closest("[data-block-id]"); return slot !== null && blocks.contains(slot); });
  const badges = leafMatches(blocks, "排队中").filter(isQueuedArt);
  let queuedBubbleRect = null;
  for (let cur = inQueued[0] ?? null; cur && cur !== blocks; cur = cur.parentElement) {
    if (!isClearBg(getComputedStyle(cur).backgroundColor)) { queuedBubbleRect = rectOf(cur); break; }
  }
  const settledArt = inSettled[0]?.closest("article") ?? null;
  const markers = cfg.orderedMarkers.map((m) => leafMatches(blocks, m)[0] ?? null);
  const markerOrderOk = markers.every((m) => m !== null) && markers.every((m, i) => i === 0 || isBefore(markers[i - 1], m));
  return {
    scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, innerHeight: window.innerHeight,
    trayCount: document.querySelectorAll('[data-testid="composer-queued-tray"]').length,
    composerQueueMatches: leafMatches(composer, cfg.needle).length + leafMatches(composer, "排队中").length,
    scrollRect: rectOf(scroll), blocksRect: rectOf(blocks), textareaRect: rectOf(textarea), composerRect: rectOf(composer),
    inQueuedBubbleCount: inQueued.length, inSettledBlocksCount: inSettled.length, totalMatches: matches.length,
    badgeCount: badges.length, settledReadBadge: settledArt !== null && leafMatches(settledArt, "已读").length > 0,
    queuedBubbleRect, queuedBadgeRect: badges[0] ? rectOf(badges[0]) : null,
    queuedText: inQueued[0] ? norm(inQueued[0].textContent) : null, blockText: inSettled[0] ? norm(inSettled[0].textContent) : null,
    markerOrderOk,
  };
})`;

async function probeMobileQueueLayout(
  page: Page,
  needle: string,
  orderedMarkers: readonly string[],
): Promise<MobileQueueProbe> {
  await settleFrames(page);
  const arg = JSON.stringify({ needle, orderedMarkers });
  return MobileQueueProbeSchema.parse(await page.evaluate(`${MOBILE_QUEUE_PROBE_SCRIPT}(${arg})`));
}

function assertQueuedMobileProbe(probe: MobileQueueProbe, label: string): void {
  expect(probe.trayCount, `${label}: 输入框上方不应有旧排队小卡`).toBe(0);
  expect(probe.composerQueueMatches, `${label}: composer 内不含排队消息或排队中字样`).toBe(0);
  expect(probe.inQueuedBubbleCount, `${label}: 对话末尾显示 1 条排队气泡`).toBe(1);
  expect(probe.inSettledBlocksCount, `${label}: 尚未落位到已读消息块`).toBe(0);
  expect(probe.totalMatches, `${label}: 页面内只出现一次不重复`).toBe(1);
  expect(probe.badgeCount, `${label}: 排队气泡下方显示「排队中」`).toBe(1);
  expect(probe.markerOrderOk, `${label}: 排队气泡排在 AI 回复之后`).toBe(true);
  expect(probe.scrollWidth, `${label}: 390px 视口无横向溢出`).toBeLessThanOrEqual(probe.innerWidth + 1);
  expect(probe.scrollRect.height, `${label}: 对话滚动区高度正常`).toBeGreaterThanOrEqual(120);
  expect(probe.textareaRect.bottom, `${label}: 输入框未被撑出视口底边`).toBeLessThanOrEqual(MOBILE_390.height + 0.5);
  expect(probe.queuedBubbleRect, `${label}: 排队气泡有可见底色尺寸`).not.toBeNull();
  const qr = probe.queuedBubbleRect ?? { left: -999, top: -999, right: 999, bottom: 999, width: 0, height: 0 };
  const br = probe.queuedBadgeRect ?? { left: -999, top: -999, right: 999, bottom: 999, width: 0, height: 0 };
  expect(qr.left, `${label}: 排队气泡靠右对齐`).toBeGreaterThanOrEqual(probe.blocksRect.left + 20);
  expect(qr.right, `${label}: 排队气泡右沿贴合内容列右沿`).toBeLessThanOrEqual(probe.blocksRect.right + 2);
  expect(qr.bottom, `${label}: 排队气泡位于滚动区与输入框上方`).toBeLessThanOrEqual(probe.composerRect.top + 2);
  expect(br.top, `${label}: 「排队中」位于气泡正下方`).toBeGreaterThanOrEqual(qr.bottom - 2);
  expect(qr.height, `${label}: 多行长话正常换行`).toBeGreaterThan(36);
  expect(probe.queuedText ?? "", `${label}: 保留内部尖括号文本`).toContain("<title>内部标签</title>");
  expect(probe.queuedText ?? "", `${label}: 不含 <pasted_content> 标签`).not.toContain("<pasted_content");
}

function assertSettledMobileProbe(probe: MobileQueueProbe, label: string): void {
  expect(probe.trayCount, `${label}: 读到后仍无排队小卡`).toBe(0);
  expect(probe.inQueuedBubbleCount, `${label}: 读到后从末尾排队气泡移除`).toBe(0);
  expect(probe.badgeCount, `${label}: 读到后不再显示排队中`).toBe(0);
  expect(probe.inSettledBlocksCount, `${label}: 落位到 conversation-blocks 一次`).toBe(1);
  expect(probe.settledReadBadge, `${label}: 落位后气泡下方显示「已读」`).toBe(true);
  expect(probe.totalMatches, `${label}: 整页只保留对话内一份`).toBe(1);
  expect(probe.scrollWidth, `${label}: 落位后无横向溢出`).toBeLessThanOrEqual(probe.innerWidth + 1);
  expect(probe.blockText ?? "", `${label}: 对话内保留内部尖括号文本`).toContain("<title>内部标签</title>");
  expect(probe.blockText ?? "", `${label}: 对话内无 <pasted_content> 外层标签`).not.toContain("<pasted_content");
  expect(probe.markerOrderOk, `${label}: 按真实读到顺序排在前后 AI 回复之间`).toBe(true);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("[AC-5] 390×844 手机宽下排队中多行消息以右侧气泡排在对话最后、跨设备同步、读到后按真实位置落位改写已读", async () => {
  const rootDir = makeTempDir();
  const { server, convFile } = await startMobileQueueServer(rootDir);
  let browser: Browser | null = null;
  try {
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });

    const page1 = await openMobileConversation(browser, server);
    await page1.getByTestId("composer-textarea").fill(PLAIN_MULTILINE);
    await Promise.all([
      page1.waitForResponse((res) => decodeURIComponent(new URL(res.url()).pathname) === `/api/agents/${AGENT_ID}/messages` && res.ok()),
      page1.getByTestId("composer-send-button").click(),
    ]);

    appendJsonl(convFile, [
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-12-10T09:01:01.000Z", sessionId: CLAUDE_SID, content: "<task-notification><task-id>bg-9</task-id></task-notification>" },
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-12-10T09:01:02.000Z", sessionId: CLAUDE_SID, content: CLAUDE_PASTED_PROMPT },
      { type: "assistant", timestamp: "2026-12-10T09:01:03.000Z", sessionId: CLAUDE_SID, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "AI 仍在处理上一步任务" }] } },
    ]);
    await page1.getByText("AI 仍在处理上一步任务").waitFor({ state: "visible" });
    const queuedOrder = ["AI 仍在处理上一步任务", MULTILINE_PREFIX];
    const queuedProbe1 = await probeMobileQueueLayout(page1, MULTILINE_PREFIX, queuedOrder);
    assertQueuedMobileProbe(queuedProbe1, "本机手机页(排队中)");
    expect(queuedProbe1.inQueuedBubbleCount).toBe(1);

    const page2 = await openMobileConversation(browser, server);
    await page2.getByText("AI 仍在处理上一步任务").waitFor({ state: "visible" });
    const queuedProbe2 = await probeMobileQueueLayout(page2, MULTILINE_PREFIX, queuedOrder);
    assertQueuedMobileProbe(queuedProbe2, "新配对手机页(排队中)");

    appendJsonl(convFile, [
      { type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", content: CLAUDE_PASTED_PROMPT, timestamp: "2026-12-10T09:01:05.000Z", sessionId: CLAUDE_SID },
      { type: "attachment", timestamp: "2026-12-10T09:01:05.100Z", isSidechain: false, sessionId: CLAUDE_SID, attachment: { type: "queued_command", prompt: CLAUDE_PASTED_PROMPT, origin: { kind: "human" }, commandMode: "prompt", timestamp: "2026-12-10T09:01:02.000Z" } },
      { type: "assistant", timestamp: "2026-12-10T09:01:06.000Z", sessionId: CLAUDE_SID, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "已读到排队消息并完成处理" }] } },
    ]);
    await page1.getByText("已读到排队消息并完成处理").waitFor({ state: "visible" });
    await page2.getByText("已读到排队消息并完成处理").waitFor({ state: "visible" });

    const ordered = ["AI 仍在处理上一步任务", MULTILINE_PREFIX, "已读到排队消息并完成处理"];
    const settledProbe1 = await probeMobileQueueLayout(page1, MULTILINE_PREFIX, ordered);
    const settledProbe2 = await probeMobileQueueLayout(page2, MULTILINE_PREFIX, ordered);
    assertSettledMobileProbe(settledProbe1, "本机手机页(读到后)");
    assertSettledMobileProbe(settledProbe2, "新配对手机页(读到后)");
    expect(settledProbe1.inSettledBlocksCount).toBe(1);
    expect(settledProbe2.inSettledBlocksCount).toBe(1);
  } finally {
    if (browser !== null) await browser.close();
    await server.stop();
  }
});
