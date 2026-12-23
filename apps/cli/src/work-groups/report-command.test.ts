import { BearerTokenSchema, contract, type ReportWorkGroupInput } from "@orca-board/contract";
import { expect, it } from "vitest";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import type { RpcCallResult } from "../shared/client.ts";
import { CLI_DETAIL_I18N_KEYS, createI18nCliTranslator, type CliFailure } from "../shared/messages.ts";
import {
  applyLocalReportLabels,
  buildLocalReportLabelArgs,
  executeWorkGroupReportCommand,
  validateWorkGroupReportInput,
  type ExecuteWorkGroupReportOptions,
} from "./report-command.ts";
import { GROUP, OWNER_TOKEN } from "./work-groups-test-fixture.ts";

const LINK = "https://example.com/evidence/42";
const DONE = {
  groupId: GROUP, from: "t7", seq: 3,
  report: { kind: "done", summary: "实现完成", links: [LINK], evidence: "测试通过" },
} satisfies ReportWorkGroupInput;
const DECIDE = {
  groupId: GROUP, from: "t7", seq: 4,
  report: { kind: "decide", question: "选哪种", options: ["方案一", "方案二"], recommendation: "方案一", reason: "改动更小" },
} satisfies ReportWorkGroupInput;
const STUCK = {
  groupId: GROUP, from: "t7", seq: 5,
  report: { kind: "stuck", where: "接入", tried: "重试", needs: "权限" },
} satisfies ReportWorkGroupInput;

const withDone = (fields: Readonly<Record<string, unknown>>): unknown => ({ ...DONE, report: { ...DONE.report, ...fields } });

type ReportOverrides = Pick<ExecuteWorkGroupReportOptions, "labelRunner" | "fetchImpl"> &
  Partial<Pick<ExecuteWorkGroupReportOptions, "env" | "input">> & { readonly lang?: "zh-CN" | "en" };

function report({ lang, ...overrides }: ReportOverrides): Promise<RpcCallResult<unknown>> {
  return executeWorkGroupReportCommand({
    router: contract,
    apiBaseUrl: "http://127.0.0.1:49911/api",
    token: BearerTokenSchema.parse(OWNER_TOKEN),
    env: { HC_TERMINAL_ID: "t7" },
    input: DONE,
    ...(lang === undefined ? {} : { translator: createI18nCliTranslator(lang) }),
    ...overrides,
  });
}

function errorOf(result: RpcCallResult<unknown>): CliFailure["envelope"]["error"] {
  if (result.ok) throw new Error("expected the report to fail");
  return result.failure.envelope.error;
}

it.each([
  { problem: "done 摘要是空白", input: withDone({ summary: "   " }), field: "report.summary" },
  { problem: "done 证据是空白", input: withDone({ evidence: "\t\n" }), field: "report.evidence" },
  { problem: "done 缺证据", input: withDone({ evidence: undefined }), field: "report.evidence" },
  { problem: "done 链接缺斜杠", input: withDone({ links: ["https:example.com"] }), field: "report.links" },
  { problem: "done 链接是 javascript:", input: withDone({ links: ["javascript:alert(1)"] }), field: "report.links" },
  { problem: "done 链接是 file:", input: withDone({ links: ["file:///etc/passwd"] }), field: "report.links" },
  { problem: "done 链接是空白", input: withDone({ links: ["   "] }), field: "report.links" },
  { problem: "好链接里混了缺斜杠的", input: withDone({ links: [LINK, "https:example.com"] }), field: "report.links.1" },
  { problem: "好链接里混了 javascript:", input: withDone({ links: [LINK, "javascript:alert(1)"] }), field: "report.links.1" },
  { problem: "done 单号是 0", input: withDone({ issueNumber: 0 }), field: "report.issueNumber" },
  { problem: "done 单号是负数", input: withDone({ issueNumber: -5 }), field: "report.issueNumber" },
  { problem: "done 单号带小数", input: withDone({ issueNumber: 1.5 }), field: "report.issueNumber" },
  { problem: "done 单号是字符串", input: withDone({ issueNumber: "101" }), field: "report.issueNumber" },
  { problem: "stuck 的 needs 是空白", input: { ...STUCK, report: { ...STUCK.report, needs: " " } }, field: "report.needs" },
  { problem: "stuck 缺 needs", input: { ...STUCK, report: { ...STUCK.report, needs: undefined } }, field: "report.needs" },
  { problem: "seq 是 0", input: { ...DONE, seq: 0 }, field: "seq" },
  { problem: "缺 groupId", input: { ...DONE, groupId: undefined }, field: "groupId" },
])("上报内容不合格要拦下：$problem", ({ input, field }) => {
  expect(validateWorkGroupReportInput(input)).toMatchObject({
    ok: false,
    failure: { exitCode: CLI_EXIT_CODES.USAGE, envelope: { error: { code: "INVALID_INPUT", params: { field } } } },
  });
});

