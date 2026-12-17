import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { z } from "zod";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #457 browser fixture: a fake herdr-core lays out three projects, the board opens in a real browser at
// 1280px wide, one AI is opened (so the left column `aside.board-sidebar` shows), and the left column is read
// from the DOM (board-project-rows-sidebar-test-fixture.ts). The fake core can later push `status` events, so
// the board receives new data.
//
// Selector contract the board follows (new for #457, plus what #352 / #431 already fixed):
// - each project has exactly one project row in the left column: `data-testid="project-row-<project id>"`.
//   It holds the project name, the AI count (plain-terminal count for a project without AI) and, while some
//   AI in it waits for you, the #431 mark `data-testid="project-waiting-mark-<project id>"`;
// - the row's toggle is the row itself when it carries `aria-expanded`, otherwise the single element inside
//   it that carries `aria-expanded`. Clicking it opens / closes the project; Tab can land on it;
// - the project block `data-testid="project-section-<project id>"` (#431) holds the project row and, under it,
//   the project's tree; every terminal row is `[role="treeitem"][data-terminal-id="m1:<address>"]` (#352);
// - the bottom entry bar `[data-testid="sidebar-bottom-entries"]` sits below the project rows with four buttons (`role="tablist"` removed in #648).
// Project ids come from the server's own `GET /api/agents`.
const BOARD_ROOT = resolve(import.meta.dirname, "../../board");
const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const FIRST_CREATED_MS = Date.parse("2026-12-09T09:00:00.000Z");
const WIDE = { width: 1280, height: 800 } as const;

export const ALPHA = "alpha-repo";
export const BETA = "beta-repo";
export const GAMMA = "gamma-repo";
export type RowsProject = typeof ALPHA | typeof BETA | typeof GAMMA;
export const ALL_PROJECTS: readonly RowsProject[] = [ALPHA, BETA, GAMMA];

type AiStatus = "idle" | "working" | "blocked";
export type BoardLocale = "zh-CN" | "en";

interface RowsTerminal {
  readonly address: string;
  readonly name: string;
  readonly project: RowsProject;
  /** `shell` = a plain terminal (not an AI). */
  readonly status: AiStatus | "shell";
}

// The #457 standard layout: 甲 = alpha-repo (2 AI, 1 waiting, plus one plain terminal so the AI count is not
// the terminal count), 乙 = beta-repo (3 AI, none waiting), 丙 = gamma-repo (plain terminals only).
const STANDARD_TERMINALS: readonly RowsTerminal[] = [
  { address: "t1", name: "alpha-lead", project: ALPHA, status: "idle" },
  { address: "t2", name: "alpha-ask", project: ALPHA, status: "blocked" },
  { address: "t3", name: "alpha-shell", project: ALPHA, status: "shell" },
  { address: "t4", name: "beta-one", project: BETA, status: "idle" },
  { address: "t5", name: "beta-two", project: BETA, status: "working" },
  { address: "t6", name: "beta-three", project: BETA, status: "idle" },
  { address: "t7", name: "gamma-shell-a", project: GAMMA, status: "shell" },
  { address: "t8", name: "gamma-shell-b", project: GAMMA, status: "shell" },
];

/** Every terminal address of the project (AI and plain), e.g. `t4`. */
export function addressesOf(project: RowsProject): string[] {
  return STANDARD_TERMINALS.filter((spec) => spec.project === project).map((spec) => spec.address);
}

/** The AI addresses of the project, sorted. */
export function aiAddressesOf(project: RowsProject): string[] {
  return STANDARD_TERMINALS.filter((spec) => spec.project === project && spec.status !== "shell").map((spec) => spec.address).sort();
}

// The data of a herdr-core `status` event (also the status fields of a terminal record).
function statusEventData(status: AiStatus, atMs: number): Record<string, unknown> {
  const state = status === "blocked"
    ? { state: "blocked", kind: "permission", app: "claude-code" }
    : { state: status, app: "claude-code" };
  return { reported: true, status: state, status_ms: atMs };
}

function coreRecord(rootDir: string, spec: RowsTerminal, index: number): Record<string, unknown> {
  const cwd = join(rootDir, spec.project);
  const program = spec.status === "shell" ? "bash" : "claude";
  const createdMs = FIRST_CREATED_MS + index * 1_000;
  const status = spec.status === "shell"
    ? { turn: 0, reported: false, status: null, status_ms: null }
    : { turn: 1, ...statusEventData(spec.status, createdMs + 60_000) };
  return Object.assign(
    { address: spec.address, name: spec.name, labels: {}, parent: null, cwd, state: "live", title: "" },
    { created_ms: createdMs, pid: 5_100 + index, argv: [program], foreground: { pid: 6_100 + index, name: program, argv: [program], cwd } },
    status,
  );
}

