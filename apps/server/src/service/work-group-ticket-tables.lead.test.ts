// 负责人跟着组走、不跟着单走（ADR 0033 第 6 节「负责人那张从起组算起」）：额度用完换号重起，照起组那版；
// 按单记账的那份文档坏了，也不碍着巡检。
import {
  WorkGroupRosterDocSchema, workGroupInboxDocName, workGroupRosterDocName, workGroupTicketTablesDocName,
} from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import {
  LIVE_PROJECT, OWNER, createLiveWorkGroupService, loadLiveConfig, runLiveConfigCleanups,
} from "../testing/live-orchestration-config-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { SupervisorCore, createFakeClock } from "../testing/work-groups-supervisor-core-test-fixture.ts";

afterEach(runLiveConfigCleanups);

const FIRST = "wg-1272-first0";
const SECOND = "wg-1272-second";
const MISSING_VERSION = "f".repeat(64);

const leadOn = (program: string, model: string): string => [
  `[ai_programs.${program}]`, 'mode = "cli"', 'adapter = "custom"', `command = ["${program}-cmd"]`, 'status_reporting = "unknown"',
  'model_vendor_rules = { gemini = "google" }',
  "[roles.lead]", `ai_program = "${program}"`, `model = "${model}"`,
  "[[account_bindings]]", 'machine_id = "m1"', 'account_alias = "acct-spare"', 'adapter = "custom"', 'command = "acct-run"',
  'extra_args = ["--account", "acct-spare"]',
].join("\n");

/** 起组后改过一次配置；每个组都做完了 101、手上是还没起过人的 102，负责人的号额度用完了。 */
async function setupGroups(books: Readonly<Record<string, unknown>>) {
  const live = await loadLiveConfig(leadOn("old_ai", "gemini-4-neon-high"), leadOn("new_ai", "gemini-4-carbon-high"));
  const base = new FakeWorkGroupCore("/tmp/orca-ticket-tables-lead");
  const clock = createFakeClock();
  const core = new SupervisorCore(base, clock);
  const groups = Object.entries(books);
  base.writeDocDirect("owg-index", { groups: groups.map(([groupId]) => groupId) });
  for (const [index, [groupId, book]] of groups.entries()) {
    const address = `t${String(index + 1)}`;
    await base.addTerminal(address, {
      group: groupId, "orca.role": "lead", "orca.name": `lead-${String(index + 1)}`, "orca.ticket": "102",
      "orca.provider": "old_ai", "orca.model": "gemini-4-neon-high", "orca.account": "acct-used",
    });
    base.writeDocDirect(workGroupInboxDocName(groupId), { groupId, entries: [] });
    base.writeDocDirect(workGroupTicketTablesDocName(groupId), book);
    base.writeDocDirect(workGroupRosterDocName(groupId), WorkGroupRosterDocSchema.parse({
      groupId, projectId: LIVE_PROJECT, issueNumber: 102, issueQueue: [102], completedIssues: [101], leadTerminalId: `m1:${address}`,
      configVersion: live.initial.version, createdAt: clock.now().toISOString(), members: [],
      pinnedTables: { roles: live.initial.roles, aiPrograms: live.initial.aiPrograms, workflow: live.initial.workflow },
    }));
    core.setScreen(address, "Wait until quota resets (in 2h).");
    await core.setStatus(address, "blocked");
  }
  const service = await createLiveWorkGroupService(base, { client: core.client, dispatch: core.dispatch }, live, clock.now);
  live.current = live.next;
  const res = await service.waitAllWorkGroups(OWNER, { timeoutSeconds: 1, includeMainAhead: false });
  if (!res.ok) throw new Error(JSON.stringify(res));
  return { notices: res.output.notices, runs: core.runs, initial: live.initial };
}

describe("负责人换号重起", () => {
  it("换到下一张、这张还没起过人时改了配置：照起组那版起，标签跟实际用的程序和模型一致", async () => {
    const { notices, runs } = await setupGroups({ [FIRST]: { tickets: {}, tables: {} } });
    expect(notices.map((notice) => notice.kind)).toEqual(["quota_relaunched"]);
    expect(runs.map(({ params }) => ({
      command: params.argv.at(-1), program: params.labels?.["orca.provider"], model: params.labels?.["orca.model"],
    }))).toEqual([{ command: "old_ai-cmd", program: "old_ai", model: "gemini-4-neon-high" }]);
  });

  it.each([
    { what: "找不到记着的那版配置", broken: { tickets: { "102": MISSING_VERSION }, tables: {} } },
    { what: "整份读不懂", broken: { tickets: "broken" } },
  ])("有一个组的记账文档坏了（$what）：巡检照走，两个组的负责人都换号重起", async ({ broken }) => {
    const { notices } = await setupGroups({ [FIRST]: broken, [SECOND]: { tickets: {}, tables: {} } });
    expect(notices.map((notice) => [notice.groupId, notice.kind])).toEqual([[FIRST, "quota_relaunched"], [SECOND, "quota_relaunched"]]);
  });
});
