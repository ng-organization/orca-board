import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConversationSessionIdSchema, parseJson } from "@orca-board/contract";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, mintBoardPairingCode, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";
import { settleFrames } from "./board-composer-test-fixture.ts";
import type { U6Record } from "./board-conversation-u6-records-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

type U6HcState = "working" | "done" | "idle";

export interface U6TerminalSpec {
  readonly address: string;
  readonly name: string;
  readonly project: string;
  readonly state: U6HcState;
  readonly statusMs?: number;
  readonly activityMsg?: string;
  readonly records?: readonly U6Record[];
}

interface U6Viewport {
  readonly width: number;
  readonly height: number;
}

export const U6_MOBILE: U6Viewport = { width: 390, height: 844 };
export const U6_DESKTOP: U6Viewport = { width: 1280, height: 800 };

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const BASE_MS = Date.parse("2026-12-10T09:00:00.000Z");
const METHODS = ["hello", "events.subscribe", "terminal.list", "machine.list", "terminal.get", "terminal.read"];
const RequestSchema = z.object({ id: z.union([z.number(), z.string()]).optional(), method: z.string(), params: z.record(z.string(), z.unknown()).optional() });
const ToggleBetweenSchema = z.array(z.object({ idx: z.number(), text: z.string(), expanded: z.string(), height: z.number() }));

interface HeldTerminal {
  readonly spec: U6TerminalSpec;
  readonly cwd: string;
  readonly pid: number;
  readonly born: number;
  state: U6HcState;
  statusMs: number;
  activityMsg: string | undefined;
}

interface TcpClient { readonly socket: Socket; inbox: Buffer; listening: boolean }

function toWireTerminal(held: HeldTerminal): Record<string, unknown> {
  const status: Record<string, unknown> = { state: held.state, app: "claude-code" };
  if (held.activityMsg !== undefined) status["msg"] = held.activityMsg;
  return {
    turn: 1, reported: true, status, status_ms: held.statusMs,
    address: held.spec.address, name: held.spec.name, parent: null, labels: {},
    cwd: held.cwd, argv: ["claude"], state: "live", title: "", pid: held.pid, created_ms: held.born,
    foreground: { pid: held.pid, name: "claude", argv: ["claude"], cwd: held.cwd },
  };
}

class FakeU6Core {
  private readonly held = new Map<string, HeldTerminal>();
  private readonly clients = new Set<TcpClient>();
  private readonly listener: Server;
  private port = 0;
  private seq = 1;

  private constructor(specs: readonly U6TerminalSpec[], rootDir: string) {
    specs.forEach((spec, idx) => {
      const cwd = join(rootDir, spec.project);
      mkdirSync(cwd, { recursive: true });
      const born = BASE_MS + idx * 1_000;
      this.held.set(spec.address, {
        spec, cwd, pid: 19_000 + idx, born, state: spec.state,
        statusMs: spec.statusMs ?? born + 30_000, activityMsg: spec.activityMsg,
      });
    });
    this.listener = createServer((socket) => { this.attachSocket(socket); });
  }

  static async start(specs: readonly U6TerminalSpec[], rootDir: string): Promise<FakeU6Core> {
    for (const project of new Set(specs.map((s) => s.project))) {
      const dir = join(rootDir, project);
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    }
    const core = new FakeU6Core(specs, rootDir);
    await new Promise<void>((done) => { core.listener.listen(0, "127.0.0.1", done); });
    const bound = core.listener.address();
    if (bound === null || typeof bound === "string") throw new Error("fake U6 core missing TCP port");
    core.port = bound.port;
    return core;
  }

  pidOf(address: string): number {
    const held = this.held.get(address);
    if (held === undefined) throw new Error(`unknown terminal ${address}`);
    return held.pid;
  }

