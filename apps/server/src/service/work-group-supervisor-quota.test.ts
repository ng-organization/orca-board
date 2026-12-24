// 换过负责人以后，前任起的手下还挂在前任下面：判断「名下有没有人在干活」得认同组的人，不然新负责人会被当成闲着。
import { expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { liveTerminal } from "../testing/work-group-account-test-fixture.ts";
import { hasWorkingChild } from "./work-group-supervisor-quota.ts";

const GROUP = { group: "wg-1-abcdef" };
const LEAD: HerdrTerminal = liveTerminal("t2", GROUP);
const working = (over: Partial<HerdrTerminal>): HerdrTerminal => ({ ...liveTerminal("t5"), status: { state: "working" }, ...over });

it.each<{ readonly what: string; readonly member: HerdrTerminal; readonly busy: boolean }>([
  { what: "自己起的", member: working({ parent: "t2" }), busy: true },
  { what: "前任起的同组手下", member: working({ parent: "t1", labels: GROUP }), busy: true },
  { what: "别组的", member: working({ parent: "t1", labels: { group: "wg-2-abcdef" } }), busy: false },
  { what: "同组但已经结束", member: working({ labels: GROUP, state: "finished" }), busy: false },
])("$what", ({ member, busy }) => {
  expect(hasWorkingChild([LEAD, member], "t2")).toBe(busy);
});

it("组里只有负责人自己在忙：不算名下有人干活", () => {
  expect(hasWorkingChild([working({ address: "t2", labels: GROUP })], "t2")).toBe(false);
});
