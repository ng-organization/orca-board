// 验收测试：负责人额度用完、后台换号重起以后，新负责人跟第一次起的一样有自己的凭证，`orca` 命令照常能用；旧凭证作废；
// 重起到一半失败时，新发的凭证用不了、临时目录收干净。真后台 + 假 herdr-core，只看新终端拿到的环境和后台的答复。
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { MERGE_PR } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { LEAD, inboxEntries, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { stagedAssets, tokenStatus, type StagedAssets } from "./work-groups-855-test-fixture.ts";
import {
  bootRelaunch, expectRemoved, expectRevoked, failToRelaunch, relaunchLead, runAsLead, startLaunchedLead,
  type LeadRun, type RelaunchRig,
} from "./work-groups-lead-relaunch-test-fixture.ts";
import { runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";

afterEach(async () => {
  await runCleanups();
  await runMergeCleanups();
});

const LINK = "https://example.com/org/repo/pull/7";
const REPORT = ["work-group", "report", "done", "--summary", "Took over the block", "--link", LINK, "--evidence", "checks green"];

function reportedLinks(rig: RelaunchRig, groupId: string): readonly unknown[] {
  return inboxEntries(rig.h, groupId).filter((entry) => entry["kind"] === "done").map((entry) => entry["links"]);
}

/** 这位负责人起来时拿到的那份凭证与投放目录。 */
function assetsOf(rig: RelaunchRig, run: LeadRun): StagedAssets {
  expect(Object.keys(run.params.env ?? {}), "新终端的环境里应当有凭证文件").toContain("ORCA_TOKEN_FILE");
  return stagedAssets(rig.h, run);
}

describe("换上来的负责人能用 orca", () => {
  it("往上报：`orca work-group report done` 成功，收件箱里有这一条", async () => {
    const rig = await bootRelaunch();
    const { groupId, lead } = await startLaunchedLead(rig);
    const next = await relaunchLead(rig, lead.address);
    const res = await runAsLead(rig, next, REPORT);
    expect(res.code, res.output).toBe(0);
    expect(reportedLinks(rig, groupId)).toEqual([[LINK]]);
  });

  it("往上报：原负责人是登记进来的现成终端，换上来的负责人一样能上报", async () => {
    const rig = await bootRelaunch();
    await rig.h.core.setLabels(LEAD, { "orca.role": "lead", "orca.name": "lead-registered" });
    const { groupId } = await startGroup(rig.server);
    const next = await relaunchLead(rig, LEAD);
    const res = await runAsLead(rig, next, REPORT);
    expect(res.code, res.output).toBe(0);
    expect(reportedLinks(rig, groupId)).toEqual([[LINK]]);
  });

  it("起人：`orca work-group spawn` 成功，工人起在本组里", async () => {
    const rig = await bootRelaunch();
    const { groupId, lead } = await startLaunchedLead(rig);
    const next = await relaunchLead(rig, lead.address);
    const res = await runAsLead(rig, next, ["work-group", "spawn", "--role", "worker", "--name", "wk-after", "--prompt", "Do step 1."]);
    expect(res.code, res.output).toBe(0);
    const worker = rig.h.spawn.started().find((run) => run.params.labels?.["orca.name"] === "wk-after");
    expect(worker?.params.labels).toMatchObject({ group: groupId, "orca.role": "worker" });
  });

  it("送合并：`orca work-group merge` 成功，PR 进了合并队列", async () => {
    const rig = await bootRelaunch();
    const { lead } = await startLaunchedLead(rig);
    const next = await relaunchLead(rig, lead.address);
    const res = await runAsLead(rig, next, ["work-group", "merge", "--pr", String(MERGE_PR), "--no-wait"]);
    expect(res.code, res.output).toBe(0);
    expect(res.output).toContain('"waiting"');
    expect(rig.github.mergeCalls()).toHaveLength(1);
  });
});

describe("旧凭证作废、新凭证跟着新负责人走", () => {
  it("重起以后旧负责人的凭证用不了、旧目录删掉，新负责人拿的是另一份能用的", async () => {
    const rig = await bootRelaunch();
    const { lead } = await startLaunchedLead(rig);
    const old = assetsOf(rig, lead);
    expect(await tokenStatus(rig.server, old.token), "重起之前旧凭证是能用的").toBe(200);
    const next = await relaunchLead(rig, lead.address);
    await expectRevoked(rig.server, old.token, "旧负责人的凭证");
    await expectRemoved(rig, old.dir, "旧负责人的临时目录");
    const fresh = assetsOf(rig, next);
    expect(fresh.token === old.token, "新负责人不能沿用旧凭证").toBe(false);
    expect(await tokenStatus(rig.server, fresh.token), "新负责人的凭证能用").toBe(200);
  });

  it("新负责人自己结束以后，它的凭证作废、临时目录删掉", async () => {
    const rig = await bootRelaunch();
    const { lead } = await startLaunchedLead(rig);
    const next = await relaunchLead(rig, lead.address);
    const fresh = assetsOf(rig, next);
    expect(await tokenStatus(rig.server, fresh.token), "结束之前是能用的").toBe(200);
    await rig.h.core.finish(next.address);
    await expectRevoked(rig.server, fresh.token, "新负责人的凭证");
    await expectRemoved(rig, fresh.dir, "新负责人的临时目录");
  });
});

const RosterSchema = z.looseObject({ leadTerminalId: z.string() });

interface HalfwayFailure {
  readonly where: string;
  readonly arrange: (rig: RelaunchRig, groupId: string) => void;
}

const HALFWAY: readonly HalfwayFailure[] = [
  { where: "新终端起不来", arrange: (rig) => { rig.h.spawn.failRuns = true; } },
  {
    where: "新终端起来了，但负责人已被别人换掉",
    arrange: (rig, groupId) => {
      rig.h.core.injectConcurrentWrite(`owg-${groupId}`, ({ value }) => ({ ...RosterSchema.parse(value), leadTerminalId: LEAD }));
    },
  },
  { where: "新终端起来了，但接手说明发不过去", arrange: (rig) => { rig.core.failSendsToNew = true; } },
];

it.each(HALFWAY)("重起到一半失败（$where）：新发的凭证用不了，临时目录收干净", async ({ arrange }) => {
  const rig = await bootRelaunch();
  const { groupId, lead } = await startLaunchedLead(rig);
  const issued = rig.core.watchCredentials();
  arrange(rig, groupId);
  await failToRelaunch(rig, lead.address);
  expect(issued().length, "重起时应当给新负责人投放过凭证").toBeGreaterThan(0);
  for (const { token, dir } of issued()) {
    await expectRevoked(rig.server, token, "没起成的负责人的凭证");
    await expectRemoved(rig, dir, "没起成的负责人的临时目录");
  }
});
