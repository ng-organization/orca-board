// 工作组和席位命令的一张表：每个子命令一行，守着写法（单数、复数、别名）、接口、请求体、输出、帮助和报错。
// 加了新命令要在 COMMANDS 里补一行，漏了第一条用例会红。merge 的退出码、report 的贴标签各有单独的测试文件。
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { baseContract, contract, listContractProcedures, parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_CLI_ALIASES, generateCliCommands, routeCliArgv } from "../index.ts";
import { GROUP, HAN, OWNER_TOKEN, failureOf, invalidOption, makeTempDir, runCli } from "./work-groups-test-fixture.ts";

interface CommandRow {
  readonly keyPath: string;
  /** 第一个是正式写法，其余是别名。 */
  readonly forms: readonly (readonly [string, string])[];
  readonly route: string;
  readonly args: readonly string[];
  readonly body: unknown;
  readonly reply: unknown;
  readonly bad: readonly { readonly args: readonly string[]; readonly field: string }[];
}

const CliMetaSchema = z.object({ cli: z.object({ exposeToAiCli: z.boolean() }) });
const both = (sub: string): CommandRow["forms"] => [["work-groups", sub], ["work-group", sub]];
const json = (input: unknown): readonly string[] => ["--input-json", JSON.stringify(input)];
const IN_GROUP = ["--group-id", GROUP];
const SCOPE = ["--scope", "project:other"];
// projectId 在契约里是联合类型，命令行把它当 JSON 选项，所以经 --input-json 传，其余字段走选项。
const PROJECT = json({ projectId: "other" });
const SHA = "a".repeat(64);
const LINK = "https://example.com/evidence/42";
const DONE = { kind: "done", summary: "实现完成", links: [LINK], evidence: "全部测试通过" };
const DONE_WITHOUT_EVIDENCE = { kind: "done", summary: "实现完成", links: [LINK] };
const DECIDE = { kind: "decide", question: "选哪种做法", options: ["做法一", "做法二"], recommendation: "做法一", reason: "改动更小" };
const ROSTER = {
  groupId: GROUP, projectId: "other", issueNumber: 42, leadTerminalId: "m1:t2",
  configVersion: SHA, createdAt: "2026-12-19T00:00:00.000Z", members: [], worktrees: [],
};
const MERGED = {
  groupId: GROUP, prNumber: 7, prUrl: "https://github.com/acme/widgets/pull/7", repoSlug: "acme/widgets", headCommit: "1f0e2d3c",
  method: "merge_queue", status: "merged", enqueued: true, inboxSeq: 1, failedChecks: [], summary: "PR #7 merged",
};

