import { WorkGroupRosterDocSchema, type WorkGroupInboxEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import { findAsksBlockingDisband } from "./work-group-asks.ts";
import { buildLeadTakeoverPrompt } from "./work-group-supervisor-relaunch.ts";

const NOW = "2026-12-23T00:00:00.000Z";
const ROSTER = WorkGroupRosterDocSchema.parse({
  groupId: "wg-101-relnch", projectId: "repo:abcdef0123456789", issueNumber: 101, completedIssues: [7], leadTerminalId: "m1:t1",
  configVersion: "a".repeat(64), createdAt: NOW, members: [], worktrees: [],
});

function ask(seq: number, extra: Partial<WorkGroupInboxEntry> = {}, issueNumber = 101): WorkGroupInboxEntry {
  return {
    id: `t1#${String(seq)}`, seq, time: NOW, from: "t1", role: "lead", kind: "decide", summary: `question ${String(seq)}`, links: [], read: false,
    ask: {
      question: "Which way?", options: ["A", "B"], recommendation: "A", reason: "Cheaper", optionEffects: [null, null],
      version: 1, since: NOW, fromLead: true, issueNumber, projectId: ROSTER.projectId,
    },
    ...extra,
  };
}
const ANSWER = { at: NOW, by: { kind: "owner", terminalId: null }, text: "Take A\nand skip B", via: "sent", deliveredTo: "m1:t1" } as const;
const promptOf = (inbox: readonly WorkGroupInboxEntry[]): string => buildLeadTakeoverPrompt({ roster: ROSTER, inbox, newAccountAlias: "next", reason: "quota" });

it("接手提示写明每件「要你定」答没答：答过的带原文，被顶掉的不列", () => {
  const prompt = promptOf([ask(1, { answer: ANSWER }), ask(2), ask(3, {}, 7), ask(4, { supersededBy: "t1#5" })]);
  expect(prompt).toContain("question 1 [entry t1#1] (answered)\n  Answer: Take A\n  and skip B");
  expect(prompt).toContain("question 2 [entry t1#2] (no answer yet)");
  expect(prompt).toContain("question 3 [entry t1#3] (no answer was recorded)");
  expect(prompt).not.toContain("question 4");
});

it("没答的和最近答的都不受最近几条限制，一条不重复、照原来的先后；更早答的、别的旧条目不列", () => {
  const answeredAt = (minute: number) => ({ answer: { ...ANSWER, at: new Date(Date.parse(NOW) + minute * 60_000).toISOString() } });
  const done = Array.from({ length: 40 }, () => 0).map((zero, index): WorkGroupInboxEntry => ({ ...ask(100 + index + zero), kind: "done", ask: undefined }));
  // 答得最晚的排在最前面，答得最早的是第 33 条。
  const answered = Array.from({ length: 32 }, () => 0).map((zero, index) => ask(2 + index + zero, answeredAt(60 - index)));
  const prompt = promptOf([ask(1), ...answered, ...done]);
  const listed = [...prompt.matchAll(/\[entry t1#(\d+)\]/gu)].map((match) => Number(match[1]));
  expect(listed).toEqual(Array.from({ length: 31 }, () => 1).map((one, index) => one + index));
  expect(prompt).toContain("question 2 [entry t1#2] (answered)\n  Answer: Take A\n  and skip B");
  expect(prompt).not.toContain("question 100");
});

it("负责人用了别的角色名、只剩占位：照花名册认，解散也拦", () => {
  const placeholder = (from: string): WorkGroupInboxEntry => ({ ...ask(1, { from, role: "lead-small", recoveredFromLabel: true }), ask: undefined });
  expect(findAsksBlockingDisband([placeholder("t1"), placeholder("m1:t5")], ROSTER).map((entry) => entry.from)).toEqual(["t1"]);
});
