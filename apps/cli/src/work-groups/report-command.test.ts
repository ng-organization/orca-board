import { BearerTokenSchema, contract, type ReportWorkGroupInput } from "@orca-board/contract";
import { expect, it } from "vitest";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { CLI_DETAIL_I18N_KEYS, createI18nCliTranslator } from "../shared/messages.ts";
import {
  applyLocalReportLabels,
  buildLocalReportLabelArgs,
  executeWorkGroupReportCommand,
  validateWorkGroupReportInput,
} from "./report-command.ts";

const GROUP = "wg-911-abc123";
const TOKEN = BearerTokenSchema.parse("owner_token_0123456789abcdef0123456789abcdef");
const LINK = "https://example.com/evidence/911";
const DONE: ReportWorkGroupInput = {
  groupId: GROUP,
  from: "t7",
  seq: 3,
  report: { kind: "done", summary: "实现完成", links: [LINK], evidence: "测试通过" },
};
const DECIDE: ReportWorkGroupInput = {
  groupId: GROUP,
  from: "t7",
  seq: 4,
  report: { kind: "decide", question: "选哪种", options: ["方案一", "方案二"], recommendation: "方案一", reason: "改动更小" },
};
const STUCK: ReportWorkGroupInput = {
  groupId: GROUP,
  from: "t7",
  seq: 5,
  report: { kind: "stuck", where: "接入", tried: "重试", needs: "权限" },
};

it("rejects invalid report payloads including https:example.com and mixed bad links, while staying aligned with contract for decide options", () => {
  const invalidPayloads = [
    { ...DONE, report: { ...DONE.report, summary: "   " } },
    { ...DONE, report: { ...DONE.report, evidence: "\t\n" } },
    { ...DONE, report: { ...DONE.report, links: ["https:example.com"] } },
    { ...DONE, report: { ...DONE.report, links: ["javascript:alert(1)"] } },
    { ...DONE, report: { ...DONE.report, links: ["file:///etc/passwd"] } },
    { ...DONE, report: { ...DONE.report, links: ["   "] } },
    { ...DONE, report: { ...DONE.report, links: [LINK, "https:example.com"] } },
    { ...DONE, report: { ...DONE.report, links: [LINK, "javascript:alert(1)"] } },
    { ...STUCK, report: { ...STUCK.report, needs: " " } },
    { ...DONE, seq: 0 },
  ];
  for (const rawInput of invalidPayloads) {
    const res = validateWorkGroupReportInput(rawInput);
    expect(res.ok, JSON.stringify(rawInput)).toBe(false);
    expect(!res.ok ? res.failure.envelope.error.code : "").toBe("INVALID_INPUT");
    expect(!res.ok ? res.failure.exitCode : -1).toBe(CLI_EXIT_CODES.USAGE);
  }
  const decideWithExtraBlank = {
    ...DECIDE,
    report: { ...DECIDE.report, options: ["方案一", "方案二", "  "] },
  };
  expect(validateWorkGroupReportInput(decideWithExtraBlank).ok).toBe(true);
});

it("accepts valid optional report.issueNumber on done payloads and rejects invalid values", () => {
  expect(validateWorkGroupReportInput({ ...DONE, report: { ...DONE.report, issueNumber: 101 } }).ok).toBe(true);
  for (const bad of [0, -5, 1.5, "101"]) {
    const res = validateWorkGroupReportInput({ ...DONE, report: { ...DONE.report, issueNumber: bad } });
    expect(res.ok, String(bad)).toBe(false);
    expect(!res.ok ? res.failure.envelope.error.code : "").toBe("INVALID_INPUT");
  }
});

it("sets orca.report.ref for done, clears stale orca.report.ref= for decide/stuck, and skips ENOENT", async () => {
  expect(buildLocalReportLabelArgs("t7", DONE)).toEqual([
    "label", "t7", "orca.report=done", "orca.report.seq=3", `orca.report.ref=${LINK}`,
  ]);
  expect(buildLocalReportLabelArgs("t7", DONE)).not.toContain("orca.report.ref=");
  expect(buildLocalReportLabelArgs("t7", DECIDE)).toEqual([
    "label", "t7", "orca.report=decide", "orca.report.seq=4", "orca.report.ref=",
  ]);
  expect(buildLocalReportLabelArgs("t7", STUCK)).toEqual([
    "label", "t7", "orca.report=stuck", "orca.report.seq=5", "orca.report.ref=",
  ]);
  let seenBin = "";
  const skipped = await applyLocalReportLabels({
    input: DONE,
    env: { HC_TERMINAL_ID: "t7", ORCA_HC_BIN: "missing-hc" },
    labelRunner: (params) => {
      seenBin = params.bin;
      return Promise.resolve({ ok: false, notFound: true });
    },
  });
  expect([seenBin, skipped]).toEqual(["missing-hc", { ok: true, labeled: false }]);
});

