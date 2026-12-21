// #1056 验收测试（#1007 子单 3）标准 5（兼标准 2 的退出码）：`orca work-groups merge` 与单数别名 `orca work-group merge`。
// 只经公开入口 runOrcaCli / createDefaultCliDeps 测；后台用 fetchImpl 假替身，ORCA_HOME 与 home 都在临时目录。
//
// 对接口 / 选项的最小约定（工人照此接）：
// - 契约 workGroups.merge = POST /work-groups/{groupId}/merge，入参 { groupId, pr, waitMinutes?, headCommit?, wait? }；
//   DEFAULT_CLI_ALIASES 加 "workGroups.merge": [["work-group", "merge"]]。
// - 后台回 MergeWorkGroupOutput（字段按小单：groupId、prNumber、prUrl、repoSlug、headCommit、method、status、enqueued、
//   inboxSeq、failedChecks、summary）。status merged、或 wait: false 时 waiting → 打印结果、退出 0；
//   ejected / closed / timed_out → 输出带状态、摘要与 failedChecks 名称 / 链接，退出非 0。
// 假后台的回包先用 contract 导出的 MergeWorkGroupOutputSchema 校一遍（工人加了才有），确保替身与契约一致。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as contractModule from "@orca-board/contract";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../index.ts";

const GROUP = "wg-1056-abc123";
const OWNER_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
const PR_URL = "https://github.com/acme/widgets/pull/42";
const HEAD = "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d";
const FAILED = [
  { name: "typecheck-strict", conclusion: "FAILURE", url: "https://github.com/acme/widgets/actions/runs/7001/job/88" },
  { name: "ci/jenkins", conclusion: "FAILURE", url: "https://ci.example.test/jenkins/1056" },
] as const;
const FORMS: readonly (readonly string[])[] = [["work-groups", "merge"], ["work-group", "merge"]];
const MERGE_PATH = `/api/work-groups/${GROUP}/merge`;

type Status = "merged" | "waiting" | "closed" | "ejected" | "timed_out";

function mergeReply(status: Status): Readonly<Record<string, unknown>> {
  const failing = status === "ejected" || status === "closed" || status === "timed_out";
  const reply = {
    groupId: GROUP, prNumber: 42, prUrl: PR_URL, repoSlug: "acme/widgets", headCommit: HEAD, method: "merge_queue",
    status, enqueued: true, inboxSeq: 1, failedChecks: failing ? FAILED : [], summary: `PR #42 ${status} (summary-1056)`,
  };
  const schema: unknown = Reflect.get(contractModule, "MergeWorkGroupOutputSchema");
  if (schema instanceof z.ZodType) {
    const checked = schema.safeParse(reply);
    if (!checked.success) throw new Error(`#1056 测试替身与契约 MergeWorkGroupOutputSchema 不符，请对照小单字段：${checked.error.message}`);
  }
  return reply;
}

interface Recorded {
  readonly method: string;
  readonly pathname: string;
  readonly body: string;
}
interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly output: string;
  readonly requests: readonly Recorded[];
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

async function runCli(argv: readonly string[], status: Status = "merged"): Promise<CliRun> {
  const dir = await mkdtemp(join(tmpdir(), "orca-1056-cli-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "config"), { recursive: true });
  await mkdir(join(dir, "home"), { recursive: true });
  await writeFile(join(dir, "config", "owner-credential.json"), `${JSON.stringify({ token: OWNER_TOKEN })}\n`, { mode: 0o600 });
  const out: string[] = [];
  const err: string[] = [];
  const requests: Recorded[] = [];
  const fetchImpl = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    requests.push({ method: request.method, pathname, body: await request.clone().text() });
    const found = request.method === "POST" && pathname === MERGE_PATH;
    return new Response(JSON.stringify(found ? mergeReply(status) : { code: "NOT_FOUND" }), {
      status: found ? 200 : 404, headers: { "content-type": "application/json" },
    });
  };
  const code = await runOrcaCli(argv, createDefaultCliDeps({
    env: { ORCA_HOME: dir, HC_SESSION: "orca-1056-unit-session" },
    homeDir: join(dir, "home"), realHomeDir: join(dir, "home"), fetchImpl,
    writeStdout: (t) => { out.push(t); }, writeStderr: (t) => { err.push(t); },
  }));
  return { code, stdout: out.join(""), output: `${out.join("")}\n${err.join("")}`, requests };
}

const inputJson = (fields: Readonly<Record<string, unknown>> = {}): readonly string[] =>
  ["--input-json", JSON.stringify({ groupId: GROUP, pr: 42, ...fields })];

it("标准5：`orca work-groups merge` 与 `orca work-group merge` 都调 POST /api/work-groups/{groupId}/merge，带 pr 与可选入参", async () => {
  for (const form of FORMS) {
    const run = await runCli([...form, ...inputJson({ waitMinutes: 30, headCommit: HEAD, wait: true })]);
    expect({ form, code: run.code, seen: run.requests.map((r) => `${r.method} ${r.pathname}`) }).toEqual({ form, code: 0, seen: [`POST ${MERGE_PATH}`] });
    expect(parseJson(run.requests[0]?.body ?? "", z.unknown())).toMatchObject({ pr: 42, waitMinutes: 30, headCommit: HEAD, wait: true });
    expect(run.stdout).toContain('"merged"');
  }
});

it("标准5：wait: false 时后台回 waiting，两种写法都退出 0", async () => {
  for (const form of FORMS) {
    const run = await runCli([...form, ...inputJson({ wait: false })], "waiting");
    expect({ form, code: run.code }).toEqual({ form, code: 0 });
    expect(run.stdout).toContain('"waiting"');
  }
});

it.each(["ejected", "closed", "timed_out"] as const)("标准2/5：后台回 %s 时两种写法都退出非 0，输出带状态、摘要与失败检查名称和链接", async (status) => {
  for (const form of FORMS) {
    const run = await runCli([...form, ...inputJson()], status);
    expect({ form, failed: run.code !== 0 }).toEqual({ form, failed: true });
    expect(run.output).toContain(status);
    expect(run.output).toContain("summary-1056");
    for (const check of FAILED) {
      expect(run.output).toContain(check.name);
      expect(run.output).toContain(check.url);
    }
  }
});

it("标准5：`orca work-groups merge --help` 与 `orca work-group merge --help` 都退出 0、给出接口路径、不发请求", async () => {
  for (const form of FORMS) {
    const run = await runCli([...form, "--help"]);
    expect({ form, code: run.code, requests: run.requests }).toEqual({ form, code: 0, requests: [] });
    expect(run.stdout).toMatch(/\/work-groups\/\{groupId\}\/merge|\/work-groups\/.*\/merge/u);
  }
});
