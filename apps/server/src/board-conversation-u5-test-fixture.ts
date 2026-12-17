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
import { startServer, type RunningServer } from "./index.ts";

export type U5Locale = "zh-CN" | "en";
export type U5HcState = "working" | "done" | "idle" | "unreported" | "permission" | "question" | "auth" | "error";

export interface U5TerminalSpec {
  readonly address: string;
  readonly name: string | null;
  readonly project: string;
  readonly state: U5HcState;
  readonly provider?: "claude-code" | "agy";
  readonly labels?: Readonly<Record<string, string>>;
}

export interface U5Viewport {
  readonly width: number;
  readonly height: number;
}

export const U5_MOBILE: U5Viewport = { width: 390, height: 844 };
export const U5_DESKTOP: U5Viewport = { width: 1280, height: 800 };
export const U5_SCREEN_TEXT = "U5_TERMINAL_SCREEN_READY";
export const U5_LAST_REPLY_MARK = "U5_CONVERSATION_LAST_REPLY";
export const U5_PIN_LABEL_KEY = "orca.pinned";
export const U5_NAME_LABEL_KEY = "orca.name";

const BOARD_DIR = resolve(import.meta.dirname, "../../board");
const BORN_MS = Date.parse("2026-12-10T09:00:00.000Z");
const SESSION_ID = "sess-u5-642";
const METHODS = ["hello", "events.subscribe", "terminal.list", "machine.list", "terminal.get", "terminal.read", "terminal.attach", "terminal.label"];
const RequestSchema = z.object({ id: z.union([z.number(), z.string()]).optional(), method: z.string(), params: z.record(z.string(), z.unknown()).optional() });
const LabelParamsSchema = z.object({ terminal: z.string(), labels: z.record(z.string(), z.string()) });

interface HeldTerminal {
  readonly spec: U5TerminalSpec;
  readonly cwd: string;
  readonly pid: number;
  readonly born: number;
  labels: Record<string, string>;
}

interface TcpClient { readonly socket: Socket; inbox: Buffer; framed: boolean; listening: boolean }

function buildStatusFields(state: U5HcState, app: string): Record<string, unknown> {
  if (state === "unreported") return { turn: 0, reported: false, status: null };
  if (state === "permission" || state === "question" || state === "auth") return { turn: 1, reported: true, status: { state: "blocked", kind: state, app } };
  return { turn: 1, reported: true, status: { state, app } };
}

function toWireTerminal(held: HeldTerminal): Record<string, unknown> {
  const provider = held.spec.provider ?? "claude-code";
  const bin = provider === "agy" ? "agy" : "claude";
  return {
    ...buildStatusFields(held.spec.state, provider),
    address: held.spec.address, name: held.spec.name, parent: null, labels: { ...held.labels },
    cwd: held.cwd, argv: [bin], state: "live", title: "", pid: held.pid, created_ms: held.born, status_ms: held.born + 30_000,
    foreground: { pid: held.pid, name: bin, argv: [bin], cwd: held.cwd },
  };
}

function writeFrame(socket: Socket, channel: number, kind: number, body: Buffer): void {
  if (socket.destroyed) return;
  const head = Buffer.alloc(9);
  head.writeUInt32LE(channel, 0);
  head.writeUInt8(kind, 4);
  head.writeUInt32LE(body.length, 5);
  socket.write(Buffer.concat([head, body]));
}

export class FakeU5Core {
  private readonly held = new Map<string, HeldTerminal>();
  private readonly clients = new Set<TcpClient>();
  private readonly listener: Server;
  private port = 0;
  private seq = 1;
  private lastChannel = 0;

  private constructor(specs: readonly U5TerminalSpec[], rootDir: string) {
    specs.forEach((spec, idx) => {
      const cwd = join(rootDir, spec.project);
      mkdirSync(cwd, { recursive: true });
      this.held.set(spec.address, { spec, cwd, pid: 18_000 + idx, born: BORN_MS + idx * 1_000, labels: { ...(spec.labels ?? {}) } });
    });
    this.listener = createServer((socket) => { this.attachSocket(socket); });
  }

  static async start(specs: readonly U5TerminalSpec[], rootDir: string): Promise<FakeU5Core> {
    for (const project of new Set(specs.map((s) => s.project))) {
      const dir = join(rootDir, project);
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    }
    const core = new FakeU5Core(specs, rootDir);
    await new Promise<void>((done) => { core.listener.listen(0, "127.0.0.1", done); });
    const bound = core.listener.address();
    if (bound === null || typeof bound === "string") throw new Error("fake U5 core missing TCP port");
    core.port = bound.port;
    return core;
  }

