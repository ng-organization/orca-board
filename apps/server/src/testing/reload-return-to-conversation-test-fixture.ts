import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_PREFIX,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  ConversationSessionIdSchema,
  parseJson,
} from "@orca-board/contract";
import type { BrowserContext, Page } from "playwright-core";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import {
  bootWithBoardClock,
  createScopedBoardContexts,
  getSharedBoardBrowser,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
} from "../board-browser-test-fixture.ts";
import { waitForSignedIn } from "../board-pwa-shell-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { startDeferredFakeHerdrServer } from "./fake-herdr-deferred.ts";
import type { FakeHerdrTerminalSpec } from "./fake-herdr-server.ts";

export const RELOAD_PROJECT_NAME = "nebula-site";
export const FIRST_AGENT_NAME = "cedar-scribe";
export const FIRST_AGENT_REPLY = "Draft layout ready for check";
export const SECOND_AGENT_ID = "m1:t2";
export const SECOND_AGENT_NAME = "maple-runner";
export const SECOND_AGENT_REPLY = "Migration script verified";
export const PLAIN_TERMINAL_NAME = "ops-shell";

const LOOPBACK_HOST = ["127", "0", "0", "1"].join(".");
const LOOPBACK_ORIGIN_PREFIX = ["http", "://", LOOPBACK_HOST].join("");
const PAGE_GEN_COOKIE = "orca_page_gen";
const FIRST_PID = 4101;
const SECOND_PID = 4102;
const PLAIN_PID = 4103;
const SCREEN_TEXT = "PLAIN_OPS_SHELL_SCREEN\r\n";

const AGENT_TERMINAL_SEEDS = [
  { address: "t1", name: FIRST_AGENT_NAME, pid: FIRST_PID, msg: "Layout finished", offsetMs: 0 },
  { address: "t2", name: SECOND_AGENT_NAME, pid: SECOND_PID, msg: "Schema verified", offsetMs: 5_000 },
] as const;

function buildTerminals(workDir: string): readonly FakeHerdrTerminalSpec[] {
  const baseMs = Date.parse("2026-12-20T10:00:00.000Z");
  const agents = AGENT_TERMINAL_SEEDS.map((seed): FakeHerdrTerminalSpec => ({
    address: seed.address,
    name: seed.name,
    argv: ["claude"],
    cwd: workDir,
    createdMs: baseMs + seed.offsetMs,
    turn: 1,
    reported: true,
    pid: seed.pid,
    status: { state: "done", app: "claude-code", msg: seed.msg },
    statusMs: baseMs + 60_000 + seed.offsetMs,
    foreground: { pid: seed.pid, name: "claude", argv: ["claude"], cwd: workDir },
    screen: SCREEN_TEXT,
  }));
  const plain: FakeHerdrTerminalSpec = {
    address: "t3",
    name: PLAIN_TERMINAL_NAME,
    argv: ["zsh"],
    cwd: workDir,
    createdMs: baseMs + 10_000,
    title: "zsh ~/nebula-site",
    turn: 0,
    reported: false,
    pid: PLAIN_PID,
    status: null,
    foreground: { pid: PLAIN_PID + 1, name: "/usr/bin/htop", argv: ["htop"], cwd: workDir },
    screen: SCREEN_TEXT,
  };
  return [...agents, plain];
}

function writeSingleReplyJsonl(filePath: string, replyText: string): void {
  const line = JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-20T10:01:00.000Z",
    message: { content: [{ type: "text", text: replyText }] },
  });
  writeFileSync(filePath, `${line}\n`, "utf8");
}

