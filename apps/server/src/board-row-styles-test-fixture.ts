import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { expect } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { fakeHcExecWireResult } from "./adapters/herdr-exec-test-fixture.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { expandAllCollapsed } from "./board-terminal-tree-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #399 browser fixture: a fake herdr-core with one local project (`demo-repo`, a three-level tree with
// role/group labels, plain terminals under an AI and at the project root), one AI on a connected remote
// machine `box2` and one plain terminal on an unreachable remote machine `box3`. The board is opened in a
// real browser on its overview (nothing selected); tests read the page from outside (see the measure fixture).
//
//   demo-repo (m1)                                    remote-repo (box2, connected)   other (box3, unreachable)
//   lead-ai     idle        role=planner group=core    remote-ai  working              offline-shell  plain
//   |- busy-ai   working    role=coder
//   |  `- deep-ai blocked   (aria-level 3, waiting)
//   |- reply-ai  done, unseen
//   `- child-shell plain (behind a per-parent toggle)
//   broken-ai   error
//   quiet-ai    idle        (clicked to open the left column)
//   silent-ai   unreported
//   root-shell  plain (behind the project-root toggle)
const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const EMPTY_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const MARK_READ_URL = /\/agents\/[^/]+\/read(?:\?|$)/u;
const PARKED_MOUSE = { x: 1_279, y: 799 } as const;

export type BoardLocale = "zh-CN" | "en";
type HcKind = "blocked" | "error" | "working" | "done" | "idle" | "unreported" | "shell";

interface ScenarioTerminal {
  readonly address: string;
  readonly name: string;
  readonly kind: HcKind;
  readonly cwd: "demo-repo" | "/srv/remote-repo" | "/srv/offline-repo";
  readonly parent?: string;
  readonly labels?: Readonly<Record<string, string>>;
}

export const LOCAL_PROJECT = "demo-repo";
export const ONLINE_MACHINE = "box2";
export const OFFLINE_MACHINE = "box3";

const SCENARIO: readonly ScenarioTerminal[] = [
  { address: "t1", name: "lead-ai", kind: "idle", cwd: "demo-repo", labels: { role: "planner", group: "core" } },
  { address: "t2", name: "busy-ai", kind: "working", cwd: "demo-repo", parent: "t1", labels: { role: "coder" } },
  { address: "t3", name: "deep-ai", kind: "blocked", cwd: "demo-repo", parent: "t2" },
  { address: "t4", name: "reply-ai", kind: "done", cwd: "demo-repo", parent: "t1" },
  { address: "t5", name: "child-shell", kind: "shell", cwd: "demo-repo", parent: "t1" },
  { address: "t6", name: "broken-ai", kind: "error", cwd: "demo-repo" },
  { address: "t7", name: "quiet-ai", kind: "idle", cwd: "demo-repo" },
  { address: "t8", name: "silent-ai", kind: "unreported", cwd: "demo-repo" },
  { address: "t9", name: "root-shell", kind: "shell", cwd: "demo-repo" },
  { address: `${ONLINE_MACHINE}/r1`, name: "remote-ai", kind: "working", cwd: "/srv/remote-repo" },
  { address: `${OFFLINE_MACHINE}/r2`, name: "offline-shell", kind: "shell", cwd: "/srv/offline-repo" },
];

const remoteMachine = (name: string, state: "connected" | "unreachable"): Record<string, unknown> => ({
  name, target: "ssh", id: `${name}-core-id`, host: `${name}.invalid`, session: `${name}-session`, version: "0.1.23", state,
});
const MACHINES = [remoteMachine(ONLINE_MACHINE, "connected"), remoteMachine(OFFLINE_MACHINE, "unreachable")];

function statusFields(kind: HcKind): Record<string, unknown> {
  if (kind === "shell" || kind === "unreported") return { turn: 0, reported: false, status: null };
  const app = "claude-code";
  const status = kind === "blocked" ? { state: "blocked", kind: "permission", app } : { state: kind, app };
  return { turn: 1, reported: true, status };
}

