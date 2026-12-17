import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import type { Page } from "playwright-core";
import { z } from "zod";
import { fakeHcExecWireResult } from "../adapters/herdr-exec-test-fixture.ts";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { startServer, type RunningServer, type SessionLocatorPort } from "../index.ts";
import { folderIn } from "./board-rename-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { makeRepo } from "./project-other-group-test-fixture.ts";

// Browser e2e fixture for #647 (U10 home project cards, pin ordering, default collapse,
// typography/styling, activity line, work-group indentation, plain terminals, empty state, and viewports).

export const PIN_LABEL_KEY = "orca.pinned";
export const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;

export type U10AiStatus = "idle" | "working" | "blocked" | "done" | "error" | "unreported";
export type U10BlockedKind = "permission" | "question" | "login";

export interface U10TerminalSpec {
  readonly address: string;
  readonly name: string;
  readonly project: string;
  readonly program?: "claude" | "shell";
  readonly status?: U10AiStatus;
  readonly blockedKind?: U10BlockedKind;
  readonly activity?: string;
  readonly parent?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
}

interface HeldTerminal {
  readonly spec: U10TerminalSpec;
  readonly cwd: string;
  readonly bornMs: number;
  status: U10AiStatus;
  blockedKind: U10BlockedKind;
  activity: string | undefined;
  statusMs: number;
  labels: Record<string, string>;
}

interface CoreClient {
  readonly socket: Socket;
  buffered: string;
  listening: boolean;
}

type RpcReply =
  | { readonly result: unknown }
  | { readonly error: { readonly code: number; readonly message: string } };

const BORN_BASE_MS = Date.parse("2026-12-16T08:00:00.000Z");
const FAST_TOML = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";
const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const RpcRequestSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

function buildStatusPayload(
  status: U10AiStatus,
  blockedKind: U10BlockedKind,
  activity: string | undefined,
  statusMs: number,
): Record<string, unknown> {
  if (status === "unreported") return { reported: false, status: null, status_ms: null };
  const msgField = activity !== undefined ? { msg: activity } : {};
  const stateObj =
    status === "blocked"
      ? { state: "blocked", kind: blockedKind, app: "claude-code", ...msgField }
      : { state: status, app: "claude-code", ...msgField };
  return { reported: true, status: stateObj, status_ms: statusMs };
}

function toWireTerminal(held: HeldTerminal, index: number): Record<string, unknown> {
  const isShell = held.spec.program === "shell";
  const command = isShell ? "zsh" : "claude";
  const statusFields = isShell
    ? { turn: 0, reported: false, status: null, status_ms: null }
    : { turn: 1, ...buildStatusPayload(held.status, held.blockedKind, held.activity, held.statusMs) };
  return {
    address: held.spec.address, name: held.spec.name, parent: held.spec.parent ?? null,
    labels: { ...held.labels }, cwd: held.cwd, argv: [command], state: "live", created_ms: held.bornMs,
    title: "", pid: 7_100 + index, foreground: { pid: 7_500 + index, name: command, argv: [command], cwd: held.cwd },
    ...statusFields,
  };
}

export class FakeU10Core {
  private readonly held = new Map<string, HeldTerminal>();
  private readonly clients = new Set<CoreClient>();
  private readonly listener: Server;
  private port = 0;
  private seq = 1;

  private constructor(specs: readonly U10TerminalSpec[], projectDirs: ReadonlyMap<string, string>) {
    specs.forEach((spec, index) => {
      const cwd = projectDirs.get(spec.project);
      if (cwd === undefined) throw new Error(`missing repo dir for project ${spec.project}`);
      const bornMs = BORN_BASE_MS + index * 1_000;
      this.held.set(spec.address, {
        spec, cwd, bornMs, status: spec.status ?? "idle", blockedKind: spec.blockedKind ?? "permission",
        activity: spec.activity, statusMs: bornMs + 30_000, labels: { ...(spec.labels ?? {}) },
      });
    });
    this.listener = createServer((socket) => { this.attach(socket); });
  }

  static async start(specs: readonly U10TerminalSpec[], projectDirs: ReadonlyMap<string, string>): Promise<FakeU10Core> {
    const core = new FakeU10Core(specs, projectDirs);
    await new Promise<void>((done) => { core.listener.listen(0, "127.0.0.1", done); });
    const addr = core.listener.address();
    if (addr === null || typeof addr === "string") throw new Error("fake u10 core has no TCP port");
    core.port = addr.port;
    return core;
  }

  relayIn(dir: string): string {
    const path = join(dir, "hc-u10-relay");
    const body =
      '#!/usr/bin/env node\nimport { connect } from "node:net";\n' +
      `const s = connect({ host: "127.0.0.1", port: ${String(this.port)} });\n` +
      "process.stdin.pipe(s).pipe(process.stdout);\ns.on('close', () => process.exit(0));\ns.on('error', () => process.exit(1));\n";
    writeFileSync(path, body, { encoding: "utf8", mode: 0o755 });
    return path;
  }

