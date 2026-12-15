import {
  AgentIdSchema,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  LOCAL_MACHINE_CODE,
  RemoteRepoProjectIdSchema,
  deriveLocalProjectId,
  parseJson,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type {
  HerdrClientHandlers,
  HerdrClientPort,
  HerdrSetTerminalLabelsParams,
  HerdrTerminal,
} from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp } from "./http-app.ts";

type HonoApp = ReturnType<typeof createHttpApp>;

class MemoryPinCoreClient implements HerdrClientPort {
  handlers: HerdrClientHandlers | null = null;
  readonly terminals = new Map<string, HerdrTerminal>();

  constructor(initial: readonly HerdrTerminal[]) {
    for (const t of initial) this.terminals.set(t.address, t);
  }
  async start(handlers: HerdrClientHandlers): Promise<void> {
    this.handlers = handlers;
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [...this.terminals.values()], machines: [] });
  }
  listTerminals() {
    return Promise.resolve({ terminals: [...this.terminals.values()], hidden_finished: 0, machines: [] });
  }
  listMachines() { return Promise.resolve([]); }
  execOnMachine() { return Promise.resolve(fakeHcExecResult()); }
  isConnected(): boolean { return true; }
  close(): Promise<void> { return Promise.resolve(); }
  setTerminalLabels(params: HerdrSetTerminalLabelsParams): Promise<HerdrTerminal> {
    const existing = this.terminals.get(params.terminal);
    if (existing === undefined) throw new Error("not_found");
    const labels = { ...existing.labels };
    for (const [k, v] of Object.entries(params.labels)) {
      if (v === "") Reflect.deleteProperty(labels, k);
      else labels[k] = v;
    }
    const updated: HerdrTerminal = { ...existing, labels };
    this.terminals.set(params.terminal, updated);
    return Promise.resolve(updated);
  }
}

function seedTerminals(): readonly HerdrTerminal[] {
  const born = Date.parse("2026-12-06T10:00:00.000Z");
  return [
    {
      address: "t1", name: "claude-main", parent: null, labels: {}, argv: ["claude"], cwd: "/work/app",
      state: "live", created_ms: born, title: "", turn: 1, reported: true,
      status: { state: "done", app: "claude-code", msg: "Ready" }, status_ms: born + 1_000, foreground: null,
    },
    {
      address: "t2", name: "shell", parent: null, labels: {}, argv: ["zsh"], cwd: "/work/app",
      state: "live", created_ms: born + 60_000, title: "zsh", turn: 0, reported: false, status: null,
      foreground: { pid: 400, name: "zsh", argv: ["zsh"], cwd: "/work/app" },
    },
  ];
}

async function createPinHttpHarness(herdr: MemoryPinCoreClient) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({
    store, logger, credentialFileStore: null, ownerTokenOverride: null, oneTimeCodeTtlSeconds: 60,
  });
  const ownerToken = authService.ensureOwnerToken();
  const boardService = createBoardService({
    herdrClient: herdr,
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
  const app: HonoApp = createHttpApp({ authService, boardService, logger, sseHeartbeatSeconds: 20 });
  return {
    app, ownerToken, authService,
    close: async () => {
      try {
        await boardService.stop();
      } finally {
        store.close();
      }
    },
  };
}

function sendPin(app: HonoApp, terminalId: string, pinned: boolean, token: string): Promise<Response> {
  return Promise.resolve(
    app.request(`/api/terminals/${encodeURIComponent(terminalId)}/pin`, {
      method: "POST",
      headers: {
        [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ pinned }),
    }),
  );
}

const PinReplySchema = z.strictObject({ terminalId: z.string(), pinnedAt: z.string().nullable() });

async function pinInitialTerminals(
  sharedHerdr: MemoryPinCoreClient,
): Promise<{ readonly aiPinnedAt: string | null; readonly shellPinnedAt: string | null }> {
  const first = await createPinHttpHarness(sharedHerdr);
  try {
    const pinAiRes = await sendPin(first.app, "m1:t1", true, first.ownerToken);
    expect(pinAiRes.status).toBe(200);
    const aiPinnedAt = parseJson(await pinAiRes.text(), PinReplySchema).pinnedAt;

    const pinShellRes = await sendPin(first.app, "m1:t2", true, first.ownerToken);
    expect(pinShellRes.status).toBe(200);
    const shellPinnedAt = parseJson(await pinShellRes.text(), PinReplySchema).pinnedAt;
    return { aiPinnedAt, shellPinnedAt };
  } finally {
    await first.close();
  }
}

it("rejects non-owner credentials with 403 and returns 404 TERMINAL_NOT_FOUND for unknown terminals", async () => {
  const harness = await createPinHttpHarness(new MemoryPinCoreClient(seedTerminals()));
  try {
    const roleToken = harness.authService.issueCredential({
      kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE,
      projectId: RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567"), workGroupId: null, issueNumber: null,
    }).token;
    const standaloneToken = harness.authService.issueCredential({
      kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: AgentIdSchema.parse("m1:t1"),
    }).token;

    for (const token of [roleToken, standaloneToken]) {
      const denied = await sendPin(harness.app, "m1:t1", true, token);
      expect(denied.status).toBe(403);
    }

    const missing = await sendPin(harness.app, "m1:t99", true, harness.ownerToken);
    expect(missing.status).toBe(404);
    expect(parseJson(await missing.text(), z.object({ code: z.string() })).code).toBe("TERMINAL_NOT_FOUND");
  } finally {
    await harness.close();
  }
});

it("pins and unpins AI and plain terminals over HTTP and restores pinnedAt across a fresh-DB restart", async () => {
  const sharedHerdr = new MemoryPinCoreClient(seedTerminals());
  const { aiPinnedAt, shellPinnedAt } = await pinInitialTerminals(sharedHerdr);

  const restarted = await createPinHttpHarness(sharedHerdr);
  try {
    const listRes = await restarted.app.request("/api/agents", {
      headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${restarted.ownerToken}` },
    });
    expect(listRes.status).toBe(200);
    const listed = parseJson(
      await listRes.text(),
      z.object({
        projects: z.array(z.object({
          agents: z.array(z.looseObject({ id: z.string(), pinnedAt: z.string().optional() })),
          terminals: z.array(z.looseObject({ id: z.string(), pinnedAt: z.string().optional() })).optional(),
        })),
      }),
    );
    expect(listed.projects[0]?.agents[0]?.pinnedAt).toBe(aiPinnedAt);
    expect(listed.projects[0]?.terminals?.[0]?.pinnedAt).toBe(shellPinnedAt);

    const unpinAiRes = await sendPin(restarted.app, "m1:t1", false, restarted.ownerToken);
    expect(unpinAiRes.status).toBe(200);
    expect(parseJson(await unpinAiRes.text(), PinReplySchema)).toEqual({ terminalId: "m1:t1", pinnedAt: null });
  } finally {
    await restarted.close();
  }
});
