// 验收打回用例：#1414「做什么」第 2 条。换号重起的负责人也是产品起的 Claude 角色，起它时给的 --settings 里要有 idleCompaction: false。
import { parseJson, workGroupRosterDocName, type WorkGroupRosterDoc } from "@orca-board/contract";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import type { HerdrFileWriteParams } from "../adapters/herdr-cross-machine-types.ts";
import type { HerdrRunParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { CLAUDE, LIAISON, NOW, account, bound, liveTerminal, quota } from "../testing/work-group-account-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { SpawnCore } from "../testing/work-group-spawn-core-test-fixture.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { createLeadLauncher } from "./work-group-lead-launch.ts";
import { QuotaRelaunchThrottle, relaunchQuotaExhaustedLead } from "./work-group-supervisor-relaunch.ts";

const ROSTER: WorkGroupRosterDoc = {
  groupId: "wg-1414-abcdef", projectId: "repo:0123456789abcdef", issueNumber: 1414, issueQueue: [], completedIssues: [], leadTerminalId: "t-lead",
  configVersion: "a".repeat(64), createdAt: "2026-12-23T08:00:00.000Z", members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
};

it("额度用完换号重起的 Claude 负责人：启动命令带 --settings，里面关掉了闲置压缩", async () => {
  const core = new FakeWorkGroupCore("/work");
  core.writeDocDirect(workGroupRosterDocName(ROSTER.groupId), ROSTER);
  await core.addTerminal("t-lead");
  // 换号重起跟第一次起走同一套：假核心要能答投放用的命令、让新终端出现在列表里，后台要给凭证、收尾登记和地址。
  const spawn = new SpawnCore(core);
  const logger = createNoopLogger();
  const board = createMemoryBoard(spawn.client, logger);
  onTestFinished(() => board.close());
  const runs: HerdrRunParams[] = [];
  const written = new Map<string, string>();
  const dispatch = {
    ...spawn.dispatch,
    runTerminal: async (params: HerdrRunParams) => {
      runs.push(params);
      await core.addTerminal("t-new", params.labels);
      return liveTerminal("t-new", params.labels);
    },
    writeFile: (params: HerdrFileWriteParams) => {
      written.set(params.path, Buffer.from(params.dataBase64, "base64").toString("utf8"));
      return spawn.dispatch.writeFile?.(params) ?? Promise.reject(new Error("fake core has no file.write"));
    },
  };
  const outcome = await relaunchQuotaExhaustedLead({
    roster: ROSTER, inbox: [], leadTerminal: liveTerminal("t-lead", { "orca.role": "lead", "orca.account": "claude-cur" }),
    leadRole: { ...LIAISON, id: "lead", toolPolicy: "worker", accountAlias: ["claude-cur", "claude-next"] }, aiProgram: CLAUDE,
    machineId: "m1", localCoreId: null, terminals: [], nowMs: NOW, reason: "quota exhausted",
    accountBindings: [bound("claude-cur", "1", "cswap"), bound("claude-next", "2", "cswap")],
    quotaOutput: quota({ claude_code: [account("1", [100, 2]), account("2", [10, 2])] }),
    throttle: new QuotaRelaunchThrottle({ gapMinutes: 1 }), herdrClient: spawn.client, herdrDispatch: dispatch,
    launchWiring: {
      leadLauncher: createLeadLauncher({ herdrClient: spawn.client, herdrDispatch: dispatch, logger }), authService: board.authService,
      cleanupTracker: new WorkGroupCleanupTracker({ herdrClient: spawn.client, authService: board.authService, logger }),
      getApiBaseUrl: () => "http://127.0.0.1:1/api", logger,
    },
  });
  expect(outcome).toMatchObject({ ok: true });
  const argv = runs[0]?.argv ?? [];
  expect(argv, "新负责人的启动命令要带 --settings").toContain("--settings");
  const settings = written.get(argv[argv.indexOf("--settings") + 1] ?? "") ?? "{}";
  expect(parseJson(settings, z.unknown())).toHaveProperty("idleCompaction", false);
});