function hcRecord(rootDir: string, spec: ScenarioTerminal, index: number): Record<string, unknown> {
  const cwd = spec.cwd.startsWith("/") ? spec.cwd : join(rootDir, spec.cwd);
  const program = spec.kind === "shell" ? "bash" : "claude";
  const created = Date.parse("2026-12-10T08:00:00.000Z") + index * 1_000;
  const pid = 5_000 + index;
  return {
    address: spec.address, name: spec.name, labels: spec.labels ?? {}, parent: spec.parent ?? null, cwd,
    state: "live", created_ms: created, status_ms: created + 30_000, title: "", pid, argv: [program],
    foreground: { pid: pid + 100, name: program, argv: [program], cwd }, ...statusFields(spec.kind),
  };
}

// Only `hc connect` (newline JSON-RPC on stdin/stdout) is faked; remote `git` runs recognize `/srv/remote-repo` as a repo without origin.
function fakeHcSource(records: readonly Record<string, unknown>[]): string {
  return `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv[2] !== "connect") { process.stderr.write("fake hc (#399): only connect\\n"); process.exit(2); }
const terminals = ${JSON.stringify(records)};
const machines = ${JSON.stringify(MACHINES)};
const answers = {
  "hello": () => ({ core: { id: "rows-399-core", name: "rows-399-host" } }),
  "events.subscribe": () => ({ seq: 1, terminals }),
  "terminal.list": () => ({ terminals, hidden_finished: 0, machines }),
  "machine.list": () => ({ machines }),
  "machine.exec": (params) => {
    const argv = Array.isArray(params?.argv) ? params.argv : [];
    if (argv.includes("--git-common-dir") && params?.cwd === "/srv/remote-repo") {
      return (${JSON.stringify(fakeHcExecWireResult({ code: 0, stdout: "/srv/remote-repo/.git\n" }))});
    }
    return (${JSON.stringify(fakeHcExecWireResult({ code: 128 }))});
  },
  "terminal.read": () => ({ text: "ROWS_399_SCREEN", complete: true, how: "screen", why: null }),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const request = JSON.parse(line);
  const answer = answers[request.method];
  if (answer !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: answer(request.params) }) + "\\n");
});
`;
}

