// 验收测试：起调度（work-group-dispatch.ts）给角色临时目录写 .metadata_never_index 失败时，只记一条 warn，调度照常起。
import { afterEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { CLAUDE, LIAISON, NOW } from "../testing/work-group-account-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { PROJECT } from "../testing/work-group-memory-service-test-fixture.ts";
import { MARKER, resetSandboxes, setHostPlatform } from "../testing/work-group-role-dir-sandbox-test-fixture.ts";
import { SpawnCore } from "../testing/work-group-spawn-core-test-fixture.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { dispatchWorkGroupsOp } from "./work-group-dispatch.ts";

const DISPATCHER_ROLE = { ...LIAISON, id: "dispatcher" };
const LOCAL_API = ["http", "://", "127.0.0.1:47821/api"].join("");
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  resetSandboxes();
  while (closers.length > 0) await closers.pop()?.();
});

type MarkerFault = "exit" | "timeout" | "reject";

function failMarkerCall(how: MarkerFault): Promise<HerdrExecResult> {
  if (how === "reject") return Promise.reject(new Error("marker exec rejected"));
  if (how === "timeout") return Promise.resolve(fakeHcExecResult({ code: null, timedOut: true }));
  return Promise.resolve(fakeHcExecResult({ code: 1, stderr: "permission denied\n" }));
}

it.each<MarkerFault>(["exit", "timeout", "reject"])("起调度写防索引标记失败（%s）时只记一条 warn，调度终端照常起", async (how) => {
  setHostPlatform("darwin");
  const core = new FakeWorkGroupCore("/work");
  const spawn = new SpawnCore(core);
  let markerAttempts = 0;
  const herdrClient: HerdrClientPort = {
    ...spawn.client,
    execOnMachine: (params) => {
      if (!params.argv.join(" ").includes(MARKER)) return spawn.client.execOnMachine(params);
      markerAttempts += 1;
      return failMarkerCall(how);
    },
  };
  const warn = vi.fn();
  const error = vi.fn();
  const logger = { ...createNoopLogger(), warn, error };
  const board = createMemoryBoard(herdrClient, logger);
  closers.push(board.close);
  const cleanupTracker = new WorkGroupCleanupTracker({ herdrClient, authService: board.authService, logger });

  const result = await dispatchWorkGroupsOp(
    {
      herdrClient, herdrDispatch: spawn.dispatch, boardService: board.boardService, store: board.store,
      authService: board.authService, cleanupTracker, roles: [DISPATCHER_ROLE], aiPrograms: [CLAUDE],
      accountBindings: [], localCoreId: "hub-core-id", getApiBaseUrl: () => LOCAL_API,
      logger, nowIso: new Date(NOW).toISOString(),
    },
    { projectId: PROJECT, event: "Decompose ticket #1370", name: "dispatch-spotlight" },
  );

  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(markerAttempts, "应试过写防索引标记").toBe(1);
  expect(warn, "只记一条 warn").toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]?.[0]).toBe("work_group_spotlight_marker_failed");
  expect(error).not.toHaveBeenCalled();
  expect(spawn.started()).toHaveLength(1);
  expect(core.sends.length, "首条调度提示照常发出").toBe(1);
});
