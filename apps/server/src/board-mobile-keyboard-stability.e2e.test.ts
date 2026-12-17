import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type ClientRequest, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { build as viteBuild } from "vite";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { fakeHcExecResult } from "./adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientHandlers, HerdrClientPort, HerdrTerminal } from "./adapters/herdr-types.ts";
import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, expandCollapsedProjects, mintBoardPairingCode, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #672 验收测试（第 1–4 条）：iPhone 独立窗口键盘开着时状态变化、追加消息、提示行消失、断线重连与 100vh 场景下的输入框定位稳定性。
const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const MOBILE = { width: 390, height: 844 } as const;
const SAFE_TOP_PX = 59, SAFE_BOTTOM_PX = 34, KEYBOARD_HEIGHT = 520, KEYBOARD_BOTTOM_OFFSET = MOBILE.height - KEYBOARD_HEIGHT;
const AGENT_NAME = "claude-kb", INITIAL_REPLY_MARK = "KB_672_INITIAL_REPLY";

const GeometrySchema = z.object({
  shellTop: z.number(), shellBottom: z.number(), shellHeight: z.number(),
  hasKeyboardOpenClass: z.boolean(), hasOfflineClass: z.boolean(),
  composerPaddingBottom: z.number(), hintVisible: z.boolean(),
  textareaTop: z.number(), textareaBottom: z.number(), sendBottom: z.number(),
  lastBottom: z.number(), scrollY: z.number(), viewportHeight: z.number(),
});
type KeyboardGeometry = z.infer<typeof GeometrySchema>;
const ViewportMetaSchema = z.array(z.string());

interface KeyboardBoardHarness {
  readonly page: Page; readonly appendAiReply: (text: string) => void;
  readonly transitionStatus: (state: "working" | "done") => Promise<void>; readonly setStreamOffline: (offline: boolean) => void;
}
let sharedBuildRoot = "", sharedBoardDist = "", sharedBrowser: Browser | null = null;

