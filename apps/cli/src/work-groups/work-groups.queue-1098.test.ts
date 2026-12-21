// 验收测试：#1098 标准 4——完整命令行 `orca work-groups queue` / `orca work-group queue` 改编排队列。
// 只经公开入口（contract / listContractProcedures / generateCliCommands / routeCliArgv / runOrcaCli）测外面看得到的行为，
// 不起子进程，后台用 fetchImpl 假替身（收到重复或空队列时像真后台一样回 400 INVALID_INPUT），ORCA_HOME 指到临时目录。
// 最小约定：契约 workGroups.setQueue = POST /work-groups/{groupId}/queue，入参 { groupId, issues: number[] }；
// 命令行用契约生成命令的通用写法 `--group-id <组号> --input-json '{"issues":[...]}'` 传参。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllErrorCodeSchema, contract, listContractProcedures, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_CLI_ALIASES, createDefaultCliDeps, generateCliCommands, routeCliArgv, runOrcaCli } from "../index.ts";

const GROUP = "wg-1098-abc123";
const TOKEN = "owner_token_10981098109810981098109810981098";
const QUEUE_PATH = `/api/work-groups/${GROUP}/queue`;
const QUEUE_OUTPUT = { groupId: GROUP, issueNumber: 101, issueQueue: [101, 102, 103], completedIssues: [], leadName: "lead-1098 #101" };
const CliMetaSchema = z.object({ cli: z.object({ exposeToAiCli: z.boolean() }) });
const QueueBodySchema = z.looseObject({ issues: z.array(z.number()) });
const FailureSchema = z.object({ error: z.looseObject({ code: AllErrorCodeSchema, detailKey: z.string().optional() }) });

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

const homes: string[] = [];
afterEach(async () => {
  for (const dir of homes.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** 假后台：只认改队列接口；重复或空队列回 400 INVALID_INPUT，其余回 QUEUE_OUTPUT。 */
async function fakeBackend(request: Request, seen: SeenRequest[]): Promise<Response> {
  const body = await request.text();
  const path = new URL(request.url).pathname;
  seen.push({ method: request.method, path, body });
  if (request.method !== "POST" || path !== QUEUE_PATH) return Response.json({ code: "NOT_FOUND" }, { status: 404 });
  const issues = QueueBodySchema.safeParse(parseJson(body, z.unknown())).data?.issues ?? [];
  const valid = issues.length > 0 && new Set(issues).size === issues.length;
  return valid
    ? Response.json(QUEUE_OUTPUT)
    : Response.json({ code: "INVALID_INPUT", message: "issues must be a non-empty list without duplicates" }, { status: 400 });
}

async function orca(argv: readonly string[]): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string; readonly seen: readonly SeenRequest[] }> {
  const home = await mkdtemp(join(tmpdir(), "orca-1098-cli-"));
  homes.push(home);
  await mkdir(join(home, "config"), { recursive: true });
  await mkdir(join(home, "home"), { recursive: true });
  await writeFile(join(home, "config", "owner-credential.json"), `${JSON.stringify({ token: TOKEN })}\n`, { mode: 0o600 });
  const seen: SeenRequest[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runOrcaCli(argv, createDefaultCliDeps({
    env: { ORCA_HOME: home, HC_SESSION: "orca-1098-unit-session" },
    homeDir: join(home, "home"),
    realHomeDir: join(home, "home"),
    fetchImpl: (request) => fakeBackend(request, seen),
    writeStdout: (text) => { stdout.push(text); },
    writeStderr: (text) => { stderr.push(text); },
  }));
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), seen };
}

function queueArgv(form: "work-groups" | "work-group", issues: readonly number[]): string[] {
  return [form, "queue", "--group-id", GROUP, "--input-json", JSON.stringify({ issues })];
}

it("#1098 标准4：契约有 workGroups.setQueue（POST /work-groups/{groupId}/queue）且开放给 AI 命令行，work-groups queue 与 work-group queue 都路由到它", () => {
  const entry = listContractProcedures(contract).find((e) => e.keyPath === "workGroups.setQueue");
  expect(entry, "contract 应有 workGroups.setQueue").toBeDefined();
  expect(CliMetaSchema.parse(entry?.procedure["~orpc"].meta).cli.exposeToAiCli).toBe(true);
  const commands = generateCliCommands(contract, { aliases: DEFAULT_CLI_ALIASES });
  const command = commands.find((c) => c.keyPath === "workGroups.setQueue");
  expect([command?.method, command?.httpPath]).toEqual(["POST", "/work-groups/{groupId}/queue"]);
  for (const form of ["work-groups", "work-group"]) {
    const routed = routeCliArgv([form, "queue", "--group-id", GROUP], commands);
    expect({ form, keyPath: routed.ok && routed.match.kind === "generated" ? routed.match.command.keyPath : null })
      .toEqual({ form, keyPath: "workGroups.setQueue" });
  }
});

it("#1098 标准4：orca work-groups queue 与 orca work-group queue 各发一次 POST /api/work-groups/{groupId}/queue，请求体带 issues，输出后台返回的 JSON", async () => {
  for (const form of ["work-groups", "work-group"] as const) {
    const run = await orca(queueArgv(form, [101, 102, 103]));
    expect({ form, code: run.code, stderr: run.stderr, seen: run.seen.map((r) => `${r.method} ${r.path}`) })
      .toEqual({ form, code: 0, stderr: "", seen: [`POST ${QUEUE_PATH}`] });
    expect(parseJson(run.seen[0]?.body ?? "", z.unknown())).toMatchObject({ issues: [101, 102, 103] });
    expect(parseJson(run.stdout, z.unknown())).toEqual(QUEUE_OUTPUT);
  }
});

it("#1098 标准4：orca work-group(s) queue 遇重复单号或空队列按统一错误格式以 INVALID_INPUT 非 0 退出", async () => {
  for (const form of ["work-groups", "work-group"] as const) {
    for (const issues of [[101, 102, 101], []]) {
      const run = await orca(queueArgv(form, issues));
      expect({ form, issues, failed: run.code !== 0, stdout: run.stdout }).toEqual({ form, issues, failed: true, stdout: "" });
      const failure = parseJson(run.stderr, FailureSchema).error;
      expect({ form, issues, code: failure.code, unknownCommand: failure.detailKey === "cli.error.unknown_command" })
        .toEqual({ form, issues, code: "INVALID_INPUT", unknownCommand: false });
    }
  }
});

it("#1098 标准4：orca work-groups queue --help 与 orca work-group queue --help 退出 0、写出接口路径且不发请求", async () => {
  for (const form of ["work-groups", "work-group"]) {
    const run = await orca([form, "queue", "--help"]);
    expect({ form, code: run.code, stderr: run.stderr, seen: run.seen }).toEqual({ form, code: 0, stderr: "", seen: [] });
    expect(run.stdout).toContain("/work-groups/{groupId}/queue");
  }
});
