import { CONTRACT_VERSION, parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientHandlers, HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { loadInstalledReleaseMetadata } from "../adapters/release-metadata.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { resolveHealthBuildMetadata } from "./health-build-metadata.ts";
import { createHttpApp } from "./http-app.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HealthCheckoutSchema = z.looseObject({
  ok: z.boolean(),
  shuttingDown: z.boolean(),
  contractVersion: z.string(),
  pid: z.number(),
  startedAt: z.string(),
  buildId: z.string().nullable(),
  releaseVersion: z.string().nullable(),
  releaseSeq: z.number().nullable(),
});

class StubHerdrClient implements HerdrClientPort {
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

async function startHealthTestServices() {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  authService.ensureOwnerToken();
  const boardService = createBoardService({
    herdrClient: new StubHerdrClient(),
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache(): void { /* no-op */ },
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 5000, retentionMaxHours: 24 }),
    logger, activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  return { store, logger, authService, boardService };
}

it("serves checkout metadata via GET /health with releaseVersion=checkout-<shortSha> and releaseSeq=null", async () => {
  const root = mkdtempSync(join(tmpdir(), "orca-877-health-checkout-"));
  const { store, logger, authService, boardService } = await startHealthTestServices();
  try {
    const appDir = join(root, "app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(root, "release-metadata.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "checkout-0123456789ab",
        releaseSeq: null,
        commitSha: "c".repeat(40),
        target: "linux-x64",
        nodeVersion: "26.13.1",
        builtAt: "2026-12-19T00:00:00.000Z",
        buildId: "build-877-checkout",
      }),
    );
    const loaded = loadInstalledReleaseMetadata(appDir);
    expect(resolveHealthBuildMetadata(loaded, undefined)).toEqual({
      buildId: "build-877-checkout",
      releaseVersion: "checkout-0123456789ab",
      releaseSeq: null,
    });

    const app = createHttpApp({
      authService,
      boardService,
      logger,
      sseHeartbeatSeconds: 20,
      pid: 48_877,
      startedAt: "2026-12-19T00:00:00.000Z",
      buildMetadata: loaded,
    });
    const res = await app.request("http://127.0.0.1:47821/health");
    expect(res.status).toBe(200);
    const body = parseJson(await res.text(), HealthCheckoutSchema);
    expect(body).toMatchObject({
      ok: true,
      shuttingDown: false,
      contractVersion: CONTRACT_VERSION,
      pid: 48_877,
      buildId: "build-877-checkout",
      releaseVersion: "checkout-0123456789ab",
      releaseSeq: null,
    });
  } finally {
    await boardService.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
