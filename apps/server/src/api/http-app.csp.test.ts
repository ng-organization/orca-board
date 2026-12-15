import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  deriveLocalProjectId,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientHandlers, HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp } from "./http-app.ts";

class EmptyHerdrClient implements HerdrClientPort {
  async start(handlers: HerdrClientHandlers): Promise<void> {
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [], machines: [] });
  }
  listTerminals() {
    return Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] });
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

function createFakeStaticReader() {
  const encoder = new TextEncoder();
  return (pathname: string) => {
    if (pathname === "/manifest.webmanifest") {
      return {
        body: encoder.encode('{"display":"standalone"}'),
        contentType: "application/manifest+json; charset=utf-8",
        cacheControl: "no-cache",
      };
    }
    if (pathname === "/assets/service-worker-abc.js") {
      return {
        body: encoder.encode("self.addEventListener('install', () => {});"),
        contentType: "text/javascript; charset=utf-8",
        cacheControl: "public, max-age=31536000, immutable",
      };
    }
    return null;
  };
}

async function createCspFixture() {
  let shuttingDown = false;
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({
    store,
    logger,
    credentialFileStore: null,
    ownerTokenOverride: null,
  });
  const ownerToken = authService.ensureOwnerToken();
  const boardService = createBoardService({
    herdrClient: new EmptyHerdrClient(),
    projectResolver: {
      resolveProject: (input) =>
        Promise.resolve({
          kind: "local",
          id: deriveLocalProjectId(input.machineCode, input.cwd),
          machineCode: input.machineCode,
          name: "app",
        }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache(): void {
        // no-op
      },
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 }),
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
    isShuttingDown: () => shuttingDown,
    readBoardStaticAsset: createFakeStaticReader(),
  });
  return {
    app,
    ownerToken,
    setShuttingDown: (next: boolean): void => {
      shuttingDown = next;
    },
    cleanup: async (): Promise<void> => {
      await boardService.stop();
      store.close();
    },
  };
}

it("attaches strict CSP headers on shell assets and 200/401/404/503 API responses and sets Service-Worker-Allowed on shell JS", async () => {
  const { app, ownerToken, setShuttingDown, cleanup } = await createCspFixture();

  const manifestRes = await app.request("/manifest.webmanifest");
  expect(manifestRes.status).toBe(200);
  expect(manifestRes.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
  const shellCsp = manifestRes.headers.get("content-security-policy") ?? "";
  expect(shellCsp).toContain("manifest-src 'self'");
  expect(shellCsp).toContain("worker-src 'self'");
  expect(shellCsp).not.toContain("unsafe-inline");
  expect(shellCsp).not.toContain("unsafe-eval");
  expect(shellCsp).not.toContain("*");
  expect(manifestRes.headers.get("service-worker-allowed")).toBeNull();

  const swRes = await app.request("/assets/service-worker-abc.js");
  expect(swRes.status).toBe(200);
  expect(swRes.headers.get("service-worker-allowed")).toBe("/");
  expect(swRes.headers.get("content-security-policy")).toBe(shellCsp);

  const api200 = await app.request("/api/agents", {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` },
  });
  expect(api200.status).toBe(200);
  const api401 = await app.request("/api/agents", {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
  expect(api401.status).toBe(401);
  const api404 = await app.request("/api/unknown-572", {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` },
  });
  expect(api404.status).toBe(404);
  setShuttingDown(true);
  const api503 = await app.request("/api/agents", {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` },
  });
  expect(api503.status).toBe(503);

  for (const res of [api200, api401, api404, api503]) {
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toBe("default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("*");
  }

  await cleanup();
});
