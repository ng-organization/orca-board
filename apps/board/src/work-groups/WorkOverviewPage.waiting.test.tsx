// @vitest-environment happy-dom
import { GITHUB_UNAVAILABLE_REASONS } from "@orca-board/contract";
import { zhCnMessages } from "@orca-board/i18n";
import { cleanup, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  ORCA, PRACTICE, block, buttonIn, countOf, found, gap, githubGap, issue, listedNumbers, minutesAgo, numberedIssues, overview, renderPage, review, row,
  sentencesIn, textOf, waiting, type GithubReason, type WaitingItem,
} from "./work-overview-test-fixture.ts";

// #1348「等你定」这一块：要你定的那句话、四类、点开去哪、断了来源怎么写。

const REPLACE = issue(1192, "对接热替换：服务端状态机、orca liaison CLI 与看板网页一键无断档换新对接");
const QUESTION = "换新对接的命令叫什么：orca liaison replace，还是 orca liaison handover？";
const REVIEW = issue(704, "看板切回前台时自动换成新版本（第 88 条）", PRACTICE);
const reviewItem = review(REVIEW, 3015);

afterEach(() => {
  cleanup();
});

const STAND_INS = [/对接 claude\s?在等你/u, /有一件事等你定/u];
it.each<{ readonly level: string; readonly fields: Partial<WaitingItem>; readonly shown: RegExp }>([
  { level: "有那句话，写那句话，单号和单名在它下面", fields: { question: QUESTION, issue: REPLACE, agentName: "对接 claude" }, shown: /换新对接的命令叫什么：orca liaison replace，还是 orca liaison handover？.*#1192.*对接热替换/u },
  { level: "没有那句话，写单名", fields: { issue: REPLACE, agentName: "对接 claude" }, shown: /对接热替换：服务端状态机、orca liaison CLI/u },
  { level: "单名也没有，写哪个 AI 在等你", fields: { issue: issue(1192, null), agentName: "对接 claude" }, shown: /对接 claude\s?在等你/u },
  { level: "连名字都没有，写有一件事等你定", fields: { issue: issue(1192, null) }, shown: /有一件事等你定/u },
  { level: "不属于哪张单、也没有名字，写有一件事等你定", fields: {}, shown: /有一件事等你定/u },
])("第 3 条 要你定的那句话：$level", ({ fields, shown }) => {
  renderPage(overview({ waiting: found([waiting("agent/m1:t_liaison", fields)]) }));
  const text = within(block("等你定")).getByRole("button").textContent;
  expect(text).toMatch(shown);
  expect(text.includes("#1192"), "有单号的写出单号").toBe(fields.issue !== undefined);
  expect(STAND_INS.filter((standIn) => standIn.test(text)), "有更具体的话时，不写替代的话").toEqual(STAND_INS.filter((standIn) => standIn.source === shown.source));
  expect(text).not.toMatch(/null|undefined/u);
});

const AGENT_TARGET = { type: "agent", agentId: "m1:t_worker" } as const;
it.each<{ readonly name: string; readonly fields: Partial<WaitingItem>; readonly label: string }>([
  { name: "要回答", fields: { kind: "answer", question: QUESTION, target: AGENT_TARGET }, label: "要回答" },
  { name: "要批准", fields: { kind: "approval", question: "允许运行 pnpm install", target: AGENT_TARGET }, label: "要批准" },
  { name: "要登录", fields: { kind: "login", question: "重新登录 Claude", target: AGENT_TARGET }, label: "要登录" },
  { name: "要核对", fields: { kind: "review", target: { type: "issue", projectId: ORCA, number: 1192 } }, label: "要核对" },
  { name: "往上报的、没有对接可去", fields: { kind: "answer", question: QUESTION, target: { type: "issue", projectId: ORCA, number: 1192 } }, label: "要回答" },
])("第 3 条 四类各写什么、点开去哪：$name", async ({ fields, label }) => {
  const { user, onOpenAgent, onOpenIssue } = renderPage(overview({
    waiting: found([reviewItem, waiting("agent/m1:t_worker", { issue: REPLACE, since: minutesAgo(35), ...fields })]),
  }));
  const button = row("等你定", REPLACE);
  expect(["要回答", "要批准", "要登录", "要核对"].filter((word) => button.textContent.includes(word))).toEqual([label]);
  expect(button.textContent).toContain("等你 35 分钟");

  await user.click(button);
  const toAgent = fields.target?.type === "agent";
  expect(onOpenAgent.mock.calls).toEqual(toAgent ? [["m1:t_worker"]] : []);
  expect(onOpenIssue.mock.calls).toEqual(toAgent ? [] : [[{ projectId: ORCA, number: 1192 }]]);
});

it("第 3 条 接口没给去处的那一行不能点，别的行照常能点", async () => {
  const { user, onOpenAgent, onOpenIssue } = renderPage(overview({
    waiting: found([waiting("report/7", { question: QUESTION, target: null }), reviewItem]),
  }));
  expect(within(block("等你定")).getAllByRole("button")).toEqual([row("等你定", REVIEW)]);

  await user.click(within(block("等你定")).getByText(QUESTION));
  expect(onOpenAgent).not.toHaveBeenCalled();
  expect(onOpenIssue).not.toHaveBeenCalled();
});

it("第 9 条 查不到等你多久的，写「时长查不到」，不写成刚开始等", () => {
  renderPage(overview({ waiting: found([waiting("agent/m1:t_worker", { question: QUESTION, issue: REPLACE, since: null })]) }));
  expect(textOf("等你定")).toContain("时长查不到");
  expect(textOf("等你定")).not.toContain("分钟");
});

/** GitHub 那句前面是原因，原因怎么写在下面单独测。 */
const GITHUB_LOST = "等你核对的单查不到，这里可能不全";
const INBOX_LOST = "收件箱读不出来，报上来等你定的查不到，这里可能不全";
const TERMINALS_LOST = "终端状态没连上，在对话里等你的查不到，这里可能不全";
const SENTENCES = [GITHUB_LOST, INBOX_LOST, TERMINALS_LOST];
it.each<{ readonly name: string; readonly gaps: Parameters<typeof found>[1]; readonly shown: readonly string[] }>([
  { name: "GitHub", gaps: [githubGap("timeout")], shown: [GITHUB_LOST] },
  { name: "收件箱", gaps: [gap("inbox")], shown: [INBOX_LOST] },
  { name: "终端", gaps: [gap("terminals")], shown: [TERMINALS_LOST] },
  { name: "三种都缺一部分、GitHub 缺两个项目", gaps: [githubGap("timeout"), githubGap("timeout", PRACTICE), gap("inbox"), gap("terminals")], shown: SENTENCES },
])("第 9 条 等你定断了来源（$name）：查得到的照列，数字写「至少 N」，缺的各写一次", ({ gaps, shown }) => {
  renderPage(overview({ waiting: found([waiting("agent/m1:t_worker", { question: QUESTION, issue: REPLACE }), reviewItem], gaps) }));
  expect(listedNumbers("等你定")).toEqual([1192, 704]);
  expect(countOf("等你定")).toBe("至少 2");
  expect(sentencesIn("等你定", SENTENCES)).toEqual(shown);
});

/** 现成的那句去掉句尾句号。超时和失败两种，留言里写的「GitHub 连不上」也算对。 */
function expectedReason(reason: GithubReason): RegExp {
  const sentence = zhCnMessages[`errors.github.${reason}`].replace(/。$/u, "").replaceAll(/[.()]/gu, "\\$&");
  return new RegExp(reason === "timeout" || reason === "failed" ? `GitHub 连不上|${sentence}` : sentence, "u");
}
it.each(GITHUB_UNAVAILABLE_REASONS.map((reason) => [reason]))("第 9 条 GitHub 查不到的原因照现成的说法写（%s）", (reason) => {
  renderPage(overview({ waiting: found([reviewItem], [githubGap(reason)]) }));
  expect(textOf("等你定")).toMatch(expectedReason(reason));
});

it("第 3 条 等你定再多也不折叠，照接口给的先后列", () => {
  const refs = numberedIssues(15, 1300, "编排：写代码队列、按项目选干法和工人 AI 程序、配置只认一份");
  renderPage(overview({
    waiting: found(refs.map((ref) => review(ref, 9))),
  }));
  expect(listedNumbers("等你定")).toEqual(refs.map((ref) => ref.number));
  expect(buttonIn("等你定", /再显示/u)).toBeNull();
});

it("第 3 条 英文界面：没记答复写 No answer recorded，不写 Answer 或 Action", () => {
  renderPage(overview({
    waiting: found([waiting("report/a_1", { kind: "act", unrecorded: true, question: "Press publish", issue: issue(1420, "Publish", ORCA) })]),
  }), { locale: "en" });
  const text = within(block("Waiting on you")).getByRole("button").textContent;
  expect(text).toContain("No answer recorded");
  expect(["Action", "Answer "].filter((word) => text.includes(word))).toEqual([]);
});
