import { describe, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { reapMergedIssueResources } from "./work-group-reap.ts";

const GROUP_ID = "wg-1145-a1b2c3";
const ISSUE = 1145;
const UNSAFE_PATHS = [
  "/",
  "///",
  "/.",
  "relative/path",
  "/srv/scratch/../etc",
  "/srv/scratch/foo/..",
  "/srv/scratch/bad\nline",
  "/srv/scratch/bad\0nul",
] as const;

describe("work-group-reap execRmRf path safety (#1145 review)", () => {
  it.each(UNSAFE_PATHS)("skips unsafe path %j without invoking rm and logs warn", async (badPath) => {
    const core = new FakeWorkGroupCore("/srv/work");
    const execCalls: RemoteExecParams[] = [];
    const warn = vi.fn();
    const logger: ServerLogger = { ...createNoopLogger(), warn };
    core.writeDocDirect(`owg-${GROUP_ID}`, {
      groupId: GROUP_ID,
      projectId: "repo:0123456789abcdef",
      issueNumber: ISSUE,
      issueQueue: [],
      completedIssues: [],
      leadTerminalId: "m1:t1",
      configVersion: "a".repeat(64),
      createdAt: "2026-12-21T00:00:00.000Z",
      members: [],
      worktrees: [],
      scratchDirs: [{ machineCode: "m1", path: badPath, issueNumber: ISSUE }],
      pendingCleanupDirs: [{ machineCode: "m1", dirPath: badPath, issueNumber: ISSUE }],
      isolatedSessions: [],
    });
    const client = {
      ...core.client,
      execOnMachine: (params: RemoteExecParams) => {
        execCalls.push(params);
        return Promise.resolve(fakeHcExecResult());
      },
    };
    await reapMergedIssueResources(
      {
        herdrClient: client,
        herdrDispatch: core.dispatch,
        boardService: { listMachineStates: () => [] },
        store: { ensureMachineCode: () => "m1" },
        logger,
        nowIso: "2026-12-21T00:00:00.000Z",
      },
      { groupId: GROUP_ID, completedIssue: ISSUE },
    );
    expect(execCalls.some((call) => call.argv[0] === "rm")).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      "work_group_reap_rm_unsafe_path",
      expect.objectContaining({ machine: "m1", dirPath: badPath }),
    );
    expect(core.readDoc(`owg-${GROUP_ID}`).value).toMatchObject({
      scratchDirs: [{ machineCode: "m1", path: badPath, issueNumber: ISSUE }],
      pendingCleanupDirs: [{ machineCode: "m1", dirPath: badPath, issueNumber: ISSUE }],
    });
  });
});
