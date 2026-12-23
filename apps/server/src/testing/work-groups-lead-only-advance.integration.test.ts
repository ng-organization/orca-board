// 验收测试：一组排着几张单时，只有负责人报「做完」才换到下一张；工人带自己的小单号报得进去。
// 黑盒：真后台 + 假 herdr-core，全部从 HTTP 上报进。「同时报」不靠碰运气：在假 herdr-core 写文档的那一刻卡住先报的一方，
// 等另一方从 HTTP 完整报完，再放行——两种先后、卡在组文档和卡在收件箱都各跑一遍。
import { WorkGroupInboxDocSchema, WorkGroupRosterDocSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { boot, inboxEntries, okJson, report, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import {
  createQueueHarness, expectAdvancedTo, leadDone, leadLabels, leadTextsSince, queueState, sideEffects, startQueueGroup,
  type QueueHarness,
} from "./work-group-queue-test-fixture.ts";
import { expectRejected } from "./work-group-wiring-test-fixture.ts";

afterEach(runCleanups);

const WORKER = "m2:t5";
const SMALL_ISSUE = 4321;
const STRANGER = 9999;
const UNQUEUED_ISSUE = 123456;
type DocPrefix = "owg-" | "oin-";

interface Scene {
  readonly qh: QueueHarness;
  readonly server: RunningServer;
  readonly groupId: string;
  /** 下一次写 `prefix` 开头的组内文档时先卡住，等 `other` 报完再写；返回取 `other` 结果的函数（没卡到就报错）。 */
  readonly interleave: (prefix: DocPrefix, other: () => Promise<ApiResult>) => () => ApiResult;
}

/** 起组（给了队列就排队），远端组员 m2:t5 的 orca.ticket 是它自己的小单号。 */
async function createScene(queue: readonly [number, ...number[]] | null): Promise<Scene> {
  const qh = await createQueueHarness(queue?.[0] ?? UNQUEUED_ISSUE);
  let armed: { readonly name: string; readonly run: () => Promise<void> } | null = null;
  const base = qh.ports.dispatch;
  const dispatch: HerdrDispatchPort = {
    ...base,
    setDoc: async (params) => {
      if (base.setDoc === undefined) throw new Error("fake core dispatch has no setDoc");
      if (armed?.name === params.name) {
        const { run } = armed;
        armed = null;
        await run();
      }
      return base.setDoc(params);
    },
  };
  const { server } = await boot(qh, undefined, { client: qh.ports.client, dispatch });
  const groupId = queue === null ? (await startGroup(server)).groupId : await startQueueGroup(server, queue);
  await qh.core.addTerminal(WORKER, { group: groupId, "orca.role": "worker", "orca.ticket": String(SMALL_ISSUE) });
  const interleave: Scene["interleave"] = (prefix, other) => {
    let result: ApiResult | null = null;
    armed = { name: `${prefix}${groupId}`, run: async () => { result = await other(); } };
    return () => {
      if (result === null) throw new Error(`the first report never wrote ${prefix}${groupId}, so the other report was not interleaved`);
      return result;
    };
  };
  return { qh, server, groupId, interleave };
}

function workerDone(scene: Scene, seq: number, issueNumber: number): Promise<ApiResult> {
  return report(scene.server, scene.groupId, WORKER, seq, {
    kind: "done", summary: "part finished", links: ["https://example.com/pr"], evidence: "checks green", issueNumber,
  });
}

function issueMention(issue: number): RegExp {
  return new RegExp(`(?<!\\d)${String(issue)}(?!\\d)`, "u");
}

/** 收件箱里工人的每一条总结。 */
function workerSummaries(scene: Scene): string[] {
  return WorkGroupInboxDocSchema.parse(scene.qh.core.readDoc(`oin-${scene.groupId}`).value).entries
    .filter((entry) => entry.from === WORKER).map((entry) => entry.summary);
}

/** 从 `mark` 起叫醒负责人、说的是工人那条上报的话（去掉组号，组号里带着单号）。 */
function workerWakes(scene: Scene, mark: number): string[] {
  return leadTextsSince(scene.qh, mark).map((text) => text.replaceAll(scene.groupId, "<group>")).filter((text) => text.includes("part finished"));
}

it("标准「工人带队列第一张的单号报做完不换单」：[101,102,103] 工人报 #101 收下但不换；负责人报 #101 才换到 102；工人再报 #101（已做完）、#102（正在办）仍不换；负责人报 #102 换到 103，一共只换两次", async () => {
  const scene = await createScene([101, 102, 103]);
  const { qh, server, groupId } = scene;
  const name = (await leadLabels(qh))["orca.name"];

  const first = okJson(await workerDone(scene, 1, 101), "worker done #101");
  expect(queueState(qh, groupId), "工人报完，队列原样").toEqual({ issueNumber: 101, issueQueue: [101, 102, 103], completedIssues: [] });
  expect(JSON.stringify(first)).not.toContain("queueAdvanced");
  expect(qh.labelCalls, "没换单就不改负责人标签").toEqual([]);

  const mark = qh.core.sendsTo("m1:t1").length;
  okJson(await leadDone(server, groupId, 1, "all merged", 101), "lead done #101");
  await expectAdvancedTo(qh, mark, 102, name);
  const on102 = { issueNumber: 102, issueQueue: [102, 103], completedIssues: [101] };
  expect(queueState(qh, groupId)).toEqual(on102);

  okJson(await workerDone(scene, 2, 101), "worker done #101 after the switch");
  okJson(await workerDone(scene, 3, 102), "worker done #102");
  expect(queueState(qh, groupId), "工人前后脚报都不换").toEqual(on102);

  okJson(await leadDone(server, groupId, 2, "all merged", 102), "lead done #102");
  expect(queueState(qh, groupId)).toEqual({ issueNumber: 103, issueQueue: [103], completedIssues: [101, 102] });
  expect(qh.labelCalls.map((params) => params.labels["orca.ticket"]), "负责人标签只跟着换了两次").toEqual(["102", "103"]);
});

it.each([
  { group: "排着队的组", queue: [101, 102, 103] as const, current: 101 },
  { group: "没排队的组", queue: null, current: UNQUEUED_ISSUE },
])("标准「工人带自己的小单号报得进去、没关系的拒收」：$group 里工人报 #4321 收下，收件箱和叫醒的话都写着它，当前单不变；报 #9999 回 400 写明 9999 和本组的单，什么都不动", async ({ queue, current }) => {
  const scene = await createScene(queue);
  const { qh, groupId } = scene;
  const before = queueState(qh, groupId);

  okJson(await workerDone(scene, 1, SMALL_ISSUE), "worker done with its own small issue");

  expect(queueState(qh, groupId)).toEqual(before);
  expect(workerSummaries(scene)).toEqual([expect.stringMatching(issueMention(SMALL_ISSUE))]);
  expect(workerWakes(scene, 0)).toEqual([expect.stringMatching(issueMention(SMALL_ISSUE))]);

  const settled = await sideEffects(qh, groupId);
  const refused = await workerDone(scene, 2, STRANGER);
  expect(refused.status, "worker done with an unrelated issue").toBe(400);
  expectRejected({ ...refused, text: refused.text.replaceAll(groupId, "<group>") }, "worker done with an unrelated issue", /INVALID_INPUT/u, issueMention(current));
  expect(refused.text, "报错要写明带的是哪张").toMatch(issueMention(STRANGER));
  expect(await sideEffects(qh, groupId), "拒收后文档、标签、叫醒都原样").toEqual(settled);
});

it("标准「负责人报做完照旧换单、单号写错照旧拒收」：工人的小单 #4321 工人报得进去，负责人带它、带排队中的 #102 都是 400 写明 101；负责人报对 #101 换一次，同一条重发不再换", async () => {
  const scene = await createScene([101, 102, 103]);
  const { qh, server, groupId } = scene;
  okJson(await workerDone(scene, 1, SMALL_ISSUE), "worker done with its own small issue");
  const settled = await sideEffects(qh, groupId);

  const withSmallIssue = await leadDone(server, groupId, 1, "all merged", SMALL_ISSUE);
  expect(withSmallIssue.status, "lead done with the worker's small issue").toBe(400);
  expectRejected(withSmallIssue, "lead done with the worker's small issue", /INVALID_INPUT/u, issueMention(101));
  const skippingAhead = await leadDone(server, groupId, 1, "all merged", 102);
  expect(skippingAhead.status, "lead done skipping ahead").toBe(400);
  expectRejected(skippingAhead, "lead done skipping ahead", /INVALID_INPUT/u, issueMention(101));
  expect(await sideEffects(qh, groupId)).toEqual(settled);

  okJson(await leadDone(server, groupId, 1, "all merged", 101), "lead done #101");
  const advanced = await sideEffects(qh, groupId);
  expect(queueState(qh, groupId)).toEqual({ issueNumber: 102, issueQueue: [102, 103], completedIssues: [101] });
  okJson(await leadDone(server, groupId, 1, "all merged", 101), "lead replays seq 1");
  expect(await sideEffects(qh, groupId), "重发不再换单、不再叫醒").toEqual(advanced);
});

const INTERLEAVINGS = (["lead", "worker"] as const).flatMap((first) =>
  (["owg-", "oin-"] as const).flatMap((prefix) =>
    [101, SMALL_ISSUE].map((workerIssue) => ({
      first, prefix, workerIssue,
      label: `${first === "lead" ? "负责人先报、工人" : "工人先报、负责人"}插在它写${prefix === "owg-" ? "组文档" : "收件箱"}那一刻，工人带 #${String(workerIssue)}`,
    }))));

it.each(INTERLEAVINGS)("标准「同时报只有负责人那次换单」：$label——两条都收下，只从 101 换到 102 一次", async ({ first, prefix, workerIssue }) => {
  const scene = await createScene([101, 102, 103]);
  const { qh, server, groupId } = scene;
  const name = (await leadLabels(qh))["orca.name"];
  const lead = (): Promise<ApiResult> => leadDone(server, groupId, 1, "all merged", 101);
  const worker = (): Promise<ApiResult> => workerDone(scene, 1, workerIssue);

  const takeOther = scene.interleave(prefix, first === "lead" ? worker : lead);
  const firstResult = await (first === "lead" ? lead() : worker());
  okJson(firstResult, `${first} (held mid-write)`);
  okJson(takeOther(), "the report interleaved into it");

  const [leadResult, workerResult] = first === "lead" ? [firstResult, takeOther()] : [takeOther(), firstResult];
  expect(leadResult.text, "换单记在负责人那次").toContain("queueAdvanced");
  expect(workerResult.text, "工人那次不换单").not.toContain("queueAdvanced");
  expect(queueState(qh, groupId)).toEqual({ issueNumber: 102, issueQueue: [102, 103], completedIssues: [101] });
  const roster = WorkGroupRosterDocSchema.parse(qh.core.readDoc(`owg-${groupId}`).value);
  expect(roster.pendingQueueAdvance, "换单已收尾，没有留下半截").toBeUndefined();
  await expectAdvancedTo(qh, 0, 102, name);
  expect(qh.labelCalls.map((params) => params.labels["orca.ticket"]), "负责人标签只换一次").toEqual(["102"]);
  expect(inboxEntries(qh, groupId), "两条都在收件箱、各一条").toHaveLength(2);
  expect(workerWakes(scene, 0), "工人那条照样叫醒负责人一次，看得出是哪张").toEqual([expect.stringMatching(issueMention(workerIssue))]);
});
