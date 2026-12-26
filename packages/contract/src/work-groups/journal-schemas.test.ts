// 编号写进库里以后改不了：每种类型的写法在这里钉死，生成函数和格式检查两边对得上。
import { expect, it } from "vitest";
import {
  JOURNAL_ENTRY_KINDS,
  JOURNAL_NOTE_KINDS,
  groupDisbandedJournalId,
  groupStartedJournalId,
  handedOverJournalId,
  isValidJournalId,
  issueSwitchedJournalId,
  leadRelaunchedJournalId,
  mergeEjectedJournalId,
  mergeRequestedJournalId,
  mergeTimedOutJournalId,
  mergedJournalId,
  mistakeJournalId,
  parseRoleStartedJournalId,
  prClosedJournalId,
  reportLabelOnlyJournalId,
  reportedJournalId,
  reworkReasonJournalId,
  roleEndedJournalId,
  roleStartedJournalId,
  verdictJournalId,
  type JournalEntryKind,
} from "./journal-schemas.ts";

const GROUP = "wg-746-a3f9c1";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REQUEST = "7b1f3c52-6d0e-4a7b-9c35-0f2f8f0a1b2c";
const TASK = `merge:${GROUP}#7:ab12cd34`;
const REPORT = { groupId: GROUP, terminalId: "m2:t_9", seq: 1 };
const REPORT_ID = `${GROUP}/m2:t_9#1`;
const TERMINAL = { terminalId: "m2:t_9", createdMs: 1766400000000 };
const verdict = { groupId: GROUP, terminal: TERMINAL, commit: COMMIT, fallbackId: REPORT_ID };

const IDS: Readonly<Record<JournalEntryKind, readonly [generated: string, expected: string]>> = {
  group_started: [groupStartedJournalId(GROUP), GROUP],
  role_started: [roleStartedJournalId(TERMINAL), "m2:t_9@1766400000000"],
  role_ended: [roleEndedJournalId({ ...TERMINAL, createdMs: null }), "m2:t_9"],
  lead_relaunched: [leadRelaunchedJournalId(TERMINAL, { terminalId: "m1:t_3", createdMs: null }), "m2:t_9@1766400000000->m1:t_3"],
  reported: [reportedJournalId(REPORT), REPORT_ID],
  report_label_only: [reportLabelOnlyJournalId(REPORT), REPORT_ID],
  handed_over: [handedOverJournalId(REPORT), `${REPORT_ID}/handed_over`],
  review_passed: [verdictJournalId({ ...verdict, kind: "review_passed" }), `review/${GROUP}/m2:t_9@1766400000000/${COMMIT}/passed`],
  review_rejected: [verdictJournalId({ ...verdict, kind: "review_rejected", commit: "none" }), `review/${REPORT_ID}/rejected`],
  judge_passed: [verdictJournalId({ ...verdict, kind: "judge_passed", terminal: null, fallbackId: REQUEST }), `judge/${REQUEST}/passed`],
  judge_rejected: [verdictJournalId({ ...verdict, kind: "judge_rejected" }), `judge/${GROUP}/m2:t_9@1766400000000/${COMMIT}/rejected`],
  merge_requested: [mergeRequestedJournalId(TASK), TASK],
  merge_ejected: [mergeEjectedJournalId(TASK), `${TASK}/ejected`],
  merge_timed_out: [mergeTimedOutJournalId(TASK), `${TASK}/timed_out`],
  merged: [mergedJournalId("Acme/Widgets.js", 7), "acme/widgets.js#7"],
  pr_closed: [prClosedJournalId("acme/widgets", 7), "acme/widgets#7"],
  issue_switched: [issueSwitchedJournalId(REPORT_ID), REPORT_ID],
  rework_reason: [reworkReasonJournalId(REQUEST), REQUEST],
  mistake: [mistakeJournalId(REQUEST), REQUEST],
  group_disbanded: [groupDisbandedJournalId(GROUP), GROUP],
};

it.each(JOURNAL_ENTRY_KINDS.map((kind) => ({ kind })))("$kind 的编号写法不变，格式检查收得下", ({ kind }) => {
  const [generated, expected] = IDS[kind];
  expect(generated).toBe(expected);
  expect(isValidJournalId(kind, generated)).toBe(true);
});

it("终端从「起角色」的编号读得回来，带不带创建时刻都行；别的写法读不出", () => {
  expect(parseRoleStartedJournalId(roleStartedJournalId(TERMINAL))).toEqual(TERMINAL);
  expect(parseRoleStartedJournalId("m2:t_9")).toEqual({ terminalId: "m2:t_9", createdMs: null });
  expect(parseRoleStartedJournalId("box/t_9")).toBeNull();
});

it("命令行可写入类型不含后端记录类型，仓库 owner 不接受带点的主机名", () => {
  expect(JOURNAL_NOTE_KINDS).not.toContain("group_started");
  expect(JOURNAL_NOTE_KINDS).not.toContain("merged");
  expect(isValidJournalId("merged", "host.local/term#7")).toBe(false);
});
