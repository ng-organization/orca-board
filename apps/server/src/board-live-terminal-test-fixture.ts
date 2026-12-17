import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { HerdrCoreTap, NetworkCut, type AgentLook } from "./board-live-terminal-tap-test-fixture.ts";
import { startServer, type StartServerOptions } from "./index.ts";
import { FakeHerdrCore } from "./terminal-screen-stream-core-test-fixture.ts";

// One isolated board for the live-terminal browser tests: a freshly built board, a real backend with its own
// ORCA_HOME and HC_SESSION, the fake herdr-core behind a recording tap, and the browser reaching the backend
// through a proxy that can take the network down. Nothing here touches a real herdr-core or board.
const BOARD_DIR = resolve(import.meta.dirname, "../../board");

export const SHELL = { address: "t1", name: "vt328-shell", cols: 113, rows: 37 } as const;
export const CLAUDE = { address: "t2", name: "vt328-claude", cols: 100, rows: 30 } as const;
export const FALLBACK = { address: "t3", name: "vt328-fallback", cols: 96, rows: 28 } as const;
const CLAUDE_PID = 4102;
const FALLBACK_PID = 4103;
const LOOKS = new Map<string, AgentLook>([
  [CLAUDE.address, { pid: CLAUDE_PID, app: "claude-code", command: "claude" }],
  [FALLBACK.address, { pid: FALLBACK_PID, app: "claude-code", command: "claude" }],
]);

export type BoardLocale = "zh-CN" | "en-US";

export interface LiveBoard {
  readonly core: FakeHerdrCore;
  readonly tap: HerdrCoreTap;
  readonly net: NetworkCut;
  readonly page: Page;
  /** URL path names (still percent-encoded) of every request the page made, in order. */
  readonly requests: string[];
  /** Uncaught exceptions thrown in the page. */
  readonly pageErrors: string[];
  /** Stops the backend, runs `whileDown`, then starts a new backend on the same data and sends the page's traffic to it. */
  restartBackend(whileDown: () => void): Promise<void>;
}

