import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import type { HerdrStatus } from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "./board-browser-test-fixture.ts";
import { expandAllCollapsed } from "./board-terminal-tree-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

// #386 browser fixture: a fake herdr-core whose terminals carry every status the board knows, one project
// (`demo-repo`, local machine m1), the board opened in a real browser. Everything is read from outside:
// - a left-column row is `aside.board-sidebar [role="treeitem"][data-terminal-id="m1:<address>"]` (#352 contract);
// - its status dot is the `[data-status-dot]` element inside that row (value waiting / working / unseen / seen);
// - `agents.markRead` calls are the board's `POST .../agents/<agentId>/read` requests, recorded in order;
// - agent ids come from the server's own `GET /api/agents`.

const MARK_READ_PATH = /\/agents\/([^/]+)\/read$/u;
const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };

type HcStatus = "blocked" | "error" | "working" | "done" | "idle" | "unreported" | "shell";
export type BoardLocale = "zh-CN" | "en";

export interface DotTerminal {
  readonly address: string;
  readonly name: string;
  readonly status: HcStatus;
  readonly parent?: string;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface DotBoard {
  readonly page: Page;
  readonly sidebar: Locator;
  /** The left-column row of terminal `t<n>`. */
  readonly row: (address: string) => Locator;
  /** The status dot(s) inside that row. */
  readonly dot: (address: string) => Locator;
  /** Agent id of the AI with this display name, as the server lists it. */
  readonly agentIdOf: (name: string) => string;
  /** Agent ids the board sent `agents.markRead` for, in order. */
  readonly markReadCalls: () => readonly string[];
}

export const terminalId = (address: string): string => `m1:${address}`;

function hcStatusFields(status: HcStatus): { readonly turn: number; readonly reported: boolean; readonly status: HerdrStatus | null } {
  const app = "claude-code";
  if (status === "shell" || status === "unreported") return { turn: 0, reported: false, status: null };
  if (status === "blocked") return { turn: 1, reported: true, status: { state: "blocked", kind: "permission", app } };
  return { turn: 1, reported: true, status: { state: status, app } };
}

function toDotTerminalSpec(workDir: string, spec: DotTerminal, index: number, baseCreatedMs: number): FakeHerdrTerminalSpec {
  const createdMs = baseCreatedMs + index * 1_000;
  const program = spec.status === "shell" ? "bash" : "claude";
  return {
    ...hcStatusFields(spec.status),
    address: spec.address,
    name: spec.name,
    labels: spec.labels ?? {},
    parent: spec.parent ?? null,
    cwd: workDir,
    createdMs,
    statusMs: createdMs + 60_000,
    pid: 3_000 + index,
    argv: [program],
    foreground: { pid: 4_000 + index, name: program, argv: [program], cwd: workDir },
    screen: "DOTS_386_SCREEN",
  };
}

async function startDotFakeHerdr(rootDir: string, terminals: readonly DotTerminal[]): Promise<FakeHerdrServerHandle> {
  const workDir = join(rootDir, "demo-repo");
  mkdirSync(workDir, { recursive: true });
  const baseCreatedMs = Date.now() - 150_000;
  return startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    matchTerminalByName: true,
    stripAttachMachinePrefix: true,
    terminals: terminals.map((spec, index) => toDotTerminalSpec(workDir, spec, index, baseCreatedMs)),
  });
}

async function startDotServer(rootDir: string, hcBin: string): Promise<RunningServer> {
  const env = {
    ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: hcBin, HC_SESSION: "isolated-board-dots-e2e-386",
    XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  return bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
    bootWithBoardClock((now) => startServer({ boardDistDir, configOptions: { env }, sessionLocator: NO_SESSION, now })));
}

async function ownerRequest(server: RunningServer, method: "GET" | "POST", path: string): Promise<string> {
  const headers = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` };
  const res = await fetch(`${server.baseUrl}${path}`, { method, headers });
  if (res.status !== 200) throw new Error(`${method} ${path} failed with status ${String(res.status)}`);
  return res.text();
}

const AgentListSchema = z.object({
  projects: z.array(z.object({ agents: z.array(z.object({ id: z.string(), name: z.string() })) })),
});

async function listAgentIds(server: RunningServer): Promise<ReadonlyMap<string, string>> {
  const listed = parseJson(await ownerRequest(server, "GET", "/api/agents"), AgentListSchema);
  return new Map(listed.projects.flatMap((project) => project.agents.map((agent) => [agent.name, agent.id] as const)));
}

function recordMarkReads(page: Page): () => readonly string[] {
  const calls: string[] = [];
  page.on("request", (request) => {
    const match = request.method() === "POST" ? MARK_READ_PATH.exec(new URL(request.url()).pathname) : null;
    if (match?.[1] !== undefined) calls.push(decodeURIComponent(match[1]));
  });
  return () => [...calls];
}

interface OpenedBoard {
  readonly page: Page;
  readonly markReadCalls: () => readonly string[];
}

async function openBoard(context: BrowserContext, server: RunningServer, openByName: string): Promise<OpenedBoard> {
  const code = await mintBoardPairingCode(server);
  const page = await context.newPage();
  const markReadCalls = recordMarkReads(page);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  const sidebar = page.locator("aside.board-sidebar");
  await sidebar.waitFor({ state: "visible", timeout: 8_000 });
  await expandAllCollapsed(sidebar);
  await page.getByText(openByName, { exact: true }).first().click();
  await expandAllCollapsed(sidebar);
  await page.mouse.move(1_279, 799);
  return { page, markReadCalls };
}

/**
 * Starts the server once, then for each locale opens the board in a fresh context, clicks `openByName` (an AI
 * that is not `new_reply`, so nothing is marked read on the way in), expands every collapsed place in the
 * left column, parks the mouse in the bottom-right corner and hands the board over.
 */
export async function withDotBoard(
  terminals: readonly DotTerminal[],
  options: { readonly locales: readonly BoardLocale[]; readonly openByName: string },
  run: (board: DotBoard, locale: BoardLocale) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-dots-386-"));
  let fakeHerdr: FakeHerdrServerHandle | null = null;
  let server: RunningServer | null = null;
  try {
    fakeHerdr = await startDotFakeHerdr(rootDir, terminals);
    server = await startDotServer(rootDir, fakeHerdr.hcBin);
    const running = server;
    const agentIds = await listAgentIds(running);
    for (const locale of options.locales) {
      await withBoardBrowserContext({ viewport: { width: 1280, height: 800 }, locale }, async (context) => {
        const { page, markReadCalls } = await openBoard(context, running, options.openByName);
        const sidebar = page.locator("aside.board-sidebar");
        const row = (address: string): Locator => sidebar.locator(`[role="treeitem"][data-terminal-id="${terminalId(address)}"]`);
        const agentIdOf = (name: string): string => {
          const id = agentIds.get(name);
          if (id === undefined) throw new Error(`the server lists no AI named ${name}`);
          return id;
        };
        await run({ page, sidebar, row, dot: (address) => row(address).locator("[data-status-dot]"), agentIdOf, markReadCalls }, locale);
      });
    }
  } finally {
    if (server !== null) await server.stop();
    await fakeHerdr?.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}
