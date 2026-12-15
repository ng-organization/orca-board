import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  deriveLocalProjectId,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createFileLogger, createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp, type CreateHttpAppOptions } from "./http-app.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

class StaticHerdrClient implements HerdrClientPort {
  private readonly terminals: readonly HerdrTerminal[];
  constructor(terminals: readonly HerdrTerminal[]) {
    this.terminals = terminals;
  }
  async start(handlers: HerdrClientHandlers): Promise<void> {
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: this.terminals, machines: [] });
  }
  listTerminals() {
    return Promise.resolve({ terminals: [...this.terminals], hidden_finished: 0, machines: [] });
  }
  listMachines() { return Promise.resolve([]); }
  execOnMachine() { return Promise.resolve(fakeHcExecResult()); }
  isConnected(): boolean { return true; }
  close(): Promise<void> { return Promise.resolve(); }
}

function seedSingleTerminal(): HerdrTerminal {
  const born = Date.parse("2026-12-06T10:00:00.000Z");
  return {
    address: "t1", name: "claude-main", parent: null, labels: {}, argv: ["claude"], cwd: "/work/app",
    state: "live", created_ms: born, title: "", turn: 1, reported: true,
    status: { state: "done", app: "claude-code", msg: "Ready" }, status_ms: born + 1_000, foreground: null,
  };
}

