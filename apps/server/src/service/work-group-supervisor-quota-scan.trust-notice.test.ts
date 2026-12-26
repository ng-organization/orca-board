// 换号重起途中如果替人确认了单个目录的信任框（无 Opened from），换号通知里要写明「this directory」并带上 trustConfirmed: "directory"；
// 没弹信任框时，换号通知和以前一样，不写信任说明也不带 trustConfirmed。
import {
  LOCAL_MACHINE_CODE,
  WorkGroupRosterDocSchema,
  type RoleEntry,
} from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { CLAUDE, LIAISON, NOW, bound, liveTerminal } from "../testing/work-group-account-test-fixture.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { trustDialog } from "../testing/claude-startup-dialogs-test-fixture.ts";
import { runCleanups } from "../testing/work-groups-805-test-fixture.ts";
import { createTrustHarness } from "../testing/work-groups-first-trust-test-fixture.ts";
import { runTimed } from "../testing/work-groups-spawn-delivery-test-fixture.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { createLeadLauncher } from "./work-group-lead-launch.ts";
import { checkAndRelaunchQuotaLead } from "./work-group-supervisor-quota-scan.ts";
import { QuotaRelaunchThrottle } from "./work-group-supervisor-relaunch.ts";
import { buildMachineLookupFromViews } from "./work-group-terminal-address.ts";

afterEach(async () => {
  vi.useRealTimers();
  await runCleanups();
});

const GROUP_ID = "wg-1-abcdef";
const LEAD_ADDRESS = "t1";
const CWD = "/srv/orca/repos/repo";
const ALIASES = ["old-account", "new-account"];
const LEAD: RoleEntry = { ...LIAISON, id: "lead", layer: 2, canSpawnChildren: true, accountAlias: ALIASES };

async function runDirectoryTrustScan(showDialog: boolean) {
  const h = await createTrustHarness();
  const nowIso = new Date(NOW).toISOString();
  const roster = WorkGroupRosterDocSchema.parse({
    groupId: GROUP_ID,
    projectId: "repo:0123456789abcdef",
    issueNumber: 1,
    leadTerminalId: LEAD_ADDRESS,
    configVersion: "a".repeat(64),
    createdAt: nowIso,
    members: [],
    worktrees: [],
  });
  await h.core.addTerminal(LEAD_ADDRESS, { group: GROUP_ID, "orca.role": "lead", "orca.account": "old-account" }, CWD);
  h.core.writeDocDirect(`owg-${GROUP_ID}`, roster);
  h.core.writeDocDirect(`owgi-${GROUP_ID}`, { groupId: GROUP_ID, entries: [] });
  h.dialogs.dialog = showDialog ? trustDialog({ directory: CWD, scope: "folder" }) : null;

  const logger = createNoopLogger();
  const board = createMemoryBoard(h.spawn.client, logger);
  try {
    const herdr = { herdrClient: h.spawn.client, herdrDispatch: h.spawn.dispatch };
    const outcome = await runTimed(h, () => checkAndRelaunchQuotaLead({
      deps: {
        ...herdr,
        leadLauncher: createLeadLauncher({ ...herdr, logger }),
        authService: board.authService,
        cleanupTracker: new WorkGroupCleanupTracker({ herdrClient: h.spawn.client, authService: board.authService, logger }),
        getApiBaseUrl: () => "http://127.0.0.1:1/api",
        roles: [LEAD],
        aiPrograms: [CLAUDE],
        accountBindings: ALIASES.map((alias, i) => bound(alias, String(i + 1), "cswap", { machineId: LOCAL_MACHINE_CODE })),
        getLocalCoreId: () => null,
        throttle: new QuotaRelaunchThrottle({ gapMinutes: 1 }),
        logger,
      },
      roster,
      inbox: [],
      nowMs: NOW,
      nowIso,
      getQuotaOutcome: () => Promise.resolve({ ok: false, reason: "none" }),
      terminals: [{
        ...liveTerminal(LEAD_ADDRESS, { group: GROUP_ID, "orca.role": "lead", "orca.account": "old-account" }),
        cwd: CWD,
        status: { state: "error", msg: "Claude usage limit reached. Your limit will reset at 5pm." },
      }],
      machineCtx: buildMachineLookupFromViews({
        boardService: { listMachineStates: () => [] },
        store: { ensureMachineCode: () => LOCAL_MACHINE_CODE },
        machines: [],
        nowIso,
      }),
    }));
    return { outcome, consents: h.dialogs.consents };
  } finally {
    await board.close();
  }
}

describe("换号通知中的信任框告知（单个目录与无框）", () => {
  it("只信任了这个目录时，通知写明 this directory 并带上 trustConfirmed: directory", async () => {
    const { outcome, consents } = await runDirectoryTrustScan(true);
    expect(outcome.relaunched).toBe(true);
    expect(consents).toHaveLength(1);
    expect(outcome.notice?.kind).toBe("quota_relaunched");
    expect(outcome.notice?.summary).toContain("confirmed the trust dialog of this directory once");
    expect(outcome.notice?.meta?.["trustConfirmed"]).toBe("directory");
  });

  it("没弹信任框时，通知和以前一样，不写信任说明也不带 trustConfirmed", async () => {
    const { outcome, consents } = await runDirectoryTrustScan(false);
    expect(outcome.relaunched).toBe(true);
    expect(consents).toEqual([]);
    expect(outcome.notice?.kind).toBe("quota_relaunched");
    expect(outcome.notice?.summary).not.toMatch(/trust/iu);
    expect(outcome.notice?.meta).not.toHaveProperty("trustConfirmed");
  });
});
