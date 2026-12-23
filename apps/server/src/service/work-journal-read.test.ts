// 没做完的单先用 SQL 挑一遍再算（#1351）：结果要跟全部读出来算的一样，做完的单再多也不多读。
import { afterEach, expect, it } from "vitest";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { getWorkJournal, type JournalEntry } from "../adapters/sqlite/sqlite-work-journal.ts";
import { computeIssueProgress } from "./work-journal-progress.ts";
import { listOpen } from "./work-journal-read.ts";

const PROJECT = "repo:0123456789abcdef";
const at = (minute: number): string => new Date(Date.UTC(2026, 11, 20, 8, minute)).toISOString();

let store: StoragePort | null = null;
afterEach(() => { store?.close(); store = null; });

function openStore(): StoragePort {
  store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  return store;
}

let count = 0;
/** 直接写表，不经「记一笔」：这里只看挑单，编号写法不要紧。 */
function insert(target: StoragePort, minute: number, kind: JournalEntry["kind"], issue: number | null, fields: Partial<JournalEntry> = {}): void {
  count += 1;
  getWorkJournal(target).insert({
    kind, id: `entry-${String(count)}`, occurredAt: at(minute), precision: "exact", recordedAt: at(minute), source: "live",
    projectId: PROJECT, repo: "acme/widgets", groupId: "wg-1-aaaaaa", issue, role: null, isLead: null, step: null, terminalId: null,
    agent: null, model: null, reportKind: null, prNumber: null, commit: null, note: null, ...fields,
  });
}

/** 不挑，全部读出来，一张一张算。 */
function openIssuesByFullRead(target: StoragePort): number[] {
  const all = getWorkJournal(target).list({});
  const issues = [...new Set(all.flatMap((entry) => (entry.issue === null ? [] : [entry.issue])))];
  return issues.filter((issue) => {
    const own = all.filter((entry) => entry.issue === issue);
    const groups = new Set(own.map((entry) => entry.groupId));
    const disbands = all.filter((entry) => entry.kind === "group_disbanded" && groups.has(entry.groupId));
    const { done, steps } = computeIssueProgress([...own, ...disbands]);
    return !done && steps.length > 0;
  }).sort((left, right) => left - right);
}

const openIssues = (target: StoragePort): number[] =>
  listOpen(target, {}).issues.map(({ issue }) => issue).sort((left, right) => left - right);
const rowsRead = (target: StoragePort): number => getWorkJournal(target).listPossiblyOpen({}).flat().length;

function addFinished(target: StoragePort, from: number, to: number): void {
  for (let issue = from; issue < to; issue += 1) {
    insert(target, 1, "role_started", issue, { step: "implement", terminalId: "m1:w1" });
    insert(target, 2, "handed_over", issue);
    if (issue % 3 === 0) insert(target, 3, "merged", issue, { prNumber: issue });
    else if (issue % 3 === 1) insert(target, 3, "reported", issue, { reportKind: "done", isLead: true });
    else {
      const groupId = `wg-${String(issue)}-bbbbbb`;
      insert(target, 2, "handed_over", issue, { groupId });
      insert(target, 3, "group_disbanded", null, { groupId });
    }
  }
}

it("几百张做完的、几张没做完的：结果跟全读一样，读到的行数不随做完的单增加", () => {
  const target = openStore();
  insert(target, 1, "role_started", 9001, { step: "implement", terminalId: "m1:w1" });
  insert(target, 1, "issue_switched", 9002);
  insert(target, 1, "merged", 9003, { prNumber: 9003 });
  insert(target, 5, "handed_over", 9003);
  addFinished(target, 1, 101);
  const before = rowsRead(target);
  addFinished(target, 101, 401);

  expect(openIssues(target)).toEqual([9001, 9002, 9003]);
  expect(openIssues(target)).toEqual(openIssuesByFullRead(target));
  expect(rowsRead(target)).toBe(before);
  expect(before).toBe(4);
});

it("随手摆的几百张单（同一时刻、查不到时间、换组、解散都有）：一张不漏，一张不多", () => {
  const target = openStore();
  let seed = 1351;
  const pick = (below: number): number => { seed = (seed * 48271) % 2147483647; return seed % below; };
  const steps: readonly (readonly [JournalEntry["kind"], Partial<JournalEntry>])[] = [
    ["group_started", {}], ["issue_switched", {}], ["role_started", { step: "implement", terminalId: "m1:w1" }],
    ["role_started", { step: "review", terminalId: "m1:r1" }], ["role_started", { isLead: true }],
    ["role_ended", { step: "review", terminalId: "m1:r1" }], ["handed_over", {}],
    ["review_passed", { step: "review", terminalId: "m1:r1" }], ["review_rejected", { step: "review" }], ["judge_passed", { step: "judge" }],
    ["merge_requested", { prNumber: 1 }], ["merge_requested", { prNumber: 2 }], ["merge_ejected", { prNumber: 1 }],
    ["merge_timed_out", { prNumber: 1 }], ["merged", { prNumber: 1 }], ["pr_closed", { prNumber: 1 }],
    ["reported", { reportKind: "done", isLead: true }], ["reported", { reportKind: "done", isLead: false }], ["mistake", {}],
  ];
  for (let issue = 1; issue <= 300; issue += 1) {
    for (let index = pick(7); index >= 0; index -= 1) {
      const [kind, fields] = steps[pick(steps.length)] ?? ["mistake", {}];
      const unknownTime = pick(8) === 0 ? { occurredAt: null, precision: "unknown" as const } : {};
      insert(target, pick(6), kind, issue, { ...fields, ...unknownTime, groupId: `wg-${String(pick(60))}-cccccc` });
    }
  }
  for (let group = 0; group < 60; group += 4) insert(target, pick(6), "group_disbanded", null, { groupId: `wg-${String(group)}-cccccc` });

  const expected = openIssuesByFullRead(target);
  expect(expected.length).toBeGreaterThan(50);
  expect(expected.length).toBeLessThan(290);
  expect(openIssues(target)).toEqual(expected);
});