  relayIn(dir: string): string {
    const binPath = join(dir, "fake-hc-u6-relay");
    const body = `#!/usr/bin/env node\nimport { connect } from "node:net";\nconst s = connect({ host: "127.0.0.1", port: ${String(this.port)} });\n`
      + "process.stdin.pipe(s).pipe(process.stdout);\ns.on('close', () => process.exit(0));\ns.on('error', () => process.exit(1));\n";
    writeFileSync(binPath, body, { encoding: "utf8", mode: 0o755 });
    chmodSync(binPath, 0o755);
    return binPath;
  }

  setStatus(address: string, state: U6HcState, activityMsg?: string): void {
    const held = this.held.get(address);
    if (held === undefined) throw new Error(`unknown terminal ${address}`);
    held.state = state;
    held.activityMsg = activityMsg;
    held.statusMs = Date.now();
    this.seq += 1;
    const status: Record<string, unknown> = { state, app: "claude-code" };
    if (activityMsg !== undefined) status["msg"] = activityMsg;
    const line = `${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: this.seq, type: "status", terminal: address, data: { status, reported: true, status_ms: held.statusMs } } })}\n`;
    for (const client of this.clients) if (client.listening && !client.socket.destroyed) client.socket.write(line);
  }

  async close(): Promise<void> {
    for (const client of this.clients) client.socket.destroy();
    await new Promise<void>((done) => { this.listener.close(() => { done(); }); });
  }

  private attachSocket(socket: Socket): void {
    const client: TcpClient = { socket, inbox: Buffer.alloc(0), listening: false };
    this.clients.add(client);
    socket.on("data", (chunk: Buffer) => { this.onData(client, chunk); });
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => { this.clients.delete(client); });
  }

  private onData(client: TcpClient, chunk: Buffer): void {
    client.inbox = Buffer.concat([client.inbox, chunk]);
    for (let nl = client.inbox.indexOf(10); nl >= 0; nl = client.inbox.indexOf(10)) {
      const line = client.inbox.subarray(0, nl).toString("utf8").trim();
      client.inbox = client.inbox.subarray(nl + 1);
      if (line.length > 0) this.handleRequest(client, parseJson(line, RequestSchema));
    }
  }

  private handleRequest(client: TcpClient, req: z.infer<typeof RequestSchema>): void {
    const terminals = [...this.held.values()].map(toWireTerminal);
    const params = req.params ?? {};
    let payload: Record<string, unknown> = { error: { code: -32601, message: "unknown method" } };
    if (req.method === "hello") payload = { result: { core: { id: "u6-core", name: "u6-host" }, framed: false, version: "0.1.23", generation: 1, features: [], methods: METHODS } };
    else if (req.method === "events.subscribe") { client.listening = true; payload = { result: { seq: this.seq, terminals, channel: null } }; }
    else if (req.method === "terminal.list") payload = { result: { terminals, hidden_finished: 0, machines: [] } };
    else if (req.method === "machine.list") payload = { result: { machines: [] } };
    else if (req.method === "terminal.read") payload = { result: { text: "U6_SCREEN", complete: true, how: "screen", why: null } };
    else if (req.method === "terminal.get") {
      const held = typeof params["terminal"] === "string" ? this.held.get(params["terminal"]) : undefined;
      payload = held !== undefined ? { result: toWireTerminal(held) } : { error: { code: -32000, message: "not_found" } };
    }
    if (req.id !== undefined && !client.socket.destroyed) client.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, ...payload })}\n`);
  }
}

function buildLocator(specs: readonly U6TerminalSpec[], core: FakeU6Core, rootDir: string): SessionLocatorPort {
  const byPid = new Map<number, { readonly sessionId: string; readonly filePath: string }>();
  for (const spec of specs) {
    if (spec.records === undefined) continue;
    const sessionId = `sess-u6-${spec.address}`;
    const filePath = join(rootDir, `${sessionId}.jsonl`);
    writeFileSync(filePath, `${spec.records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    byPid.set(core.pidOf(spec.address), { sessionId, filePath });
  }
  return {
    locate: (target) => {
      const found = target.rootPid !== null ? byPid.get(target.rootPid) : undefined;
      if (found === undefined) return Promise.resolve({ kind: "empty" });
      return Promise.resolve({
        kind: "located",
        session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse(found.sessionId), filePath: found.filePath, fullFilePath: null, fileExists: true },
      });
    },
  };
}

