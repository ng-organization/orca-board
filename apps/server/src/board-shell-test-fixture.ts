import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { z } from "zod";
import { build as viteBuild } from "vite";
import { startSseDropProxy, type SseDropProxy } from "./board-seg5-sse-proxy.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { startServer, type RunningServer } from "./index.ts";

// #398 browser fixture (shell, top bar, empty states, global error, disconnected grey).
// A fake herdr-core serves a fixed list of terminals (one project per working directory); the board is
// built and served by the real server and opened in a real browser *through* the SSE drop proxy, so a test
// can cut the board off from the backend (`proxy.dropActiveSseAndGateNextReconnect()`) and let it back in.
//
// Everything is read from outside, the way a person sees it:
// - the left column is the page's complementary landmark (`<aside>` / `role="complementary"`);
//   on narrow screens it is not shown at all;
// - "in the main area" means: visible and to the right of the left column;
// - other elements are found by their existing `data-testid`, by `data-status-dot`, or by their text.
const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const EMPTY_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };

type ShellStatus = "blocked" | "working" | "done" | "idle" | "error" | "unreported";
export type ShellLocale = "zh-CN" | "en";

export interface ShellTerminal {
  readonly address: string;
  readonly name: string;
  readonly project: string;
  readonly status: ShellStatus;
}

export interface Viewport {
  readonly width: number;
  readonly height: number;
}

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

interface OpenBoardOptions {
  readonly viewport: Viewport;
  readonly locale: ShellLocale;
  /** false: open the board without a one-time code (the sign-in note is shown). Default true. */
  readonly signIn?: boolean;
  /** false: do not wait for the AI list (or the "no AI" note) to show up. Default true. */
  readonly waitForList?: boolean;
}

export interface ShellBoardEnv {
  readonly proxy: SseDropProxy;
  readonly openBoard: (options: OpenBoardOptions) => Promise<Page>;
}

const STATUS_FIELDS: Readonly<Record<ShellStatus, Record<string, unknown>>> = {
  blocked: { turn: 1, reported: true, status: { state: "blocked", kind: "permission", app: "claude-code" } },
  working: { turn: 1, reported: true, status: { state: "working", app: "claude-code" } },
  done: { turn: 1, reported: true, status: { state: "done", app: "claude-code" } },
  idle: { turn: 1, reported: true, status: { state: "idle", app: "claude-code" } },
  error: { turn: 1, reported: true, status: { state: "error", app: "claude-code" } },
  unreported: { turn: 0, reported: false, status: null },
};

function toHcRecord(rootDir: string, spec: ShellTerminal, index: number): Record<string, unknown> {
  const cwd = join(rootDir, spec.project);
  const bornMs = Date.parse("2026-12-10T08:00:00.000Z") + index * 1_000;
  const foreground = { pid: 5_000 + index, name: "claude", argv: ["claude"], cwd };
  return {
    ...STATUS_FIELDS[spec.status],
    address: spec.address, name: spec.name, parent: null, labels: {}, title: "", state: "live",
    cwd, argv: ["claude"], pid: 6_000 + index, foreground, created_ms: bornMs, status_ms: bornMs + 30_000,
  };
}

