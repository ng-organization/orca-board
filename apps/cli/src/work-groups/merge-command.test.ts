import { BearerTokenSchema, MergeWorkGroupOutputSchema, contract, parseJson, type WorkGroupMergeStatus } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { callContractProcedure } from "../shared/client.ts";
import { CLI_EXIT_CODES } from "../shared/exit-codes.ts";
import { createI18nCliTranslator } from "../shared/messages.ts";
import { GROUP, runCli } from "./work-groups-test-fixture.ts";

const ENDPOINT = `POST /api/work-groups/${GROUP}/merge`;
const FAILED_CHECKS = [
  { name: "typecheck-strict", conclusion: "FAILURE", url: "https://github.com/acme/widgets/actions/runs/7001/job/88" },
  { name: "ci/jenkins", conclusion: "FAILURE", url: "https://ci.example.test/jenkins/42" },
];

function mergeReply(status: WorkGroupMergeStatus): z.infer<typeof MergeWorkGroupOutputSchema> {
  const failed = status === "ejected" || status === "closed" || status === "timed_out";
  return MergeWorkGroupOutputSchema.parse({
    groupId: GROUP, prNumber: 42, prUrl: "https://github.com/acme/widgets/pull/42", repoSlug: "acme/widgets",
    headCommit: "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d", method: "merge_queue", status, enqueued: true,
    inboxSeq: failed ? 1 : null, failedChecks: failed ? FAILED_CHECKS : [], summary: `PR #42 ${status}`,
  });
}

it.each([
  { title: "合进去了", input: { wait: true }, status: "merged", exit: CLI_EXIT_CODES.OK },
  { title: "说了不等、还在排队", input: { wait: false }, status: "waiting", exit: CLI_EXIT_CODES.OK },
  { title: "没说等不等（默认等）、等待被打断", input: {}, status: "waiting", exit: CLI_EXIT_CODES.ERROR },
  { title: "说了要等、等待被打断", input: { wait: true }, status: "waiting", exit: CLI_EXIT_CODES.ERROR },
  { title: "被踢出合并队列", input: {}, status: "ejected", exit: CLI_EXIT_CODES.ERROR },
  { title: "PR 被关掉", input: {}, status: "closed", exit: CLI_EXIT_CODES.ERROR },
  { title: "等到超时", input: {}, status: "timed_out", exit: CLI_EXIT_CODES.ERROR },
] as const)("$title 时退出码是 $exit，输出带状态、摘要和没过的检查", async ({ input, status, exit }) => {
  const reply = mergeReply(status);
  const run = await runCli(
    ["work-groups", "merge", "--input-json", JSON.stringify({ groupId: GROUP, pr: 42, ...input })],
    { replies: { [ENDPOINT]: reply } },
  );
  expect.soft(run.code).toBe(exit);
  expect.soft(run.requests.map((seen) => [seen.endpoint, seen.body])).toEqual([[ENDPOINT, { pr: 42, wait: true, ...input }]]);
  expect(parseJson(run.stdout, z.unknown())).toEqual(reply);
});

it("带 moveForward / jump / confirmJump 时透传到后台，输出带往前排结果字段", async () => {
  const reply = {
    ...mergeReply("waiting"),
    movedForward: true,
    queuePosition: 3,
    movedPrs: [12, 13],
    summary: "PR #42 moved forward to position 3 (moved #12, #13)",
  };
  const run = await runCli(
    ["work-groups", "merge", "--input-json", JSON.stringify({ groupId: GROUP, pr: 42, wait: false, moveForward: true })],
    { replies: { [ENDPOINT]: reply } },
  );
  expect.soft(run.code).toBe(CLI_EXIT_CODES.OK);
  expect.soft(run.requests.map((seen) => [seen.endpoint, seen.body])).toEqual([
    [ENDPOINT, { pr: 42, wait: false, moveForward: true }],
  ]);
  expect(parseJson(run.stdout, z.looseObject({ movedForward: z.boolean(), queuePosition: z.number(), movedPrs: z.array(z.number()) }))).toMatchObject({
    movedForward: true,
    queuePosition: 3,
    movedPrs: [12, 13],
  });
});

