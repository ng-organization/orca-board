// 按身份决定三条护栏各开不开。口子的约定见 guard-decision-test-fixture.ts 开头。
import { expect, it } from "vitest";
import {
  allowed, CHANGE_BLOCKED, changeFiles, command, decide, decideAndName, otherTool, READ_BLOCKED, readFiles, reply, REWRITE_ASKED,
  turnStarted, type GuardEvent, type GuardSituation,
} from "./guard-decision-test-fixture.ts";

const WRONG_REPLY = "I checked the queue and all three groups are still running. Nothing needs your decision right now.";
/** 三条护栏都已经到了该管的时候：读满了，语言设成中文。 */
const READY_TO_ACT: Partial<GuardSituation> = { codeReadsThisTurn: 2, codeReadsPerTurn: 2, replyLanguage: "zh" };

const EVENTS: readonly (readonly [what: string, event: GuardEvent, whenOn: object])[] = [
  ["① 用工具改项目文件", changeFiles(["src/a.ts"]), CHANGE_BLOCKED],
  ["① 用命令改项目文件", command("rm src/a.ts"), CHANGE_BLOCKED],
  ["② 用工具读代码，次数已满", readFiles(["src/a.ts"]), READ_BLOCKED],
  ["② 用命令读代码，次数已满", command("cat src/a.ts"), READ_BLOCKED],
  ["③ 该用中文却整段英文", reply(WRONG_REPLY), REWRITE_ASKED],
];

const ON: readonly (readonly [who: string, standing: GuardSituation["standing"]])[] = [["现任", "current"], ["候选", "candidate"]];
for (const [who, standing] of ON) {
  for (const [what, event, whenOn] of EVENTS) {
    it(`五种身份 · ${who}：${what}，管，并说一句英文`, async () => {
      expect(await decideAndName(event, { ...READY_TO_ACT, standing })).toEqual({ ...whenOn, message: "english" });
    });
  }
}

for (const [what, event] of EVENTS) {
  it(`五种身份 · 待关的：${what}，放行，一句话都没有`, async () => {
    expect(await decide(event, { ...READY_TO_ACT, standing: "pending_close" })).toEqual(allowed("not_coordinator"));
  });
}

for (const [what, event] of EVENTS) {
  it(`五种身份 · 都不是：${what}，放行，一句话都没有`, async () => {
    expect(await decide(event, { ...READY_TO_ACT, standing: "none" })).toEqual(allowed("not_coordinator"));
  });
}

for (const [what, event] of EVENTS) {
  it(`五种身份 · 曾经是对接、早就关了的，算都不是：${what}，放行，一句话都没有`, async () => {
    expect(await decide(event, { ...READY_TO_ACT, standing: "former" })).toEqual(allowed("not_coordinator"));
  });
}

for (const [what, event] of EVENTS) {
  it(`五种身份 · 登记读不到：${what}，放行，一句话都没有，跟都不是分得开`, async () => {
    expect(await decide(event, { ...READY_TO_ACT, standing: "unreadable" })).toEqual(allowed("standing_unreadable"));
  });
}

it("五种身份 · 不管的几种，次数没满时读代码也不计数", async () => {
  for (const standing of ["pending_close", "none", "former", "unreadable"] as const) {
    const decision = await decide(readFiles(["src/a.ts"]), { standing });
    expect(decision, standing).toMatchObject({ outcome: "allow", countsAsCodeRead: false, message: null });
  }
});

it("事件格式：翻译表里没有的工具，放行，答得出是不认识的工具", async () => {
  expect(await decide(otherTool("SomethingNew"), READY_TO_ACT)).toEqual(allowed("unknown_tool"));
});

it("事件格式：新一轮开始，放行，什么都不判", async () => {
  expect(await decide(turnStarted(), READY_TO_ACT)).toEqual(allowed("nothing_to_check"));
});