function writeRelay(dir: string, port: number): string {
  const path = join(dir, "hc-relay");
  const body = `import { connect } from "node:net"; const s = connect(${String(port)}, "127.0.0.1"); process.stdin.pipe(s); s.pipe(process.stdout);`
    + " s.on(\"error\", () => process.exit(1)); s.on(\"close\", () => process.exit(0)); process.stdin.on(\"end\", () => s.end());";
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`, { encoding: "utf8", mode: 0o755 });
  return path;
}


function serverOptions(dir: string, relay: string, dist: string): StartServerOptions {
  return {
    boardDistDir: dist,
    sessionLocator: { locate: (target) => Promise.resolve(target.rootPid === FALLBACK_PID ? { kind: "unsupported" } : { kind: "empty" }) },
    configOptions: {
      env: {
        ORCA_HOME: join(dir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: relay, HC_SESSION: "orca-vt328-board",
        XDG_RUNTIME_DIR: join(dir, "xdg-rt"), XDG_DATA_HOME: join(dir, "xdg-data"),
      },
      homeDir: "/home/dev",
    },
  };
}

async function openPage(browser: Browser, locale: BoardLocale): Promise<{ page: Page; requests: string[]; pageErrors: string[] }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale });
  const page = await context.newPage();
  const requests: string[] = [];
  const pageErrors: string[] = [];
  page.on("request", (req) => { requests.push(new URL(req.url()).pathname); });
  page.on("pageerror", (err) => { pageErrors.push(err.message); });
  return { page, requests, pageErrors };
}

/** Runs `run` against a fresh isolated board; everything is torn down afterwards. */
export async function withLiveBoard(locale: BoardLocale, run: (board: LiveBoard) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "orca-vt328-"));
  const workDir = join(dir, "work");
  mkdirSync(workDir, { recursive: true });
  const dist = join(dir, "board-dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: dist, emptyOutDir: true } });
  const core = await FakeHerdrCore.start(workDir, [SHELL, CLAUDE, FALLBACK]);
  const tap = await HerdrCoreTap.start(core.port, LOOKS);
  const options = serverOptions(dir, writeRelay(dir, tap.port), dist);
  let server = await bootWithBoardClock((now) => startServer({ ...options, now }), options.now);
  const net = await NetworkCut.start(server.port);
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }), headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    const { page, requests, pageErrors } = await openPage(browser, locale);
    await page.goto(`http://127.0.0.1:${String(net.port)}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
    await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible" });
    const restartBackend = async (whileDown: () => void): Promise<void> => {
      await server.stop();
      whileDown();
      server = await bootWithBoardClock((now) => startServer({ ...options, now }), options.now);
      net.retarget(server.port);
    };
    await run({ core, tap, net, page, requests, pageErrors, restartBackend });
  } finally {
    await browser?.close();
    await server.stop();
    await net.close();
    await tap.close();
    await core.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The live terminal screen: the element the worker marks with data-testid="terminal-live-screen". */
export function liveScreen(page: Page): Locator {
  return page.getByTestId("terminal-live-screen");
}

/** Opens a plain terminal from the left list the way the board does today; `label` is that terminal's button name. */
export async function openPlainTerminal(page: Page, label: string): Promise<void> {
  const sidebar = page.locator("aside.board-sidebar");
  const projectRow = sidebar.locator('[data-testid^="project-row-"]').first();
  await projectRow.waitFor({ state: "visible" });
  const projectToggle = projectRow.locator('[aria-expanded="false"]');
  if ((await projectToggle.count()) > 0) await projectToggle.click();
  const toggle = sidebar.locator('[data-testid^="plain-terminals-toggle-"]').first();
  await toggle.waitFor({ state: "visible" });
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  await sidebar.getByRole("button", { name: label }).click();
}

/** Resolves once the live screen shows `text`; fails after `timeoutMs`. */
export async function waitScreenShows(page: Page, text: string, timeoutMs: number): Promise<void> {
  await liveScreen(page).filter({ hasText: text }).waitFor({ state: "visible", timeout: timeoutMs });
}

/** The live screen's visible rows as text, trailing blanks removed. */
async function screenLines(page: Page): Promise<string[]> {
  const text = await liveScreen(page).innerText();
  return text.replaceAll("\u00a0", " ").split("\n").map((line) => line.trimEnd());
}

/** Polls `check` until it holds; returns false if it never did within `timeoutMs`. */
export async function eventually(check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (performance.now() >= deadline) return false;
    await new Promise<void>((done) => { setTimeout(done, 25); });
  }
}

/** Watches `check` for `ms`; returns false as soon as it stops holding. */
export async function holdsFor(check: () => boolean, ms: number): Promise<boolean> {
  const violated = await eventually(() => !check(), ms);
  return !violated && check();
}

/**
 * Writes probe lines into the terminal and reports whether the screen is drawn at exactly `cols` x `rows`:
 * a line of exactly `cols` characters fits one row and the next character wraps; of `rows + 4` numbered lines
 * only the last `rows` are on screen.
 */
export async function screenHasGeometry(board: LiveBoard, address: string, cols: number, rows: number, timeoutMs: number): Promise<string> {
  const tag = `g${String(cols)}x${String(rows)}n${String(Math.floor(performance.now()))}`;
  const widthLine = `${tag}:${"c".repeat(cols - tag.length - 1)}`;
  board.core.write(address, `\r\n${widthLine}Z\r\n`);
  const widthOk = await eventually(async () => {
    const lines = await screenLines(board.page);
    const at = lines.indexOf(widthLine);
    return at >= 0 && lines[at + 1] === "Z";
  }, timeoutMs);
  if (!widthOk) return `a ${String(cols)}-character line did not fill exactly one row: ${JSON.stringify(await screenLines(board.page))}`;
  const labels = [...Array(rows + 4).keys()].map((i) => `${tag}r${String(i + 1).padStart(3, "0")}`);
  board.core.write(address, `\r\n${labels.join("\r\n")}`);
  const rowsOk = await eventually(async () => {
    const lines = await screenLines(board.page);
    return lines.includes(labels[4] ?? "") && !lines.includes(labels[3] ?? "") && lines.includes(labels.at(-1) ?? "");
  }, timeoutMs);
  return rowsOk ? "ok" : `not exactly ${String(rows)} rows on screen: ${JSON.stringify(await screenLines(board.page))}`;
}