it("帮助写清：往前排要等在跑的跑完，真插队会让在跑的重跑一遍", async () => {
  const run = await runCli(["work-groups", "merge", "--help"]);
  const line = (option: string): string => run.stdout.split("\n").find((text) => text.includes(`${option} `)) ?? "";
  expect.soft(line("--move-forward")).toMatch(/running/iu);
  expect(line(" --jump")).toMatch(/rerun|re-run/iu);
});

it("等合并中途断连或 headers 超时时提示可能已收下并在盯，后台真没起（ECONNREFUSED）照旧报连不上", async () => {
  const makeFetchErr = (code: string, name = "Error"): TypeError =>
    new TypeError("fetch failed", { cause: Object.assign(new Error(code), { name, code }) });
  const baseOpts = {
    router: contract,
    apiBaseUrl: "http://127.0.0.1:47821/api/v1",
    token: BearerTokenSchema.parse("t".repeat(43)),
  };

  for (const err of [
    makeFetchErr("UND_ERR_HEADERS_TIMEOUT", "HeadersTimeoutError"),
    makeFetchErr("ECONNRESET"),
    makeFetchErr("UND_ERR_SOCKET"),
  ]) {
    const zhRes = await callContractProcedure(
      { ...baseOpts, translator: createI18nCliTranslator("zh-CN"), fetchImpl: () => Promise.reject(err) },
      ["workGroups", "merge"],
      { groupId: GROUP, pr: 42, wait: true },
    );
    const zhError = zhRes.ok ? undefined : zhRes.failure;
    expect.soft(zhError?.exitCode).toBe(CLI_EXIT_CODES.BACKEND_UNAVAILABLE);
    expect.soft(zhError?.envelope.error.detailKey).toBe("cli.error.merge_connection_lost");
    expect.soft(zhError?.envelope.error.detail).toContain(`orca work-groups get --group-id ${GROUP}`);
    expect.soft(zhError?.envelope.error.detail).toContain("gh pr view 42 --json state,autoMergeRequest");
    expect.soft(zhError?.envelope.error.detail).toContain("orca:merge");
    expect.soft(zhError?.envelope.error.detail).toMatch(/MERGED.*autoMergeRequest.*合并队列.*OPEN/u);
    expect.soft(zhError?.envelope.error.retryable).toBe(false);

    const enRes = await callContractProcedure(
      { ...baseOpts, translator: createI18nCliTranslator("en"), fetchImpl: () => Promise.reject(err) },
      ["workGroups", "merge"],
      { groupId: GROUP, pr: 42, wait: true },
    );
    const enError = enRes.ok ? undefined : enRes.failure;
    expect.soft(enError?.envelope.error.detailKey).toBe("cli.error.merge_connection_lost");
    expect.soft(enError?.envelope.error.detail).toContain(`orca work-groups get --group-id ${GROUP}`);
    expect.soft(enError?.envelope.error.detail).toContain("gh pr view 42 --json state,autoMergeRequest");
    expect.soft(enError?.envelope.error.detail).toContain("orca:merge");
    expect.soft(enError?.envelope.error.detail).toMatch(/mid-flight.*MERGED.*autoMergeRequest.*merge queue.*OPEN/iu);
  }

  const refusedRes = await callContractProcedure(
    { ...baseOpts, translator: createI18nCliTranslator("zh-CN"), fetchImpl: () => Promise.reject(makeFetchErr("ECONNREFUSED")) },
    ["workGroups", "merge"],
    { groupId: GROUP, pr: 42, wait: true },
  );
  const refusedError = refusedRes.ok ? undefined : refusedRes.failure;
  expect.soft(refusedError?.envelope.error.detailKey).toBe("cli.error.backend_not_running");
  expect.soft(refusedError?.envelope.error.retryable).toBe(true);
});
