// POST /work-groups/{groupId}/report 收什么、拒什么：上报内容合不合格的各种情形只在这里列全。
// 拒收一律 400 并点名出问题的字段，收件箱不动、不叫醒负责人。轻量 orca 命令自己也先核一遍，见 testing/work-group-thin-cli.report.integration.test.ts。
import { afterEach, expect, it } from "vitest";
import { mountMemoryApp } from "../testing/work-group-memory-app-test-fixture.ts";
import {
  LEAD, closeMemoryWorkGroups, joinGroup, memoryCore, startMemoryWorkGroups,
} from "../testing/work-group-memory-service-test-fixture.ts";

afterEach(closeMemoryWorkGroups);

const MEMBER = "m2:t5";
const LINK = "https://example.com/org/repo/pull/782";
const DONE = { kind: "done", summary: "Finished issue 782", links: [LINK], evidence: "pnpm test green" };
const DECIDE = { kind: "decide", question: "Which merge method?", options: ["rebase", "squash"], recommendation: "rebase", reason: "keeps history linear" };
const STUCK = { kind: "stuck", where: "spawn preflight on box2", tried: "reran device check twice", needs: "owner to log gh in on box2" };

interface BadReport {
  readonly label: string;
  /** 响应里要点名的字段。 */
  readonly field: string;
  readonly payload: unknown;
  readonly seq?: unknown;
}

function without(payload: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.fromEntries(Object.entries(payload).filter(([k]) => k !== key));
}

const BAD_DONE: readonly BadReport[] = [
  { label: "缺 summary", field: "summary", payload: without(DONE, "summary") },
  { label: "summary 全是空白", field: "summary", payload: { ...DONE, summary: "   " } },
  { label: "缺 evidence", field: "evidence", payload: without(DONE, "evidence") },
  { label: "evidence 全是空白", field: "evidence", payload: { ...DONE, evidence: " \n\t " } },
  { label: "缺 links", field: "links", payload: without(DONE, "links") },
  { label: "links 是空列表", field: "links", payload: { ...DONE, links: [] } },
  { label: "links 是 no-link", field: "links", payload: { ...DONE, links: ["no-link"] } },
  { label: "links 是空字符串", field: "links", payload: { ...DONE, links: [""] } },
  { label: "links 全是空白", field: "links", payload: { ...DONE, links: ["   "] } },
  { label: "links 不是 http(s) 网址", field: "links", payload: { ...DONE, links: ["ftp://example.com/build.log", "see PR above"] } },
];

const BAD_DECIDE: readonly BadReport[] = [
  { label: "缺 question", field: "question", payload: without(DECIDE, "question") },
  { label: "question 全是空白", field: "question", payload: { ...DECIDE, question: "  " } },
  { label: "只有 1 个选项", field: "options", payload: { ...DECIDE, options: ["rebase"] } },
  { label: "只有 1 个有效选项（另一个是空白）", field: "options", payload: { ...DECIDE, options: ["rebase", "   "] } },
  { label: "缺 recommendation", field: "recommendation", payload: without(DECIDE, "recommendation") },
  { label: "recommendation 全是空白", field: "recommendation", payload: { ...DECIDE, recommendation: "\t" } },
  { label: "缺 reason", field: "reason", payload: without(DECIDE, "reason") },
  { label: "reason 全是空白", field: "reason", payload: { ...DECIDE, reason: " " } },
];

const BAD_STUCK: readonly BadReport[] = [
  { label: "缺 where", field: "where", payload: without(STUCK, "where") },
  { label: "where 全是空白", field: "where", payload: { ...STUCK, where: "   " } },
  { label: "缺 tried", field: "tried", payload: without(STUCK, "tried") },
  { label: "tried 全是空白", field: "tried", payload: { ...STUCK, tried: "\n" } },
  { label: "缺 needs", field: "needs", payload: without(STUCK, "needs") },
  { label: "needs 全是空白", field: "needs", payload: { ...STUCK, needs: "  " } },
];

const BAD_ENVELOPE: readonly BadReport[] = [
  { label: "种类不认识", field: "kind", payload: { kind: "progress", summary: "x" } },
  { label: "序号为 0", field: "seq", payload: DONE, seq: 0 },
  { label: "序号是小数", field: "seq", payload: DONE, seq: 1.5 },
  { label: "序号是字符串", field: "seq", payload: DONE, seq: "1" },
];

async function groupWithMember() {
  const core = await memoryCore();
  const app = mountMemoryApp(await startMemoryWorkGroups(core));
  const groupId = await app.startGroup();
  await joinGroup(core, MEMBER, groupId);
  const report = (seq: unknown, payload: unknown) => app.send("POST", `/work-groups/${groupId}/report`, { from: MEMBER, seq, report: payload });
  return { core, inbox: `oin-${groupId}`, report };
}

it.each([
  { what: "done", cases: BAD_DONE }, { what: "decide", cases: BAD_DECIDE }, { what: "stuck", cases: BAD_STUCK }, { what: "序号或种类", cases: BAD_ENVELOPE },
])("$what 不合格时拒收：400 并点名字段，收件箱不动、不叫醒负责人", async ({ cases }) => {
  const { core, inbox, report } = await groupWithMember();
  const before = core.readDoc(inbox);
  const outcomes: { readonly label: string; readonly status: number; readonly namesField: boolean }[] = [];
  for (const bad of cases) {
    const res = await report(bad.seq ?? 1, bad.payload);
    outcomes.push({ label: bad.label, status: res.status, namesField: res.text.includes(bad.field) });
  }
  expect(outcomes).toEqual(cases.map((bad) => ({ label: bad.label, status: 400, namesField: true })));
  expect(core.readDoc(inbox), "拒收的汇报不能进收件箱").toEqual(before);
  expect(core.sendsTo(LEAD), "拒收时不叫醒负责人").toEqual([]);
});

it("字段齐全、带 https 或 http 证据链接时照收，几个链接都原样进收件箱", async () => {
  const { core, inbox, report } = await groupWithMember();
  const links = [LINK, "https://example.com/org/repo/issues/782#issuecomment-1"];
  const httpOnly = ["http://ci.example.com/runs/782"];
  const accepted = [{ ...DONE, links }, { ...DONE, links: httpOnly }, DECIDE, STUCK];
  const statuses: number[] = [];
  for (const [i, payload] of accepted.entries()) statuses.push((await report(i + 1, payload)).status);
  expect.soft(statuses).toEqual([200, 200, 200, 200]);
  expect(core.readDoc(inbox).value).toMatchObject({
    entries: [{ seq: 1, kind: "done", links }, { seq: 2, kind: "done", links: httpOnly }, { seq: 3, kind: "decide" }, { seq: 4, kind: "stuck" }],
  });
});
