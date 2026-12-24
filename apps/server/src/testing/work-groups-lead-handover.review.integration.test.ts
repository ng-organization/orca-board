// 换负责人的几条边角路：写名单报错但已写成、退回旧负责人、补充说明发不出去。
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { runCleanups } from "./work-groups-805-test-fixture.ts";
import { runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";
import {
  TAKEOVER_HEADING, answer, bootHandover, failOnce, heardBy, leadAsks, liveLeads, patrolAfterCooldown, relaunchAfterCooldown,
  rosterLead, startGroupWithLiaison, toldLiaison, type Answered, type Handover,
} from "./work-groups-lead-handover-test-fixture.ts";
import { relaunchLead } from "./work-groups-lead-relaunch-test-fixture.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await runCleanups();
  await runMergeCleanups();
});

const WORDS = "hold-until-monday";
const UPDATE_HEADING = `${TAKEOVER_HEADING} Update`;

const RosterWriteSchema = z.looseObject({ leadTerminalId: z.string() });

/** 名单第一次改指别人时：照写，然后回一个超时。`meanwhile` 在写完、报错之前办。 */
function timeOutAfterRosterWrite(rig: Handover, previous: string, meanwhile: () => Promise<unknown> = () => Promise.resolve()): void {
  const core = rig.h.core;
  const write = core["setDoc"].bind(core);
  let armed = true;
  core["setDoc"] = async (params) => {
    const result = await write(params);
    const roster = RosterWriteSchema.safeParse(params.value);
    if (!armed || !params.name.startsWith("owg-") || !roster.success || toAddress(roster.data.leadTerminalId) === previous) return result;
    armed = false;
    await meanwhile();
    throw new Error("fake timeout after write");
  };
}

/** 名单指回旧负责人那一次：照写，然后回一个超时。 */
function timeOutAfterRestore(rig: Handover, previous: string): void {
  const core = rig.h.core;
  const write = core["setDoc"].bind(core);
  let state: "before" | "moved" | "done" = "before";
  core["setDoc"] = async (params) => {
    const result = await write(params);
    const roster = RosterWriteSchema.safeParse(params.value);
    if (state === "done" || !params.name.startsWith("owg-") || !roster.success) return result;
    if (toAddress(roster.data.leadTerminalId) !== previous) state = "moved";
    else if (state === "moved") {
      state = "done";
      throw new Error("fake timeout after write");
    }
    return result;
  };
}

/** 旧负责人停不掉；停之前办一次 `meanwhile`。 */
function refuseToStop(rig: Handover, previous: string, meanwhile: () => Promise<unknown>): void {
  const dispatch = rig.h.core.dispatch;
  const kill = dispatch.killTerminal?.bind(dispatch);
  if (kill === undefined) throw new Error("fake core has no terminal.kill");
  let armed = true;
  dispatch.killTerminal = async (params) => {
    if (toAddress(params.terminal) !== previous) return kill(params);
    if (armed) {
      armed = false;
      await meanwhile();
    }
    throw new Error("fake core refused terminal.kill");
  };
}

/** 补充说明头 `times` 次发不出去。 */
function refuseUpdates(rig: Handover, times: number): void {
  const dispatch = rig.core.dispatch;
  const send = dispatch.sendToTerminal.bind(dispatch);
  let left = times;
  vi.spyOn(dispatch, "sendToTerminal").mockImplementation((params) => {
    if (left > 0 && params.text.startsWith(UPDATE_HEADING)) {
      left -= 1;
      return Promise.reject(new Error("fake core refused terminal.send"));
    }
    return send(params);
  });
}

async function setup() {
  const rig = await bootHandover();
  const group = await startGroupWithLiaison(rig);
  const lead = group.lead.address;
  const entryId = await leadAsks(rig, group.groupId, lead);
  const got: Answered = { status: null };
  return { rig, ...group, previous: lead, entryId, got, answerIt: () => answer(rig, group.groupId, entryId, WORDS, got) };
}

describe("写名单报错但其实已经写成", () => {
  it("名单指回旧负责人，这期间答的话旧的收得到，过了冷却照样换得成", async () => {
    const { rig, groupId, previous, got, answerIt } = await setup();
    timeOutAfterRosterWrite(rig, previous, answerIt);
    await failOnce(rig, previous);
    expect(got.status).toBe(200);
    expect(rosterLead(rig, groupId)).toBe(previous);
    expect(await liveLeads(rig, groupId)).toEqual([previous]);
    expect(heardBy(rig, previous)).toContain(WORDS);
    const next = await relaunchAfterCooldown(rig, previous);
    expect(rosterLead(rig, groupId)).toBe(next.address);
  });
});

describe("旧的停不掉、退回旧负责人", () => {
  it("改了名单到退回之间答的话，补发给旧负责人", async () => {
    const { rig, groupId, previous, got, answerIt } = await setup();
    refuseToStop(rig, previous, answerIt);
    await failOnce(rig, previous);
    expect(got.status).toBe(200);
    expect(rosterLead(rig, groupId)).toBe(previous);
    expect(heardBy(rig, previous)).toContain(WORDS);
    await patrolAfterCooldown(rig);
    expect(await liveLeads(rig, groupId)).toContain(rosterLead(rig, groupId));
  });
});

describe("指回旧负责人那次写也报错但其实写成了", () => {
  it("照样当作指过新的：期间答的话补发给旧负责人", async () => {
    const { rig, groupId, previous, got, answerIt } = await setup();
    timeOutAfterRestore(rig, previous);
    refuseToStop(rig, previous, answerIt);
    await failOnce(rig, previous);
    expect(got.status).toBe(200);
    expect(rosterLead(rig, groupId)).toBe(previous);
    expect(heardBy(rig, previous)).toContain(WORDS);
  });
});

describe("补充说明发不出去", () => {
  it("再发一次就成的，新负责人看得到原话，不打扰对接", async () => {
    const { rig, previous, answerIt } = await setup();
    rig.hooks.onFirstMessage = answerIt;
    refuseUpdates(rig, 1);
    const next = await relaunchLead(rig, previous);
    expect(heardBy(rig, next.address)).toContain(WORDS);
    expect(toldLiaison(rig, "did not receive")).toEqual([]);
  });

  it("一直发不出去的，告诉对接是哪几件", async () => {
    const { rig, previous, entryId, answerIt } = await setup();
    rig.hooks.onFirstMessage = answerIt;
    refuseUpdates(rig, Number.POSITIVE_INFINITY);
    const next = await relaunchLead(rig, previous);
    expect(heardBy(rig, next.address)).not.toContain(WORDS);
    const told = toldLiaison(rig, "did not receive");
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(entryId);
    expect(told[0]).toContain("answered");
  });
});