function createFakeWorkspace(rootDir: string): {
  readonly env: Readonly<Record<string, string>>;
  readonly sessionLocator: SessionLocatorPort;
} {
  const fakeHome = join(rootDir, "fake-home");
  const orcaHome = join(rootDir, "orca-home");
  const workDir = join(rootDir, RELOAD_PROJECT_NAME);
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const cedarFile = join(rootDir, "sess-cedar-1.jsonl");
  const mapleFile = join(rootDir, "sess-maple-1.jsonl");
  writeSingleReplyJsonl(cedarFile, FIRST_AGENT_REPLY);
  writeSingleReplyJsonl(mapleFile, SECOND_AGENT_REPLY);
  const sessionsByPid = new Map<number, { readonly id: string; readonly path: string }>([
    [FIRST_PID, { id: "sess-cedar-1", path: cedarFile }],
    [SECOND_PID, { id: "sess-maple-1", path: mapleFile }],
  ]);
  const fakeHcBin = startDeferredFakeHerdrServer(rootDir, "fake-hc-reload-return", {
    framed: true,
    terminals: buildTerminals(workDir),
    initialAttachOutput: () => SCREEN_TEXT,
    handlers: {
      "terminal.send": () => ({ started: true, status: "working", turn: 2 }),
      "terminal.interrupt": () => ({ outcome: "stopped", key: "ctrl-c" }),
    },
  });
  const sessionLocator: SessionLocatorPort = {
    locate: (target) => {
      const hit = target.rootPid !== null ? sessionsByPid.get(target.rootPid) : undefined;
      if (hit === undefined) return Promise.resolve({ kind: "empty" });
      return Promise.resolve({
        kind: "located",
        session: {
          provider: "claude_code",
          sessionId: ConversationSessionIdSchema.parse(hit.id),
          filePath: hit.path,
          fullFilePath: null,
          fileExists: true,
        },
      });
    },
  };
  return {
    env: {
      HOME: fakeHome,
      ORCA_HOME: orcaHome,
      ORCA_PORT: "0",
      ORCA_HC_BIN: fakeHcBin,
      HC_SESSION: "isolated-reload-return",
      XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
      XDG_DATA_HOME: join(rootDir, "xdg-data"),
    },
    sessionLocator,
  };
}

function readCookieValue(cookieHeader: string | undefined, key: string): string | null {
  if (cookieHeader === undefined || cookieHeader.length === 0) return null;
  for (const part of cookieHeader.split(";")) {
    const [rawName, ...rest] = part.trim().split("=");
    if (rawName === key) return rest.join("=");
  }
  return null;
}

function isRootHtmlNavigation(pathname: string): boolean {
  return pathname === "/" || pathname === "/index.html";
}

