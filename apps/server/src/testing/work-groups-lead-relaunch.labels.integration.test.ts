// 验收测试：负责人额度用完、后台换号重起时，项目标签 `orca.project` 原样带到新终端；原来没有的不多出来；别的标签照旧保留。
// 真后台 + 假 herdr-core，只看新终端那次 terminal.run 收到的标签。
import { afterEach, expect, it } from "vitest";
import { LEAD, PROJECT_ID, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { bootRelaunch, relaunchLead } from "./work-groups-lead-relaunch-test-fixture.ts";
import { runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";
import { ALTERNATE_ACCOUNTS, LEAD_ACCOUNT } from "./work-groups-supervisor-test-fixture.ts";

afterEach(async () => {
  await runCleanups();
  await runMergeCleanups();
});

const KEPT = { "orca.role": "lead", "orca.name": "lead-labels", "orca.ticket": "321", "orca.model": "gemini-4-neon-high" } as const;

/** 登记一个带 `labels` 的负责人，换号重起，返回组号与新终端的标签。 */
async function relaunchedLabels(labels: Readonly<Record<string, string>>) {
  const rig = await bootRelaunch();
  const { groupId } = await startGroup(rig.server);
  await rig.h.core.setLabels(LEAD, { group: groupId, "orca.account": LEAD_ACCOUNT, ...labels });
  const next = await relaunchLead(rig, LEAD);
  return { groupId, labels: next.params.labels ?? {} };
}

it.each([PROJECT_ID, "repo:fedcba9876543210"])("负责人带 orca.project=%s，换号重起后新终端带同一个值", async (project) => {
  const { labels } = await relaunchedLabels({ ...KEPT, "orca.project": project });
  expect(labels["orca.project"]).toBe(project);
});

it("负责人原来没有 orca.project，换号重起后不多出来", async () => {
  const { labels } = await relaunchedLabels(KEPT);
  expect(labels).toMatchObject(KEPT);
  expect(Object.keys(labels)).not.toContain("orca.project");
});

it("原来就保留的标签照旧保留，账号标签换成新账号", async () => {
  const { groupId, labels } = await relaunchedLabels({ ...KEPT, "orca.project": PROJECT_ID });
  expect(labels).toMatchObject({ ...KEPT, group: groupId });
  expect(ALTERNATE_ACCOUNTS).toContain(labels["orca.account"]);
});