  setStatus(
    address: string,
    status: U10AiStatus,
    options?: { readonly blockedKind?: U10BlockedKind; readonly activity?: string },
  ): void {
    const held = this.held.get(address);
    if (held === undefined) throw new Error(`unknown terminal ${address}`);
    held.status = status;
    if (options?.blockedKind !== undefined) held.blockedKind = options.blockedKind;
    if (options?.activity !== undefined) held.activity = options.activity;
    held.statusMs = Date.now();
    this.pushEvent("status", address, buildStatusPayload(held.status, held.blockedKind, held.activity, held.statusMs));
  }

  async close(): Promise<void> {
    for (const client of this.clients) client.socket.destroy();
    await new Promise<void>((done) => { this.listener.close(() => { done(); }); });
  }

  private listTerminals(): Record<string, unknown>[] {
    return [...this.held.values()].map((held, index) => toWireTerminal(held, index));
  }

  private handleRpc(method: string, client: CoreClient): RpcReply {
    if (method === "hello") return { result: { core: { id: "u10-core-id", name: "u10-core" }, version: "0.1.23" } };
    if (method === "events.subscribe") {
      client.listening = true;
      return { result: { seq: this.seq, terminals: this.listTerminals(), channel: null } };
    }
    if (method === "terminal.list") return { result: { terminals: this.listTerminals(), hidden_finished: 0, machines: [] } };
    if (method === "machine.list") return { result: { machines: [] } };
    if (method === "terminal.read") return { result: { text: "U10_SCREEN", complete: true, how: "screen", why: null } };
    if (method === "machine.exec") return { result: fakeHcExecWireResult({ code: 128 }) };
    return { error: { code: -32601, message: "method_not_found" } };
  }

  private attach(socket: Socket): void {
    const client: CoreClient = { socket, buffered: "", listening: false };
    this.clients.add(client);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => { this.receive(client, chunk); });
    socket.on("error", () => { socket.destroy(); });
    socket.on("close", () => { this.clients.delete(client); });
  }

  private receive(client: CoreClient, chunk: string): void {
    const lines = (client.buffered + chunk).split("\n");
    client.buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      const req = parseJson(line, RpcRequestSchema);
      const reply = this.handleRpc(req.method, client);
      if (req.id !== undefined && !client.socket.destroyed) {
        client.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, ...reply })}\n`);
      }
    }
  }

  private pushEvent(type: string, terminal: string, data: unknown): void {
    this.seq += 1;
    const msg = `${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: this.seq, type, terminal, data } })}\n`;
    for (const client of this.clients) if (client.listening && !client.socket.destroyed) client.socket.write(msg);
  }
}

export interface U10BoardEnv {
  readonly core: FakeU10Core;
  readonly server: RunningServer;
  readonly openDesktop: (locale?: string) => Promise<Page>;
  readonly openMobile: (locale?: string) => Promise<Page>;
}

export async function withU10Board(specs: readonly U10TerminalSpec[], body: (env: U10BoardEnv) => Promise<void>): Promise<void> {
  await withBoardTools(async (tools) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-u10-cards-")));
    const projectDirs = new Map<string, string>();
    for (const project of new Set(specs.map((spec) => spec.project))) projectDirs.set(project, makeRepo(join(root, project), null));
    const core = await FakeU10Core.start(specs, projectDirs);
    let server: RunningServer | null = null;
    try {
      const env = {
        ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: core.relayIn(root), HC_SESSION: "orca-u10-test",
        XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data"), XDG_CONFIG_HOME: join(root, "xdg-config"),
      };
      server = await bootWithBoardClock((now) =>
        startServer({
          boardDistDir: tools.distDir, sessionLocator: NO_SESSION, now,
          configOptions: { env, homeDir: folderIn(root, "home"), readFileText: () => FAST_TOML },
        }),
      );
      const liveServer = server;
      await body({
        core, server: liveServer,
        openDesktop: (locale = "zh-CN") => tools.openBoard(liveServer, locale, { viewport: DESKTOP_VIEWPORT, waitForProjectList: false }),
        openMobile: (locale = "zh-CN") => tools.openBoard(liveServer, locale, { viewport: MOBILE_VIEWPORT, hasTouch: true, waitForProjectList: false }),
      });
    } finally {
      if (server !== null) await server.stop();
      await core.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

export async function waitForBoardReady(page: Page): Promise<void> {
  await page
    .locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]')
    .filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
}

export async function parkMouse(page: Page, viewport: { readonly width: number; readonly height: number }): Promise<void> {
  await page.mouse.move(viewport.width - 1, viewport.height - 1);
  await settleFrames(page);
}

export async function setSafeAreaInsets(page: Page, topPx: number, bottomPx: number): Promise<void> {
  await page.evaluate(`(() => {
    const s = document.documentElement.style;
    s.setProperty("--space-safe-top", "${String(topPx)}px");
    s.setProperty("--space-safe-bottom", "${String(bottomPx)}px");
  })()`);
  await settleFrames(page);
}

const ViewportMetricsSchema = z.object({ innerHeight: z.number(), scrollHeight: z.number(), scrollWidth: z.number(), clientWidth: z.number() });

export async function readViewportMetrics(page: Page): Promise<z.infer<typeof ViewportMetricsSchema>> {
  await settleFrames(page);
  return ViewportMetricsSchema.parse(
    await page.evaluate(`(() => { const d = document.documentElement; return { innerHeight: window.innerHeight, scrollHeight: d.scrollHeight, scrollWidth: d.scrollWidth, clientWidth: d.clientWidth }; })()`),
  );
}
