import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type BrowserContextOptions, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { z } from "zod";
import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, mintBoardPairingCode, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { HerdrCoreTap, type AgentLook } from "./board-live-terminal-tap-test-fixture.ts";
import { eventually, holdsFor, waitScreenShows } from "./board-live-terminal-test-fixture.ts";
import { startServer } from "./index.ts";
import { FakeHerdrCore } from "./terminal-screen-stream-core-test-fixture.ts";
import { TerminalInputRecorder } from "./terminal-input-recorder-test-fixture.ts";

// One isolated board for the #765 terminal-input browser tests: a freshly built board, a real backend with its own
// ORCA_HOME and HC_SESSION, and the fake herdr-core behind two loopback proxies — HerdrCoreTap (RPC and frame kinds,
// makes two terminals look like AI agents) and TerminalInputRecorder (the bytes typed into each terminal).
// "phone" is a 390×844 touch screen (hasTouch, isMobile); "desktop" is 1280×800 with a mouse and clipboard access.
// Nothing here touches a real herdr-core or board.
const BOARD_DIR = resolve(import.meta.dirname, "../../board");
export const PHONE = { width: 390, height: 844 } as const;
const DESKTOP = { width: 1280, height: 800 } as const;
/** Visible height of the phone screen while the soft keyboard is up. */
export const KEYBOARD_VIEWPORT_HEIGHT = 520;

export const SHELL = { address: "t1", name: "ti765-shell", cols: 100, rows: 30 } as const;
export const CLAUDE = { address: "t2", name: "ti765-claude", cols: 100, rows: 30 } as const;
export const FALLBACK = { address: "t3", name: "ti765-fallback", cols: 100, rows: 30 } as const;
const FALLBACK_PID = 4765;
const LOOKS = new Map<string, AgentLook>([
  [CLAUDE.address, { pid: 4764, app: "claude-code", command: "claude" }],
  [FALLBACK.address, { pid: FALLBACK_PID, app: "claude-code", command: "claude" }],
]);

type InputDevice = "phone" | "desktop";

export interface InputBoard {
  readonly device: InputDevice;
  readonly core: FakeHerdrCore;
  readonly tap: HerdrCoreTap;
  readonly recorder: TerminalInputRecorder;
  readonly page: Page;
  /** Uncaught exceptions thrown in the page. */
  readonly pageErrors: string[];
}

const CONTEXTS: Readonly<Record<InputDevice, BrowserContextOptions>> = {
  phone: { viewport: { ...PHONE }, hasTouch: true, isMobile: true, deviceScaleFactor: 1, locale: "zh-CN" },
  desktop: { viewport: { ...DESKTOP }, deviceScaleFactor: 1, locale: "zh-CN", permissions: ["clipboard-read", "clipboard-write"] },
};

/** An `hc` stand-in for the backend: every `hc connect` becomes a plain TCP pipe to `port`. */
function hcPipeTo(dir: string, port: number): string {
  const script = [
    "#!/usr/bin/env node",
    'import { connect } from "node:net";',
    `const link = connect(${String(port)}, "127.0.0.1");`,
    "process.stdin.pipe(link);",
    "link.pipe(process.stdout);",
    'link.on("error", () => process.exit(1));',
    'link.on("close", () => process.exit(0));',
    'process.stdin.on("end", () => link.end());',
  ].join("\n");
  const path = join(dir, "hc-pipe");
  writeFileSync(path, `${script}\n`, { encoding: "utf8", mode: 0o755 });
  return path;
}