it.each([
  { what: "decide 选项里多一个空白项", input: { ...DECIDE, report: { ...DECIDE.report, options: ["方案一", "方案二", "  "] } } },
  { what: "done 带单号", input: withDone({ issueNumber: 101 }) },
])("上报内容合格要放行：$what", ({ input }) => {
  expect(validateWorkGroupReportInput(input)).toEqual({ ok: true, data: input });
});

it.each([
  { kind: "done", input: DONE, ref: `orca.report.ref=${LINK}` },
  { kind: "decide", input: DECIDE, ref: "orca.report.ref=" },
  { kind: "stuck", input: STUCK, ref: "orca.report.ref=" },
])("$kind 的标签参数：done 带第一个链接，其余清掉上次的链接", ({ kind, input, ref }) => {
  expect(buildLocalReportLabelArgs("t7", input)).toEqual([
    "label", "t7", `orca.report=${kind}`, `orca.report.seq=${String(input.seq)}`, ref,
  ]);
});

it("机器上没装 hc 时跳过贴标签，不算失败", async () => {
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

it("先报 done 再报 stuck，第二次把上次的链接标签清掉", async () => {
  const labels: (readonly string[])[] = [];
  const run = (input: ReportWorkGroupInput): Promise<RpcCallResult<unknown>> => report({
    input,
    labelRunner: (params) => {
      labels.push(params.args);
      return Promise.resolve({ ok: true });
    },
    fetchImpl: () => Promise.resolve(Response.json({ groupId: GROUP, seq: 3, deliveredReportSeq: 3, deduplicated: false })),
  });
  expect.soft([(await run(DONE)).ok, (await run(STUCK)).ok]).toEqual([true, true]);
  expect.soft(labels.map((args) => args.at(-1))).toEqual([`orca.report.ref=${LINK}`, "orca.report.ref="]);
});

it("标签贴好了、后台连不上时报可重试，并说明标签还在", async () => {
  const order: string[] = [];
  const error = errorOf(await report({
    lang: "en",
    env: { HC_TERMINAL_ID: "t7", ORCA_HC_BIN: "/custom/hc" },
    labelRunner: (params) => {
      order.push(`label via ${params.bin}, env ${params.env["ORCA_HC_BIN"] ?? ""}`);
      return Promise.resolve({ ok: true });
    },
    fetchImpl: () => {
      order.push("fetch");
      return Promise.reject(new TypeError("fetch failed"));
    },
  }));
  expect.soft(order).toEqual(["label via /custom/hc, env /custom/hc", "fetch"]);
  expect.soft([error.code, error.retryable, error.detailKey]).toEqual(["BACKEND_UNAVAILABLE", true, CLI_DETAIL_I18N_KEYS.REPORT_LABEL_PRESERVED]);
  expect.soft(error.detail).toMatch(/label/iu);
});

it.each([
  { status: 401, code: "UNAUTHORIZED" },
  { status: 403, code: "FORBIDDEN" },
])("后台回 $status 时原样报不可重试，不加标签还在的提示", async ({ status, code }) => {
  const error = errorOf(await report({
    lang: "zh-CN",
    labelRunner: () => Promise.resolve({ ok: true }),
    fetchImpl: () => Promise.resolve(Response.json({ message: "denied" }, { status })),
  }));
  expect([error.code, error.retryable, error.detailKey, error.detail]).toEqual([code, false, undefined, undefined]);
});

it("贴标签出错时不上报，报错里提到标签", async () => {
  let fetchCalled = false;
  const error = errorOf(await report({
    lang: "zh-CN",
    labelRunner: () => Promise.resolve({ ok: false, detail: "permission denied" }),
    fetchImpl: () => {
      fetchCalled = true;
      return Promise.resolve(new Response("{}", { status: 200 }));
    },
  }));
  expect.soft(fetchCalled).toBe(false);
  expect.soft(error.code).toBe("BACKEND_UNAVAILABLE");
  expect.soft(error.detail).toContain("标签");
});