const COMMANDS: readonly CommandRow[] = [
  {
    keyPath: "workGroups.start", forms: both("start"), route: "POST /work-groups",
    args: [...PROJECT, "--issue-number", "42", "--lead-role", "lead_small", "--name", "lead-small-42", "--prompt", "Own block A."],
    body: { projectId: "other", issueNumber: 42, leadRole: "lead_small", name: "lead-small-42", prompt: "Own block A." },
    reply: { groupId: GROUP, configVersion: SHA, workGroup: ROSTER, baseTerminalId: "m1:t1", leadLaunched: true },
    bad: [{ args: PROJECT, field: "issueNumber" }],
  },
  {
    keyPath: "workGroups.list", forms: both("list"), route: "GET /work-groups",
    args: [], body: null, reply: { workGroups: [ROSTER] }, bad: [{ args: ["--bogus"], field: "args" }],
  },
  {
    keyPath: "workGroups.get", forms: both("get"), route: "GET /work-groups/{groupId}",
    args: IN_GROUP, body: null, reply: { workGroup: ROSTER, inbox: [] },
    bad: [{ args: [], field: "groupId" }, { args: ["--group-id", "not-a-group"], field: "groupId" }],
  },
  {
    keyPath: "workGroups.checkDevice", forms: both("check-device"), route: "POST /work-groups/devices/{machine}/check",
    args: ["--machine", "m2"], body: null,
    reply: { ok: true, machine: "m2", checks: [{ id: "hc_version", status: "pass", message: "hc ready" }] },
    bad: [{ args: [], field: "machine" }],
  },
  {
    keyPath: "workGroups.spawn", forms: both("spawn"), route: "POST /work-groups/{groupId}/spawn",
    args: [...IN_GROUP, "--role", "coder", "--machine", "m2"], body: { role: "coder", machine: "m2" },
    reply: {
      groupId: GROUP, terminalId: "t9", address: "m2/t9", machine: "m2", role: "coder",
      aiProgram: "agy", model: "gemini-helium-high", degradedToSameVendor: false,
    },
    bad: [{ args: IN_GROUP, field: "role" }],
  },
  {
    keyPath: "workGroups.setQueue", forms: [["work-groups", "set-queue"], ["work-groups", "queue"], ["work-group", "queue"]],
    route: "POST /work-groups/{groupId}/queue",
    args: [...IN_GROUP, ...json({ issues: [101, 102, 103] })], body: { issues: [101, 102, 103] },
    reply: { groupId: GROUP, issueNumber: 101, issueQueue: [101, 102, 103], completedIssues: [], leadName: "lead-42 #101" },
    bad: [
      { args: [...IN_GROUP, ...json({ issues: [101, 102, 101] })], field: "issues" },
      { args: [...IN_GROUP, ...json({ issues: [] })], field: "issues" },
    ],
  },
  {
    keyPath: "workGroups.report", forms: both("report"), route: "POST /work-groups/{groupId}/report",
    args: json({ groupId: GROUP, from: "t7", seq: 3, report: DONE }), body: { from: "t7", seq: 3, report: DONE },
    reply: { groupId: GROUP, seq: 3, deliveredReportSeq: 3, deduplicated: false },
    bad: [
      { args: json({ groupId: GROUP, from: "t7", seq: 3, report: DONE_WITHOUT_EVIDENCE }), field: "report.evidence" },
      { args: json({ groupId: GROUP, from: "t7", seq: 3, report: { ...DONE, links: [LINK, "javascript:alert(1)"] } }), field: "report.links.1" },
    ],
  },
  {
    keyPath: "workGroups.wait", forms: both("wait"), route: "POST /work-groups/{groupId}/wait",
    args: [...IN_GROUP, "--timeout-seconds", "5"], body: { timeoutSeconds: 5 },
    reply: { groupId: GROUP, ended: false, reason: "timeout", terminal: null, unreadCount: 0 },
    bad: [{ args: [...IN_GROUP, "--timeout-seconds", "abc"], field: "timeout-seconds" }],
  },
  {
    keyPath: "workGroups.waitAll", forms: both("wait-all"), route: "POST /work-groups/wait-all",
    args: ["--timeout-seconds", "5"], body: { timeoutSeconds: 5, includeMainAhead: true },
    reply: {
      timedOut: false, reason: "notices",
      notices: [{ kind: "report", dedupeKey: `report:${GROUP}:t5:1`, time: "2026-12-20T08:00:00.000Z", summary: "done 42", groupId: GROUP, terminal: "t5", links: [LINK] }],
    },
    bad: [{ args: ["--timeout-seconds", "0"], field: "timeoutSeconds" }],
  },
  {
    keyPath: "workGroups.disband", forms: both("disband"), route: "POST /work-groups/{groupId}/disband",
    args: [...IN_GROUP, "--force"], body: { force: true },
    reply: { groupId: GROUP, disbanded: true, stoppedMembers: [], releasedHolders: [], worktrees: [] },
    bad: [{ args: [], field: "groupId" }],
  },
  {
    keyPath: "workGroups.merge", forms: both("merge"), route: "POST /work-groups/{groupId}/merge",
    args: json({ groupId: GROUP, pr: 7, waitMinutes: 30, headCommit: "1f0e2d3c", wait: true }),
    body: { pr: 7, waitMinutes: 30, headCommit: "1f0e2d3c", wait: true }, reply: MERGED,
    bad: [{ args: IN_GROUP, field: "pr" }],
  },
  {
    keyPath: "workGroups.dispatch", forms: both("dispatch"), route: "POST /work-groups/dispatch",
    args: [...PROJECT, "--event", "Issue 42 approved", "--role", "dispatcher", "--machine", "m1", "--name", "dispatch-42"],
    body: { projectId: "other", event: "Issue 42 approved", role: "dispatcher", machine: "m1", name: "dispatch-42" },
    reply: {
      dispatchId: "dispatch-42-abc123", terminalId: "m1:t3", address: "t3", machine: "m1",
      role: "dispatcher", aiProgram: "agy", model: "gemini-4-neon-high", inboxDocName: "oin-dispatch",
    },
    bad: [{ args: PROJECT, field: "event" }],
  },
  {
    keyPath: "workGroups.reportDispatch", forms: both("report-dispatch"), route: "POST /work-groups/dispatch/report",
    args: ["--from", "t7", "--seq", "3", "--report", JSON.stringify(DONE)], body: { from: "t7", seq: 3, report: DONE },
    reply: {
      inboxDocName: "oin-dispatch", duplicate: false,
      entry: { id: "t7:3", seq: 3, time: "2026-12-20T08:00:00.000Z", from: "t7", role: "dispatcher", kind: "done", summary: "实现完成", links: [LINK], read: false },
    },
    bad: [{ args: json({ from: "t7", seq: 3, report: DONE_WITHOUT_EVIDENCE }), field: "report.evidence" }],
  },
  {
    keyPath: "slots.acquire", forms: [["slots", "acquire"]], route: "POST /slots/acquire",
    args: [...SCOPE, "--holder", "t1", "--limit", "2"], body: { scope: "project:other", holder: "t1", limit: 2 },
    reply: { scope: "project:other", holder: "t1", status: "acquired", position: 0 },
    bad: [{ args: ["--scope", "bogus", "--holder", "t1"], field: "scope" }],
  },
  {
    keyPath: "slots.release", forms: [["slots", "release"]], route: "POST /slots/release",
    args: [...SCOPE, "--holder", "t1", "--force"], body: { scope: "project:other", holder: "t1", force: true },
    reply: { scope: "project:other", holder: "t1", released: true, promotedHolders: [] },
    bad: [{ args: ["--holder", "t1"], field: "scope" }],
  },
  {
    keyPath: "slots.list", forms: [["slots", "list"]], route: "GET /slots",
    args: [], body: null, reply: { slots: [] }, bad: [{ args: ["--bogus"], field: "args" }],
  },
];

