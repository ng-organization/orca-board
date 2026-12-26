// 巡检给开发设备上的负责人换号重起：起不到他那台就不起，绝不起到主控机上；给他的后台地址要是那台连得到的。
import { WorkGroupRosterDocSchema, type RoleEntry } from "@orca-board/contract";
import { expect, it, onTestFinished, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { CLAUDE, LIAISON, NOW, bound, liveTerminal } from "../testing/work-group-account-test-fixture.ts";
import { FakeWorkGroupCore, REMOTE, REMOTE_ID } from "../testing/work-group-core-test-fixture.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { SpawnCore } from "../testing/work-group-spawn-core-test-fixture.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { createLeadLauncher } from "./work-group-lead-launch.ts";
import { resolveLeadRelaunchDeps } from "./work-group-lead-relaunch-launch.ts";
import { checkAndRelaunchQuotaLead } from "./work-group-supervisor-quota-scan.ts";
import { QuotaRelaunchThrottle } from "./work-group-supervisor-relaunch.ts";
import { buildMachineLookupFromViews } from "./work-group-terminal-address.ts";

const LOCAL_URL = "http://127.0.0.1:1/api";
const REMOTE_URL = "https://hub.example.invalid/api";
const ALIASES = ["old-account", "new-account"];
const LEAD: RoleEntry = { ...LIAISON, id: "lead", layer: 2, canSpawnChildren: true, accountAlias: ALIASES };

function createWiring(getRemoteApiBaseUrl: () => string | null) {
  const spawn = new SpawnCore(new FakeWorkGroupCore("/work/tree"));
  const logger = createNoopLogger();
  const board = createMemoryBoard(spawn.client, logger);
  onTestFinished(() => board.close());
  const herdr = { herdrClient: spawn.client, herdrDispatch: spawn.dispatch };
  const wiring = {
    leadLauncher: createLeadLauncher({ ...herdr, logger }), authService: board.authService, logger,
    cleanupTracker: new WorkGroupCleanupTracker({ herdrClient: spawn.client, authService: board.authService, logger }),
    getApiBaseUrl: () => LOCAL_URL, getRemoteApiBaseUrl,
  };
  return { spawn, herdr, wiring };
}

it.each([
  { what: "对不上那是哪台设备", state: null, remoteUrl: REMOTE_URL },
  { what: "那台断开了", state: "unreachable", remoteUrl: REMOTE_URL },
  { what: "没有那台连得到的后台地址", state: "connected", remoteUrl: null },
] as const)("负责人在开发设备上，$what：不换，哪台都不起", async ({ state, remoteUrl }) => {
  const { spawn, herdr, wiring } = createWiring(() => remoteUrl);
  const stage = vi.spyOn(wiring.leadLauncher, "stage");
  const nowIso = new Date(NOW).toISOString();
  const address = `${REMOTE}/t1`;
  const machines = state === null ? [] : [{ name: REMOTE, target: "ssh", id: REMOTE_ID, host: "box2.invalid", session: null, version: "0.1.23", state }];
  const outcome = await checkAndRelaunchQuotaLead({
    deps: {
      ...herdr, ...wiring, roles: [LEAD], aiPrograms: [CLAUDE], getLocalCoreId: () => null, throttle: new QuotaRelaunchThrottle({ gapMinutes: 1 }),
      accountBindings: ["m1", REMOTE_ID].flatMap((machineId) => ALIASES.map((alias, i) => bound(alias, String(i + 1), "cswap", { machineId }))),
    },
    roster: WorkGroupRosterDocSchema.parse({
      groupId: "wg-1-abcdef", projectId: "repo:0123456789abcdef", issueNumber: 1, leadTerminalId: address, configVersion: "a".repeat(64),
      createdAt: nowIso, members: [], worktrees: [],
    }),
    inbox: [], nowMs: NOW, nowIso, getQuotaOutcome: () => Promise.resolve({ ok: false, reason: "none" }),
    terminals: [{
      ...liveTerminal(address, { group: "wg-1-abcdef", "orca.role": "lead", "orca.account": "old-account" }),
      status: { state: "error", msg: "Claude usage limit reached. Your limit will reset at 5pm." },
    }],
    machineCtx: buildMachineLookupFromViews({ boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m2" }, machines, nowIso }),
  });
  expect(outcome).toMatchObject({ handledQuota: true, relaunched: false });
  expect(stage.mock.calls.map(([request]) => request.target?.machineCode), "没往任何一台投放").toEqual([]);
  expect(spawn.runs).toEqual([]);
});

it("给开发设备上的新负责人的后台地址，是那台连得到的那个，不是主控机自己用的", () => {
  const { herdr, wiring } = createWiring(() => REMOTE_URL);
  expect(resolveLeadRelaunchDeps(wiring, herdr, false)).toMatchObject({ ok: true, deps: { backendUrl: REMOTE_URL } });
  expect(resolveLeadRelaunchDeps(wiring, herdr, true)).toMatchObject({ ok: true, deps: { backendUrl: LOCAL_URL } });
});