it("emits orca.report.ref= when reporting stuck after done to clear stale ref label", async () => {
  const recorded: (readonly string[])[] = [];
  const labelRunner = (params: { readonly args: readonly string[] }) => {
    recorded.push(params.args);
    return Promise.resolve({ ok: true });
  };
  const fetchImpl = () =>
    Promise.resolve(
      new Response(
        JSON.stringify({ groupId: GROUP, seq: 3, deliveredReportSeq: 3, deduplicated: false }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  const first = await executeWorkGroupReportCommand({
    router: contract,
    apiBaseUrl: "http://127.0.0.1:49911/api",
    token: TOKEN,
    env: { HC_TERMINAL_ID: "t7" },
    input: DONE,
    labelRunner,
    fetchImpl,
  });
  const second = await executeWorkGroupReportCommand({
    router: contract,
    apiBaseUrl: "http://127.0.0.1:49911/api",
    token: TOKEN,
    env: { HC_TERMINAL_ID: "t7" },
    input: STUCK,
    labelRunner,
    fetchImpl,
  });
  expect([first.ok, second.ok]).toEqual([true, true]);
  expect(recorded[0]).toContain(`orca.report.ref=${LINK}`);
  expect(recorded[1]).toContain("orca.report.ref=");
});

it("returns retryable failure mentioning preserved label when backend is unreachable after labeling", async () => {
  const order: string[] = [];
  let seenEnvBin: string | undefined;
  const res = await executeWorkGroupReportCommand({
    router: contract,
    apiBaseUrl: "http://127.0.0.1:49911/api",
    token: TOKEN,
    env: { HC_TERMINAL_ID: "t7", ORCA_HC_BIN: "/custom/hc" },
    input: DONE,
    translator: createI18nCliTranslator("en"),
    labelRunner: (params) => {
      order.push("label");
      seenEnvBin = params.env["ORCA_HC_BIN"];
      return Promise.resolve({ ok: true });
    },
    fetchImpl: () => {
      order.push("fetch");
      return Promise.reject(new TypeError("fetch failed"));
    },
  });
  expect(order).toEqual(["label", "fetch"]);
  expect(seenEnvBin).toBe("/custom/hc");
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error("expected backend failure");
  expect(res.failure.envelope.error.code).toBe("BACKEND_UNAVAILABLE");
  expect(res.failure.envelope.error.retryable).toBe(true);
  expect(res.failure.envelope.error.detailKey).toBe(CLI_DETAIL_I18N_KEYS.REPORT_LABEL_PRESERVED);
  expect(res.failure.envelope.error.detail).toMatch(/label/iu);
});

it.each([
  { status: 401, expectedCode: "UNAUTHORIZED" },
  { status: 403, expectedCode: "FORBIDDEN" },
])("preserves original non-retryable HTTP $status error without retryable label hint", async ({ status, expectedCode }) => {
  const res = await executeWorkGroupReportCommand({
    router: contract,
    apiBaseUrl: "http://127.0.0.1:49911/api",
    token: TOKEN,
    env: { HC_TERMINAL_ID: "t7" },
    input: DONE,
    translator: createI18nCliTranslator("zh-CN"),
    labelRunner: () => Promise.resolve({ ok: true }),
    fetchImpl: () =>
      Promise.resolve(
        new Response(JSON.stringify({ message: "denied" }), {
          status,
          headers: { "content-type": "application/json" },
        }),
      ),
  });
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error("expected non-retryable HTTP failure");
  expect(res.failure.envelope.error.code).toBe(expectedCode);
  expect(res.failure.envelope.error.retryable).toBe(false);
  expect(res.failure.envelope.error.detailKey).toBeUndefined();
  expect(res.failure.envelope.error.detail).toBeUndefined();
});

it("fails without posting when hc label exits with a non-ENOENT error", async () => {
  let fetchCalled = false;
  const res = await executeWorkGroupReportCommand({
    router: contract,
    apiBaseUrl: "http://127.0.0.1:49911/api",
    token: TOKEN,
    env: { HC_TERMINAL_ID: "t7" },
    input: DONE,
    translator: createI18nCliTranslator("zh-CN"),
    labelRunner: () => Promise.resolve({ ok: false, detail: "permission denied" }),
    fetchImpl: () => {
      fetchCalled = true;
      return Promise.resolve(new Response("{}", { status: 200 }));
    },
  });
  expect(fetchCalled).toBe(false);
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error("expected label failure");
  expect(res.failure.envelope.error.code).toBe("BACKEND_UNAVAILABLE");
  expect(res.failure.envelope.error.detail).toContain("标签");
});