  relayIn(dir: string): string {
    const binPath = join(dir, "fake-hc-u5-relay");
    const body = `#!/usr/bin/env node\nimport { connect } from "node:net";\nconst s = connect({ host: "127.0.0.1", port: ${String(this.port)} });\n`
      + "process.stdin.pipe(s).pipe(process.stdout);\ns.on('close', () => process.exit(0));\ns.on('error', () => process.exit(1));\n";
    writeFileSync(binPath, body, { encoding: "utf8", mode: 0o755 });
    chmodSync(binPath, 0o755);
    return binPath;
  }

  labelsOf(address: string): Readonly<Record<string, string>> {
    const held = this.held.get(address);
    if (held === undefined) throw new Error(`unknown terminal ${address}`);
    return { ...held.labels };
  }

  async close(): Promise<void> {
    for (const client of this.clients) client.socket.destroy();
    await new Promise<void>((done) => { this.listener.close(() => { done(); }); });
  }

  private attachSocket(socket: Socket): void {
    const client: TcpClient = { socket, inbox: Buffer.alloc(0), framed: false, listening: false };
    this.clients.add(client);
    socket.on("data", (chunk: Buffer) => { this.onData(client, chunk); });
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => { this.clients.delete(client); });
  }

  private onData(client: TcpClient, chunk: Buffer): void {
    client.inbox = Buffer.concat([client.inbox, chunk]);
    while (!client.framed) {
      const nl = client.inbox.indexOf(10);
      if (nl < 0) return;
      const line = client.inbox.subarray(0, nl).toString("utf8").trim();
      client.inbox = client.inbox.subarray(nl + 1);
      if (line.length > 0) this.handleRequest(client, parseJson(line, RequestSchema));
    }
    while (client.inbox.length >= 9) {
      const len = client.inbox.readUInt32LE(5);
      if (client.inbox.length < 9 + len) return;
      const [channel, kind, body] = [client.inbox.readUInt32LE(0), client.inbox.readUInt8(4), client.inbox.subarray(9, 9 + len)];
      client.inbox = client.inbox.subarray(9 + len);
      if (channel === 0 && kind === 0) this.handleRequest(client, parseJson(body.toString("utf8"), RequestSchema));
      else if (kind === 2) writeFrame(client.socket, channel, 2, Buffer.alloc(0));
    }
  }

  private sendReply(client: TcpClient, id: string | number | undefined, payload: Record<string, unknown>): void {
    if (id === undefined || client.socket.destroyed) return;
    const json = JSON.stringify({ jsonrpc: "2.0", id, ...payload });
    if (client.framed) writeFrame(client.socket, 0, 0, Buffer.from(json, "utf8"));
    else client.socket.write(`${json}\n`);
  }

  private handleRequest(client: TcpClient, req: z.infer<typeof RequestSchema>): void {
    const params = req.params ?? {};
    if (req.method === "hello") {
      const wantsFramed = params["framed"] === true;
      this.sendReply(client, req.id, {
        result: { core: { id: "u5-core", name: "u5-host" }, framed: wantsFramed, version: "0.1.23", generation: 1, features: ["framed", "attach", "resize_notifications"], methods: METHODS },
      });
      if (wantsFramed) client.framed = true;
      return;
    }
    if (req.method === "terminal.attach") {
      const target = typeof params["terminal"] === "string" ? this.held.get(params["terminal"]) : undefined;
      const record = target !== undefined ? toWireTerminal(target) : {};
      this.lastChannel += 1;
      const ch = this.lastChannel;
      this.sendReply(client, req.id, { result: { channel: ch, resize_notifications: true, automatic_input: true, terminal: { ...record, cols: 80, rows: 24 } } });
      writeFrame(client.socket, ch, 0, Buffer.from(`${U5_SCREEN_TEXT}\r\n`, "utf8"));
      return;
    }
    this.sendReply(client, req.id, this.dispatchSimple(client, req.method, params));
  }

  private dispatchSimple(client: TcpClient, method: string, params: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const terminals = [...this.held.values()].map(toWireTerminal);
    if (method === "events.subscribe") { client.listening = true; return { result: { seq: this.seq, terminals, channel: null } }; }
    if (method === "terminal.list") return { result: { terminals, hidden_finished: 0, machines: [] } };
    if (method === "machine.list") return { result: { machines: [] } };
    if (method === "terminal.read") return { result: { text: U5_SCREEN_TEXT, complete: true, how: "screen", why: null } };
    if (method === "terminal.get") {
      const held = typeof params["terminal"] === "string" ? this.held.get(params["terminal"]) : undefined;
      return held !== undefined ? { result: toWireTerminal(held) } : { error: { code: -32000, message: "not_found" } };
    }
    if (method === "terminal.label") return this.applyLabel(params);
    return { error: { code: -32601, message: "unknown method" } };
  }

  private applyLabel(params: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const parsed = LabelParamsSchema.safeParse(params);
    if (!parsed.success) return { error: { code: -32602, message: "invalid_params" } };
    const held = this.held.get(parsed.data.terminal);
    if (held === undefined) return { error: { code: -32000, message: "not_found" } };
    for (const [k, v] of Object.entries(parsed.data.labels)) {
      if (v === "") Reflect.deleteProperty(held.labels, k);
      else held.labels[k] = v;
    }
    queueMicrotask(() => { this.broadcastLabels(parsed.data.terminal, { ...held.labels }); });
    return { result: toWireTerminal(held) };
  }

  private broadcastLabels(terminal: string, labels: Record<string, string>): void {
    this.seq += 1;
    const line = `${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: this.seq, type: "labels", terminal, data: { labels } } })}\n`;
    for (const client of this.clients) if (client.listening && !client.socket.destroyed) client.socket.write(line);
  }
}