beforeAll(async () => {
  sharedBuildRoot = mkdtempSync(join(tmpdir(), "orca-board-keyboard-672-dist-"));
  sharedBoardDist = join(sharedBuildRoot, "board-dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: sharedBoardDist, emptyOutDir: true } });
  sharedBrowser = await chromium.launch({ executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }), headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
});

afterAll(async () => {
  if (sharedBrowser !== null) await sharedBrowser.close();
  if (sharedBuildRoot !== "") rmSync(sharedBuildRoot, { recursive: true, force: true });
});

function buildInitialConversation(): string {
  const lines = [
    { type: "user", timestamp: "2026-12-16T08:00:01.000Z", message: { content: "Check the keyboard layout." } },
    { type: "assistant", timestamp: "2026-12-16T08:00:02.000Z", message: { content: [{ type: "text", text: `${INITIAL_REPLY_MARK} working on the update.` }] } },
  ];
  return `${lines.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function createMutableHerdrClient(workDir: string): { readonly client: HerdrClientPort; readonly transitionStatus: (state: "working" | "done") => Promise<void> } {
  const createdMs = Date.parse("2026-12-16T07:59:00.000Z");
  let terminal: HerdrTerminal = {
    address: "t1", name: AGENT_NAME, labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
    created_ms: createdMs, status_ms: createdMs + 1_000, title: "", turn: 1, reported: true, pid: process.pid,
    status: { state: "working", app: "claude-code" }, foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  };
  let handlersRef: HerdrClientHandlers | null = null;
  let seq = 1;
  const client: HerdrClientPort = {
    start: async (handlers) => { handlersRef = handlers; await handlers.onSnapshot({ source: "initial", seq, terminals: [terminal], machines: [] }); },
    listTerminals: () => Promise.resolve({ terminals: [terminal], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]), execOnMachine: () => Promise.resolve(fakeHcExecResult()), isConnected: () => true, close: () => Promise.resolve(),
  };
  const transitionStatus = async (nextState: "working" | "done"): Promise<void> => {
    seq += 1;
    const nextTurn = terminal.status?.state === "working" && nextState === "done" ? terminal.turn + 1 : terminal.turn;
    terminal = { ...terminal, turn: nextTurn, status: { state: nextState, app: "claude-code" }, status_ms: createdMs + seq * 1_000 };
    if (handlersRef !== null) await handlersRef.onEvent({ seq, type: "status", terminal: "t1", data: { status: terminal.status, reported: true, status_ms: terminal.status_ms } });
  };
  return { client, transitionStatus };
}

async function createStreamProxy(targetBaseUrl: string): Promise<{
  readonly baseUrl: string; readonly setOffline: (offline: boolean) => void; readonly close: () => Promise<void>;
}> {
  const target = new URL(targetBaseUrl);
  const activeStreams = new Set<{ readonly up: ClientRequest; readonly down: ServerResponse }>();
  let offline = false;
  const server: Server = createServer((req, res) => {
    const isEventStream = (req.url ?? "").includes("/events");
    if (offline && isEventStream) { res.writeHead(503).end(); return; }
    const up = httpRequest({ hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    });
    const entry = { up, down: res };
    if (isEventStream) activeStreams.add(entry);
    const cleanup = (): void => { activeStreams.delete(entry); };
    up.on("error", () => { cleanup(); if (!res.destroyed) res.destroy(); });
    res.on("close", () => { cleanup(); if (!up.destroyed) up.destroy(); });
    req.pipe(up);
  });
  await new Promise<void>((resolveListen) => { server.listen(0, "127.0.0.1", resolveListen); });
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("proxy bind failed");
  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
    setOffline: (next) => { offline = next; if (next) for (const s of [...activeStreams]) { s.up.destroy(); s.down.destroy(); } },
    close: () => new Promise<void>((done) => { for (const s of [...activeStreams]) { s.up.destroy(); s.down.destroy(); } server.close(() => { done(); }); }),
  };
}

async function withKeyboardBoard(run: (harness: KeyboardBoardHarness) => Promise<void>): Promise<void> {
  if (sharedBrowser === null) throw new Error("shared browser not initialized");
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-keyboard-672-"));
  const workDir = join(rootDir, "demo-repo");
  mkdirSync(workDir, { recursive: true });
  const convFile = join(rootDir, "sess-kb-672.jsonl");
  writeFileSync(convFile, buildInitialConversation(), "utf8");
  const herdr = createMutableHerdrClient(workDir);
  const sessionLocator: SessionLocatorPort = {
    locate: (target) => Promise.resolve(target.rootPid === process.pid
      ? { kind: "located", session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("sess-kb-672"), filePath: convFile, fullFilePath: null, fileExists: true } }
      : { kind: "empty" }),
  };
  let server: RunningServer | null = null;
  let proxy: Awaited<ReturnType<typeof createStreamProxy>> | null = null;
  const context = await sharedBrowser.newContext({ viewport: { ...MOBILE }, deviceScaleFactor: 1, locale: "zh-CN" });
  try {
    const env = { ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", HC_SESSION: "isolated-board-keyboard-e2e-672", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data") };
    server = await bootWithBoardClock((now) => startServer({ boardDistDir: sharedBoardDist, configOptions: { env }, herdrClient: herdr.client, sessionLocator, now }));
    proxy = await createStreamProxy(server.baseUrl);
    const page = await context.newPage();
    await page.goto(`${proxy.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
    await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 8_000 });
    await expandCollapsedProjects(page);
    await page.getByText(AGENT_NAME, { exact: true }).first().click();
    await page.getByTestId("conversation-view").getByText(INITIAL_REPLY_MARK).waitFor({ state: "visible", timeout: 8_000 });
    await page.evaluate(`(() => { document.documentElement.style.setProperty("--space-safe-top", "${String(SAFE_TOP_PX)}px"); document.documentElement.style.setProperty("--space-safe-bottom", "${String(SAFE_BOTTOM_PX)}px"); })()`);
    await settleFrames(page);
    let replyCount = 0;
    const appendAiReply = (text: string): void => {
      replyCount += 1;
      const ts = new Date(Date.parse("2026-12-16T08:01:00.000Z") + replyCount * 1_000).toISOString();
      appendFileSync(convFile, `${JSON.stringify({ type: "assistant", timestamp: ts, message: { content: [{ type: "text", text }] } })}\n`, "utf8");
    };
    await run({ page, appendAiReply, transitionStatus: herdr.transitionStatus, setStreamOffline: proxy.setOffline });
  } finally {
    await context.close();
    if (proxy !== null) await proxy.close();
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

async function setVisualViewport(page: Page, options: { readonly height: number; readonly offsetTop: number; readonly scale?: number; readonly emitEvents: boolean; readonly innerHeight?: number }): Promise<void> {
  const scale = options.scale ?? 1, innerHeightExpr = options.innerHeight !== undefined ? String(options.innerHeight) : "null";
  await page.evaluate(`(() => {
    const vv = window.visualViewport;
    if (vv === null || vv === undefined) throw new Error("missing window.visualViewport");
    let st = window.__orcaKbVvState;
    if (st === undefined) {
      st = { height: window.innerHeight, offsetTop: 0, scale: 1, innerHeight: null, nativeInnerHeight: window.innerHeight };
      window.__orcaKbVvState = st;
      Object.defineProperty(vv, "height", { configurable: true, get: () => st.height });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => st.offsetTop });
      Object.defineProperty(vv, "pageTop", { configurable: true, get: () => st.offsetTop });
      Object.defineProperty(vv, "scale", { configurable: true, get: () => st.scale });
      Object.defineProperty(window, "innerHeight", { configurable: true, get: () => st.innerHeight ?? st.nativeInnerHeight });
    }
    st.height = ${String(options.height)}; st.offsetTop = ${String(options.offsetTop)}; st.scale = ${String(scale)}; st.innerHeight = ${innerHeightExpr};
    if (${options.emitEvents ? "true" : "false"}) { vv.dispatchEvent(new Event("resize")); vv.dispatchEvent(new Event("scroll")); }
  })()`);
  await settleFrames(page);
}

async function readGeometry(page: Page): Promise<KeyboardGeometry> {
  await settleFrames(page);
  return GeometrySchema.parse(await page.evaluate(`(() => {
    const shell = document.querySelector(".board-shell"), composer = document.querySelector(".message-composer");
    const ta = document.querySelector('[data-testid="composer-textarea"]'), send = document.querySelector('[data-testid="composer-send-button"], [data-testid="stop-agent-button"]');
    if (shell === null || composer === null || ta === null || send === null) throw new Error("missing board keyboard geometry nodes");
    const sr = shell.getBoundingClientRect(), tr = ta.getBoundingClientRect(), br = send.getBoundingClientRect();
    const cap = ta.closest(".composer-capsule"), cr = cap !== null ? cap.getBoundingClientRect() : tr;
    const hint = document.querySelector('[data-testid="composer-working-hint"]'), hr = hint !== null ? hint.getBoundingClientRect() : null;
    const hintVisible = hr !== null && hr.width > 0 && hr.height > 0;
    return {
      shellTop: sr.top, shellBottom: sr.bottom, shellHeight: sr.height,
      hasKeyboardOpenClass: shell.classList.contains("board-shell--keyboard-open"), hasOfflineClass: shell.classList.contains("board-shell--offline"),
      composerPaddingBottom: Number.parseFloat(getComputedStyle(composer).paddingBottom) || 0,
      hintVisible, textareaTop: tr.top, textareaBottom: tr.bottom, sendBottom: br.bottom,
      lastBottom: Math.max(cr.bottom, tr.bottom, br.bottom, hintVisible ? hr.bottom : 0), scrollY: window.scrollY, viewportHeight: window.innerHeight,
    };
  })()`));
}

function expectComposerInsideVisibleViewport(geo: KeyboardGeometry, offsetTop: number, height: number, label: string): void {
  const maxBottom = offsetTop + height + 1;
  expect.soft(geo.shellHeight, `${label}：外壳高度（${geo.shellHeight.toFixed(1)}px）不超出可见视口 ${String(height)}px`).toBeLessThanOrEqual(height + 2);
  expect.soft(geo.shellBottom, `${label}：外壳底边（${geo.shellBottom.toFixed(1)}px）不超出可见视口底边`).toBeLessThanOrEqual(offsetTop + height + 2);
  expect.soft(geo.textareaTop, `${label}：输入框顶边（${geo.textareaTop.toFixed(1)}px）≥ offsetTop`).toBeGreaterThanOrEqual(offsetTop - 0.5);
  expect.soft(geo.textareaBottom, `${label}：输入框底边（${geo.textareaBottom.toFixed(1)}px）≤ ${String(maxBottom)}px`).toBeLessThanOrEqual(maxBottom);
  expect.soft(geo.sendBottom, `${label}：发送按钮底边（${geo.sendBottom.toFixed(1)}px）≤ ${String(maxBottom)}px`).toBeLessThanOrEqual(maxBottom);
}

it("#672 验收第 1(a) 条：键盘开着时不再发 visualViewport 事件，AI 状态变为 new_reply、追加回复且 offsetTop 回落时输入框仍贴在可见区内", async () => {
  await withKeyboardBoard(async ({ page, appendAiReply, transitionStatus }) => {
    await page.getByTestId("stop-agent-button").waitFor({ state: "visible", timeout: 5_000 });
    await page.getByTestId("composer-textarea").click();

    // 情形 1：offsetTop = 0，状态从 working 变为 new_reply、追加新回复，不再发 visualViewport 事件
    await setVisualViewport(page, { height: KEYBOARD_HEIGHT, offsetTop: 0, emitEvents: true });
    appendAiReply("KB_672_REPLY_OFFSET_ZERO");
    await transitionStatus("done");
    await page.getByText("KB_672_REPLY_OFFSET_ZERO").waitFor({ state: "visible", timeout: 5_000 });
    await page.getByTestId("composer-send-button").waitFor({ state: "visible", timeout: 5_000 });
    const afterZero = await readGeometry(page);
    expect.soft(afterZero.hintVisible, "offsetTop=0 场景不渲染底部 working 提示行").toBe(false);
    expectComposerInsideVisibleViewport(afterZero, 0, KEYBOARD_HEIGHT, "offsetTop=0 状态切换后");

    // 情形 2：iOS 将视口推至底部 offsetTop = 324，随后 offsetTop 静默回落至 0 且不再发 visualViewport 事件，同时状态变 new_reply 并追加回复
    await transitionStatus("working");
    await page.getByTestId("stop-agent-button").waitFor({ state: "visible", timeout: 5_000 });
    await setVisualViewport(page, { height: KEYBOARD_HEIGHT, offsetTop: KEYBOARD_BOTTOM_OFFSET, emitEvents: true });
    const pushedGeo = await readGeometry(page);
    expectComposerInsideVisibleViewport(pushedGeo, KEYBOARD_BOTTOM_OFFSET, KEYBOARD_HEIGHT, "offsetTop=324 初始推至底部");

    await setVisualViewport(page, { height: KEYBOARD_HEIGHT, offsetTop: 0, emitEvents: false });
    appendAiReply("KB_672_REPLY_OFFSET_RESET");
    await transitionStatus("done");
    await page.getByText("KB_672_REPLY_OFFSET_RESET").waitFor({ state: "visible", timeout: 5_000 });
    await page.getByTestId("composer-send-button").waitFor({ state: "visible", timeout: 5_000 });
    await page.evaluate('window.dispatchEvent(new Event("scroll"))');
    const afterReset = await readGeometry(page);
    expect.soft(afterReset.hintVisible, "offsetTop=324 回落场景不渲染底部 working 提示行").toBe(false);
    expectComposerInsideVisibleViewport(afterReset, 0, KEYBOARD_HEIGHT, "offsetTop=324 回落至 0 且无新 visualViewport 事件后");
  });
});

it("#672 验收第 1(b) 条：键盘开着期间断线重连切换 board-shell--offline 时，不丢失 board-shell--keyboard-open 且底部不恢复多余安全区留白", async () => {
  await withKeyboardBoard(async ({ page, setStreamOffline }) => {
    await page.getByTestId("composer-textarea").click();
    await setVisualViewport(page, { height: KEYBOARD_HEIGHT, offsetTop: 0, emitEvents: true });
    const before = await readGeometry(page);
    expect.soft(before.hasKeyboardOpenClass, "断线前外壳带有 board-shell--keyboard-open").toBe(true);
    expect.soft(before.composerPaddingBottom, "断线前底部不包含 34px 安全区留白").toBeLessThanOrEqual(16);

    // 不再发 visualViewport 事件，断开 SSE 使 React 切换 board-shell--offline
    setStreamOffline(true);
    await page.locator(".board-shell.board-shell--offline").waitFor({ state: "attached", timeout: 8_000 });
    const offlineGeo = await readGeometry(page);
    expect.soft(offlineGeo.hasOfflineClass, "断线期间外壳已切至 board-shell--offline").toBe(true);
    expect.soft(offlineGeo.hasKeyboardOpenClass, "断线切换 className 后仍保留 board-shell--keyboard-open").toBe(true);
    expect.soft(offlineGeo.composerPaddingBottom, `断线期间底部留白（${offlineGeo.composerPaddingBottom.toFixed(1)}px）不恢复 34px 安全区`).toBeLessThanOrEqual(16);
    expectComposerInsideVisibleViewport(offlineGeo, 0, KEYBOARD_HEIGHT, "断线切换 board-shell--offline 后");

    // 恢复 SSE 自动重连，React 再次重写 className 移除 board-shell--offline
    setStreamOffline(false);
    await page.locator(".board-shell:not(.board-shell--offline)").waitFor({ state: "attached", timeout: 8_000 });
    const reconnectedGeo = await readGeometry(page);
    expect.soft(reconnectedGeo.hasKeyboardOpenClass, "重连恢复后仍保留 board-shell--keyboard-open").toBe(true);
    expect.soft(reconnectedGeo.composerPaddingBottom, `重连恢复后底部留白（${reconnectedGeo.composerPaddingBottom.toFixed(1)}px）不恢复 34px 安全区`).toBeLessThanOrEqual(16);
    expectComposerInsideVisibleViewport(reconnectedGeo, 0, KEYBOARD_HEIGHT, "重连恢复后");
  });
});

it("#672 验收第 1(c) 条：聚焦输入框时若 visualViewport.height 已缩至 520 但未再收到 visualViewport 事件，外壳与输入框同步进入可见视口内", async () => {
  await withKeyboardBoard(async ({ page }) => {
    await setVisualViewport(page, { height: KEYBOARD_HEIGHT, offsetTop: 0, emitEvents: false });
    await page.getByTestId("composer-textarea").click();
    const focusedGeo = await readGeometry(page);
    expect.soft(focusedGeo.hasKeyboardOpenClass, "聚焦后同步进入 keyboard-open 状态").toBe(true);
    expectComposerInsideVisibleViewport(focusedGeo, 0, KEYBOARD_HEIGHT, "无新 visualViewport 事件时聚焦输入框后");
  });
});

it("#672 验收第 2 条：独立窗口 CSS 100vh（844px）大于 visualViewport（520px）且 window.innerHeight 等于 520 时，外壳仍收缩至可见视口高度", async () => {
  await withKeyboardBoard(async ({ page }) => {
    await page.getByTestId("composer-textarea").click();
    await setVisualViewport(page, { height: KEYBOARD_HEIGHT, offsetTop: 0, innerHeight: KEYBOARD_HEIGHT, emitEvents: true });
    const geo = await readGeometry(page);
    expect.soft(geo.hasKeyboardOpenClass, "innerHeight===visualViewport.height 但 CSS 视口为 844px 时保持 keyboard-open").toBe(true);
    expectComposerInsideVisibleViewport(geo, 0, KEYBOARD_HEIGHT, "innerHeight 等于 visualViewport.height 场景");
  });
});

it("#672 验收第 3 与第 4 条：键盘收起恢复原样与底部安全区留白、双指放大退让不强行锁高、不锁缩放且按决定 #79 移除底部 working 提示行", async () => {
  await withKeyboardBoard(async ({ page }) => {
    const metaContents = ViewportMetaSchema.parse(await page.evaluate(`(() => [...document.querySelectorAll('meta[name="viewport" i]')].map((el) => el.getAttribute("content") ?? ""))()`));
    expect(metaContents.length, "页面存在 <meta name=\"viewport\">").toBeGreaterThanOrEqual(1);
    for (const content of metaContents) {
      expect.soft(content, "保留 viewport-fit=cover").toMatch(/\bviewport-fit\s*=\s*cover\b/iu);
      expect.soft(content, "不含 maximum-scale").not.toMatch(/maximum-scale/iu);
      expect.soft(content, "不含 user-scalable=no/0").not.toMatch(/user-scalable\s*=\s*(?:no|0)\b/iu);
    }

    const initialGeo = await readGeometry(page);
    expect.soft(initialGeo.hintVisible, "按决定 #79 不再渲染 composer-working-hint").toBe(false);

    await page.getByTestId("composer-textarea").click();
    await setVisualViewport(page, { height: KEYBOARD_HEIGHT, offsetTop: KEYBOARD_BOTTOM_OFFSET, emitEvents: true });

    // 双指放大（scale > 1.01）时照旧退让
    await setVisualViewport(page, { height: 422, offsetTop: 80, scale: 1.5, emitEvents: true });
    const zoomedGeo = await readGeometry(page);
    expect.soft(zoomedGeo.hasKeyboardOpenClass, "双指放大期间退让移除 board-shell--keyboard-open").toBe(false);
    expect.soft(zoomedGeo.shellHeight, "双指放大期间不强行把外壳压到 422px").toBeGreaterThan(500);

    // 恢复缩放并收起键盘
    await page.evaluate("if (document.activeElement instanceof HTMLElement) document.activeElement.blur()");
    await setVisualViewport(page, { height: MOBILE.height, offsetTop: 0, scale: 1, emitEvents: true });
    const closedGeo = await readGeometry(page);
    const closedGap = closedGeo.viewportHeight - closedGeo.lastBottom;
    expect.soft(Math.abs(closedGeo.shellHeight - MOBILE.height), "键盘收起后外壳高度恢复 844px").toBeLessThanOrEqual(2);
    expect.soft(closedGeo.scrollY, "键盘收起后文档滚动位置归零").toBeLessThanOrEqual(1);
    expect.soft(closedGeo.hasKeyboardOpenClass, "键盘收起后移除 board-shell--keyboard-open").toBe(false);
    expect.soft(closedGap, `键盘收起后底部留白（${closedGap.toFixed(1)}px）在 [34px, 50px]`).toBeGreaterThanOrEqual(SAFE_BOTTOM_PX - 0.5);
    expect.soft(closedGap, `键盘收起后底部留白（${closedGap.toFixed(1)}px）不超过 50px`).toBeLessThanOrEqual(SAFE_BOTTOM_PX + 16 + 0.5);
  });
});
