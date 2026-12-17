import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { expandAllCollapsed } from "./board-terminal-tree-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #386 browser fixture: a fake herdr-core whose terminals carry every status the board knows, one project
// (`demo-repo`, local machine m1), the board opened in a real browser. Everything is read from outside:
// - a left-column row is `aside.board-sidebar [role="treeitem"][data-terminal-id="m1:<address>"]` (#352 contract);
// - its status dot is the `[data-status-dot]` element inside that row (value waiting / working / unseen / seen);
// - `agents.markRead` calls are the board's `POST .../agents/<agentId>/read` requests, recorded in order;
// - agent ids come from the server's own `GET /api/agents`.
const MARK_READ_PATH = /\/agents\/([^/]+)\/read$/u;
const BOARD_DIR = resolve(import.meta.dirname, "../../board");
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

function hcStatusFields(status: HcStatus): Record<string, unknown> {
  const app = "claude-code";
  if (status === "shell" || status === "unreported") return { turn: 0, reported: false, status: null };
  if (status === "blocked") return { turn: 1, reported: true, status: { state: "blocked", kind: "permission", app } };
  return { turn: 1, reported: true, status: { state: status, app } };
}

function buildHcRecord(workDir: string, spec: DotTerminal, index: number): Record<string, unknown> {
  const createdMs = Date.parse("2026-12-09T09:00:00.000Z") + index * 1_000;
  const program = spec.status === "shell" ? "bash" : "claude";
  return {
    address: spec.address, name: spec.name, labels: spec.labels ?? {}, parent: spec.parent ?? null,
    cwd: workDir, state: "live", created_ms: createdMs, status_ms: createdMs + 60_000, title: "",
    pid: 3_000 + index, argv: [program], foreground: { pid: 4_000 + index, name: program, argv: [program], cwd: workDir },
    ...hcStatusFields(spec.status),
  };
}

// `terminal.label` behaves like herdr-core's (merge, `key=` with an empty value removes), so a backend that
// writes `herdr.seen` gets an answer; other unknown methods stay unanswered, as in the #352 fixtures. Only
// `hc connect` (JSON-RPC on stdin/stdout) is faked; any other way of running it fails at once instead of hanging.
function writeFakeHc(rootDir: string, records: readonly Record<string, unknown>[]): string {
  const binPath = join(rootDir, "fake-hc-status-dots");
  const script = [
    "#!/usr/bin/env node",
    'import { createInterface } from "node:readline";',
    "if (process.argv[2] !== 'connect') { process.stderr.write('fake hc: only `connect` is supported\\n'); process.exit(2); }",
    `const terminals = ${JSON.stringify(records)};`,
    "const out = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');",
    "const relabel = (target, labels) => {",
    "  const found = terminals.find((t) => t.address === target || target.endsWith('/' + t.address) || t.name === target);",
    "  if (found === undefined) return null;",
    "  const next = { ...found.labels };",
    "  for (const [k, v] of Object.entries(labels ?? {})) { if (v === '') delete next[k]; else next[k] = String(v); }",
    "  found.labels = next;",
    "  return found;",
    "};",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  if (!line.trim()) return;",
    "  const { id, method, params } = JSON.parse(line);",
    "  if (method === 'hello') return out({ id, result: { core: { id: 'local-core', name: 'local-host' } } });",
    "  if (method === 'events.subscribe') return out({ id, result: { seq: 1, terminals } });",
    "  if (method === 'terminal.list') return out({ id, result: { terminals, hidden_finished: 0, machines: [] } });",
    "  if (method === 'machine.list') return out({ id, result: { machines: [] } });",
    "  if (method === 'terminal.read') return out({ id, result: { text: 'DOTS_386_SCREEN', complete: true, how: 'screen', why: null } });",
    "  if (method !== 'terminal.label') return;",
    "  const found = relabel(String(params?.terminal ?? ''), params?.labels);",
    "  if (found === null) return out({ id, error: { code: -32000, message: 'not_found', data: { kind: 'not_found' } } });",
    "  return out({ id, result: found });",
    "});",
  ].join("\n");
  writeFileSync(binPath, `${script}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

async function startDotServer(rootDir: string, terminals: readonly DotTerminal[]): Promise<RunningServer> {
  const workDir = join(rootDir, "demo-repo");
  mkdirSync(workDir, { recursive: true });
  const fakeHcBin = writeFakeHc(rootDir, terminals.map((spec, index) => buildHcRecord(workDir, spec, index)));
  const outDir = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir, emptyOutDir: true } });
  const env = {
    ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: fakeHcBin, HC_SESSION: "isolated-board-dots-e2e-386",
    XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  return bootWithBoardClock((now) => startServer({ boardDistDir: outDir, configOptions: { env }, sessionLocator: NO_SESSION, now }));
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

async function openBoard(browser: Browser, server: RunningServer, locale: BoardLocale, openByName: string): Promise<OpenedBoard> {
  const code = await mintBoardPairingCode(server);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale });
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
 * Starts the server and a browser once, then for each locale opens the board, clicks `openByName` (an AI
 * that is not `new_reply`, so nothing is marked read on the way in), expands every collapsed place in the
 * left column, parks the mouse in the bottom-right corner and hands the board over.
 */
export async function withDotBoard(
  terminals: readonly DotTerminal[],
  options: { readonly locales: readonly BoardLocale[]; readonly openByName: string },
  run: (board: DotBoard, locale: BoardLocale) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-dots-386-"));
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  try {
    server = await startDotServer(rootDir, terminals);
    const agentIds = await listAgentIds(server);
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    for (const locale of options.locales) {
      const { page, markReadCalls } = await openBoard(browser, server, locale, options.openByName);
      const sidebar = page.locator("aside.board-sidebar");
      const row = (address: string): Locator => sidebar.locator(`[role="treeitem"][data-terminal-id="${terminalId(address)}"]`);
      const agentIdOf = (name: string): string => {
        const id = agentIds.get(name);
        if (id === undefined) throw new Error(`the server lists no AI named ${name}`);
        return id;
      };
      await run({ page, sidebar, row, dot: (address) => row(address).locator("[data-status-dot]"), agentIdOf, markReadCalls }, locale);
      await page.context().close();
    }
  } finally {
    if (browser !== null) await browser.close();
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}