async function startRowsServer(rootDir: string): Promise<RunningServer> {
  const localDir = join(rootDir, LOCAL_PROJECT);
  mkdirSync(localDir, { recursive: true });
  execFileSync("git", ["init", "-q", localDir], { stdio: "ignore" });
  const hcBin = join(rootDir, "fake-hc-rows-399");
  writeFileSync(hcBin, fakeHcSource(SCENARIO.map((spec, index) => hcRecord(rootDir, spec, index))), { encoding: "utf8", mode: 0o755 });
  chmodSync(hcBin, 0o755);
  const distDir = join(rootDir, "dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
  const env = {
    ORCA_HOME: join(rootDir, "home"), ORCA_PORT: "0", ORCA_HC_BIN: hcBin, HC_SESSION: "isolated-board-rows-e2e-399",
    XDG_RUNTIME_DIR: join(rootDir, "runtime"), XDG_DATA_HOME: join(rootDir, "data"),
  };
  return bootWithBoardClock((now) => startServer({ boardDistDir: distDir, configOptions: { env }, sessionLocator: EMPTY_SESSIONS, now }));
}

async function ownerCall(server: RunningServer, method: "GET" | "POST", path: string): Promise<string> {
  const res = await fetch(`${server.baseUrl}${path}`, {
    method, headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` },
  });
  if (res.status !== 200) throw new Error(`${method} ${path} failed with ${String(res.status)}`);
  return res.text();
}

const ListedSchema = z.object({
  projects: z.array(z.object({ agents: z.array(z.object({ name: z.string() })), terminals: z.array(z.object({ name: z.string() })).optional() })),
});

/** Every terminal of the scenario, as the server lists them (names, sorted). */
async function listedNames(server: RunningServer): Promise<readonly string[]> {
  const listed = parseJson(await ownerCall(server, "GET", "/api/agents"), ListedSchema);
  return listed.projects.flatMap((p) => [...p.agents, ...(p.terminals ?? [])].map((item) => item.name)).sort();
}


const OUTSIDE_SIDEBAR_ROWS = 'xpath=//*[@role="treeitem"][not(ancestor::aside[contains(concat(" ", normalize-space(@class), " "), " board-sidebar ")])]';

/** The overview row (a treeitem outside the left column) showing the text `name`. */
export function overviewRow(page: Page, name: string): Locator {
  return page.locator(OUTSIDE_SIDEBAR_ROWS).filter({ has: page.getByText(name, { exact: true }) }).first();
}

export interface RowStylesBoard {
  readonly page: Page;
  readonly locale: BoardLocale;
  /** Clicks the visible text `name` (an AI or plain terminal), waits for the left column, opens its collapsed places, parks the mouse. */
  readonly open: (name: string) => Promise<void>;
  /** Moves the mouse out of the way (bottom-right corner of the window). */
  readonly parkMouse: () => Promise<void>;
}

export interface RowStylesOptions {
  readonly locales: readonly BoardLocale[];
  /** Fail every `agents.markRead` request in the browser, so an unseen AI stays unseen after it is opened. */
  readonly blockMarkRead?: boolean;
}

async function openOverview(browser: Browser, server: RunningServer, locale: BoardLocale, options: RowStylesOptions): Promise<RowStylesBoard> {
  const context = await browser.newContext({ viewport: { width: 960, height: 800 }, locale });
  const page = await context.newPage();
  if (options.blockMarkRead === true) {
    await page.route(MARK_READ_URL, (route) => route.request().method() === "POST" ? route.abort() : route.continue());
  }
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  await page.getByTestId("project-list").first().waitFor({ state: "visible", timeout: 8_000 });
  await page.locator('[data-testid^="project-row-"]').first().waitFor({ state: "visible", timeout: 8_000 });
  await expandAllCollapsed(page.locator("body"));
  await page.getByText("remote-ai", { exact: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await page.getByText("offline-shell", { exact: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  const parkMouse = async (): Promise<void> => {
    const vp = page.viewportSize();
    await page.mouse.move((vp?.width ?? PARKED_MOUSE.x + 1) - 1, PARKED_MOUSE.y);
  };
  await parkMouse();
  const open = async (name: string): Promise<void> => {
    if ((page.viewportSize()?.width ?? 0) < 1280) {
      await page.setViewportSize({ width: 1280, height: 800 });
    }
    const sidebar = page.locator("aside.board-sidebar");
    await sidebar.waitFor({ state: "visible", timeout: 8_000 });
    await expandAllCollapsed(sidebar);
    await sidebar.getByText(name, { exact: true }).first().click();
    await expandAllCollapsed(sidebar);
    await sidebar.getByText("root-shell", { exact: true }).first().waitFor({ state: "visible", timeout: 8_000 });
    await parkMouse();
  };
  return { page, locale, open, parkMouse };
}

/** Starts the server and a browser once, then for each locale opens the board on its overview (every collapsed place opened). */
export async function withRowStylesBoard(
  options: RowStylesOptions,
  run: (board: RowStylesBoard) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-rows-399-"));
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  try {
    server = await startRowsServer(rootDir);
    const ready = server;
    await expect.poll(() => listedNames(ready), { message: "the server lists every terminal of the #399 scenario", timeout: 8_000 })
      .toEqual(SCENARIO.map((spec) => spec.name).sort());
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    for (const locale of options.locales) {
      const board = await openOverview(browser, server, locale, options);
      await run(board);
      await board.page.context().close();
    }
  } finally {
    if (browser !== null) await browser.close();
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}
