// 字段上带 x-orca-cli-generate 记号的参数由命令自己生成：不带也能发，失败时把用过的编号印出来，好照原样重发。
// 只经公开入口 runOrcaCli 测，拿第一个用到它的命令 orca journal note 当例子；后台用 fetchImpl 替身，主目录都在临时目录。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contract, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../index.ts";

const OWNER_TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
const GIVEN_ID = "3f2b8c1e-5d4a-4e6f-9a7b-0c1d2e3f4a5b";
const NOTE = ["journal", "note", "--kind", "mistake", "--issue", "101", "--note", "忘了跑类型检查", "--group-id", "wg-101-abc123"];
const SentSchema = z.looseObject({ requestId: z.uuid() });
const FailureSchema = z.looseObject({ error: z.looseObject({ code: z.string() }) });

type Backend = "ok" | "unavailable" | "unreachable";

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly sentIds: readonly string[];
}

const homes: string[] = [];
afterEach(async () => {
  for (const dir of homes.splice(0)) await rm(dir, { recursive: true, force: true });
});

function reply(backend: Backend): Response {
  if (backend === "unreachable") throw new TypeError("fetch failed");
  const headers = { "content-type": "application/json" };
  if (backend === "ok") return new Response(JSON.stringify({ duplicate: false }), { status: 200, headers });
  const data = { params: {}, retryable: true, aiHint: "retry_with_backoff" };
  return new Response(
    JSON.stringify({ defined: false, code: "BACKEND_UNAVAILABLE", status: 503, message: "not stored", data }),
    { status: 503, headers },
  );
}

async function runCli(argv: readonly string[], backend: Backend = "ok", lang = "zh"): Promise<CliRun> {
  const dir = await mkdtemp(join(tmpdir(), "orca-generated-option-"));
  homes.push(dir);
  await mkdir(join(dir, "config"), { recursive: true });
  await writeFile(join(dir, "config", "owner-credential.json"), `${JSON.stringify({ token: OWNER_TOKEN })}\n`, { mode: 0o600 });
  const out: string[] = [];
  const err: string[] = [];
  const sentIds: string[] = [];
  const code = await runOrcaCli(argv, createDefaultCliDeps({
    env: { ORCA_HOME: dir, ORCA_LANG: lang },
    homeDir: dir,
    realHomeDir: dir,
    fetchImpl: async (request) => {
      sentIds.push(parseJson(await request.clone().text(), SentSchema).requestId);
      return reply(backend);
    },
    writeStdout: (text) => { out.push(text); },
    writeStderr: (text) => { err.push(text); },
  }));
  return { code, stdout: out.join(""), stderr: err.join(""), sentIds };
}

/** 失败输出 = 一行提示 + 原来的报错 JSON。 */
function splitFailure(stderr: string): { readonly hint: string; readonly errorCode: string } {
  const end = stderr.indexOf("\n");
  return { hint: stderr.slice(0, end), errorCode: parseJson(stderr.slice(end + 1), FailureSchema).error.code };
}

it("不带 --request-id：命令自己生成一个 UUID 发出去，每次都不同；成功时错误输出是空的", async () => {
  const first = await runCli(NOTE);
  const second = await runCli(NOTE);

  expect(first).toMatchObject({ code: 0, stderr: "" });
  expect(second).toMatchObject({ code: 0, stderr: "" });
  expect(first.sentIds).toHaveLength(1);
  expect(second.sentIds).toHaveLength(1);
  expect(first.sentIds).not.toEqual(second.sentIds);
});

it.each([
  { flag: "--request-id", value: GIVEN_ID },
  { flag: "--input-json", value: JSON.stringify({ requestId: GIVEN_ID }) },
])("用 $flag 带了编号就用带的，失败也不多印", async ({ flag, value }) => {
  const extra = [flag, value];
  expect(await runCli([...NOTE, ...extra])).toMatchObject({ code: 0, sentIds: [GIVEN_ID] });

  const failed = await runCli([...NOTE, ...extra], "unavailable");
  expect(failed.sentIds).toEqual([GIVEN_ID]);
  expect(parseJson(failed.stderr, FailureSchema).error.code).toBe("BACKEND_UNAVAILABLE");
});

it("带的编号不是 UUID：照旧报错，不偷偷换成自己生成的", async () => {
  const run = await runCli([...NOTE, "--request-id", "abc"]);
  expect(run.code).not.toBe(0);
  expect(run.sentIds).toEqual([]);
  expect(parseJson(run.stderr, FailureSchema).error.code).toBe("INVALID_INPUT");
});

it.each([
  ["zh", "unavailable", "用这个编号重发"],
  ["zh", "unreachable", "用这个编号重发"],
  ["en", "unavailable", "Resend with this ID"],
] as const)("%s，后台 %s：错误输出先多一行编号，照它重发是同一个编号", async (lang, backend, words) => {
  const failed = await runCli(NOTE, backend, lang);
  const { hint, errorCode } = splitFailure(failed.stderr);

  expect(failed.code).not.toBe(0);
  expect(failed.stdout).toBe("");
  expect(errorCode).toBe("BACKEND_UNAVAILABLE");
  expect(failed.sentIds).toHaveLength(1);
  const flags = `--request-id ${String(failed.sentIds[0])}`;
  expect(hint).toContain(words);
  expect(hint.endsWith(flags)).toBe(true);

  const resent = await runCli([...NOTE, ...flags.split(" ")]);
  expect(resent.sentIds).toEqual(failed.sentIds);
});

it("没发出去就失败（少填了别的参数）：不印编号", async () => {
  const run = await runCli(["journal", "note", "--kind", "mistake", "--issue", "101"]);
  expect(run.sentIds).toEqual([]);
  expect(parseJson(run.stderr, FailureSchema).error.code).toBe("INVALID_INPUT");
});

it("帮助里标成可选；后台照旧要求必填", async () => {
  const help = await runCli(["journal", "note", "--help"]);
  expect(help.stdout).toContain("--request-id <string> (可选)");

  const input = contract.journal.note["~orpc"].inputSchema;
  const body = { kind: "mistake", issue: 101, note: "忘了跑类型检查" };
  expect(input?.safeParse(body).success).toBe(false);
  expect(input?.safeParse({ ...body, requestId: GIVEN_ID }).success).toBe(true);
});
