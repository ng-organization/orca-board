import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { z } from "zod";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import type { HerdrStatus } from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import { readIdentified } from "./testing/identified-projects-test-fixture.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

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
// - the bottom entry bar `[data-testid="sidebar-bottom-entries"]` sits below the project rows; CI, quota, devices and the language switch live in its "more" menu (`role="tablist"` removed in #648).
// Project ids come from the server's own `GET /api/agents`.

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
function buildRowsStatus(status: AiStatus): HerdrStatus {
  return status === "blocked"
    ? { state: "blocked", kind: "permission", app: "claude-code" }
    : { state: status, app: "claude-code" };
}

function toRowsTerminalSpec(rootDir: string, spec: RowsTerminal, index: number): FakeHerdrTerminalSpec {
  const cwd = join(rootDir, spec.project);
  const program = spec.status === "shell" ? "bash" : "claude";
  const createdMs = FIRST_CREATED_MS + index * 1_000;
  return {
    address: spec.address,
    name: spec.name,
    cwd,
    createdMs,
    pid: 5_100 + index,
    argv: [program],
    foreground: { pid: 6_100 + index, name: program, argv: [program], cwd },
    screen: "ROWS_457_SCREEN",
    ...(spec.status === "shell"
      ? { turn: 0, reported: false, status: null, statusMs: null }
      : { turn: 1, reported: true, status: buildRowsStatus(spec.status), statusMs: createdMs + 60_000 }),
  };
}

async function startRowsFakeHerdr(rootDir: string): Promise<FakeHerdrServerHandle> {
  for (const project of ALL_PROJECTS) {
    await mkdir(join(rootDir, project), { recursive: true });
    execFileSync("git", ["init", "-q", join(rootDir, project)], { stdio: "ignore" });
  }
  return startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    matchTerminalByName: true,
    stripAttachMachinePrefix: true,
    terminals: STANDARD_TERMINALS.map((spec, index) => toRowsTerminalSpec(rootDir, spec, index)),
  });
}

async function startRowsServer(rootDir: string, hcBin: string): Promise<RunningServer> {
  const env = {
    ORCA_HC_BIN: hcBin, ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0",
    HC_SESSION: "isolated-board-project-rows-e2e-457",
    XDG_DATA_HOME: join(rootDir, "xdg-data"), XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
  };
  return bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
    bootWithBoardClock((now) => startServer({ sessionLocator: NO_SESSION, boardDistDir, configOptions: { env }, now })));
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
  const listed = parseJson(await readIdentified(() => asOwner(server, "GET", "/api/agents")), ProjectsSchema);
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
  try {
    const fakeHerdr = await startRowsFakeHerdr(rootDir);
    cleanups.unshift(() => fakeHerdr.close());
    const server = await startRowsServer(rootDir, fakeHerdr.hcBin);
    cleanups.unshift(() => server.stop());
    const projectId = await projectIds(server);
    const code = await mintBoardPairingCode(server);
    await withBoardBrowserContext({ locale: options.locale ?? "zh-CN", viewport: WIDE }, async (context) => {
      const page = await context.newPage();
      await page.goto(new URL(`/#code=${encodeURIComponent(code)}`, server.baseUrl).href);
      await clickOpenByNameInSidebar(page, options.openByName);
      await page.locator("aside.board-sidebar").waitFor({ state: "visible", timeout: 8_000 });
      await run({
        page,
        projectId,
        projectRow: (project) => page.locator("aside.board-sidebar").getByTestId(`project-row-${projectId(project)}`),
        setStatus: (address, status) => {
          const atMs = Date.now();
          const nextStatus = buildRowsStatus(status);
          fakeHerdr.patchTerminal(address, { reported: true, status: nextStatus, statusMs: atMs });
          fakeHerdr.emitEvent({ type: "status", terminal: address, data: { reported: true, status: nextStatus, status_ms: atMs } });
          return Promise.resolve();
        },
      });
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
