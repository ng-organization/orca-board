import { WorkGroupRosterDocSchema } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { cleanupDisbandedRosterAssets } from "./work-group-disband-cleanup.ts";

const LOGGER: ServerLogger = {
  debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined,
  operation: () => undefined, usage: () => undefined, registerRemoteMachines: () => undefined, getDroppedCount: () => 0,
};

function rosterWithScratch(path: string) {
  return WorkGroupRosterDocSchema.parse({
    groupId: "wg-1-abc123", projectId: "repo:0123456789abcdef", issueNumber: 1, issueQueue: [], completedIssues: [], leadTerminalId: "m1:t1",
    configVersion: "0".repeat(64), createdAt: "2026-12-21T00:00:00.000Z", members: [],
    scratchDirs: [{ machineCode: "m1", path, repoPath: "/srv/repo", issueNumber: 1 }],
  });
}

describe("组解散清理：验收临时目录路径防线", () => {
  it.each(["/", "/a/../b", "rel"])("带 repoPath 的非法 scratchDir %j 不触发 git worktree 也不 rm", async (path) => {
    const calls: RemoteExecParams[] = [];
    const herdrClient = { execOnMachine: (p: RemoteExecParams) => { calls.push(p); return Promise.resolve(fakeHcExecResult()); } } satisfies Pick<HerdrClientPort, "execOnMachine">;
    await cleanupDisbandedRosterAssets({ herdrClient, logger: LOGGER }, rosterWithScratch(path), { byCode: new Map(), byName: new Map() });
    expect(calls).toEqual([]);
  });
});
