// ③ 回复语言：先剔掉代码、路径、引用、表格和名字，再汉字按字、英文按词算。
import { expect, it } from "vitest";
import {
  allowed, decide, decideAndName, reply, REWRITE_ASKED, withoutMessage, type GuardDecision, type GuardSituation,
} from "./guard-decision-test-fixture.ts";

type Language = GuardSituation["replyLanguage"];

const NAMES = "改好了，Claude Code 和 Antigravity CLI 两边都测过，CI 全绿。PR 1290 等 review，模型用 claude-opus-5-6，备选 gemini-4-neon-high。";
const GROUPS = "三个组在跑：orca-board-1202 在写 ADR，orca-board-1290 在等 review，orca-board-1286 在 merge queue。没有要你定的。";
const ENGLISH = "I checked the queue and all three groups are still running. Nothing needs your decision right now. I will report back when the review finishes.";
const ENGLISH_WITH_CHINESE = "I checked the queue and all three groups are still running. The review for the design is done and seven items must be fixed before we continue. 没有要你定的。 I will report back when the worker finishes the next round and the checks are green.";
const MANY_NAMES = "Claude Code、Codex、Gemini App 和 Antigravity CLI 都看了，Cupcake 和 OpenHands 也看了。Claude Code hooks 和 Antigravity hooks 都能用，Codex hooks 要 trust review，这次不做。Review 过了就进 merge queue，CI 绿了自动 merge。";

/** 长到不剔掉就一定不到三成汉字。 */
const PLAIN_WORDS = "please read the whole plan again before you start any new work today and tell the others what you found so that nobody has to look at it twice";
const FENCED = `改好了，你看看。\n\n\`\`\`ts\n// ${PLAIN_WORDS}\nexport const answer = compute(first, second);\n\`\`\`\n\n就这些。`;
const INLINE = `报错是 \`${PLAIN_WORDS}\`，已经修好。`;
const LINKS = "出处：https://example.com/search?please=read&the=whole&plan=again&before=you&start=any&new=work&today=and&tell=others 这一处。";
const PATHS = "改了 apps/server/src/service/please/read/the/whole/plan.ts 和 /work/app/again/before/you/start/any/new/work/today/and/tell/others 两处。";
const QUOTED = `他原话是这样：\n\n> ${PLAIN_WORDS}\n> ${PLAIN_WORDS}\n\n我照做了。`;
const TABLE = `对比如下：\n\n| name | what it does for us |\n| :- | :- |\n| first | ${PLAIN_WORDS} |\n\n选第一个。`;
const DASHED = "都关了：fix-login-page、add-dark-mode、merge_when_green、record_last_call、step2a、node.config.base、read-only-role、wait-for-it。";
const DROPPED: readonly (readonly [what: string, text: string])[] = [
  ["代码块", FENCED], ["行内代码", INLINE], ["网址", LINKS], ["路径", PATHS], ["引用行", QUOTED], ["表格行", TABLE], ["带连字符、下划线、数字、点的名字", DASHED],
];

const WRONG = { ...REWRITE_ASKED, message: "english" };
/** 判过算对，或者太短没判，都算没误拦。 */
const NOT_STOPPED = { outcome: "allow", guard: null, countsAsCodeRead: false, message: null };
async function judge(text: string, replyLanguage: Language): Promise<GuardDecision> {
  return await decideAndName(reply(text), { replyLanguage });
}

it.each([NAMES, GROUPS, MANY_NAMES])("③ 中文里夹英文名字，设中文不误拦：%s", async (text) => {
  expect(await judge(text, "zh")).toMatchObject(NOT_STOPPED);
});

it.each([NAMES, GROUPS, MANY_NAMES])("③ 中文里夹英文名字，设英文判不对：%s", async (text) => {
  expect(await judge(text, "en")).toEqual(WRONG);
});

it.each([ENGLISH, ENGLISH_WITH_CHINESE])("③ 英文，设中文判不对，设英文不误拦：%s", async (text) => {
  expect(await judge(text, "zh")).toEqual(WRONG);
  expect(await judge(text, "en")).toMatchObject(NOT_STOPPED);
});

