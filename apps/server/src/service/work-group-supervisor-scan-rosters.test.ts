import {
  ProjectIdSchema,
  WORK_GROUPS_INDEX_DOC_NAME,
  WorkGroupRosterDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import type { BoardService } from "./board-service.ts";
import { BackgroundWaitTracker } from "./background-wait-tracker.ts";
import { createWorktreeReapGate } from "./work-group-gc-sweep.ts";
import { QuotaRelaunchThrottle } from "./work-group-supervisor-relaunch.ts";
import { runSupervisorScan, type SupervisorScanDeps } from "./work-group-supervisor-scan.ts";
import { DEFAULT_ORCHESTRATION_LIMITS } from "@orca-board/contract";

const PROJECT_A = ProjectIdSchema.parse("repo:0123456789abcdef");
const GROUP_GOOD = "wg-1965-good01";
const GROUP_BAD = "wg-1965-bad001";
const SHA = "a".repeat(64);
const NOW_ISO = "2026-12-26T10:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

const NOOP_LOGGER: ServerLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  operation: () => undefined,
  usage: () => undefined,
  registerRemoteMachines: () => undefined,
  getDroppedCount: () => 0,
};

const STUB_BOARD: Pick<BoardService, "listMachineStates"> = {
  listMachineStates: () => [],
};

const STUB_STORE: Pick<StoragePort, "ensureMachineCode"> = {
  ensureMachineCode: () => "m2",
};

function makeRoster(
  groupId: WorkGroupRosterDoc["groupId"],
  leadTerminalId: string,
  members: WorkGroupRosterDoc["members"] = [],
): WorkGroupRosterDoc {
  return {
    groupId,
    projectId: PROJECT_A,
    issueNumber: 1965,
    issueQueue: [1965],
    completedIssues: [],
    leadTerminalId,
    configVersion: SHA,
    createdAt: "2026-12-26T09:00:00.000Z",
    members,
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
  };
}

function buildDeps(core: FakeWorkGroupCore, revoked: string[], removed: string[]): SupervisorScanDeps {
  const herdrClient = {
    ...core.client,
    execOnMachine: (params: { readonly argv: readonly string[] }) => {
      const cmd = params.argv.join(" ");
      if (cmd.startsWith("rm ")) removed.push(cmd);
      return Promise.resolve(fakeHcExecResult());
    },
  };
  const board = createMemoryBoard(herdrClient, NOOP_LOGGER);
  onTestFinished(() => board.close());
  vi.spyOn(board.authService, "revokeCredentialsForAgent").mockImplementation((agentId) => {
    revoked.push(agentId);
    return 1;
  });

  return {
    herdrClient,
    herdrDispatch: core.dispatch,
    boardService: STUB_BOARD,
    store: STUB_STORE,
    authService: board.authService,
    roles: [],
    aiPrograms: [],
    accountBindings: [],
    gcGate: createWorktreeReapGate({ gapSeconds: 0, nowMs: () => NOW_MS }),
    limits: DEFAULT_ORCHESTRATION_LIMITS,
    mainAheadWatches: [],
    getLocalCoreId: () => "hub-core-id",
    throttle: new QuotaRelaunchThrottle({ gapMinutes: 30, nowMs: () => NOW_MS }),
    seenHeadByWatchId: new Map(),
    backgroundWaitTracker: new BackgroundWaitTracker(),
    logger: NOOP_LOGGER,
    now: () => new Date(NOW_MS),
  };
}

describe("runSupervisorScan roster snapshot consistency", () => {
  it("does not clean staged dir or revoke credentials for a member registered after listTerminals", async () => {
    const core = new FakeWorkGroupCore("/tmp/fake-scan-race");
    const revoked: string[] = [];
    const removed: string[] = [];
    await core.addTerminal("t-lead", { "orca.role": "lead" });
    core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP_GOOD] });
    core.writeDocDirect(workGroupRosterDocName(GROUP_GOOD), makeRoster(GROUP_GOOD, "m1:t-lead"));

    const deps = buildDeps(core, revoked, removed);
    const origList = deps.herdrClient.listTerminals.bind(deps.herdrClient);
    let injected = false;
    deps.herdrClient.listTerminals = async (all) => {
      const listed = await origList(all);
      if (!injected) {
        injected = true;
        const name = workGroupRosterDocName(GROUP_GOOD);
        const doc = WorkGroupRosterDocSchema.parse(core.readDoc(name).value);
        core.writeDocDirect(name, {
          ...doc,
          members: [
            {
              terminalId: "m1:t-new",
              agentId: "m1:t-new",
              address: "t-new",
              role: "worker",
              deliveredReportSeq: 0,
              aiProgram: "claude",
              model: "claude-sonnet-5-5",
              stagedDir: "/tmp/iso-new-member",
            },
          ],
        });
      }
      return listed;
    };

    await runSupervisorScan(deps, { includeMainAhead: false });

    expect(injected).toBe(true);
    expect(removed).toEqual([]);
    expect(revoked).toEqual([]);
  });

  it("skips all cleanup when any roster doc is corrupt while still reporting notices from readable rosters", async () => {
    const core = new FakeWorkGroupCore("/tmp/fake-scan-corrupt");
    const revoked: string[] = [];
    const removed: string[] = [];
    await core.addTerminal("t-lead", { "orca.role": "lead" });
    core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP_GOOD, GROUP_BAD] });
    core.writeDocDirect(
      workGroupRosterDocName(GROUP_GOOD),
      makeRoster(GROUP_GOOD, "m1:t-lead", [
        {
          terminalId: "m1:t-gone",
          agentId: "m1:t-gone",
          address: "t-gone",
          role: "worker",
          deliveredReportSeq: 0,
          aiProgram: "claude",
          model: "claude-sonnet-5-5",
          stagedDir: "/tmp/iso-gone-member",
        },
      ]),
    );
    core.writeDocDirect(workGroupRosterDocName(GROUP_BAD), { broken: true });
    core.writeDocDirect(workGroupInboxDocName(GROUP_GOOD), {
      groupId: GROUP_GOOD,
      entries: [
        {
          id: "t-lead#1",
          seq: 1,
          time: NOW_ISO,
          from: "t-lead",
          role: "lead",
          kind: "done",
          summary: "readable notice still delivered",
          links: [],
          read: false,
        },
      ],
    });

    const deps = buildDeps(core, revoked, removed);
    const out = await runSupervisorScan(deps, { includeMainAhead: false });

    expect(out.notices.map((n) => n.summary)).toContain("readable notice still delivered");
    expect(removed).toEqual([]);
    expect(revoked).toEqual([]);
  });
});