function buildConversationLines(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 14; i += 1) {
    lines.push(JSON.stringify({ type: "user", timestamp: new Date(BORN_MS + i * 2_000).toISOString(), message: { content: `Owner turn ${String(i)} checking header.` } }));
    lines.push(JSON.stringify({ type: "assistant", timestamp: new Date(BORN_MS + i * 2_000 + 1_000).toISOString(), message: { content: [{ type: "text", text: `Reply ${String(i)} body text for scroll check.` }] } }));
  }
  lines.push(JSON.stringify({ type: "assistant", timestamp: new Date(BORN_MS + 60_000).toISOString(), message: { content: [{ type: "text", text: `${U5_LAST_REPLY_MARK} ready.` }] } }));
  return `${lines.join("\n")}\n`;
}

export interface U5BoardEnv {
  readonly core: FakeU5Core;
  readonly openPage: (options: { readonly viewport: U5Viewport; readonly locale: U5Locale; readonly blockMarkRead?: boolean }) => Promise<Page>;
}

export async function withU5Board(
  options: { readonly terminals: readonly U5TerminalSpec[]; readonly withSession?: boolean },
  run: (env: U5BoardEnv) => Promise<void>,
): Promise<void> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-u5-642-")));
  const core = await FakeU5Core.start(options.terminals, rootDir);
  const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
  writeFileSync(convFile, buildConversationLines(), "utf8");
  const sessionLocator: SessionLocatorPort = options.withSession === true
    ? { locate: () => Promise.resolve({ kind: "located", session: { provider: "claude_code", sessionId: ConversationSessionIdSchema.parse(SESSION_ID), filePath: convFile, fullFilePath: null, fileExists: true } }) }
    : { locate: () => Promise.resolve({ kind: "empty" }) };
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  try {
    const distDir = join(rootDir, "board-dist");
    await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
    const env = { ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(rootDir), HC_SESSION: "isolated-u5-642-e2e", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data") };
    server = await bootWithBoardClock((now) => startServer({ boardDistDir: distDir, configOptions: { env }, sessionLocator, now }));
    browser = await chromium.launch({ executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }), headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    const [liveServer, liveBrowser] = [server, browser];
    await run({
      core,
      openPage: async ({ viewport, locale, blockMarkRead = false }) => {
        const page = await (await liveBrowser.newContext({ viewport: { ...viewport }, locale })).newPage();
        if (blockMarkRead) await page.route(/\/agents\/[^/]+\/read(?:\?|$)/u, (r) => (r.request().method() === "POST" ? r.abort() : r.continue()));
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

export async function expandAllIn(scope: Locator): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    const toggle = scope.locator(COLLAPSED_SELECTOR).filter({ visible: true }).first();
    if ((await toggle.count()) === 0) return;
    await toggle.click();
  }
}

export async function openAgentConversation(page: Page, agentId: string): Promise<void> {
  const list = page.locator('[data-testid="sidebar-project-list"], [data-testid="project-list"]').filter({ visible: true }).first();
  if ((await list.count()) === 0) {
    await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).click();
    const dialog = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    await expandAllIn(dialog);
    await dialog.getByTestId(`agent-open-${agentId}`).first().click();
    await dialog.waitFor({ state: "hidden", timeout: 4_000 });
  } else {
    await expandAllIn(list);
    await list.getByTestId(`agent-open-${agentId}`).first().click();
  }
  await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 5_000 });
}

export function conversationHeaderMenuTrigger(page: Page): Locator {
  return page.getByTestId("conversation-view").locator('header button[aria-haspopup="menu"]').filter({ visible: true }).first();
}