for (const [what, text] of DROPPED) {
  it(`③ 中文夹大段英文${what}，设中文不误拦`, async () => {
    expect(await judge(text, "zh")).toMatchObject(NOT_STOPPED);
  });
}

it("③ 剔掉的只是那几样：代码块、引用、表格外面整段英文，设中文照样判不对", async () => {
  for (const [what, text] of [["代码块", FENCED], ["引用行", QUOTED], ["表格行", TABLE]] as const) {
    const { outcome } = await decide(reply(`${text}\n\n${ENGLISH}`), { replyLanguage: "zh" });
    expect(outcome, what).toBe("rewrite");
  }
});

it("③ 英文夹大段中文代码块和引用，设英文不误拦", async () => {
  const chinese = "这一段是从工单里原样抄来的中文说明，长度远远超过十五个字，判语言的时候不能算进去。";
  expect(await judge(`Done.\n\n\`\`\`text\n${chinese}\n\`\`\``, "en")).toMatchObject(NOT_STOPPED);
  expect(await judge(`Done.\n\n> ${chinese}`, "en")).toMatchObject(NOT_STOPPED);
});

it.each(["好的，OK。", "OK", "Done, all green.", ""])("③ 短句，中文英文都不判：%s", async (text) => {
  for (const replyLanguage of ["zh", "en"] as const) {
    expect(await decide(reply(text), { replyLanguage })).toEqual(allowed("language_not_judged"));
  }
});

it("③ 设 off：中文英文都不判", async () => {
  for (const text of [NAMES, ENGLISH, ENGLISH_WITH_CHINESE]) {
    expect(await decide(reply(text), { replyLanguage: "off" })).toEqual(allowed("language_not_judged"));
  }
});

/** 不带标点的 n 个英文词、n 个汉字。 */
const words = (count: number): string => Array.from({ length: count }, () => "word").join(" ");
const han = (count: number): string => "字".repeat(count);

it("③ 设中文的线：9 个词不判，满 10 个词才判", async () => {
  expect(await decide(reply(words(9)), { replyLanguage: "zh" })).toEqual(allowed("language_not_judged"));
  expect(await judge(words(10), "zh")).toEqual(WRONG);
});

it("③ 设中文的线：汉字刚好三成算对，差一点就不对", async () => {
  expect(await decide(reply(`${han(6)} ${words(14)}`), { replyLanguage: "zh" })).toEqual(allowed("language_ok"));
  expect(await judge(`${han(5)} ${words(14)}`, "zh")).toEqual(WRONG);
});

it("③ 设英文的线：14 个汉字不判，满 15 个才判", async () => {
  expect(await decide(reply(han(14)), { replyLanguage: "en" })).toEqual(allowed("language_not_judged"));
  expect(await judge(han(15), "en")).toEqual(WRONG);
});

it("③ 设英文的线：汉字刚好五成就不对，差一点算对", async () => {
  expect(await judge(`${han(15)} ${words(15)}`, "en")).toEqual(WRONG);
  expect(await decide(reply(`${han(15)} ${words(16)}`), { replyLanguage: "en" })).toEqual(allowed("language_ok"));
});

it.each(["claude", "agy"] as const)("③ %s 被打断、出错停在一句英文上，不判；自己说完的才判", async (program) => {
  for (const ending of ["interrupted", "failed"] as const) {
    expect(await decide(reply(ENGLISH, { program, ending }), { replyLanguage: "zh" }), ending).toEqual(allowed("language_not_judged"));
  }
  expect(withoutMessage(await decide(reply(ENGLISH, { program }), { replyLanguage: "zh" }))).toEqual(REWRITE_ASKED);
});

it("③ 最后一条回复读不到：不判", async () => {
  expect(await decide(reply(null), { replyLanguage: "zh" })).toEqual(allowed("language_not_judged"));
});

it("③ 叫过一次重写还不对：放行，答出叫过一次没改；改对了就是对了", async () => {
  expect(await decide(reply(ENGLISH), { replyLanguage: "zh", rewriteAsked: true })).toEqual(allowed("still_wrong_language"));
  const fixed = `${NAMES}${han(20)}${words(10)}`;
  expect(await decide(reply(fixed), { replyLanguage: "zh", rewriteAsked: true })).toEqual(allowed("language_ok"));
});
