import {
  workGroupRosterDocName,
  type AccountBindingEntry,
  type AiProgramEntry,
  type RoleEntry,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import {
  areAllChangedFilesIgnored,
  checkMainAheadWatches,
  matchesGlobPattern,
} from "./work-group-main-ahead.ts";
import {
  detectDeadOrErroredLeads,
  detectLeadQuotaExhaustion,
  detectStalledLeads,
  isStoppedByAccountSwitch,
  matchQuotaErrorText,
} from "./work-group-supervisor-detectors.ts";
import {
  QuotaRelaunchThrottle,
  buildLeadTakeoverPrompt,
  relaunchQuotaExhaustedLead,
  selectAlternateLeadAccount,
} from "./work-group-supervisor-relaunch.ts";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const SEC = 1_000;
const MIN = 60_000;
const GROUP = "wg-1029-hlth01";
const LEAD = "t-lead";

const CLAUDE_PROGRAM: AiProgramEntry = {
  id: "claude",
  mode: "cli",
  defaultMachine: "m1",
  adapter: "builtin:claude_code",
  command: ["claude"],
  modelVendorRules: { claude: "anthropic" },
  statusReporting: "osc7501",
};

const LEAD_ROLE: RoleEntry = {
  id: "lead",
  layer: 1,
  displayName: "负责人",
  summary: "带组推进工单",
  invocation: "cli",
  aiProgram: "claude",
  model: "claude-opus-test",
  accountAlias: "claude-a",
  machine: "m1",
  canSpawnChildren: true,
  mustDifferVendorFrom: [],
  escalateQuestionsToParent: false,
  toolPolicy: "worker",
};

const BINDINGS: readonly AccountBindingEntry[] = [
  { machineId: "m1", accountAlias: "claude-a", adapter: "cswap", accountRef: "ref-a" },
  { machineId: "m1", accountAlias: "claude-b", adapter: "cswap", accountRef: "ref-b" },
];

function makeRoster(ageSeconds: number): WorkGroupRosterDoc {
  return {
    groupId: GROUP,
    projectId: "repo:abcdef0123456789",
    issueNumber: 1029,
    leadTerminalId: LEAD,
    configVersion: "a".repeat(64),
    createdAt: new Date(NOW - ageSeconds * SEC).toISOString(),
    worktrees: [],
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

it("detectDeadOrErroredLeads reports live error lead unless handled by quota relaunch", () => {
  const statusMs = NOW - 10 * SEC;
  const errored = makeLead({ status: { state: "error", msg: "boom" }, status_ms: statusMs });
  const events = detectDeadOrErroredLeads({ rosters: [makeRoster(120)], terminals: [errored], limits: { newGroupGraceSeconds: 60 }, nowMs: NOW });
  expect(events[0]).toMatchObject({ kind: "lead_error", dedupeKey: `error:${GROUP}:${LEAD}:${String(statusMs)}`, groupId: GROUP, leadRef: LEAD });
  expect(detectDeadOrErroredLeads({ rosters: [makeRoster(120)], terminals: [errored], handledQuotaGroupIds: new Set([GROUP]), limits: { newGroupGraceSeconds: 60 }, nowMs: NOW })).toEqual([]);
});

it("isStoppedByAccountSwitch checks only the last quota or login hint", () => {
  expect(isStoppedByAccountSwitch("Quota limit reached\nAutomatic continue stopped · your login changed or ended")).toBe(true);
  expect(isStoppedByAccountSwitch("Automatic continue stopped · your login changed or ended\nWait until quota resets")).toBe(false);
  expect(isStoppedByAccountSwitch("All tests passed\n> ")).toBe(false);
});

it("matchesGlobPattern and areAllChangedFilesIgnored handle globstar boundaries safely", () => {
  expect(matchesGlobPattern("src/index.ts", "src/*.ts")).toBe(true);
  expect(matchesGlobPattern("src/a/index.ts", "src/*.ts")).toBe(false);
  expect(matchesGlobPattern("file1.txt", "file?.txt")).toBe(true);
  expect(matchesGlobPattern("file/.txt", "file?.txt")).toBe(false);
  expect(matchesGlobPattern("a/b.ts", "a/**/b.ts")).toBe(true);
  expect(matchesGlobPattern("a/x/y/b.ts", "a/**/b.ts")).toBe(true);
  expect(matchesGlobPattern("ax/b.ts", "a/**/b.ts")).toBe(false);
  expect(matchesGlobPattern("b.ts", "**/b.ts")).toBe(true);
  expect(matchesGlobPattern("./docs/a.md", "docs/**")).toBe(true);
  expect(matchesGlobPattern("a".repeat(80), "a*a*a*a*a*a*a*a*b")).toBe(false);
  expect(areAllChangedFilesIgnored([], ["docs/**"])).toBe(true);
  expect(areAllChangedFilesIgnored(["a.ts"], [])).toBe(false);
});

it("detectors and main-ahead handle baseline checks cleanly", async () => {
  expect(matchQuotaErrorText("usage limit reached")).toBe("usage limit reached");
  expect(detectStalledLeads({ rosters: [makeRoster(300)], terminals: [makeLead({ status: { state: "done" }, status_ms: NOW - 25 * MIN })], limits: { stallMinutes: 20 }, nowMs: NOW })).toHaveLength(1);
  expect(await detectLeadQuotaExhaustion({ lead: makeLead({ status: { state: "working" } }), terminals: [] })).toMatchObject({ exhausted: false, source: null });
  const notices = await checkMainAheadWatches({
    watches: [{ id: "w1", repoDir: "/r", deployedDir: "/d", remote: "origin", branch: "main", ignorePatterns: ["*.md"] }],
    seenHeadByWatchId: new Map(),
    runGit: (cwd, args) => Promise.resolve(cwd.length > 0 && args.includes("rev-parse") ? { ok: true, stdout: "a".repeat(40) } : { ok: true, stdout: "" }),
  });
  expect(notices).toEqual([]);
});

it("relaunch helpers select alternate account, build prompt, and report launch failure", async () => {
  const roster = makeRoster(120);
  const selected = selectAlternateLeadAccount({ currentAccountAlias: "claude-a", aiProgram: CLAUDE_PROGRAM, machineId: "m1", accountBindings: BINDINGS, terminals: [] });
  expect(selected).toMatchObject({ ok: true, accountAlias: "claude-b" });
  expect(buildLeadTakeoverPrompt({ roster, inbox: [], newAccountAlias: "claude-b", reason: "quota" })).toContain("claude-b");
  const core = new FakeWorkGroupCore("/work/fake-repo");
  core.writeDocDirect(workGroupRosterDocName(GROUP), roster);
  await core.addTerminal(LEAD, { group: GROUP, "orca.role": "lead", "orca.account": "claude-a" });
  const outcome = await relaunchQuotaExhaustedLead({
    roster,
    inbox: [],
    leadTerminal: makeLead({}),
    leadRole: LEAD_ROLE,
    aiProgram: CLAUDE_PROGRAM,
    machineId: "m1",
    accountBindings: BINDINGS,
    terminals: [makeLead({})],
    throttle: new QuotaRelaunchThrottle({ gapMinutes: 10 }),
    herdrClient: core.client,
    herdrDispatch: { ...core.dispatch, runTerminal: () => Promise.reject(new Error("spawn failed")) },
    reason: "quota",
    nowMs: NOW,
  });
  expect(outcome).toMatchObject({ ok: false, code: "launch_failed", reason: "spawn failed" });
});
