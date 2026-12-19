import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, deriveLocalProjectId } from "@orca-board/contract";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientHandlers, HerdrClientPort, HerdrExecResult, HerdrListResult, HerdrMachineView } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp, type CreateHttpAppOptions } from "../api/http-app.ts";

const SHELL_BODY = new TextEncoder().encode("<!doctype html><title>shell</title>");

/** A herdr client with no terminals and no machines; never spawns anything. */
export class EmptyHerdrClient implements HerdrClientPort {
  async start(handlers: HerdrClientHandlers): Promise<void> {
    await handlers.onSnapshot({ source: "initial", seq: 1, terminals: [], machines: [] });
  }
  listTerminals(): Promise<HerdrListResult> { return Promise.resolve({ terminals: [], hidden_finished: 0, machines: [] }); }
  listMachines(): Promise<readonly HerdrMachineView[]> { return Promise.resolve([]); }
  execOnMachine(): Promise<HerdrExecResult> { return Promise.resolve(fakeHcExecResult()); }
  isConnected(): boolean { return true; }
  close(): Promise<void> { return Promise.resolve(); }
}

export interface TailscaleHttpFixture {
  /** GETs `path` with the given Host header (owner token and contract version attached for `/api/*`). */
  request(host: string, path: string): Promise<Response>;
  /** `<status of GET />/<status of GET /api/agents>` for the given Host header. */
  shellAndApiStatus(host: string): Promise<string>;
  close(): Promise<void>;
}

/** An in-memory HTTP app serving a board shell at `/`, wired to the given Tailscale host callbacks. */
export async function createTailscaleHttpFixture(
  hostOptions: Pick<CreateHttpAppOptions, "getAllowedHosts" | "getTailscaleHostStatus">,
): Promise<TailscaleHttpFixture> {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const ownerToken = authService.ensureOwnerToken();
  const boardService = createBoardService({
    herdrClient: new EmptyHerdrClient(),
    projectResolver: {
      resolveProject: (input) => Promise.resolve({
        kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: "app",
      }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache(): void { /* nothing cached */ },
    },
    store,
    eventBus: createBoardEventBus({ store, retentionMaxEvents: 500, retentionMaxHours: 24 }),
    logger, activityThrottleMs: 100, crashedAgentRetentionHours: 24, machinePollIntervalMs: 60_000,
  });
  await boardService.start();
  const app = createHttpApp({
    authService, boardService, logger, sseHeartbeatSeconds: 20, ...hostOptions,
    readBoardStaticAsset: (pathname) =>
      pathname === "/" ? { body: SHELL_BODY, contentType: "text/html; charset=utf-8", cacheControl: "no-cache" } : null,
  });
  const apiHeaders = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` };
  const request = async (host: string, path: string): Promise<Response> =>
    app.request(`http://127.0.0.1:47821${path}`, { headers: path.startsWith("/api/") ? { ...apiHeaders, host } : { host } });
  return {
    request,
    async shellAndApiStatus(host) {
      const shell = await request(host, "/");
      const api = await request(host, "/api/agents");
      return `${String(shell.status)}/${String(api.status)}`;
    },
    async close() {
      await boardService.stop();
      store.close();
    },
  };
}