// Only `hc connect` (JSON-RPC over stdin/stdout) is faked; any other use exits at once instead of hanging.
function writeShellFakeHc(rootDir: string, records: readonly Record<string, unknown>[]): string {
  const binPath = join(rootDir, "fake-hc-board-shell");
  const script = `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv[2] !== "connect") { process.stderr.write("fake hc: connect only\\n"); process.exit(2); }
const terminals = ${JSON.stringify(records)};
const answers = {
  "hello": () => ({ core: { id: "local-core", name: "local-host" } }),
  "events.subscribe": () => ({ seq: 1, terminals }),
  "terminal.list": () => ({ terminals, hidden_finished: 0, machines: [] }),
  "machine.list": () => ({ machines: [] }),
  "terminal.read": () => ({ text: "SHELL_398_SCREEN", complete: true, how: "screen", why: null }),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const message = JSON.parse(line);
  const answer = answers[message.method];
  if (answer !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: answer() }) + "\\n");
});
`;
  writeFileSync(binPath, script, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

async function startShellServer(rootDir: string, terminals: readonly ShellTerminal[]): Promise<RunningServer> {
  for (const project of new Set(terminals.map((spec) => spec.project))) {
    const dir = join(rootDir, project);
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
  }
  const records = terminals.map((spec, index) => toHcRecord(rootDir, spec, index));
  const distDir = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
  const env = {
    ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: writeShellFakeHc(rootDir, records),
    HC_SESSION: "isolated-board-shell-e2e-398", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  return bootWithBoardClock((now) => startServer({ boardDistDir: distDir, configOptions: { env }, sessionLocator: EMPTY_SESSION, now }));
}

async function openShellPage(browser: Browser, server: RunningServer, proxy: SseDropProxy, options: OpenBoardOptions): Promise<Page> {
  const context = await browser.newContext({ viewport: { ...options.viewport }, locale: options.locale });
  const page = await context.newPage();
  if (options.signIn === false) {
    await page.goto(`${proxy.baseUrl}/`);
  } else {
    await page.goto(`${proxy.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  }
  if (options.signIn !== false && options.waitForList !== false) {
    await page
      .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]')
      .filter({ visible: true })
      .first()
      .waitFor({ state: "visible", timeout: 8_000 });
  }
  await page.mouse.move(options.viewport.width - 1, options.viewport.height - 1);
  return page;
}

/** Starts the fake core, the server, the drop proxy and a browser; every page opened through `openBoard` is closed at the end. */
export async function withShellBoard(terminals: readonly ShellTerminal[], run: (env: ShellBoardEnv) => Promise<void>): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-shell-398-"));
  let server: RunningServer | null = null;
  let proxy: SseDropProxy | null = null;
  let browser: Browser | null = null;
  try {
    server = await startShellServer(rootDir, terminals);
    proxy = await startSseDropProxy(server.baseUrl);
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    const [liveServer, liveProxy, liveBrowser] = [server, proxy, browser];
    await run({ proxy: liveProxy, openBoard: (options) => openShellPage(liveBrowser, liveServer, liveProxy, options) });
  } finally {
    if (browser !== null) await browser.close();
    if (proxy !== null) await proxy.close();
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });

// In-page helper: the outermost visible complementary landmark, or null when there is none.
export const LEFT_COLUMN_JS = `(() => {
  const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
  const all = [...document.querySelectorAll('aside, [role="complementary"]')].filter(shown);
  const outer = all.filter((el) => !all.some((other) => other !== el && other.contains(el)));
  if (outer.length > 1) throw new Error("more than one left column on the page");
  return outer[0] ?? null;
})`;

/** The left column's box, or null when the page shows no left column. */
export async function readLeftColumnBox(page: Page): Promise<Box | null> {
  const raw: unknown = await page.evaluate(`(() => {
    const column = ${LEFT_COLUMN_JS}();
    if (column === null) return null;
    const r = column.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  })()`);
  return BoxSchema.nullable().parse(raw);
}

export async function boxOf(locator: Locator): Promise<Box> {
  const b = await locator.boundingBox();
  if (b === null) throw new Error(`no box for ${String(locator)}`);
  return { left: b.x, top: b.y, right: b.x + b.width, bottom: b.y + b.height, width: b.width, height: b.height };
}

/** Visible matches of `locator` that sit in the main area (right of the left column, or anywhere when there is none). */
export async function inMainArea(page: Page, locator: Locator): Promise<readonly Locator[]> {
  const column = await readLeftColumnBox(page);
  const found: Locator[] = [];
  for (const candidate of await locator.all()) {
    if (!(await candidate.isVisible())) continue;
    const box = await boxOf(candidate);
    if (column === null || box.left >= column.right - 1) found.push(candidate);
  }
  return found;
}

/** The first visible match of `locator` in the main area; throws when there is none. */
export async function firstInMainArea(page: Page, locator: Locator): Promise<Locator> {
  const [first] = await inMainArea(page, locator);
  if (first === undefined) throw new Error(`nothing in the main area matches ${String(locator)}`);
  return first;
}

/** The value a colour token on the root resolves to, as the browser computes it (`rgb(...)`). */
export async function readTokenColor(page: Page, token: string): Promise<string> {
  return z.string().parse(await page.evaluate(`(() => {
    const probe = document.createElement("div");
    probe.style.color = "var(${token})";
    document.body.appendChild(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  })()`));
}
