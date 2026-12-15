// 验收测试：#530 标准 9（接口 ci.list）。照 http-app.test.ts 的造法：内存 Hono app.request，不开端口。
// 「假服务」= 真的 createCiService 塞假的 ghApi / listGithubRepos，不调真 gh。
import {
  API_PREFIX,
  AgentIdSchema,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  RemoteRepoProjectIdSchema,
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
import { expectMatchesContract, findCiListProcedure, rec } from "../service/ci-service-test-helpers.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createHttpApp, type CreateHttpAppOptions } from "./http-app.ts";

// ───────── 按约定对齐：只改这一节 ─────────
type CiService = ReturnType<typeof createCiService>;
/** 把 CI 服务挂进 createHttpApp 的选项（选项名按实现对齐）。 */
function withCiService(options: CreateHttpAppOptions, ciService: CiService): CreateHttpAppOptions {
  const merged = { ...options, ciService };
  return merged;
}
// ─────────────────────────────────────────

const BASE = "http://127.0.0.1:45998";

function ciListUrl(): string {
  const route = rec(rec(findCiListProcedure()["~orpc"])["route"]);
  expect(route["method"]).toBe("GET");
  const path = route["path"];
  if (typeof path !== "string") throw new Error("ci.list 没写 path");
  return `${BASE}${API_PREFIX}${path}`;
}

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

function fakeCiService(): CiService {
  const owner = "example-org";
  const repo = "demo-repo";
  const run = {
    id: 501,
    name: "build",
    head_branch: "main",
    event: "push",
    status: "in_progress",
    conclusion: null,
    run_started_at: "2026-12-10T08:00:00Z",
    created_at: "2026-12-10T08:00:00Z",
    html_url: `https://github.com/${owner}/${repo}/actions/runs/501`,
    repository: { full_name: `${owner}/${repo}`, owner: { login: owner, type: "Organization" } },
  };
  const done = { ...run, id: 502, status: "completed", conclusion: "success", html_url: `https://github.com/${owner}/${repo}/actions/runs/502` };
  const job = {
    id: 9001,
    name: "test",
    status: "in_progress",
    conclusion: null,
    runner_name: "box-ci-01",
    runner_group_name: "Default",
    labels: ["self-hosted", "linux"],
    html_url: `https://github.com/${owner}/${repo}/actions/runs/501/job/9001`,
  };
  const runner = { id: 1, name: "box-ci-01", os: "Linux", status: "online", busy: true, labels: [{ id: 1, name: "self-hosted", type: "read-only" }] };
  return createCiService({
    ghApi: (rawPath: string) => {
      const [path = "", query = ""] = rawPath.replace(/^\/+/u, "").split("?");
      const status = new URLSearchParams(query).get("status");
      if (path === `repos/${owner}/${repo}/actions/runs`) {
        const runs = [run, done].filter((r) => status === null || r.status === status);
        return Promise.resolve({ total_count: runs.length, workflow_runs: runs });
      }
      if (path === `repos/${owner}/${repo}/actions/runs/501/jobs`) return Promise.resolve({ total_count: 1, jobs: [job] });
      if (path === `orgs/${owner}/actions/runners`) return Promise.resolve({ total_count: 1, runners: [runner] });
      if (path === `repos/${owner}/${repo}`) return Promise.resolve({ owner: { login: owner, type: "Organization" } });
      return Promise.reject(Object.assign(new Error("gh failed"), { kind: "failed", reason: "failed", code: "failed" }));
    },
    listGithubRepos: () => Promise.resolve([{ projectId: "p-demo", projectName: "Demo", owner, repo }]),
  });
}

async function setup(withService: boolean) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const logger = createNoopLogger();
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  const ownerToken = authService.ensureOwnerToken();
  const boardService = createBoardService({
    herdrClient: new EmptyHerdrClient(),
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
  const base: CreateHttpAppOptions = { authService, boardService, logger, sseHeartbeatSeconds: 20 };
  const app = createHttpApp(withService ? withCiService(base, fakeCiService()) : base);
  const cleanup = async () => {
    await boardService.stop();
    store.close();
  };
  return { app, ownerToken, authService, cleanup };
}

it("标准 9：ci.list 只给 owner——别的身份 403、没带令牌 401", async () => {
  const { app, ownerToken, authService, cleanup } = await setup(true);
  const url = ciListUrl();

  const noToken = await app.request(url, { headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION } });
  expect(noToken.status).toBe(401);

  const roleToken = authService.issueCredential({
    kind: "role", role: "liaison", machineCode: "m1",
    projectId: RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567"), workGroupId: null, issueNumber: null,
  }).token;
  const agentToken = authService.issueCredential({ kind: "standalone_agent", machineCode: "m1", agentId: AgentIdSchema.parse("m1:t1") }).token;
  for (const token of [roleToken, agentToken]) {
    const res = await app.request(url, { headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}` } });
    expect(res.status).toBe(403);
  }

  const ok = await app.request(url, { headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` } });
  expect(ok.status).toBe(200);
  await cleanup();
});

it("标准 9：带假服务时 ci.list 返回值能通过约定的校验", async () => {
  const { app, ownerToken, cleanup } = await setup(true);
  const res = await app.request(ciListUrl(), {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` },
  });
  expect(res.status).toBe(200);
  const body = parseJson(await res.text(), z.unknown());
  await expectMatchesContract(body);
  expect(JSON.stringify(body)).toContain("https://github.com/example-org/demo-repo/actions/runs/501");
  await cleanup();
});

it("标准 9：没有 CI 服务时返回现有的服务不可用错误（BACKEND_UNAVAILABLE / 503）", async () => {
  const { app, ownerToken, cleanup } = await setup(false);
  const res = await app.request(ciListUrl(), {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${ownerToken}` },
  });
  expect(res.status).toBe(503);
  expect(rec(parseJson(await res.text(), z.unknown()))["code"]).toBe("BACKEND_UNAVAILABLE");
  await cleanup();
});