function isApiPathname(pathname: string): boolean {
  return pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`);
}

function stampVersionPayload(rawText: string, gen: number): string {
  const parsed = parseJson(rawText, z.record(z.string(), z.unknown()));
  const versionTag = `${CONTRACT_VERSION}-gen-${String(gen)}`;
  if ("contractVersion" in parsed) {
    return JSON.stringify({ ...parsed, contractVersion: versionTag, buildId: `b-gen-${String(gen)}` });
  }
  const data = parsed["data"];
  if (typeof data !== "object" || data === null || !("params" in data)) return rawText;
  const params = Reflect.get(data, "params");
  if (typeof params !== "object" || params === null) return rawText;
  return JSON.stringify({
    ...parsed,
    data: { ...data, params: { ...params, serverVersion: versionTag } },
  });
}

interface GatewayState {
  target: URL;
  generation: number;
  readonly aborters: Set<() => void>;
}

function buildUpstreamHeaders(req: IncomingMessage, state: GatewayState, pathname: string): IncomingMessage["headers"] {
  const headers: IncomingMessage["headers"] = { ...req.headers, host: state.target.host };
  delete headers["accept-encoding"];
  if (!isApiPathname(pathname)) return headers;
  const pageGen = readCookieValue(req.headers.cookie, PAGE_GEN_COOKIE);
  if (pageGen !== null && pageGen !== String(state.generation)) {
    headers[CONTRACT_VERSION_HEADER] = `stale-page-gen-${pageGen}`;
  }
  return headers;
}

function pipeBufferedJsonTransform(
  upstreamRes: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  gen: number,
): void {
  const chunks: Buffer[] = [];
  upstreamRes.on("data", (chunk: Uint8Array | string) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
  });
  upstreamRes.on("end", () => {
    const transformed = stampVersionPayload(Buffer.concat(chunks).toString("utf8"), gen);
    const nextHeaders: OutgoingHttpHeaders = { ...upstreamRes.headers };
    delete nextHeaders["content-length"];
    delete nextHeaders["content-encoding"];
    res.writeHead(statusCode, nextHeaders);
    res.end(transformed);
  });
}

function forwardGatewayRequest(req: IncomingMessage, res: ServerResponse, state: GatewayState): void {
  const pathname = new URL(req.url ?? "/", `${LOOPBACK_ORIGIN_PREFIX}:80`).pathname;
  const activeGen = state.generation;
  const upstream = httpRequest(
    {
      hostname: state.target.hostname,
      port: state.target.port,
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers: buildUpstreamHeaders(req, state, pathname),
    },
    (upstreamRes) => {
      const statusCode = upstreamRes.statusCode ?? 502;
      if (pathname === "/health" || statusCode === 426) {
        pipeBufferedJsonTransform(upstreamRes, res, statusCode, activeGen);
        return;
      }
      const outHeaders: OutgoingHttpHeaders = { ...upstreamRes.headers };
      if (isRootHtmlNavigation(pathname)) {
        outHeaders["set-cookie"] = [`${PAGE_GEN_COOKIE}=${String(activeGen)}; Path=/; SameSite=Lax`];
      }
      res.writeHead(statusCode, outHeaders);
      upstreamRes.pipe(res);
    },
  );
  const abortBoth = (): void => {
    state.aborters.delete(abortBoth);
    upstream.destroy();
    if (!res.destroyed) res.destroy();
  };
  state.aborters.add(abortBoth);
  res.once("close", abortBoth);
  upstream.once("error", abortBoth);
  req.pipe(upstream);
}

function dropAllGatewayConnections(state: GatewayState): void {
  for (const abortFn of [...state.aborters]) abortFn();
}

export interface ReloadReturnE2eEnv {
  readonly origin: string;
  openSignedInPage(): Promise<{ readonly page: Page; readonly context: BrowserContext }>;
  /** Stops the current backend and boots a new backend speaking the next contract version. */
  swapToNewContractBackend(): Promise<void>;
}

export async function withReloadReturnBoard(
  run: (env: ReloadReturnE2eEnv) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-reload-return-"));
  const dist = await resolvePrebuiltBoardDist();
  const workspace = createFakeWorkspace(rootDir);
  const bootBackend = (): Promise<RunningServer> =>
    bootWithBoardClock((now) =>
      startServer({
        boardDistDir: dist.distDir,
        configOptions: { env: workspace.env },
        sessionLocator: workspace.sessionLocator,
        now,
      }),
    );

  let activeServer: RunningServer | null = null;
  let contexts: ReturnType<typeof createScopedBoardContexts<BrowserContext>> | null = null;
  const gatewayState: GatewayState = {
    target: new URL(`${LOOPBACK_ORIGIN_PREFIX}:1`),
    generation: 1,
    aborters: new Set(),
  };
  const proxyServer = createServer((req, res) => {
    forwardGatewayRequest(req, res, gatewayState);
  });

  try {
    activeServer = await bootBackend();
    gatewayState.target = new URL(activeServer.baseUrl);
    proxyServer.listen({ port: 0, host: LOOPBACK_HOST });
    await once(proxyServer, "listening");
    const bound = proxyServer.address();
    if (bound === null || typeof bound === "string") throw new Error("gateway proxy did not bind");
    const origin = `${LOOPBACK_ORIGIN_PREFIX}:${String(bound.port)}`;
    contexts = createScopedBoardContexts(await getSharedBoardBrowser());
    const activeContexts = contexts;

    await run({
      origin,
      async openSignedInPage() {
        if (activeServer === null) throw new Error("server is not running");
        const context = await activeContexts.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
        const page = await context.newPage();
        const code = await mintBoardPairingCode(activeServer);
        await page.goto(`${origin}/#code=${encodeURIComponent(code)}`);
        await waitForSignedIn(page);
        return { page, context };
      },
      async swapToNewContractBackend() {
        dropAllGatewayConnections(gatewayState);
        if (activeServer !== null) {
          await activeServer.stop();
          activeServer = null;
        }
        gatewayState.generation += 1;
        activeServer = await bootBackend();
        gatewayState.target = new URL(activeServer.baseUrl);
      },
    });
  } finally {
    await contexts?.closeAll();
    dropAllGatewayConnections(gatewayState);
    proxyServer.closeAllConnections();
    await new Promise<void>((resolveClose) => { proxyServer.close(() => { resolveClose(); }); });
    if (activeServer !== null) await activeServer.stop();
    await dist.cleanup();
    rmSync(rootDir, { recursive: true, force: true });
  }
}
