import type { ListQuotaOutput, WorkGroupRosterDoc } from "@orca-board/contract";
import { expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import {
  detectDeadOrErroredLeads,
  detectLeadQuotaExhaustion,
  detectStalledLeads,
  isStoppedByAccountSwitch,
  matchQuotaErrorText,
} from "./work-group-supervisor-detectors.ts";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const SEC = 1_000;
const MIN = 60_000;
const GROUP = "wg-1029-hlth01";
const LEAD = "t-lead";

function makeRoster(ageSeconds: number): WorkGroupRosterDoc {
  return {
    groupId: GROUP,
    projectId: "repo:abcdef0123456789",
    issueNumber: 1029,
    issueQueue: [],
    completedIssues: [],
    leadTerminalId: LEAD,
    configVersion: "a".repeat(64),
    createdAt: new Date(NOW - ageSeconds * SEC).toISOString(),
    worktrees: [],
    scratchDirs: [],
    pendingCleanupDirs: [],
    isolatedSessions: [],
    members: [],
  };
}

function makeLead(patch: Partial<HerdrTerminal>): HerdrTerminal {
  return {
    address: LEAD,
    name: LEAD,
    parent: null,
    labels: { group: GROUP, "orca.role": "lead", "orca.account": "claude-a" },
    argv: ["claude"],
    cwd: "/work/fake-repo",
    state: "live",
    created_ms: NOW - 300 * SEC,
    title: "",
    turn: 1,
    reported: true,
    status: { state: "idle", app: "claude-code" },
    status_ms: NOW - 60 * SEC,
    ...patch,
  };
}

function fullQuotaOutput(): ListQuotaOutput {
  const at = new Date(NOW).toISOString();
  return {
    fetchedAt: at,
    cacheTtlSeconds: 300,
    nextManualRefreshAt: null,
    providers: [{
      provider: "claude_code",
      status: "ok",
      unavailableReason: null,
      dataUpdatedAt: at,
      accounts: [{
        accountId: "41",
        slotNumber: 41,
        shortName: "claude-a",
        active: true,
        disabled: false,
        planLabel: "Max",
        fiveHour: { status: "measured", usedPct: 100, resetsAt: null },
        sevenDay: { status: "measured", usedPct: 100, resetsAt: null },
        extraPools: [],
        status: "ok",
        unavailableReason: null,
        dataUpdatedAt: at,
        lastKnownAt: at,
        retryAt: null,
      }],
    }],
  };
}

it("detectDeadOrErroredLeads skips missing lead inside grace period and reports after expiry", () => {
  expect(detectDeadOrErroredLeads({ rosters: [makeRoster(30)], terminals: [], limits: { newGroupGraceSeconds: 60 }, nowMs: NOW })).toEqual([]);
  const expired = detectDeadOrErroredLeads({ rosters: [makeRoster(61)], terminals: [], limits: { newGroupGraceSeconds: 60 }, nowMs: NOW });
  expect(expired).toHaveLength(1);
  expect(expired[0]).toMatchObject({ kind: "lead_missing", dedupeKey: `missing:${GROUP}:${LEAD}`, groupId: GROUP, leadRef: LEAD });
});

it("detectDeadOrErroredLeads reports finished lead after grace period and ignores completed groups", () => {
  const finished = makeLead({ state: "finished" });
  expect(detectDeadOrErroredLeads({ rosters: [makeRoster(120)], terminals: [finished], limits: { newGroupGraceSeconds: 60 }, nowMs: NOW })[0]?.kind).toBe("lead_missing");
  expect(detectDeadOrErroredLeads({ rosters: [makeRoster(120)], terminals: [finished], completedGroupIds: new Set([GROUP]), limits: { newGroupGraceSeconds: 60 }, nowMs: NOW })).toEqual([]);
});

it("detectDeadOrErroredLeads uses stable 0 in dedupeKey when status_ms is missing and respects handledQuotaGroupIds", () => {
  const erroredNoMs = makeLead({ status: { state: "error", msg: "boom" }, status_ms: null });
  const first = detectDeadOrErroredLeads({ rosters: [makeRoster(120)], terminals: [erroredNoMs], limits: { newGroupGraceSeconds: 60 }, nowMs: NOW });
  const second = detectDeadOrErroredLeads({ rosters: [makeRoster(120)], terminals: [erroredNoMs], limits: { newGroupGraceSeconds: 60 }, nowMs: NOW + 5 * MIN });
  expect(first[0]?.dedupeKey).toBe(`error:${GROUP}:${LEAD}:0`);
  expect(second[0]?.dedupeKey).toBe(`error:${GROUP}:${LEAD}:0`);
  expect(detectDeadOrErroredLeads({ rosters: [makeRoster(120)], terminals: [erroredNoMs], handledQuotaGroupIds: new Set([GROUP]), limits: { newGroupGraceSeconds: 60 }, nowMs: NOW })).toEqual([]);
});

it("isStoppedByAccountSwitch checks only the last quota or login hint", () => {
  expect(isStoppedByAccountSwitch("Quota limit reached\nAutomatic continue stopped · your login changed or ended")).toBe(true);
  expect(isStoppedByAccountSwitch("Automatic continue stopped · your login changed or ended\nWait until quota resets")).toBe(false);
  expect(isStoppedByAccountSwitch("All tests passed\n> ")).toBe(false);
});

it("detectLeadQuotaExhaustion yields all signals when screen ends with account-switch stop hint", async () => {
  const switchScreen = "Quota limit reached\nAutomatic continue stopped · your login changed or ended";
  const verdict = await detectLeadQuotaExhaustion({
    lead: makeLead({ status: { state: "error", msg: "Claude usage limit reached" } }),
    terminals: [],
    readScreen: () => Promise.resolve({ text: switchScreen }),
    quotaOutput: fullQuotaOutput(),
    resolvedAccountAlias: "claude-a",
  });
  expect(verdict).toEqual({ exhausted: false, source: null, reason: null });
});

it("detectStalledLeads and matchQuotaErrorText return expected baseline results", () => {
  expect(matchQuotaErrorText("usage limit reached")).toBe("usage limit reached");
  expect(detectStalledLeads({
    rosters: [makeRoster(300)],
    terminals: [makeLead({ status: { state: "done" }, status_ms: NOW - 25 * MIN })],
    limits: { stallMinutes: 20 },
    nowMs: NOW,
  })).toHaveLength(1);
});
