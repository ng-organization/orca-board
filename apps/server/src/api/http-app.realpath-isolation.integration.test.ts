import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  ListAgentsOutputSchema,
  OTHER_PROJECT_ID,
  parseJson,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrTerminalSchema, type HerdrClientPort, type HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createProjectResolver } from "../adapters/project-resolver.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp } from "./http-app.ts";

function buildIsolationHerdrClient(terminals: readonly HerdrTerminal[]): HerdrClientPort {
  return {
    start: async (handlers) => {
      await handlers.onSnapshot({ source: "initial", seq: 1, terminals, machines: [] });
    },
    listTerminals: () => Promise.resolve({ terminals: [...terminals], hidden_finished: 0, machines: [] }),
    listMachines: () => Promise.resolve([]),
    readTerminalScreen: () =>
      Promise.resolve({ text: "", complete: true, how: "screen", why: null }),
    execOnMachine: () => Promise.resolve(fakeHcExecResult({ stdout: "", ms: 1 })),
    isConnected: () => true,
    close: () => Promise.resolve(),
  };
}

function makeIsolationTerminal(id: string, cwd: string, name: string): HerdrTerminal {
  return HerdrTerminalSchema.parse({
    address: id,
    name,
    parent: null,
    title: "",
    pid: 1000,
    argv: ["claude"],
    cwd,
    state: "live",
    exit_code: null,
    cols: 120,
    rows: 40,
    created_ms: Date.parse("2026-12-09T10:00:00.000Z"),
    status: { state: "idle", app: "claude-code" },
    reported: true,
    status_ms: Date.parse("2026-12-09T10:00:00.000Z"),
    turn: 1,
    foreground: { pid: 1001, name: "claude", argv: ["claude"], cwd },
    labels: {},
  });
}

async function setupIsolationApp() {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({
    store,
    logger,
    credentialFileStore: null,
    ownerTokenOverride: null,
  });
  const herdrClient = buildIsolationHerdrClient([
    makeIsolationTerminal("t1", "/denied/dir", "denied-ai"),
    makeIsolationTerminal("t2", "/notdir/file", "notdir-ai"),
    makeIsolationTerminal("t3", "/repos/good", "healthy-ai"),
  ]);
  const projectResolver = createProjectResolver({
    herdrClient,
    cacheTtlMs: 60_000,
    remoteExecTimeoutSeconds: 5,
    logger,
    resolveLocalRealpath: (cwd) => {
      if (cwd === "/denied/dir") {
        return Promise.reject(Object.assign(new Error("EACCES: denied"), { code: "EACCES" }));
      }
      if (cwd === "/notdir/file") {
        return Promise.reject(Object.assign(new Error("ENOTDIR: not a directory"), { code: "ENOTDIR" }));
      }
      return Promise.resolve(cwd);
    },
    runLocalGit: (cwd, args) =>
      Promise.resolve(
        cwd === "/repos/good"
          ? {
              ok: true,
              stdout: args.includes("--git-common-dir") ? "/repos/good/.git" : "https://github.com/org/good.git",
            }
          : { ok: false, kind: "git_exit", reason: "unexpected cwd" },
      ),
  });
  const boardService = createBoardService({
    herdrClient,
    projectResolver,
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 }),
    logger,
    activityThrottleMs: 100,
    crashedAgentRetentionHours: 24,
    machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const app = createHttpApp({ authService, boardService, logger, sseHeartbeatSeconds: 20 });
  return { store, boardService, app, ownerToken: authService.ensureOwnerToken() };
}

it("publishes healthy terminals to /api/agents when another terminal realpath throws EACCES or ENOTDIR", async () => {
  const { store, boardService, app, ownerToken } = await setupIsolationApp();
  const res = await app.request("http://127.0.0.1:47821/api/agents", {
    headers: {
      [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
      authorization: `Bearer ${ownerToken}`,
    },
  });
  expect(res.status).toBe(200);
  const listed = parseJson(await res.text(), ListAgentsOutputSchema);

  const healthyProject = listed.projects.find((p) => p.kind === "remote_repo");
  expect(healthyProject?.name).toBe("good");
  expect(healthyProject?.agents.map((a) => a.id)).toEqual(["m1:t3"]);

  const otherProject = listed.projects.find((p) => p.id === OTHER_PROJECT_ID);
  expect(otherProject?.agents.map((a) => a.id).sort()).toEqual(["m1:t1", "m1:t2"]);

  await boardService.stop();
  store.close();
});