/** Runs `run` against a fresh isolated board on `device`; everything is torn down afterwards. */
export async function withInputBoard(device: InputDevice, run: (board: InputBoard) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-ti765-")));
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  const dist = join(root, "board-dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: dist, emptyOutDir: true } });
  const core = await FakeHerdrCore.start(work, [SHELL, CLAUDE, FALLBACK]);
  const recorder = await TerminalInputRecorder.start(core.port);
  const tap = await HerdrCoreTap.start(recorder.port, LOOKS);
  const env = {
    ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: hcPipeTo(root, tap.port), HC_SESSION: "orca-ti765-board",
    XDG_RUNTIME_DIR: join(root, "xdg-rt"), XDG_DATA_HOME: join(root, "xdg-data"),
  };
  const server = await bootWithBoardClock((now) => startServer({
    boardDistDir: dist, now, configOptions: { env, homeDir: "/home/dev" },
    sessionLocator: { locate: (target) => Promise.resolve(target.rootPid === FALLBACK_PID ? { kind: "unsupported" } : { kind: "empty" }) },
  }));
  let browser: Browser | null = null;
  try {
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    const page = await (await browser.newContext(CONTEXTS[device])).newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => { pageErrors.push(err.message); });
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
    await visibleList(page).waitFor({ state: "visible", timeout: 8_000 });
    await run({ device, core, tap, recorder, page, pageErrors });
  } finally {
    await browser?.close();
    await server.stop();
    await tap.close();
    await recorder.close();
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
}

/** A finger tap on the phone, a mouse click on the desktop. */
async function press(board: InputBoard, target: Locator): Promise<void> {
  if (board.device === "phone") await target.tap();
  else await target.click();
}

function visibleList(page: Page): Locator {
  return page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
}

/**
 * The terminal list as the person reaches it now: the page's own list, or the phone's drawer when a screen is open
 * (from an AI terminal's screen the phone first goes back to the conversation, whose header has the drawer button).
 */
async function terminalList(board: InputBoard): Promise<Locator> {
  if ((await visibleList(board.page).count()) > 0) return visibleList(board.page);
  const back = board.page.getByTestId("conversation-subpage-back").filter({ visible: true });
  if ((await back.count()) > 0) await press(board, back.first());
  await press(board, board.page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first());
  const drawer = board.page.getByTestId("mobile-drawer-content");
  await drawer.waitFor({ state: "visible", timeout: 5_000 });
  return drawer;
}

async function expandAll(board: InputBoard, scope: Locator): Promise<void> {
  const collapsed = scope.locator('[data-testid^="project-row-"] [aria-expanded="false"], [data-testid^="plain-terminals-toggle-"][aria-expanded="false"]');
  for (let round = 0; round < 16 && (await collapsed.filter({ visible: true }).count()) > 0; round += 1) {
    await press(board, collapsed.filter({ visible: true }).first());
  }
}

/** Picks an entry from the terminal list (expanding projects and plain-terminal groups); the phone's drawer closes after. */
async function openFromList(board: InputBoard, pick: (list: Locator) => Locator): Promise<void> {
  const list = await terminalList(board);
  await expandAll(board, list);
  await press(board, pick(list).first());
  await board.page.getByTestId("mobile-drawer-content").waitFor({ state: "hidden", timeout: 5_000 });
}

/** Opens the plain terminal's live screen from the list once the terminal has printed `ready`. */
export async function openShellScreen(board: InputBoard, ready: string): Promise<void> {
  board.core.write(SHELL.address, `${ready}\r\n`);
  await openFromList(board, (list) => list.getByRole("button", { name: SHELL.name }).filter({ hasText: SHELL.name }));
  await waitScreenShows(board.page, ready, 5_000);
}

/** Opens the AI terminal's conversation, then its terminal screen from the conversation menu. */
export async function openClaudeScreen(board: InputBoard, ready: string): Promise<void> {
  board.core.write(CLAUDE.address, `${ready}\r\n`);
  await openFromList(board, (list) => list.getByTestId(`agent-open-m1:${CLAUDE.address}`));
  await press(board, board.page.getByTestId("conversation-menu-trigger").filter({ visible: true }).first());
  await press(board, board.page.getByTestId("conversation-menu-terminal"));
  await waitScreenShows(board.page, ready, 5_000);
}

/** Opens the AI terminal whose conversation cannot be read: the board shows its fallback terminal screen. */
export async function openFallbackScreen(board: InputBoard, ready: string): Promise<void> {
  board.core.write(FALLBACK.address, `${ready}\r\n`);
  await openFromList(board, (list) => list.getByTestId(`agent-open-m1:${FALLBACK.address}`));
  await waitScreenShows(board.page, ready, 5_000);
}

/**
 * Overrides `visualViewport` the way iOS reports the soft keyboard: the visible height shrinks to `height` while the
 * layout viewport stays put; `resize` and `scroll` events fire on `visualViewport`.
 */
async function setVisibleHeight(page: Page, height: number): Promise<void> {
  await page.evaluate(`((height) => {
    const vv = window.visualViewport;
    if (!vv) throw new Error("no window.visualViewport");
    if (window.__ti765VisibleHeight === undefined) {
      Object.defineProperty(vv, "height", { configurable: true, get: () => window.__ti765VisibleHeight });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
      Object.defineProperty(vv, "pageTop", { configurable: true, get: () => window.scrollY });
    }
    window.__ti765VisibleHeight = height;
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  })(${String(height)})`);
  await settleFrames(page);
}

/** Puts the typing focus in the terminal the way a person does: a tap and the soft keyboard (phone), or a click (desktop). */
export async function focusTerminal(board: InputBoard): Promise<void> {
  await press(board, board.page.getByTestId("terminal-live-screen"));
  if (board.device === "phone") await setVisibleHeight(board.page, KEYBOARD_VIEWPORT_HEIGHT);
  await settleFrames(board.page);
}

/** Whether the focused element is (inside) the terminal input proxy. */
export async function inputProxyHasFocus(page: Page): Promise<boolean> {
  return z.boolean().parse(await page.evaluate(
    "document.activeElement !== null && document.activeElement.closest('[data-testid=\"terminal-input-proxy\"]') !== null",
  ));
}

/** A key on the key bar above the soft keyboard, e.g. `barKey(page, "esc")` is data-testid="terminal-key-esc". */
export function barKey(page: Page, name: string): Locator {
  return page.getByTestId(`terminal-key-${name}`);
}

/**
 * Waits up to `timeoutMs` until the bytes typed into `address` after `from` match `expected`, then watches 300 ms more
 * for anything extra; returns what the terminal got.
 */
export async function typedInto(board: InputBoard, address: string, from: number, expected: string | RegExp, timeoutMs = 3_000): Promise<string> {
  const got = (): string => board.recorder.typedSince(address, from);
  const matches = (): boolean => (typeof expected === "string" ? got() === expected : expected.test(got()));
  if (await eventually(matches, timeoutMs)) await holdsFor(matches, 300);
  return got();
}

/** Input sent any way other than DATA frames on an attach channel: typing RPCs and AUTOMATIC_INPUT (kind=6) frames. */
export function otherInputSince(board: InputBoard, from: ReturnType<HerdrCoreTap["mark"]>): string[] {
  return board.tap.inputSince(from).filter((entry) => !entry.startsWith("frame kind=0 "));
}

/** Puts `text` on the system clipboard and pastes it with the keyboard shortcut (a real, trusted paste). */
export async function pasteText(page: Page, text: string): Promise<void> {
  await page.evaluate(`navigator.clipboard.writeText(${JSON.stringify(text)})`);
  await page.keyboard.press("ControlOrMeta+V");
}

/** An input method session on the focused element: `compose` shows a draft (e.g. pinyin), `commit` puts the chosen text on screen. */
interface InputMethod {
  compose(draft: string): Promise<void>;
  commit(chosen: string): Promise<void>;
}

/** Runs `use` with an input method driven through the browser's own IME entry points (composition events, then the commit). */
export async function withInputMethod(page: Page, use: (ime: InputMethod) => Promise<void>): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await use({
      compose: async (draft) => { await cdp.send("Input.imeSetComposition", { text: draft, selectionStart: draft.length, selectionEnd: draft.length }); },
      commit: async (chosen) => { await cdp.send("Input.insertText", { text: chosen }); },
    });
  } finally {
    await cdp.detach();
  }
}
