// 负责人换号重起没换成时：组里始终有一个在干活的负责人，名单指着它，对接知道原因，不留半截终端；故障过去后台自己换上。
// 定下的做法：新的起好、接手提示送到了才停旧的。真后台 + 假 herdr-core。
import { afterEach, describe, expect, it } from "vitest";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { runCleanups } from "./work-groups-805-test-fixture.ts";
import { stagedAssets, tokenStatus } from "./work-groups-855-test-fixture.ts";
import {
  bootHandover, failOnce, isLive, liveAddresses, liveLeads, patrolAfterCooldown, relaunchAfterCooldown, rosterLead,
  startGroupWithHands, startGroupWithLiaison, toldLiaison, traces, type Handover,
} from "./work-groups-lead-handover-test-fixture.ts";
import { relaunchLead, type LeadRun } from "./work-groups-lead-relaunch-test-fixture.ts";
import { runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";
import { ALTERNATE_ACCOUNTS } from "./work-groups-supervisor-test-fixture.ts";

afterEach(async () => {
  await runCleanups();
  await runMergeCleanups();
});

interface Fault {
  readonly where: string;
  readonly set: (rig: Handover, broken: boolean) => void;
  /** 给对接的提醒里认得出原因的那几个字。 */
  readonly reason: RegExp;
}

const FAULTS: readonly Fault[] = [
  { where: "新的停在信任框上", set: (rig, broken) => { rig.faults.stuckAtTrust = broken; }, reason: /trust/iu },
  { where: "第一句话送不进去", set: (rig, broken) => { rig.faults.refuseNewLead = broken; }, reason: /Sending the first message failed/u },
  { where: "起终端就失败", set: (rig, broken) => { rig.h.spawn.failRuns = broken; }, reason: /could not start the terminal/u },
];

/** 旧负责人还在不在岗：终端活着、名单指它、凭证能用。 */
async function onDuty(rig: Handover, groupId: string, lead: LeadRun) {
  return {
    live: await isLive(rig, lead.address),
    roster: rosterLead(rig, groupId),
    token: await tokenStatus(rig.server, stagedAssets(rig.h, lead).token),
  };
}

const stillOnDuty = (lead: LeadRun) => ({ live: true, roster: toAddress(lead.address), token: 200 });

/** 没起成的那些：凭证全部作废、目录删掉。 */
async function expectNothingLeft(rig: Handover, usable: () => readonly { readonly dir: string; readonly token: string }[]): Promise<void> {
  expect(usable().length, "对照：这次投放过凭证").toBeGreaterThan(0);
  for (const { dir, token } of usable()) {
    expect(await tokenStatus(rig.server, token), dir).toBe(401);
    expect(rig.h.spawn.leftovers("m1", dir)).toEqual([]);
  }
}

describe.each(FAULTS)("换号重起没换成：$where", ({ set, reason }) => {
  it("1555 标准 4：旧负责人照样在岗、手下还活着，对接收到原因，没起成的收干净", async () => {
    const rig = await bootHandover();
    const { groupId, lead, near, far } = await startGroupWithHands(rig);
    const before = await liveAddresses(rig);
    const usable = rig.core.watchCredentials();
    set(rig, true);
    await failOnce(rig, lead.address);
    expect(await onDuty(rig, groupId, lead)).toEqual(stillOnDuty(lead));
    expect({ near: (await traces(rig, near)).live, far: (await traces(rig, far)).live }).toEqual({ near: true, far: true });
    expect(toldLiaison(rig, "quota_relaunch_failed").join("\n")).toMatch(reason);
    expect(await liveAddresses(rig)).toEqual(before);
    await expectNothingLeft(rig, usable);
  });

  it("1590 标准 1：故障过去以后不用人动手就换上，名单指新的、旧的停了、组里只有一个负责人", async () => {
    const rig = await bootHandover();
    const { groupId, lead } = await startGroupWithLiaison(rig);
    set(rig, true);
    await failOnce(rig, lead.address);
    set(rig, false);
    const next = await relaunchAfterCooldown(rig, lead.address);
    expect(rosterLead(rig, groupId)).toBe(toAddress(next.address));
    expect(await liveLeads(rig, groupId)).toEqual([next.address]);
  });

  it("1590 标准 1：故障一直在，旧的一直在岗，给对接的提醒写明原因、不反复刷，不堆终端和凭证", async () => {
    const rig = await bootHandover();
    const { groupId, lead } = await startGroupWithLiaison(rig);
    const before = await liveAddresses(rig);
    const usable = rig.core.watchCredentials();
    set(rig, true);
    await failOnce(rig, lead.address);
    await patrolAfterCooldown(rig);
    const told = toldLiaison(rig, "quota_relaunch_failed");
    await patrolAfterCooldown(rig);
    expect(await onDuty(rig, groupId, lead)).toEqual(stillOnDuty(lead));
    expect(told.join("\n")).toMatch(reason);
    expect(toldLiaison(rig, "quota_relaunch_failed"), "过了几次冷却，提醒没有越积越多").toEqual(told);
    expect(await liveAddresses(rig)).toEqual(before);
    await expectNothingLeft(rig, usable);
  });
});

/** 只留负责人眼下用的那个号。 */
const onlyLeadAccount = (toml: string): string => ALTERNATE_ACCOUNTS.reduce(
  (rest, alias) => rest.replace(
    new RegExp(`\\[\\[account_bindings\\]\\]\\nmachine_id = "[^"]+"\\naccount_alias = "${alias}"\\n(?:(?!\\[)[^\\n]*\\n)*`, "u"), "",
  ),
  toml,
);

it("1590 标准 1：没有别的号可换时旧的留着，对接只被告知一次、写明没号可换", async () => {
  const rig = await bootHandover(onlyLeadAccount);
  const { groupId, lead } = await startGroupWithLiaison(rig);
  const before = await liveAddresses(rig);
  await failOnce(rig, lead.address);
  for (let round = 0; round < 2; round += 1) await patrolAfterCooldown(rig);
  expect(await onDuty(rig, groupId, lead)).toEqual(stillOnDuty(lead));
  expect(toldLiaison(rig, "quota_relaunch_failed")).toHaveLength(1);
  expect(toldLiaison(rig, "quota_relaunch_failed")[0]).toContain("no_alternate_account");
  expect(await liveAddresses(rig)).toEqual(before);
});

it("1555 标准 4、1590 标准 3：接手说明发给新负责人那一刻旧的还在，换完只剩新的", async () => {
  const rig = await bootHandover();
  const { groupId, lead } = await startGroupWithLiaison(rig);
  const atHandover: (readonly string[])[] = [];
  rig.hooks.onFirstMessage = async () => { atHandover.push(await liveLeads(rig, groupId)); };
  const next = await relaunchLead(rig, lead.address);
  expect(atHandover, "发接手说明时组里活着的负责人").toEqual([expect.arrayContaining([lead.address, next.address])]);
  expect(await liveLeads(rig, groupId)).toEqual([next.address]);
});

it("1590 标准 4：一次就换成功的照旧（改之前本来就过）", async () => {
  const rig = await bootHandover();
  const { groupId, lead } = await startGroupWithLiaison(rig);
  const oldToken = stagedAssets(rig.h, lead).token;
  const next = await relaunchLead(rig, lead.address);
  expect(rosterLead(rig, groupId)).toBe(toAddress(next.address));
  expect(await liveLeads(rig, groupId)).toEqual([next.address]);
  expect(await tokenStatus(rig.server, oldToken)).toBe(401);
  expect(toldLiaison(rig, "quota_relaunch_failed")).toEqual([]);
});
