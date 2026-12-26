import { describe, expect, it } from "vitest";
import { ReportPayloadSchema } from "./workflow.ts";

const LINK = "https://example.com/org/repo/pull/782";
const DONE = { kind: "done", summary: "Finished issue 782", links: [LINK], evidence: "pnpm test green" };
const DECIDE = { kind: "decide", question: "Which merge method?", options: ["rebase", "squash"], recommendation: "rebase", reason: "linear history" };
const STUCK = { kind: "stuck", where: "box2 preflight", tried: "reran device check", needs: "owner gh login" };

const REJECTED: readonly { readonly label: string; readonly payload: unknown }[] = [
  { label: "done summary 全是空白", payload: { ...DONE, summary: "   " } },
  { label: "done evidence 全是空白", payload: { ...DONE, evidence: "\n\t" } },
  { label: "done links 是 no-link", payload: { ...DONE, links: ["no-link"] } },
  { label: "done links 全是空白", payload: { ...DONE, links: ["   "] } },
  { label: "done links 不是 http(s)", payload: { ...DONE, links: ["ftp://example.com/build.log"] } },
  { label: "decide question 全是空白", payload: { ...DECIDE, question: " " } },
  { label: "decide 有效选项不足 2 个", payload: { ...DECIDE, options: ["rebase", "  "] } },
  { label: "decide recommendation 全是空白", payload: { ...DECIDE, recommendation: "\t" } },
  { label: "decide reason 全是空白", payload: { ...DECIDE, reason: "  " } },
  { label: "stuck where 全是空白", payload: { ...STUCK, where: "  " } },
  { label: "stuck tried 全是空白", payload: { ...STUCK, tried: "\n" } },
  { label: "stuck needs 全是空白", payload: { ...STUCK, needs: " " } },
];

describe("#782 标准4：ReportPayloadSchema 先核字段和证据链接", () => {
  it(`拒收：${REJECTED.map((r) => r.label).join("、")}`, () => {
    const accepted = REJECTED.filter((r) => ReportPayloadSchema.safeParse(r.payload).success).map((r) => r.label);
    expect(accepted, "这些不合格汇报不应通过契约校验").toEqual([]);
  });

  it("字段齐全、带 https 或 http 证据链接时通过", () => {
    const payloads: readonly unknown[] = [DONE, { ...DONE, links: ["http://ci.example.com/runs/782"] }, DECIDE, STUCK];
    expect(payloads.map((p) => ReportPayloadSchema.safeParse(p).success)).toEqual([true, true, true, true]);
  });
});
