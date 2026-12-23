import { describe, expect, it } from "vitest";
import { HerdrTerminalSchema, type HerdrTerminal } from "../adapters/herdr-types.ts";
import { findOwnLead, findUnusedBase } from "./work-group-disband-terminals.ts";
import { ORCA_BASE_ROLE_LABEL, ORCA_BASE_TERMINAL_NAME, WorkGroupDocGroupIdSchema } from "@orca-board/contract";

const GROUP = WorkGroupDocGroupIdSchema.parse("wg-101-unit02");
const OTHER = "wg-102-other2";
const machineCtx = { byCode: new Map(), byName: new Map() };
const terminal = (address: string, extra: Partial<HerdrTerminal> = {}): HerdrTerminal => HerdrTerminalSchema.parse({ address, cwd: "/srv", state: "live", created_ms: 0, ...extra });
const base = terminal("t5", { name: ORCA_BASE_TERMINAL_NAME, labels: { "orca.role": ORCA_BASE_ROLE_LABEL } });
const child = (address: string, group: string, extra: Partial<HerdrTerminal> = {}) => terminal(address, { parent: "t5", labels: { group, "orca.managed": "1" }, ...extra });

describe("解散时关哪些不在花名册里的终端 (#1380)", () => {
  it.each([
    { when: "本组起的", lead: child("t1", GROUP), own: "t1" },
    { when: "借来的，只带了本组标签", lead: terminal("t1", { labels: { group: GROUP } }), own: undefined },
    { when: "别的组的", lead: child("t1", OTHER), own: undefined },
    { when: "已经结束", lead: child("t1", GROUP, { state: "finished" }), own: undefined },
  ])("负责人是$when → $own", ({ lead, own }) => {
    expect(findOwnLead({ groupId: GROUP, leadTerminalId: "m1:t1" }, [lead], machineCtx)?.address).toBe(own);
  });

  it.each([
    { when: "只有本组在用", terminals: [base, child("t1", GROUP)], others: [], found: "t5" },
    { when: "下面还有别的组的人", terminals: [base, child("t1", GROUP), child("t2", OTHER)], others: [], found: undefined },
    { when: "别的组的人已经结束", terminals: [base, child("t2", OTHER, { state: "finished" })], others: [], found: "t5" },
    { when: "别的组的负责人不在了，可能要重新起", terminals: [base], others: ["m1:t2"], found: undefined },
    { when: "别的组用的是借来的负责人，不在底座下面", terminals: [base, terminal("t2")], others: ["m1:t2"], found: "t5" },
    { when: "同名但不是底座", terminals: [terminal("t5", { name: ORCA_BASE_TERMINAL_NAME })], others: [], found: undefined },
  ])("底座：$when → $found", ({ terminals, others, found }) => {
    expect(findUnusedBase({ groupId: GROUP, otherRosters: others.map((leadTerminalId) => ({ leadTerminalId })), terminals, machineCtx })?.address).toBe(found);
  });
});
