// 验收测试：#625（#608 之 2）看板终端画面按视口与字号改宽度、缩放与横竖屏联动、多屏顺序、非正常关闭还原与只读守卫。
// 只测外部可观察行为：浏览器视口与滚动宽度、假 herdr-core 记录的终端尺寸、以及发往 herdr-core 的 RPC 与帧。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  HERDR_FRAME_AUTOMATIC_INPUT, HERDR_FRAME_CLOSE, HERDR_FRAME_CREDIT, HERDR_FRAME_DATA, HERDR_FRAME_RESIZE,
  HerdrFramedParser, encodeHerdrFrame,
} from "./adapters/herdr-framed-protocol.ts";
import {
  CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, mintBoardPairingCode, resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { HerdrCoreTap, NetworkCut, type AgentLook } from "./board-live-terminal-tap-test-fixture.ts";
import { eventually, holdsFor, liveScreen, waitScreenShows } from "./board-live-terminal-test-fixture.ts";
import { startServer } from "./index.ts";
import { FakeHerdrCore } from "./terminal-screen-stream-core-test-fixture.ts";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const DESKTOP_SIZE = { cols: 148, rows: 40 } as const;
const SHELL_SPEC = { address: "t1", name: "vt625-shell", cols: 148, rows: 40 } as const;
const CLAUDE_SPEC = { address: "t2", name: "vt625-claude", cols: 148, rows: 40 } as const;
const AGENT_LOOKS = new Map<string, AgentLook>([[CLAUDE_SPEC.address, { pid: 4202, app: "claude-code", command: "claude" }]]);
const MOBILE_VP = { width: 390, height: 844 } as const;
const LANDSCAPE_VP = { width: 844, height: 390 } as const;
const MEDIUM_VP = { width: 900, height: 700 } as const;
const DESKTOP_NARROW_VP = { width: 1024, height: 768 } as const;
const DESKTOP_WIDE_VP = { width: 1440, height: 900 } as const;
const FORBIDDEN_INPUT_RPC_RE = /(send|input|paste|key|write|type|put|interrupt|signal|kill)/iu;
const ALLOWED_ATTACH_KINDS = new Set<number>([HERDR_FRAME_CREDIT, HERDR_FRAME_CLOSE, HERDR_FRAME_RESIZE]);
const OverflowSchema = z.object({ doc: z.number(), body: z.number(), inner: z.number() });
const PASTE_SCRIPT = `(() => {
  const target = document.activeElement ?? document.body;
  const data = new DataTransfer();
  data.setData("text/plain", "vt625-pasted\\n");
  target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
})()`;

interface Viewport { readonly width: number; readonly height: number }
interface TapMark { readonly calls: number; readonly frames: number }
interface ResizeBoardEnv {
  readonly core: FakeHerdrCore;
  readonly tap: HerdrCoreTap;
  readonly net: NetworkCut;
  readonly openScreen: (viewport: Viewport) => Promise<{ readonly page: Page; readonly context: BrowserContext }>;
}

let sharedDistDir = "";
let sharedBrowser: Browser | null = null;

beforeAll(async () => {
  sharedDistDir = mkdtempSync(join(tmpdir(), "orca-vt625-dist-"));
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: sharedDistDir, emptyOutDir: true } });
  sharedBrowser = await chromium.launch({
    executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
    headless: true,
    args: [...CHROMIUM_LAUNCH_ARGS],
  });
});

afterAll(async () => {
  if (sharedBrowser !== null) await sharedBrowser.close();
  if (sharedDistDir.length > 0) rmSync(sharedDistDir, { recursive: true, force: true });
});