const FORMS = COMMANDS.flatMap((row) => row.forms.map((form) => ({ ...row, form, name: form.join(" ") })));
const BAD_INPUTS = FORMS.flatMap(({ form, name, bad }) => bad.map(({ args, field }) => ({ form, name, args, field, shown: args.join(" ") })));

function endpointOf(route: string): string {
  return route.replace(" ", " /api").replace("{groupId}", GROUP).replace("{machine}", "m2");
}

/** 带终端编号的环境，和一个只记下自己被调用过的假 hc：没贴标签时记录是空的。 */
async function terminalWithFakeHc(): Promise<{ readonly env: Readonly<Record<string, string>>; readonly hcLog: () => Promise<string> }> {
  const dir = await makeTempDir();
  const log = join(dir, "hc-calls.log");
  const bin = join(dir, "hc");
  await writeFile(log, "");
  await writeFile(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`, { mode: 0o755 });
  return { env: { HC_TERMINAL_ID: "t7", ORCA_HC_BIN: bin }, hcLog: () => readFile(log, "utf8") };
}

it("表里正好是契约里全部工作组和席位接口、全部写法，且都开放给 AI 命令行", () => {
  const entries = listContractProcedures(baseContract).filter((entry) => /^(?:workGroups|slots)\./u.test(entry.keyPath));
  expect.soft(entries.map((entry) => entry.keyPath).sort()).toEqual(COMMANDS.map((row) => row.keyPath).sort());
  for (const entry of entries) {
    expect.soft(CliMetaSchema.parse(entry.procedure["~orpc"].meta).cli.exposeToAiCli, entry.keyPath).toBe(true);
  }
  const generated = new Map(generateCliCommands(contract, { aliases: DEFAULT_CLI_ALIASES }).map((command) => [command.keyPath, command]));
  for (const { keyPath, forms } of COMMANDS) {
    const command = generated.get(keyPath);
    expect.soft([command?.commandPath, ...(command?.aliases ?? [])], keyPath).toEqual(forms);
  }
});

it.each(FORMS)("$name 认得出是 $keyPath，其余参数原样留下", ({ form, keyPath, args }) => {
  const routed = routeCliArgv([...form, ...args], generateCliCommands(contract, { aliases: DEFAULT_CLI_ALIASES }));
  expect(routed.ok && routed.match.kind === "generated" ? [routed.match.command.keyPath, routed.match.args] : routed).toEqual([keyPath, args]);
});

it.each(FORMS)("$name 带交办人凭证只调一次 $route，请求体用契约字段名，原样输出回包", async ({ form, args, route, body, reply }) => {
  const endpoint = endpointOf(route);
  const run = await runCli([...form, ...args], { replies: { [endpoint]: reply } });
  expect.soft({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
  expect.soft(run.requests.map((seen) => [seen.endpoint, seen.body, seen.authorization])).toEqual([[endpoint, body, `Bearer ${OWNER_TOKEN}`]]);
  expect(parseJson(run.stdout, z.unknown())).toEqual(reply);
});

it.each(FORMS)("$name --help 中英文各用各的语言，写出 $route，不贴标签也不发请求", async ({ form, route }) => {
  const { env, hcLog } = await terminalWithFakeHc();
  const zh = await runCli([...form, "--help"], { env });
  const en = await runCli([...form, "--help"], { env, lang: "en" });
  for (const run of [zh, en]) {
    expect.soft({ code: run.code, stderr: run.stderr, requests: run.requests }).toEqual({ code: 0, stderr: "", requests: [] });
    expect.soft(run.stdout.split("\n")[2]?.endsWith(route), run.stdout).toBe(true);
  }
  expect.soft(await hcLog()).toBe("");
  expect.soft(zh.stdout.split("\n")[1]).toMatch(HAN);
  expect.soft(en.stdout.split("\n")[1]).toMatch(/^\P{Script=Han}+$/u);
});

it.each(BAD_INPUTS)("$name $shown 在本地按统一格式报 $field 有错，不贴标签也不发请求", async ({ form, args, field }) => {
  const { env, hcLog } = await terminalWithFakeHc();
  const run = await runCli([...form, ...args], { env });
  expect.soft(await hcLog()).toBe("");
  expect.soft(run.requests).toEqual([]);
  expect.soft(failureOf(run)).toEqual(invalidOption(field));
});

it.each([
  { argv: ["work-group", "frobnicate"], command: "work-group frobnicate" },
  { argv: ["frobnicate"], command: "frobnicate" },
])("不认识的命令 $command 按统一格式报错并点名，不发请求", async ({ argv, command }) => {
  const run = await runCli(argv);
  expect.soft(run.requests).toEqual([]);
  expect.soft(failureOf(run)).toEqual({
    exit: 2, stdout: "", code: "INVALID_INPUT", retryable: false, detailKey: "cli.error.unknown_command", field: undefined,
  });
  expect(parseJson(run.stderr, z.object({ error: z.object({ params: z.unknown() }) })).error.params).toEqual({ command });
});

it.each([
  { argv: ["work-groups", "start", ...PROJECT, "--issue-number", "42", "--machine", "m1", "--cwd", "/srv/orca/worktrees/wg-42"], body: { projectId: "other", issueNumber: 42, machine: "m1", cwd: "/srv/orca/worktrees/wg-42" } },
  { argv: ["work-group", "start", ...PROJECT, "--issue-number", "42", "--lead-terminal-id", "m1:t1"], body: { projectId: "other", issueNumber: 42, leadTerminalId: "m1:t1" } },
  { argv: ["work-groups", "start", ...json({ projectId: "other", issueNumber: 42, leadTerminalId: "t1" })], body: { projectId: "other", issueNumber: 42, leadTerminalId: "t1" } },
  { argv: ["work-groups", "report", ...json({ groupId: GROUP, from: "t7", seq: 4, report: DECIDE })], body: { from: "t7", seq: 4, report: DECIDE } },
  { argv: ["work-group", "wait-all"], body: { timeoutSeconds: 30, includeMainAhead: true } },
  { argv: ["work-groups", "wait-all", ...json({ timeoutSeconds: 60, groupIds: [GROUP], includeMainAhead: false })], body: { timeoutSeconds: 60, groupIds: [GROUP], includeMainAhead: false } },
  { argv: ["slots", "acquire", ...SCOPE, "--holder", "t1"], body: { scope: "project:other", holder: "t1" } },
  { argv: ["slots", "release", ...SCOPE, "--holder", "t1"], body: { scope: "project:other", holder: "t1" } },
])("可选参数的其他给法也照契约字段名发送：$argv", async ({ argv, body }) => {
  const row = FORMS.find((candidate) => candidate.name === argv.slice(0, 2).join(" "));
  const endpoint = endpointOf(row?.route ?? "");
  const run = await runCli(argv, { replies: { [endpoint]: row?.reply } });
  expect.soft({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
  expect.soft(run.requests.map((seen) => [seen.endpoint, seen.body])).toEqual([[endpoint, body]]);
  expect(parseJson(run.stdout, z.unknown())).toEqual(row?.reply);
});

it.each([
  { language: "中文", options: {}, summary: HAN },
  { language: "英文", options: { lang: "en" as const }, summary: /^\P{Script=Han}+$/u },
])("orca --help（$language）列出表里全部命令，摘要用同一种语言", async ({ options, summary }) => {
  const run = await runCli(["--help"], options);
  expect.soft({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
  const lines = run.stdout.split("\n");
  for (const { forms } of COMMANDS) {
    const line = lines.find((candidate) => candidate.startsWith(`  ${forms[0]?.join(" ") ?? ""} `)) ?? "";
    expect.soft(line.slice(line.lastIndexOf("  ") + 2), forms[0]?.join(" ")).toMatch(summary);
  }
});
