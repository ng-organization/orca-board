import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  deriveLocalProjectId,
  parseJson,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp, type CreateHttpAppOptions } from "./http-app.ts";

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
  listMachines() {
    return Promise.resolve([]);
  }
  execOnMachine() {
    return Promise.resolve(fakeHcExecResult());
  }
  isConnected(): boolean {
    return true;
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

async function setupHttpFixture(overrides?: Partial<CreateHttpAppOptions>) {
  let nowMs = Date.parse("2026-12-06T10:00:00.000Z");
  const advanceClock = (ms: number): void => { nowMs += ms; };
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({
    store, logger, credentialFileStore: null, ownerTokenOverride: null, now: () => new Date(nowMs),
  });
  const ownerToken = authService.ensureOwnerToken();
  const terminal: HerdrTerminal = {
    address: "t1",
    name: "claude-main",
    parent: null,
    labels: {},
    argv: ["claude"],
    cwd: "/work/app",
    state: "live",
    created_ms: Date.parse("2026-12-06T10:00:00.000Z"),
    title: "",
    turn: 1,
    reported: true,
    status: { state: "done", app: "claude-code", msg: "Ready for review" },
    status_ms: Date.parse("2026-12-06T10:00:01.000Z"),
    foreground: null,
  };
  const boardService = createBoardService({
    herdrClient: new StaticHerdrClient([terminal]),
    projectResolver: {
      resolveProject: (input) =>
        Promise.resolve({ kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: "app" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache(): void {
        // no-op
      },
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 5000, retentionMaxHours: 24 }),
    logger,
    activityThrottleMs: 100,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const app = createHttpApp({
    authService,
    boardService,
    logger,
    sseHeartbeatSeconds: 20,
    ...(overrides ?? {}),
  });
  return { app, ownerToken, authService, boardService, store, advanceClock };
}

it("enforces health, Host guard, contract version, bearer auth, and RBAC", async () => {
  const { app, ownerToken, authService, boardService, store } = await setupHttpFixture();

  const healthRes = await app.request("http://127.0.0.1:47821/health");
  expect(healthRes.status).toBe(200);
  expect(healthRes.headers.get("access-control-allow-origin")).toBeNull();

  const evilHostRes = await app.request("http://127.0.0.1:47821/health", {
    headers: { host: "evil.example.com" },
  });
  expect(evilHostRes.status).toBe(403);

  const noVerRes = await app.request("http://127.0.0.1:47821/api/agents", {
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  expect(noVerRes.status).toBe(426);

  const noAuthRes = await app.request("http://127.0.0.1:47821/api/agents", {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
  expect(noAuthRes.status).toBe(401);

  const listRes = await app.request("http://127.0.0.1:47821/api/agents", {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` },
  });
  expect(listRes.status).toBe(200);
  expect(parseJson(await listRes.text(), z.object({ projects: z.array(z.unknown()) })).projects).toHaveLength(1);

  const standalone = authService.issueCredential({ kind: "standalone_agent", machineCode: "m1", agentId: "m1:t1" });
  const forbiddenRes = await app.request("http://127.0.0.1:47821/api/agents/m1:t1/read", {
    method: "POST",
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${standalone.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  expect(forbiddenRes.status).toBe(403);

  await boardService.stop();
  store.close();
});

it("accepts dynamically refreshed Tailscale DNS Host headers with or without port and emits zero CORS headers", async () => {
  let dynamicHosts: ReadonlySet<string> = new Set(["m1.tailnet.example"]);
  const shellBody = new TextEncoder().encode("<!doctype html><title>shell</title>");
  const { app, ownerToken, boardService, store } = await setupHttpFixture({
    getAllowedHosts: () => dynamicHosts,
    readBoardStaticAsset: (pathname) =>
      pathname === "/"
        ? { body: shellBody, contentType: "text/html; charset=utf-8", cacheControl: "no-cache" }
        : null,
  });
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

  // Dynamic rotation replaces m1 with m3.
  dynamicHosts = new Set(["m3.tailnet.example"]);
  expect((await app.request("http://127.0.0.1:47821/", { headers: { host: "m1.tailnet.example" } })).status).toBe(403);
  expect((await app.request("http://127.0.0.1:47821/", { headers: { host: "m3.tailnet.example" } })).status).toBe(200);

  // Origin header and OPTIONS preflight never return Access-Control-* headers.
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
        host: "m3.tailnet.example",
        origin: "https://evil.example",
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
    }),
  ];
  for (const res of corsProbes) {
    const acHeaders = [...res.headers.keys()].filter((k) => k.toLowerCase().startsWith("access-control-"));
    expect(acHeaders).toEqual([]);
  }

  await boardService.stop();
  store.close();
});

it("exchanges pairing one-time codes once, marks agents read, and returns 404 for unknown agents", async () => {
  const { app, ownerToken, boardService, store, advanceClock } = await setupHttpFixture();

  const codeRes = await app.request("/api/pairing", {
    method: "POST",
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${ownerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  expect(codeRes.status).toBe(200);
  const minted = parseJson(await codeRes.text(), z.object({ code: z.string(), shortCode: z.string() }));

  const exchangeRes = await app.request("/api/pairing/exchange", {
    method: "POST",
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, "content-type": "application/json" },
    body: JSON.stringify({ kind: "one_time_code", code: minted.code }),
  });
  expect(exchangeRes.status).toBe(200);
  const exchanged = parseJson(await exchangeRes.text(), z.object({ token: z.string(), tokenType: z.literal("Bearer") }));

  advanceClock(1_000);
  const replayRes = await app.request("/api/pairing/exchange", {
    method: "POST",
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, "content-type": "application/json" },
    body: JSON.stringify({ kind: "one_time_code", code: minted.code }),
  });
  expect(replayRes.status).toBe(401);

  const markRes = await app.request("http://127.0.0.1:47821/api/agents/m1:t1/read", {
    method: "POST",
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${exchanged.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  expect(markRes.status).toBe(200);
  expect(parseJson(await markRes.text(), z.object({ status: z.string(), changed: z.boolean() }))).toEqual({
    status: "idle",
    changed: true,
  });

  const notFoundRes = await app.request("http://127.0.0.1:47821/api/agents/m1:t999/read", {
    method: "POST",
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${exchanged.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({}),
  });
  expect(notFoundRes.status).toBe(404);

  await boardService.stop();
  store.close();
});

it("streams SSE events with no-buffering headers", async () => {
  const { app, ownerToken, boardService, store } = await setupHttpFixture();
  const ac = new AbortController();
  const res = await app.request("http://127.0.0.1:47821/api/events", {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` },
    signal: ac.signal,
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  expect(res.headers.get("cache-control")).toContain("no-cache, no-transform");
  expect(res.headers.get("x-accel-buffering")).toBe("no");

  const reader = res.body?.getReader();
  let collected = "";
  const decoder = new TextDecoder();
  while (reader !== undefined && !collected.includes('"kind":"snapshot"')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (chunk.value instanceof Uint8Array) {
      collected += decoder.decode(chunk.value, { stream: true });
    }
  }
  ac.abort();
  await reader?.cancel();
  expect(collected).toContain('"kind":"snapshot"');
  expect(collected).toContain('"reason":"initial"');

  const badAfterSeq = await app.request("http://127.0.0.1:47821/api/events?afterSeq=not-a-number", {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` },
  });
  expect(badAfterSeq.status).toBe(400);

  await boardService.stop();
  store.close();
});

it("reports pid/startedAt on /health and rejects /health and /api with 503 while shutting down", async () => {
  let shuttingDown = false;
  const { app, ownerToken, boardService, store } = await setupHttpFixture({
    isShuttingDown: () => shuttingDown,
    pid: 4242,
    startedAt: "2026-12-06T12:00:00.000Z",
  });

  const okRes = await app.request("http://127.0.0.1:47821/health");
  expect(okRes.status).toBe(200);
  expect(
    parseJson(
      await okRes.text(),
      z.object({ ok: z.boolean(), shuttingDown: z.boolean(), pid: z.number(), startedAt: z.string() }),
    ),
  ).toEqual({ ok: true, shuttingDown: false, pid: 4242, startedAt: "2026-12-06T12:00:00.000Z" });

  shuttingDown = true;
  const drainHealth = await app.request("http://127.0.0.1:47821/health");
  expect(drainHealth.status).toBe(503);
  expect(
    parseJson(await drainHealth.text(), z.object({ ok: z.boolean(), shuttingDown: z.boolean() })),
  ).toEqual({ ok: false, shuttingDown: true });

  const drainApi = await app.request("http://127.0.0.1:47821/api/agents", {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` },
  });
  expect(drainApi.status).toBe(503);
  expect(drainApi.headers.get("retry-after")).toBe("1");

  await boardService.stop();
  store.close();
});
