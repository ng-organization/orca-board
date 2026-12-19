import { BearerTokenSchema, contract } from "@orca-board/contract";
import { expect, it } from "vitest";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { createI18nCliTranslator } from "../shared/messages.ts";
import {
  applyLocalReportLabels,
  buildLocalReportLabelArgs,
  executeWorkGroupReportCommand,
  isValidHttpExternalLink,
  validateWorkGroupReportInput,
} from "./report-command.ts";

const GROUP = "wg-911-abc123";
const TOKEN = BearerTokenSchema.parse("owner_token_0123456789abcdef0123456789abcdef");
const LINK = "https://example.com/evidence/911";
const DONE = {
  groupId: GROUP,
  from: "t7",
  seq: 3,
  report: { kind: "done", summary: "实现完成", links: [LINK], evidence: "测试通过" },
};

it("accepts only trimmed http/https external links without whitespace", () => {
  expect(isValidHttpExternalLink(LINK)).toBe(true);
  expect(isValidHttpExternalLink("http://example.com/evidence/912")).toBe(true);
  for (const bad of [
    "",
    "   ",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "ftp://example.com/a",
    ` ${LINK}`,
    `${LINK} `,
    "https://example.com/a b",
    "https://",
  ]) {
    expect(isValidHttpExternalLink(bad), bad).toBe(false);
  }
});

it("rejects blank required fields and mixed invalid links before any side effect", async () => {
  const invalidPayloads = [
    { ...DONE, report: { ...DONE.report, summary: "   " } },
    { ...DONE, report: { ...DONE.report, evidence: "\t\n" } },
    { ...DONE, report: { ...DONE.report, links: [LINK, "javascript:alert(1)"] } },
    {
      groupId: GROUP,
      from: "t7",
      seq: 1,
      report: { kind: "decide", question: "q", options: ["a", "  "], recommendation: "a", reason: "r" },
    },
    {
      groupId: GROUP,
      from: "t7",
      seq: 1,
      report: { kind: "stuck", where: "w", tried: "t", needs: " " },
    },
    { ...DONE, seq: 0 },
  ];
  let labelCalled = false;
  let fetchCalled = false;
  for (const rawInput of invalidPayloads) {
    const res = await executeWorkGroupReportCommand({
      router: contract,
      apiBaseUrl: "http://127.0.0.1:49911/api",
      token: TOKEN,
      env: { HC_TERMINAL_ID: "t7" },
      rawInput,
      labelRunner: () => {
        labelCalled = true;
        return Promise.resolve({ ok: true });
      },
      fetchImpl: () => {
        fetchCalled = true;
        return Promise.resolve(new Response("{}", { status: 200 }));
      },
    });
    expect(res.ok).toBe(false);
    expect(!res.ok ? res.failure.envelope.error.code : "").toBe("INVALID_INPUT");
    expect(!res.ok ? res.failure.exitCode : -1).toBe(CLI_EXIT_CODES.USAGE);
  }
  expect(labelCalled).toBe(false);
  expect(fetchCalled).toBe(false);
});

it("builds hc label args with ref only for done reports and skips ENOENT", async () => {
  const doneParsed = validateWorkGroupReportInput(DONE);
  expect(doneParsed.ok).toBe(true);
  if (!doneParsed.ok) throw new Error("expected done payload to validate");
  expect(buildLocalReportLabelArgs("t7", doneParsed.data)).toEqual([
    "label",
    "t7",
    "orca.report=done",
    "orca.report.seq=3",
    `orca.report.ref=${LINK}`,
  ]);
  let seenBin = "";
  const skipped = await applyLocalReportLabels({
    input: doneParsed.data,
    env: { HC_TERMINAL_ID: "t7", ORCA_HC_BIN: "missing-hc" },
    labelRunner: (params) => {
      seenBin = params.bin;
      return Promise.resolve({ ok: false, notFound: true });
    },
  });
  expect([seenBin, skipped]).toEqual(["missing-hc", { ok: true, labeled: false }]);

  const stuckParsed = validateWorkGroupReportInput({
    groupId: GROUP,
    from: "t7",
    seq: 2,
    report: { kind: "stuck", where: "w", tried: "t", needs: "n" },
  });
  expect(stuckParsed.ok).toBe(true);
  if (!stuckParsed.ok) throw new Error("expected stuck payload to validate");
  expect(buildLocalReportLabelArgs("t7", stuckParsed.data)).toEqual([
    "label",
    "t7",
    "orca.report=stuck",
    "orca.report.seq=2",
  ]);
});

it("returns retryable failure mentioning preserved label when backend is unreachable after labeling", async () => {
  const order: string[] = [];
  let seenEnvBin: string | undefined;
  const res = await executeWorkGroupReportCommand({
    router: contract,
    apiBaseUrl: "http://127.0.0.1:49911/api",
    token: TOKEN,
    env: { HC_TERMINAL_ID: "t7", ORCA_HC_BIN: "/custom/hc" },
    rawInput: DONE,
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
  expect(res.failure.envelope.error.detail).toMatch(/label/iu);
});

it("fails without posting when hc label exits with a non-ENOENT error", async () => {
  let fetchCalled = false;
  const res = await executeWorkGroupReportCommand({
    router: contract,
    apiBaseUrl: "http://127.0.0.1:49911/api",
    token: TOKEN,
    env: { HC_TERMINAL_ID: "t7" },
    rawInput: DONE,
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
