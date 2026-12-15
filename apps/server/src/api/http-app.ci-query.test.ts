import {
  API_PREFIX,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  deriveLocalProjectId,
  parseJson,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientHandlers, HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createCiService } from "../service/ci-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp } from "./http-app.ts";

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

function createDemoCiService() {
  return createCiService({
    ghApi: (rawPath) => {
      if (rawPath.startsWith("repos/example-org/demo/actions/runs")) {
        return Promise.resolve({ total_count: 0, workflow_runs: [] });
      }
      if (rawPath === "repos/example-org/demo") {
        return Promise.resolve({ owner: { login: "example-org", type: "Organization" } });
      }
      if (rawPath === "orgs/example-org/actions/runners") {
        return Promise.resolve({ total_count: 0, runners: [] });
      }
      return Promise.reject(Object.assign(new Error("failed"), { kind: "failed" }));
    },
    listGithubRepos: () =>
      Promise.resolve([
        { projectId: "p-demo", projectName: "Demo", owner: "example-org", repo: "demo" },
      ]),
  });
}

async function setupQueryApp() {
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
    herdrClient: new StubHerdrClient(),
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
    ciService: createDemoCiService(),
    logger,
    sseHeartbeatSeconds: 20,
  });
  const cleanup = async () => {
    await boardService.stop();
    store.close();
  };
  return { app, ownerToken, cleanup };
}

it("filters ci.list by ?projectId over HTTP and returns 400 INVALID_INPUT for unknown projectId", async () => {
  const { app, ownerToken, cleanup } = await setupQueryApp();
  const headers = {
    [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
    authorization: `Bearer ${ownerToken}`,
  };

  const okRes = await app.request(`http://127.0.0.1:45998${API_PREFIX}/ci?projectId=p-demo`, {
    headers,
  });
  expect(okRes.status).toBe(200);
  const okBody = parseJson(await okRes.text(), z.object({ projects: z.array(z.unknown()) }));
  expect(okBody.projects).toHaveLength(1);

  const badRes = await app.request(`http://127.0.0.1:45998${API_PREFIX}/ci?projectId=p-nope`, {
    headers,
  });
  expect(badRes.status).toBe(400);
  const badBody = parseJson(
    await badRes.text(),
    z.object({ code: z.string(), data: z.object({ params: z.object({ field: z.string() }) }) }),
  );
  expect(badBody.code).toBe("INVALID_INPUT");
  expect(badBody.data.params.field).toBe("projectId");

  await cleanup();
});
