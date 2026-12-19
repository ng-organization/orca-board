// 验收测试：#782 标准 4（后台这一侧）——往上报先核字段和证据链接，不齐就拒收。黑盒：真后台 + 假 herdr-core（#805 夹具），只经 HTTP。
//
// #782 新增约定（工人照此实现；轻量 orca 命令一侧见 work-groups-782-report-cli.integration.test.ts）：
// - POST /work-groups/{groupId}/report 的 report 字段在 #805 严格 Schema 之上再收紧：
//     done    summary、evidence 去掉首尾空白后不能为空；links 至少有一个合法证据链接（http:// 或 https:// 开头、能解析的网址），
//             links 里全是 "no-link"、""、"   "、"ftp://…" 这类就拒收；
//     decide  question、recommendation、reason 去空白后不能为空；去掉空白项后有效 options 至少 2 个；
//     stuck   where、tried、needs 去空白后不能为空。
// - 拒收一律 400，响应里点名出问题的字段（summary / evidence / links / question / options / recommendation / reason / where / tried / needs）；
//   收件箱 oin-<groupId> 不动，不叫醒负责人。字段齐全且带合法证据链接时照常收下（200）。
import { afterEach, describe, expect, it } from "vitest";
import {
  LEAD, addMember, boot, createHarness, donePayload, inboxEntries, okJson, report, runCleanups, startGroup,
} from "./work-groups-805-test-fixture.ts";

afterEach(runCleanups);

const MEMBER = "m2:t5";
const LINK = "https://example.com/org/repo/pull/782";

interface BadReport {
  readonly label: string;
  readonly field: RegExp;
  readonly payload: Readonly<Record<string, unknown>>;
}

const DONE = { kind: "done", summary: "Finished issue 782", links: [LINK], evidence: "pnpm test green" };
const DECIDE = { kind: "decide", question: "Which merge method?", options: ["rebase", "squash"], recommendation: "rebase", reason: "keeps history linear" };
const STUCK = { kind: "stuck", where: "spawn preflight on box2", tried: "reran device check twice", needs: "owner to log gh in on box2" };

function without(payload: Readonly<Record<string, unknown>>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(payload).filter(([k]) => k !== key));
}

const BAD_DONE: readonly BadReport[] = [
  { label: "缺 summary", field: /summary/u, payload: without(DONE, "summary") },
  { label: "summary 全是空白", field: /summary/u, payload: { ...DONE, summary: "   " } },
  { label: "evidence 全是空白", field: /evidence/u, payload: { ...DONE, evidence: " \n\t " } },
  { label: "缺 links", field: /links/u, payload: without(DONE, "links") },
  { label: "links 是 no-link", field: /links/u, payload: { ...DONE, links: ["no-link"] } },
  { label: "links 是空字符串", field: /links/u, payload: { ...DONE, links: [""] } },
  { label: "links 全是空白", field: /links/u, payload: { ...DONE, links: ["   "] } },
  { label: "links 不是 http(s) 网址", field: /links/u, payload: { ...DONE, links: ["ftp://example.com/build.log", "see PR above"] } },
];

const BAD_DECIDE: readonly BadReport[] = [
  { label: "缺 question", field: /question/u, payload: without(DECIDE, "question") },
  { label: "question 全是空白", field: /question/u, payload: { ...DECIDE, question: "  " } },
  { label: "只有 1 个有效选项（另一个是空白）", field: /options/u, payload: { ...DECIDE, options: ["rebase", "   "] } },
  { label: "缺 recommendation", field: /recommendation/u, payload: without(DECIDE, "recommendation") },
  { label: "recommendation 全是空白", field: /recommendation/u, payload: { ...DECIDE, recommendation: "\t" } },
  { label: "缺 reason", field: /reason/u, payload: without(DECIDE, "reason") },
  { label: "reason 全是空白", field: /reason/u, payload: { ...DECIDE, reason: " " } },
];

const BAD_STUCK: readonly BadReport[] = [
  { label: "缺 where", field: /where/u, payload: without(STUCK, "where") },
  { label: "where 全是空白", field: /where/u, payload: { ...STUCK, where: "   " } },
  { label: "缺 tried", field: /tried/u, payload: without(STUCK, "tried") },
  { label: "tried 全是空白", field: /tried/u, payload: { ...STUCK, tried: "\n" } },
  { label: "缺 needs", field: /needs/u, payload: without(STUCK, "needs") },
  { label: "needs 全是空白", field: /needs/u, payload: { ...STUCK, needs: "  " } },
];

async function groupWithMember() {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  return { h, server, groupId };
}

describe("#782 标准4：POST /work-groups/{groupId}/report 缺字段、空白字段或没有合法证据链接时拒收（400 并点名字段），收件箱不动", () => {
  const SUITES: readonly { readonly kind: string; readonly cases: readonly BadReport[] }[] = [
    { kind: "done", cases: BAD_DONE },
    { kind: "decide", cases: BAD_DECIDE },
    { kind: "stuck", cases: BAD_STUCK },
  ];

  for (const suite of SUITES) {
    it(`${suite.kind}：${suite.cases.map((c) => c.label).join("、")}`, async () => {
      const { h, server, groupId } = await groupWithMember();
      const outcomes: { readonly label: string; readonly status: number; readonly namesField: boolean }[] = [];
      for (const bad of suite.cases) {
        const res = await report(server, groupId, MEMBER, 1, bad.payload);
        outcomes.push({ label: bad.label, status: res.status, namesField: bad.field.test(res.text) });
      }
      expect(outcomes).toEqual(suite.cases.map((bad) => ({ label: bad.label, status: 400, namesField: true })));
      expect(inboxEntries(h, groupId), "拒收的汇报不能进收件箱").toEqual([]);
      expect(h.core.sendsTo(LEAD), "拒收时不叫醒负责人").toEqual([]);
    });
  }
});

it("#782 标准4：字段齐全且带合法证据链接（https 或 http）时 done / decide / stuck 照常收下", async () => {
  const { h, server, groupId } = await groupWithMember();
  okJson(await report(server, groupId, MEMBER, 1, DONE), "done with https link");
  okJson(await report(server, groupId, MEMBER, 2, { ...donePayload("782"), links: ["http://ci.example.com/runs/782"] }), "done with http link");
  okJson(await report(server, groupId, MEMBER, 3, DECIDE), "decide");
  okJson(await report(server, groupId, MEMBER, 4, STUCK), "stuck");
  const bySeq = [...inboxEntries(h, groupId)].sort((a, b) => Number(a["seq"]) - Number(b["seq"]));
  expect(bySeq.map((entry) => entry["kind"])).toEqual(["done", "done", "decide", "stuck"]);
});

it("#782 标准4：带多个合法证据链接的 done 照常收下，链接原样进收件箱", async () => {
  const { h, server, groupId } = await groupWithMember();
  okJson(await report(server, groupId, MEMBER, 1, { ...DONE, links: [LINK, "https://example.com/org/repo/issues/782#issuecomment-1"] }), "done with two links");
  expect(inboxEntries(h, groupId).map((entry) => entry["links"])).toEqual([[LINK, "https://example.com/org/repo/issues/782#issuecomment-1"]]);
});
