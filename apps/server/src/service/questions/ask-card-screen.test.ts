import { AgentIdSchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { findOfferableCard, isScreenCardStillShown, makeScreenCardId, planScreenCardKeys } from "./ask-card-answer.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";

// What the acceptance tests leave open: that every page of a call with several questions can be clicked, and the
// screens where the reading must give up. Screens are the recorded ones; an edited one says so in the test name.

const STATUS = "answer: 这次修复要合到哪个分支（main 还是 release）？ (main（主干） · release-2026-12 · 先不合，开草稿 PR)";
const single = claudeScreen("single");
const time = claudeScreen("steps-time");

function labelsOf(screen: string, statusText: string | null = STATUS, homeDir?: string): readonly string[] | null {
  return findOfferableCard(screen, statusText, homeDir)?.item.options.map((option) => option.label) ?? null;
}

it("几道题的卡：每一页都认得出屏幕上那一题，最后一页是提交和取消", () => {
  expect(labelsOf(claudeScreen("steps-target"))).toEqual(["main（主干）", "release-2026-12", "先不合，开草稿 PR"]);
  expect(labelsOf(claudeScreen("steps-channels"))).toEqual(["飞书群", "邮件日报", "GitHub Release"]);
  expect(labelsOf(time)).toEqual(["今晚 22:00", "明早 9 点"]);
  const last = findOfferableCard(claudeScreen("steps-submit"), STATUS, undefined)?.item;
  expect(last?.options.map((option) => option.label)).toEqual(["Submit answers", "Cancel"]);
  expect(last?.question).toContain("目标分支:  release-2026-12");
});

it("折行的选项靠状态文字拼回原文，说明不会混进选项里", () => {
  const status = "answer: 要不要顺手把 README 里过期的安装步骤一起改掉？ (一起改，放进同一个 PR，评审的人一次看完就行 · 不改)";
  expect(findOfferableCard(claudeScreen("wrapped-label-narrow"), status, undefined)?.item.options).toEqual([
    { label: "一起改，放进同一个 PR，评审的人一次看完就行", description: "省事" },
    { label: "不改", description: "另开一单" },
  ]);
});

const GIVE_UP = [
  { name: "改动：最后一页还有一题没答", screen: claudeScreen("steps-submit").replace("通知渠道 ✔", "通知渠道"), statusText: STATUS },
  { name: "改动：后面几题的选项长到可能折了行", screen: time.replace("2. 明早 9 点", `2. ${"明早九点".repeat(14)}`), statusText: STATUS },
  { name: "改动：说明里有一行以下一个编号开头", screen: time.replace("       等 QA 早班确认后再发", "       等 QA 早班\n       3. 确认后再发"), statusText: STATUS },
  { name: "改动：题目上面几行卷走了，只在底下写着「↑ 2 more lines」", screen: time.replace("    3. Type something else\n", "    3. Type something else\n  ↑ 2 more lines\n"), statusText: STATUS },
  { name: "改动：分步卡的题目上面多一行别的字，又没有「│」", screen: time.replace("  什么时候发布？\n  ❯", "  顺便说一句别的\n  什么时候发布？\n  ❯"), statusText: STATUS },
  { name: "改动：两个选项一模一样", screen: time.replace("2. 明早 9 点", "2. 今晚 22:00"), statusText: STATUS },
  { name: "单题卡，状态文字说的是别的题", screen: single, statusText: "answer: 什么时候发布？ (今晚 22:00 · 明早 9 点)" },
  { name: "单题卡，没有状态文字", screen: single, statusText: null },
];

it.each(GIVE_UP)("认不准就不给点（$name）", ({ screen, statusText }) => {
  expect(labelsOf(screen, statusText)).toBeNull();
});

it.each([
  { shown: "/home/someone/demo", homeDir: undefined },
  { shown: "/srv/data/me/demo", homeDir: "/srv/data/me" },
])("改动：选项里有主目录路径，看板要抹掉才能显示，就不给点（$shown）", ({ shown, homeDir }) => {
  expect(labelsOf(time.replace("2. 明早 9 点", `2. ${shown}`), STATUS, homeDir)).toBeNull();
  expect(labelsOf(time.replace("2. 明早 9 点", "2. /opt/demo"), STATUS, homeDir)).toEqual(["今晚 22:00", "/opt/demo"]);
});

it("编号：同一张反复读、终端变窄都不变；再问一次、换选项就变；里面看不到题目", () => {
  const item = findOfferableCard(single, STATUS, undefined)?.item;
  const narrow = findOfferableCard(claudeScreen("single-narrow"), STATUS, undefined)?.item;
  const other = findOfferableCard(claudeScreen("single-other-options"), STATUS, undefined)?.item;
  if (item === undefined || narrow === undefined || other === undefined) throw new Error("录下的单题卡没认出来");
  const agent = { id: AgentIdSchema.parse("m1:t1"), statusSince: "2026-12-23T09:16:12.000Z" };
  const id = makeScreenCardId(agent, item);
  expect(id).toMatch(/^q:obs_m1_t1_[0-9a-f]{16}$/u);
  expect(makeScreenCardId(agent, narrow)).toBe(id);
  expect(makeScreenCardId(agent, other)).not.toBe(id);
  expect(makeScreenCardId({ ...agent, statusSince: "2026-12-23T09:17:44.000Z" }, item)).not.toBe(id);
});

it("按之前核对：换成下一题就一个键都不给；按完还停在原来那张，看得出来", () => {
  const item = findOfferableCard(time, STATUS, undefined)?.item;
  if (item === undefined) throw new Error("录下的第三题没认出来");
  const entry = { question: item.question, selectedLabels: ["明早 9 点"] };
  const source = { statusText: STATUS };
  expect(planScreenCardKeys(time, item, entry, source)).toEqual({ ok: true, keys: ["down", "enter"] });
  expect(planScreenCardKeys(claudeScreen("steps-target"), item, entry, source)).toMatchObject({ ok: false });
  expect(isScreenCardStillShown(time, item)).toBe(true);
  expect(isScreenCardStillShown(claudeScreen("steps-submit"), item)).toBe(false);
});