function writeRelay(dir: string, port: number): string {
  const path = join(dir, "hc-relay");
  const body = `import { connect } from "node:net"; const s = connect(${String(port)}, "127.0.0.1"); process.stdin.pipe(s); s.pipe(process.stdout);`
    + " s.on(\"error\", () => process.exit(1)); s.on(\"close\", () => process.exit(0)); process.stdin.on(\"end\", () => s.end());";
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`, { encoding: "utf8", mode: 0o755 });
  return path;
}

async function connectFakeDesktopViewer(port: number, addresses: readonly string[]): Promise<{ readonly close: () => void }> {
  const socket: Socket = connect(port, "127.0.0.1");
  let replies = 0;
  const parser = new HerdrFramedParser({
    onHelloLine: () => {
      addresses.forEach((terminal, idx) => {
        const rpc = JSON.stringify({
          jsonrpc: "2.0", id: idx + 1, method: "terminal.attach",
          params: { terminal, cols: DESKTOP_SIZE.cols, rows: DESKTOP_SIZE.rows, observe: false, resize_notifications: true },
        });
        socket.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(rpc, "utf8")));
      });
    },
    onFrame: (frame) => { if (frame.channel === 0 && frame.kind === HERDR_FRAME_DATA) replies += 1; },
    onProtocolError: () => undefined,
  });
  socket.on("data", (chunk: Buffer) => { parser.push(chunk); });
  socket.write('{"jsonrpc":"2.0","id":0,"method":"hello","params":{"framed":true}}\n');
  if (!(await eventually(() => replies >= addresses.length, 2000))) {
    socket.destroy();
    throw new Error("fake desktop viewer failed to attach");
  }
  return { close: () => { socket.destroy(); } };
}

async function withResizeBoard(run: (env: ResizeBoardEnv) => Promise<void>): Promise<void> {
  if (sharedBrowser === null) throw new Error("shared browser not initialized");
  const browser = sharedBrowser;
  const dir = mkdtempSync(join(tmpdir(), "orca-vt625-"));
  const workDir = join(dir, "work");
  mkdirSync(workDir, { recursive: true });
  const core = await FakeHerdrCore.start(workDir, [SHELL_SPEC, CLAUDE_SPEC]);
  const desktop = await connectFakeDesktopViewer(core.port, [SHELL_SPEC.address, CLAUDE_SPEC.address]);
  const tap = await HerdrCoreTap.start(core.port, AGENT_LOOKS);
  const server = await bootWithBoardClock((now) => startServer({
    boardDistDir: sharedDistDir,
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
    configOptions: {
      env: {
        ORCA_HOME: join(dir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: writeRelay(dir, tap.port),
        HC_SESSION: "orca-vt625-board", XDG_RUNTIME_DIR: join(dir, "xdg-rt"), XDG_DATA_HOME: join(dir, "xdg-data"),
      },
      homeDir: "/home/dev",
    },
    now,
  }));
  const net = await NetworkCut.start(server.port);
  const contexts: BrowserContext[] = [];
  const openScreen = async (viewport: Viewport): Promise<{ readonly page: Page; readonly context: BrowserContext }> => {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: "zh-CN" });
    contexts.push(context);
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${String(net.port)}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
    await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible" });
    return { page, context };
  };
  try {
    await run({ core, tap, net, openScreen });
  } finally {
    await Promise.all(contexts.map((ctx) => ctx.close()));
    desktop.close();
    await server.stop();
    await net.close();
    await tap.close();
    await core.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function openPlainFromList(page: Page, name: string): Promise<void> {
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  await list.waitFor({ state: "visible" });
  const collapsed = list.locator('[data-testid^="project-row-"] [aria-expanded="false"]').first();
  if ((await collapsed.count()) > 0) await collapsed.click();
  const toggle = list.locator('[data-testid^="plain-terminals-toggle-"]').first();
  await toggle.waitFor({ state: "visible" });
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  await list.getByRole("button", { name: `查看终端 ${name} 的画面` }).click();
}

async function leaveMobileTerminalViaDrawer(page: Page, toAgentAddress?: string): Promise<void> {
  const trigger = page.getByTestId("mobile-drawer-trigger");
  await trigger.waitFor({ state: "visible" });
  await trigger.click();
  const drawer = page.getByTestId("mobile-drawer-content");
  await drawer.waitFor({ state: "visible" });
  await (toAgentAddress !== undefined ? drawer.getByTestId(`agent-open-m1:${toAgentAddress}`) : drawer.getByTestId("devices-open-button")).click();
  await page.getByTestId("terminal-screen-view").waitFor({ state: "hidden" });
}

async function readOverflow(page: Page): Promise<{ readonly doc: number; readonly body: number; readonly inner: number }> {
  return OverflowSchema.parse(await page.evaluate("({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, inner: window.innerWidth })"));
}

async function setDocumentVisibility(page: Page, nextState: "hidden" | "visible"): Promise<void> {
  const hiddenFlag = nextState === "hidden" ? "true" : "false";
  await page.evaluate(`(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => ${JSON.stringify(nextState)} });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => ${hiddenFlag} });
    document.dispatchEvent(new Event("visibilitychange"));
  })()`);
}

function forbiddenInputSince(tap: HerdrCoreTap, from: TapMark): string[] {
  const calls = tap.calls.slice(from.calls).filter((c) => FORBIDDEN_INPUT_RPC_RE.test(c.method.replace(/^terminal\./u, ""))).map((c) => `rpc ${c.method}`);
  const frames = tap.frames.slice(from.frames).filter((f) => f.channel !== 0 && !ALLOWED_ATTACH_KINDS.has(f.kind)).map((f) => `frame kind=${String(f.kind)} channel=${String(f.channel)}`);
  return [...calls, ...frames];
}

const isMobileCols = (cols: number): boolean => cols >= 20 && cols <= 65;
const isDesktopSize = (core: FakeHerdrCore, address: string): boolean => {
  const s = core.size(address);
  return s.cols === DESKTOP_SIZE.cols && s.rows === DESKTOP_SIZE.rows;
};

async function openShellAndWaitMobile(core: FakeHerdrCore, page: Page, marker: string): Promise<boolean> {
  core.write(SHELL_SPEC.address, `${marker}\r\n`);
  await openPlainFromList(page, SHELL_SPEC.name);
  await waitScreenShows(page, marker, 3000);
  return eventually(() => isMobileCols(core.size(SHELL_SPEC.address).cols), 2000);
}

it("第 2 条：390×844 打开普通终端和对话页终端画面，列数变为手机宽度（20–65）且零横向滚动，关闭后还原回 148×40", async () => {
  await withResizeBoard(async ({ core, openScreen }) => {
    const { page } = await openScreen(MOBILE_VP);
    expect(await openShellAndWaitMobile(core, page, "vt625-shell-ready")).toBe(true);
    expect(core.size(SHELL_SPEC.address).cols).toBeLessThan(DESKTOP_SIZE.cols);
    const shellOverflow = await readOverflow(page);
    expect(shellOverflow.doc).toBeLessThanOrEqual(shellOverflow.inner);
    expect(shellOverflow.body).toBeLessThanOrEqual(shellOverflow.inner);
    await leaveMobileTerminalViaDrawer(page, CLAUDE_SPEC.address);
    expect(await eventually(() => isDesktopSize(core, SHELL_SPEC.address), 2000)).toBe(true);

    core.write(CLAUDE_SPEC.address, "vt625-claude-ready\r\n");
    await page.getByTestId("conversation-menu-trigger").click();
    await page.getByTestId("conversation-menu-terminal").click();
    await waitScreenShows(page, "vt625-claude-ready", 3000);
    expect(await eventually(() => isMobileCols(core.size(CLAUDE_SPEC.address).cols), 2000)).toBe(true);
    const agentOverflow = await readOverflow(page);
    expect(agentOverflow.doc).toBeLessThanOrEqual(agentOverflow.inner);
    expect(agentOverflow.body).toBeLessThanOrEqual(agentOverflow.inner);
    await page.getByTestId("conversation-subpage-back").click();
    expect(await eventually(() => isDesktopSize(core, CLAUDE_SPEC.address), 2000)).toBe(true);
  });
});

it("第 3 条：手机 390×844 转横屏 844×390、以及桌面 1024×768 拉宽到 1440×900，2 秒内终端列数自动增大且横屏零横向滚动", async () => {
  await withResizeBoard(async ({ core, openScreen }) => {
    const mobile = await openScreen(MOBILE_VP);
    expect(await openShellAndWaitMobile(core, mobile.page, "vt625-rotate-ready")).toBe(true);
    const portraitCols = core.size(SHELL_SPEC.address).cols;
    await mobile.page.setViewportSize(LANDSCAPE_VP);
    expect(await eventually(() => core.size(SHELL_SPEC.address).cols > portraitCols, 2000)).toBe(true);
    const landscapeOverflow = await readOverflow(mobile.page);
    expect(landscapeOverflow.doc).toBeLessThanOrEqual(landscapeOverflow.inner);
    expect(landscapeOverflow.body).toBeLessThanOrEqual(landscapeOverflow.inner);
    await mobile.context.close();
    expect(await eventually(() => isDesktopSize(core, SHELL_SPEC.address), 2000)).toBe(true);

    const desktop = await openScreen(DESKTOP_NARROW_VP);
    await openPlainFromList(desktop.page, SHELL_SPEC.name);
    await waitScreenShows(desktop.page, "vt625-rotate-ready", 3000);
    expect(await eventually(() => core.size(SHELL_SPEC.address).cols < DESKTOP_SIZE.cols, 2000)).toBe(true);
    const narrowDesktopCols = core.size(SHELL_SPEC.address).cols;
    await desktop.page.setViewportSize(DESKTOP_WIDE_VP);
    expect(await eventually(() => core.size(SHELL_SPEC.address).cols > narrowDesktopCols, 2000)).toBe(true);
  });
});

it("第 4 条：两块独立屏幕（390×844 与 900×700）先后打开同一终端，后打开说了算；先关第 2 块还原第 1 块，全关还原回 148×40", async () => {
  await withResizeBoard(async ({ core, openScreen }) => {
    const screen1 = await openScreen(MOBILE_VP);
    const screen2 = await openScreen(MEDIUM_VP);
    expect(await openShellAndWaitMobile(core, screen1.page, "vt625-multi-ready")).toBe(true);
    const size1 = core.size(SHELL_SPEC.address);

    await openPlainFromList(screen2.page, SHELL_SPEC.name);
    await waitScreenShows(screen2.page, "vt625-multi-ready", 3000);
    expect(await eventually(() => core.size(SHELL_SPEC.address).cols > size1.cols, 2000)).toBe(true);

    await leaveMobileTerminalViaDrawer(screen2.page);
    expect(await eventually(() => {
      const cur = core.size(SHELL_SPEC.address);
      return cur.cols === size1.cols && cur.rows === size1.rows;
    }, 2000)).toBe(true);

    await leaveMobileTerminalViaDrawer(screen1.page);
    expect(await eventually(() => isDesktopSize(core, SHELL_SPEC.address), 2000)).toBe(true);
  });
});

it("第 5 条：锁屏/页面隐藏后还原 148×40 且恢复可见自动重连适配；直接关页和断网后均在 2 秒内还原回 148×40", async () => {
  await withResizeBoard(async ({ core, net, openScreen }) => {
    const first = await openScreen(MOBILE_VP);
    expect(await openShellAndWaitMobile(core, first.page, "vt625-lifecycle-ready")).toBe(true);

    await setDocumentVisibility(first.page, "hidden");
    expect(await eventually(() => isDesktopSize(core, SHELL_SPEC.address), 2000)).toBe(true);

    await setDocumentVisibility(first.page, "visible");
    expect(await eventually(() => isMobileCols(core.size(SHELL_SPEC.address).cols), 3000)).toBe(true);
    core.write(SHELL_SPEC.address, "vt625-after-visible\r\n");
    await waitScreenShows(first.page, "vt625-after-visible", 3000);

    await first.page.close();
    expect(await eventually(() => isDesktopSize(core, SHELL_SPEC.address), 2000)).toBe(true);

    const second = await openScreen(MOBILE_VP);
    expect(await openShellAndWaitMobile(core, second.page, "vt625-net-cut-ready")).toBe(true);
    net.cut();
    expect(await eventually(() => isDesktopSize(core, SHELL_SPEC.address), 2000)).toBe(true);
  });
});

it("第 6 条（随 #765 同步）：正常接上模式下在画面内点击、打字、回车、Ctrl+C、方向键、输入法上屏、粘贴，仅走附着通道 DATA(kind=0) 帧，零输入类 RPC 且零 AUTOMATIC_INPUT(kind=6) 帧", async () => {
  await withResizeBoard(async ({ core, tap, openScreen }) => {
    const { page } = await openScreen(MOBILE_VP);
    const mark = tap.mark();
    expect(await openShellAndWaitMobile(core, page, "vt625-guard-ready")).toBe(true);
    expect(forbiddenInputSince(tap, mark), "未打字时零输入帧与零输入 RPC").toEqual([]);
    await liveScreen(page).click();
    await page.keyboard.type("echo vt625-typed");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Control+c");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.insertText("vt625-ime-text");
    await page.evaluate(PASTE_SCRIPT);
    expect(await eventually(() => forbiddenInputSince(tap, mark).some((e) => e.startsWith("frame kind=0 ")), 2000)).toBe(true);
    expect(await holdsFor(() => forbiddenInputSince(tap, mark).every((e) => e.startsWith("frame kind=0 ")), 400)).toBe(true);
    await leaveMobileTerminalViaDrawer(page);
    expect(await eventually(() => isDesktopSize(core, SHELL_SPEC.address), 2000)).toBe(true);
    expect(forbiddenInputSince(tap, mark).filter((e) => !e.startsWith("frame kind=0 "))).toEqual([]);
  });
});

it("第 6 条（反例自检）：抓帧守卫能准确识别假造的输入 RPC、DATA(kind=0) 与 AUTOMATIC_INPUT(kind=6) 帧，同时放行合法 RESIZE(kind=3) 帧", async () => {
  const core = await FakeHerdrCore.start(tmpdir(), [SHELL_SPEC]);
  const tap = await HerdrCoreTap.start(core.port, new Map());
  try {
    const mark = tap.mark();
    const socket = connect(tap.port, "127.0.0.1");
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { framed: true } })}\n`);
    socket.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "terminal.send", params: { terminal: "t1", text: "x" } }))));
    socket.write(encodeHerdrFrame(5, HERDR_FRAME_DATA, Buffer.from("typed")));
    socket.write(encodeHerdrFrame(5, HERDR_FRAME_AUTOMATIC_INPUT, Buffer.from("auto")));
    socket.write(encodeHerdrFrame(5, HERDR_FRAME_RESIZE, Buffer.from([48, 0, 28, 0])));
    expect(await eventually(() => forbiddenInputSince(tap, mark).length >= 3, 2000)).toBe(true);
    expect(forbiddenInputSince(tap, mark)).toEqual(["rpc terminal.send", "frame kind=0 channel=5", "frame kind=6 channel=5"]);
    socket.destroy();
  } finally {
    await tap.close();
    await core.close();
  }
});