// Only `hc connect` (JSON-RPC lines on stdin/stdout) is faked. On SIGUSR1 the fake reads the numbered push
// files it has not read yet (`push-1.json`, `push-2.json`, ...) and emits one `status` event per change.
const FAKE_CORE_BODY = String.raw`
if (process.argv[2] !== "connect") { process.stderr.write("fake hc (#457): only connect\n"); process.exit(2); }
let seq = 1;
let pushed = 0;
let terminals = JSON.parse(readFileSync(join(DIR, "terminals.json"), "utf8"));
const emit = (message) => { process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: "2.0" }, message)) + "\n"); };
const answers = {
  "hello": () => ({ core: { id: "local-core", name: "local-host" } }),
  "events.subscribe": () => { writeFileSync(join(DIR, "core.pid"), String(process.pid)); return { seq, terminals }; },
  "terminal.list": () => ({ terminals, hidden_finished: 0, machines: [] }),
  "machine.list": () => ({ machines: [] }),
  "terminal.read": () => ({ text: "ROWS_457_SCREEN", complete: true, how: "screen", why: null }),
  "terminal.label": (params) => {
    const target = String((params && params.terminal) || "");
    const hit = terminals.find((t) => t.address === target || target.endsWith("/" + t.address) || t.name === target);
    if (hit === undefined) return undefined;
    for (const [key, value] of Object.entries((params && params.labels) || {})) {
      if (value === "") delete hit.labels[key]; else hit.labels[key] = String(value);
    }
    return hit;
  },
};
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const request = JSON.parse(line);
  const answer = answers[request.method];
  if (answer === undefined) return;
  const result = answer(request.params);
  if (result === undefined) emit({ id: request.id, error: { code: -32000, message: "not_found", data: { kind: "not_found" } } });
  else emit({ id: request.id, result });
});
process.on("SIGUSR1", () => {
  while (existsSync(join(DIR, "push-" + String(pushed + 1) + ".json"))) {
    pushed += 1;
    for (const change of JSON.parse(readFileSync(join(DIR, "push-" + String(pushed) + ".json"), "utf8"))) {
      seq += 1;
      terminals = terminals.map((t) => (t.address === change.terminal ? Object.assign({}, t, change.data) : t));
      emit({ method: "event", params: { seq, type: "status", terminal: change.terminal, data: change.data } });
    }
  }
});
`;

async function writeFakeCore(rootDir: string): Promise<string> {
  const records = STANDARD_TERMINALS.map((spec, index) => coreRecord(rootDir, spec, index));
  await writeFile(join(rootDir, "terminals.json"), JSON.stringify(records), "utf8");
  const head = [
    "#!/usr/bin/env node",
    'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { createInterface } from "node:readline";',
    `const DIR = ${JSON.stringify(rootDir)};`,
  ].join("\n");
  const binPath = join(rootDir, "fake-hc-project-rows");
  await writeFile(binPath, `${head}\n${FAKE_CORE_BODY}`, { encoding: "utf8", mode: 0o755 });
  return binPath;
}

async function startRowsServer(rootDir: string): Promise<RunningServer> {
  for (const project of ALL_PROJECTS) {
    await mkdir(join(rootDir, project), { recursive: true });
    execFileSync("git", ["init", "-q", join(rootDir, project)], { stdio: "ignore" });
  }
  const fakeCore = await writeFakeCore(rootDir);
  const boardDist = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_ROOT, logLevel: "silent", build: { emptyOutDir: true, outDir: boardDist } });
  const env = {
    ORCA_HC_BIN: fakeCore, ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0",
    HC_SESSION: "isolated-board-project-rows-e2e-457",
    XDG_DATA_HOME: join(rootDir, "xdg-data"), XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
  };
  return bootWithBoardClock((now) => startServer({ sessionLocator: NO_SESSION, boardDistDir: boardDist, configOptions: { env }, now }));
}