export async function withU6Board(
  options: { readonly terminals: readonly U6TerminalSpec[] },
  run: (env: { readonly core: FakeU6Core; readonly openPage: (viewport: U6Viewport) => Promise<Page> }) => Promise<void>,
): Promise<void> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-u6-643-")));
  const core = await FakeU6Core.start(options.terminals, rootDir);
  const sessionLocator = buildLocator(options.terminals, core, rootDir);
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  try {
    const distDir = join(rootDir, "board-dist");
    await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
    const env = { ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(rootDir), HC_SESSION: "isolated-u6-643-e2e", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data") };
    server = await bootWithBoardClock((now) => startServer({ boardDistDir: distDir, configOptions: { env }, sessionLocator, now }));
    browser = await chromium.launch({ executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }), headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    const [liveServer, liveBrowser] = [server, browser];
    await run({
      core,
      openPage: async (viewport) => {
        const page = await (await liveBrowser.newContext({ viewport: { ...viewport }, locale: "zh-CN" })).newPage();
        await page.goto(`${liveServer.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(liveServer))}`);
        await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
        await page.mouse.move(viewport.width - 1, viewport.height - 1);
        return page;
      },
    });
  } finally {
    if (browser !== null) await browser.close();
    if (server !== null) await server.stop();
    await core.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

const COLLAPSED_SELECTOR = 'button[aria-expanded="false"], [role="button"][aria-expanded="false"], [role="treeitem"][aria-expanded="false"]';

async function expandAllIn(scope: Locator): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    const toggle = scope.locator(COLLAPSED_SELECTOR).filter({ visible: true }).first();
    if ((await toggle.count()) === 0) return;
    await toggle.click({ timeout: 4_000 });
  }
}

export async function openU6Conversation(page: Page, agentId: string): Promise<void> {
  const list = page.locator('[data-testid="sidebar-project-list"], [data-testid="project-list"]').filter({ visible: true }).first();
  if ((await list.count()) === 0) {
    await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).click({ timeout: 4_000 });
    const dialog = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await dialog.waitFor({ state: "visible", timeout: 4_000 });
    await expandAllIn(dialog);
    await dialog.getByTestId(`agent-open-${agentId}`).first().click({ timeout: 4_000 });
    await dialog.waitFor({ state: "hidden", timeout: 4_000 });
  } else {
    await expandAllIn(list);
    await list.getByTestId(`agent-open-${agentId}`).first().click({ timeout: 4_000 });
  }
  await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 5_000 });
}

export async function listTogglesBetween(page: Page, startMarker: string, endMarker: string): Promise<z.infer<typeof ToggleBetweenSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`((a, b) => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    if (view === null) throw new Error("missing conversation-view");
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const findNode = (needle) => {
      const w = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n !== null; n = w.nextNode()) if (n.data.includes(needle) && n.parentElement !== null) return n.parentElement;
      throw new Error("missing marker: " + needle);
    };
    const [elA, elB] = [findNode(a), findNode(b)];
    const all = [...view.querySelectorAll('button[aria-expanded], [role="button"][aria-expanded]')];
    const out = [];
    all.forEach((btn, idx) => {
      if (!visible(btn) || btn.closest("header") !== null) return;
      const afterA = (elA.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      const beforeB = (btn.compareDocumentPosition(elB) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      if (afterA && beforeB) out.push({ idx, text: (btn.textContent ?? "").replace(/\\s+/g, " ").trim(), expanded: btn.getAttribute("aria-expanded") ?? "", height: btn.getBoundingClientRect().height });
    });
    return out;
  })(${JSON.stringify(startMarker)}, ${JSON.stringify(endMarker)})`);
  return ToggleBetweenSchema.parse(raw);
}
