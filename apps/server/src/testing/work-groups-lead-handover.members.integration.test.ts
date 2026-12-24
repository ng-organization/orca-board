// 负责人换号重起时的手下：照常干活、上报送到新负责人、接手说明照实列、之后照样收得干净。
// 真后台 + 假 herdr-core（上级结束默认带走下级，跟真机实测的一样）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTLE, okJson, report, runCleanups } from "./work-groups-805-test-fixture.ts";
import { spawn, tokenStatus, workerBody } from "./work-groups-855-test-fixture.ts";
import {
  GONE, GROUP_ISSUE, TAKEOVER_HEADING, bootHandover, disband, heardBy, hireHand, liveAddresses, registerMergedTree, reportStuck,
  startGroupWithHands, startGroupWithLiaison, traces, type Handover,
} from "./work-groups-lead-handover-test-fixture.ts";
import { relaunchLead } from "./work-groups-lead-relaunch-test-fixture.ts";
import { runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";

afterEach(async () => {
  await runCleanups();
  await runMergeCleanups();
});

/** 接手说明 Members 那一节列出来的终端地址。 */
function listedMembers(prompt: string): readonly string[] {
  const section = prompt.split("## Members")[1]?.split("\n## ")[0] ?? "";
  return [...section.matchAll(/^- (\S+) \(role:/gmu)].map((match) => match[1] ?? "");
}

async function relaunchedWithHands(rig: Handover) {
  const group = await startGroupWithHands(rig);
  const next = await relaunchLead(rig, group.lead.address);
  return { ...group, next };
}

describe("1555 标准 1：换号重起以后手下还在干活", () => {
  it("1555 标准 1：本机和远端的手下都还活着、凭证还能用", async () => {
    const rig = await bootHandover();
    const { near, far } = await relaunchedWithHands(rig);
    expect({ near: (await traces(rig, near)).live, far: (await traces(rig, far)).live }).toEqual({ near: true, far: true });
    expect([await tokenStatus(rig.server, near.assets.token), await tokenStatus(rig.server, far.assets.token)]).toEqual([200, 200]);
  });

  it("1555 标准 1：手下之后的上报送到新负责人那里", async () => {
    const rig = await bootHandover();
    const { groupId, lead, near, far, next } = await relaunchedWithHands(rig);
    await reportStuck(rig, groupId, near, "near-mark");
    await reportStuck(rig, groupId, far, "far-mark");
    expect({ near: (await traces(rig, near)).live, far: (await traces(rig, far)).live }, "报话的人得还活着").toEqual({ near: true, far: true });
    expect(heardBy(rig, next.address)).toContain("near-mark");
    expect(heardBy(rig, next.address)).toContain("far-mark");
    expect(heardBy(rig, lead.address)).not.toMatch(/near-mark|far-mark/u);
  });
});

it("1555 标准 3：接手说明里列的手下就是还活着的那些，已经退出的不列", async () => {
  const rig = await bootHandover();
  const { groupId, lead, near, far } = await startGroupWithHands(rig);
  const exited = await hireHand(rig, groupId, "m1", "wk-exited");
  await rig.h.core.finish(exited.address);
  const next = await relaunchLead(rig, lead.address);
  const prompt = rig.h.core.sendsTo(next.address).map((send) => send.text).find((text) => text.startsWith(TAKEOVER_HEADING)) ?? "";
  const listed = listedMembers(prompt);
  const live = await liveAddresses(rig);
  expect(listed.filter((address) => !live.includes(address)), `listed but not alive; prompt members: ${listed.join(", ")}`).toEqual([]);
  expect(listed).toEqual(expect.arrayContaining([near.address, far.address]));
  expect(listed).not.toContain(exited.address);
});

describe("1555 标准 2：手下不会因此没人收", () => {
  it("1555 标准 2：换号以后解散，手下的终端、凭证、目录都收干净", async () => {
    const rig = await bootHandover();
    const { groupId, near, far, next } = await relaunchedWithHands(rig);
    expect({ near: (await traces(rig, near)).live, far: (await traces(rig, far)).live }, "对照：解散前手下还活着").toEqual({ near: true, far: true });
    await disband(rig, groupId);
    await rig.core.settleEvents();
    expect({ near: await traces(rig, near), far: await traces(rig, far) }).toEqual({ near: GONE, far: GONE });
    expect(await liveAddresses(rig)).not.toContain(next.address);
  });

  it("1555 标准 2：负责人意外退出、还没换上新的，手下留着；解散照名单收干净", async () => {
    const rig = await bootHandover();
    const { groupId, lead, near, far } = await startGroupWithHands(rig);
    await rig.h.core.finish(lead.address);
    expect({ near: (await traces(rig, near)).live, far: (await traces(rig, far)).live }, "负责人没了不带走手下").toEqual({ near: true, far: true });
    await disband(rig, groupId);
    await rig.core.settleEvents();
    expect({ near: await traces(rig, near), far: await traces(rig, far) }).toEqual({ near: GONE, far: GONE });
  });

  it("1555 标准 2：换号以后按单收，新负责人报这张单做完，手下照样收干净", async () => {
    const rig = await bootHandover();
    const { groupId, near, far, next } = await relaunchedWithHands(rig);
    expect({ near: (await traces(rig, near)).live, far: (await traces(rig, far)).live }, "对照：收之前手下还活着").toEqual({ near: true, far: true });
    registerMergedTree(rig, groupId);
    const done = { kind: "done", summary: "Done", links: ["https://example.com/pull/1"], evidence: "merged", issueNumber: GROUP_ISSUE };
    okJson(await report(rig.server, groupId, `m1:${next.address}`, 1, done), "lead done");
    await vi.waitFor(async () => {
      expect({ near: await traces(rig, near), far: await traces(rig, far) }).toEqual({ near: GONE, far: GONE });
    }, SETTLE);
  });

  it("1555 标准 2：起手下起到一半（任务送不进去）失败，不留终端、凭证、目录", async () => {
    const rig = await bootHandover();
    const { groupId } = await startGroupWithLiaison(rig);
    const before = await liveAddresses(rig);
    const usable = rig.core.watchCredentials();
    rig.faults.refuseNewMembers = true;
    const res = await spawn(rig.server, groupId, workerBody({ machine: "m1", name: "wk-half" }));
    await rig.core.settleEvents();
    expect(res.status, res.text).not.toBe(200);
    expect(await liveAddresses(rig)).toEqual(before);
    expect(usable().length, "对照：这次投放过凭证").toBeGreaterThan(0);
    for (const { dir, token } of usable()) {
      expect(await tokenStatus(rig.server, token)).toBe(401);
      expect(rig.h.spawn.leftovers("m1", dir)).toEqual([]);
    }
  });
});