async function setupTailscaleHttpFixture(
  overrides?: Partial<CreateHttpAppOptions>,
  customLogger?: ServerLogger,
) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = customLogger ?? createNoopLogger();
  const authService = createAuthService({
    store, logger, credentialFileStore: null, ownerTokenOverride: null,
  });
  const ownerToken = authService.ensureOwnerToken();
  const boardService = createBoardService({
    herdrClient: new StaticHerdrClient([seedSingleTerminal()]),
    projectResolver: {
      resolveProject: (input) => Promise.resolve({
        kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: "app",
      }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache(): void { /* no-op */ },
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 }),
    logger, activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const app = createHttpApp({ authService, boardService, logger, sseHeartbeatSeconds: 20, ...(overrides ?? {}) });
  return {
    app, ownerToken,
    close: async () => {
      await boardService.stop();
      store.close();
    },
  };
}

function createRecordingFileLogger(logDir: string) {
  const fileLogger = createFileLogger({
    logDir,
    maxDiagnosticFileBytes: 16384, maxDiagnosticFiles: 2,
    maxOperationFileBytes: 16384, maxOperationFiles: 2,
    maxUsageFileBytes: 16384, maxUsageFiles: 2,
    ringBufferSize: 10,
    sanitizerContext: { homeDir: "/home/alice", hostName: "local-box" },
  });
  const warnRecords: Array<{ readonly event: string; readonly fields?: Readonly<Record<string, unknown>> }> = [];
  const logger: ServerLogger = {
    operation: (action, fields) => { fileLogger.operation(action, fields); },
    usage: (metric, counts) => { fileLogger.usage(metric, counts); },
    debug: (event, fields) => { fileLogger.debug(event, fields); },
    info: (event, fields) => { fileLogger.info(event, fields); },
    warn: (event, fields) => {
      warnRecords.push({ event, ...(fields !== undefined ? { fields } : {}) });
      fileLogger.warn(event, fields);
    },
    error: (event, fields) => { fileLogger.error(event, fields); },
    registerRemoteMachines: (entries) => { fileLogger.registerRemoteMachines(entries); },
    getDroppedCount: () => fileLogger.getDroppedCount(),
  };
  return { logger, warnRecords };
}

it("accepts dynamically refreshed Tailscale DNS Host headers with or without port and emits zero CORS headers", async () => {
  let dynamicHosts: ReadonlySet<string> = new Set(["m1.tailnet.example"]);
  const shellBody = new TextEncoder().encode("<!doctype html><title>shell</title>");
  const { app, ownerToken, close } = await setupTailscaleHttpFixture({
    getAllowedHosts: () => dynamicHosts,
    readBoardStaticAsset: (pathname) =>
      pathname === "/"
        ? { body: shellBody, contentType: "text/html; charset=utf-8", cacheControl: "no-cache" }
        : null,
  });
  try {
    const auth = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` };

    for (const host of ["m1.tailnet.example", "m1.tailnet.example:443", "M1.Tailnet.Example:8443", "127.0.0.1:47821", "localhost:47821"]) {
      const shellRes = await app.request("http://127.0.0.1:47821/", { headers: { host } });
      const apiRes = await app.request("http://127.0.0.1:47821/api/agents", { headers: { ...auth, host } });
      expect(`${String(shellRes.status)}/${String(apiRes.status)}`, host).toBe("200/200");
    }

    for (const host of ["m2.tailnet.example", "evil.example", "192.0.2.1", [100, 64, 0, 1].join(".")]) {
      const shellRes = await app.request("http://127.0.0.1:47821/", { headers: { host } });
      const apiRes = await app.request("http://127.0.0.1:47821/api/agents", { headers: { ...auth, host } });
      expect(`${String(shellRes.status)}/${String(apiRes.status)}`, host).toBe("403/403");
    }

    dynamicHosts = new Set(["m3.tailnet.example"]);
    expect((await app.request("http://127.0.0.1:47821/", { headers: { host: "m1.tailnet.example" } })).status).toBe(403);
    expect((await app.request("http://127.0.0.1:47821/", { headers: { host: "m3.tailnet.example" } })).status).toBe(200);

    const corsProbes = [
      await app.request("http://127.0.0.1:47821/api/agents", {
        headers: { ...auth, host: "m3.tailnet.example", origin: "https://evil.example" },
      }),
      await app.request("http://127.0.0.1:47821/", {
        headers: { host: "m3.tailnet.example", origin: "https://m3.tailnet.example" },
      }),
      await app.request("http://127.0.0.1:47821/api/agents", {
        method: "OPTIONS",
        headers: {
          host: "m3.tailnet.example", origin: "https://evil.example",
          "access-control-request-method": "GET", "access-control-request-headers": "authorization",
        },
      }),
    ];
    for (const res of corsProbes) {
      const acHeaders = [...res.headers.keys()].filter((k) => k.toLowerCase().startsWith("access-control-"));
      expect(acHeaders).toEqual([]);
    }
  } finally {
    await close();
  }
});

it("redacts rejected Tailscale MagicDNS and custom-suffix Host headers in logger arguments and diagnostic.jsonl", async () => {
  const root = mkdtempSync(join(tmpdir(), "orca-http-host-redact-"));
  tempDirs.push(root);
  const logDir = join(root, "logs");
  const { logger, warnRecords } = createRecordingFileLogger(logDir);
  const { app, close } = await setupTailscaleHttpFixture(
    { getAllowedHosts: () => new Set(["m1.tailnet.example"]) },
    logger,
  );
  try {
    const fakeTsDomain = ["old-mac", "tail-7a8b", "ts", "net"].join(".");
    for (const host of [fakeTsDomain, `${fakeTsDomain}:8443`, "m2.tailnet.example:443", "m1.tailnet.example:0"]) {
      const res = await app.request("http://127.0.0.1:47821/health", { headers: { host } });
      expect(res.status).toBe(403);
    }

    for (const payload of [JSON.stringify(warnRecords), readFileSync(join(logDir, "diagnostic.jsonl"), "utf8")]) {
      expect(payload).not.toContain(fakeTsDomain);
      expect(payload).not.toContain("tail-7a8b");
      expect(payload).not.toContain("m1.tailnet.example");
      expect(payload).not.toContain("m2.tailnet.example");
      expect(payload).toContain("http_rejected_host");
      expect(payload).toContain("<redacted-ts-domain>");
    }
  } finally {
    await close();
  }
});