async function asOwner(server: RunningServer, method: "GET" | "POST", path: string): Promise<string> {
  const response = await fetch(new URL(path, server.baseUrl), {
    method, headers: { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
  if (response.status !== 200) throw new Error(`${method} ${path} answered ${String(response.status)}`);
  return response.text();
}

const ProjectsSchema = z.object({ projects: z.array(z.object({ id: z.string(), name: z.string() })) });

export interface RowsBoard {
  readonly page: Page;
  /** Project id of a project, as `GET /api/agents` lists it. */
  readonly projectId: (project: RowsProject) => string;
  /** The project row in the left column. */
  readonly projectRow: (project: RowsProject) => Locator;
  /** Makes the fake core push a `status` event: the AI at `address` now has `status`. */
  readonly setStatus: (address: string, status: AiStatus) => Promise<void>;
}

export interface RowsBoardOptions {
  readonly locale?: BoardLocale;
  /** Name of the AI whose conversation is opened from the full-page list. */
  readonly openByName: string;
}

async function projectIds(server: RunningServer): Promise<(project: RowsProject) => string> {
  const listed = parseJson(await asOwner(server, "GET", "/api/agents"), ProjectsSchema);
  const ids = new Map(listed.projects.map((project) => [project.name, project.id] as const));
  return (project) => {
    const id = ids.get(project);
    if (id === undefined) throw new Error(`GET /api/agents lists no project named ${project}`);
    return id;
  };
}

async function clickOpenByNameInSidebar(page: Page, openByName: string): Promise<void> {
  const sidebarList = page.getByTestId("sidebar-project-list");
  await sidebarList.locator('[data-testid^="project-row-"]').first().waitFor({ state: "visible", timeout: 8_000 });
  const ownerProject = STANDARD_TERMINALS.find((spec) => spec.name === openByName)?.project;
  const scope = ownerProject !== undefined
    ? sidebarList.locator(`[data-testid^="project-section-"][data-project-name="${ownerProject}"]`)
    : sidebarList;
  const target = scope.getByText(openByName, { exact: true }).first();
  const collapsed = scope.locator('[data-testid^="project-row-"] [aria-expanded="false"]');
  while (!(await target.isVisible()) && (await collapsed.count()) > 0) {
    await collapsed.first().click();
  }
  await target.click({ timeout: 8_000 });
}

/** Opens the board at 1280x800, clicks `openByName` in the sidebar project list and hands the board over. */
export async function withRowsBoard(options: RowsBoardOptions, run: (board: RowsBoard) => Promise<void>): Promise<void> {
  const rootDir = await mkdtemp(join(tmpdir(), "orca-board-rows-457-"));
  const cleanups: (() => Promise<void>)[] = [() => rm(rootDir, { recursive: true, force: true })];
  let pushes = 0;
  try {
    const server = await startRowsServer(rootDir);
    cleanups.unshift(() => server.stop());
    const projectId = await projectIds(server);
    const code = await mintBoardPairingCode(server);
    const browser = await chromium.launch({
      args: [...CHROMIUM_LAUNCH_ARGS], headless: true,
      executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
    });
    cleanups.unshift(() => browser.close());
    const page = await browser.newPage({ locale: options.locale ?? "zh-CN", viewport: WIDE });
    await page.goto(new URL(`/#code=${encodeURIComponent(code)}`, server.baseUrl).href);
    await clickOpenByNameInSidebar(page, options.openByName);
    await page.locator("aside.board-sidebar").waitFor({ state: "visible", timeout: 8_000 });
    await run({
      page,
      projectId,
      projectRow: (project) => page.locator("aside.board-sidebar").getByTestId(`project-row-${projectId(project)}`),
      setStatus: async (address, status) => {
        pushes += 1;
        const change = { terminal: address, data: statusEventData(status, Date.now()) };
        await writeFile(join(rootDir, `push-${String(pushes)}.json`), JSON.stringify([change]), "utf8");
        const pid = Number.parseInt((await readFile(join(rootDir, "core.pid"), "utf8")).trim(), 10);
        process.kill(pid, "SIGUSR1");
      },
    });
  } finally {
    for (const cleanup of cleanups) await cleanup();
  }
}

/** The row's toggle: the row itself when it carries `aria-expanded`, else its single `[aria-expanded]` child. */
export async function toggleOf(row: Locator): Promise<Locator> {
  const rows = await row.count();
  if (rows !== 1) throw new Error(`the left column has ${String(rows)} project rows for this project, not 1`);
  if ((await row.getAttribute("aria-expanded")) !== null) return row;
  const inner = row.locator("[aria-expanded]");
  const count = await inner.count();
  if (count !== 1) throw new Error(`the project row carries no aria-expanded and has ${String(count)} [aria-expanded] children, not 1`);
  return inner;
}
