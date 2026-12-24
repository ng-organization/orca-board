// 换号重起前后别人答的话和手下的上报：在岗的和后来的负责人都看得到，重叠那一小段只打给一个。
// 真后台 + 假 herdr-core；用夹具的两个钩子在换到一半时插进来办事。
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTLE, report, runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  TAKEOVER_HEADING, answer, bootHandover, failOnce, heardBy, leadAsks, relaunchAfterCooldown, startGroupWithHands,
  startGroupWithLiaison, type Answered, type Handover,
} from "./work-groups-lead-handover-test-fixture.ts";
import { relaunchLead } from "./work-groups-lead-relaunch-test-fixture.ts";
import { runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";
import { drainWaitAll } from "./work-groups-supervisor-test-fixture.ts";

afterEach(async () => {
  await runCleanups();
  await runMergeCleanups();
});

const ANSWER = "hold-until-monday";

/** 插进去的那次答复接口收下了（它可能要等重起做完才返回）。 */
async function accepted(answered: Answered): Promise<void> {
  await vi.waitFor(() => { expect(answered.status, "答复接口回的状态").toBe(200); }, SETTLE);
}

/** 直接打进这个终端、带着 `mark` 的话（接手说明不算）。 */
function typedInto(rig: Handover, address: string, mark: string): readonly string[] {
  return rig.h.core.sendsTo(address).map((send) => send.text).filter((text) => !text.startsWith(TAKEOVER_HEADING) && text.includes(mark));
}

async function asked(rig: Handover) {
  const group = await startGroupWithLiaison(rig);
  const entryId = await leadAsks(rig, group.groupId, group.lead.address);
  return { ...group, entryId };
}

/** 在换到一半的某一刻插一次答复；返回接口回了什么。 */
function answerAt(rig: Handover, hook: "onNewLeadStart" | "onFirstMessage", groupId: string, entryId: string): Answered {
  const answered: Answered = { status: null };
  rig.hooks[hook] = () => answer(rig, groupId, entryId, ANSWER, answered);
  return answered;
}

describe("1590 标准 2：换号成功，前后答的话新负责人都看得到原话", () => {
  it("1590 标准 2：换号之前答的写在接手说明里（改之前本来就过）", async () => {
    const rig = await bootHandover();
    const { groupId, lead, entryId } = await asked(rig);
    await answer(rig, groupId, entryId, ANSWER);
    const next = await relaunchLead(rig, lead.address);
    expect(heardBy(rig, next.address)).toContain(ANSWER);
  });

  it.each([
    { when: "起新终端之前答的", hook: "onNewLeadStart" },
    { when: "接手说明正要发出去时答的", hook: "onFirstMessage" },
  ] as const)("1590 标准 2、3：$when，新负责人看得到，直接打字只打给一个负责人", async ({ hook }) => {
    const rig = await bootHandover();
    const { groupId, lead, entryId } = await asked(rig);
    const answered = answerAt(rig, hook, groupId, entryId);
    const next = await relaunchLead(rig, lead.address);
    await accepted(answered);
    expect(heardBy(rig, next.address)).toContain(ANSWER);
    const typedTo = [lead.address, next.address].filter((address) => typedInto(rig, address, ANSWER).length > 0);
    expect(typedTo.length, `typed into ${typedTo.join(", ")}`).toBeLessThanOrEqual(1);
  });
});

describe.each([
  {
    where: "起终端就失败", hook: "onNewLeadStart",
    set: (rig: Handover, broken: boolean) => { rig.h.spawn.failRuns = broken; },
  },
  {
    where: "接手说明送不进去（别的话照收）", hook: "onFirstMessage",
    set: (rig: Handover, broken: boolean) => { rig.faults.refuseTakeover = broken; },
  },
] as const)("换号没换成时有人答了话：$where", ({ hook, set }) => {
  it("1590 标准 2：留下来的负责人收到原话", async () => {
    const rig = await bootHandover();
    const { groupId, lead, entryId } = await asked(rig);
    set(rig, true);
    const answered = answerAt(rig, hook, groupId, entryId);
    await failOnce(rig, lead.address);
    await drainWaitAll(rig.server);
    await accepted(answered);
    expect(typedInto(rig, lead.address, ANSWER), "原话没打给留下来的负责人").not.toEqual([]);
  });

  it("1590 标准 2：之后换上的负责人也看得到原话", async () => {
    const rig = await bootHandover();
    const { groupId, lead, entryId } = await asked(rig);
    set(rig, true);
    const answered = answerAt(rig, hook, groupId, entryId);
    await failOnce(rig, lead.address);
    set(rig, false);
    const next = await relaunchAfterCooldown(rig, lead.address);
    await accepted(answered);
    expect(heardBy(rig, next.address)).toContain(ANSWER);
  });
});

it("1555 标准 1、1590 标准 3：换人那一小段手下的上报只打给一个负责人（改之前本来就过）", async () => {
  const rig = await bootHandover();
  const { groupId, lead, near } = await startGroupWithHands(rig);
  const sent: number[] = [];
  rig.hooks.onFirstMessage = async () => {
    const stuck = { kind: "stuck", where: "overlap-mark", tried: "once", needs: "a look" };
    sent.push((await report(rig.server, groupId, near.from, 1, stuck)).status);
  };
  const next = await relaunchLead(rig, lead.address);
  expect(sent, "换人那一刻手下报得上来").toEqual([200]);
  const typedTo = [lead.address, next.address].filter((address) => typedInto(rig, address, "overlap-mark").length > 0);
  expect(typedTo, "只打给一个负责人").toHaveLength(1);
});
