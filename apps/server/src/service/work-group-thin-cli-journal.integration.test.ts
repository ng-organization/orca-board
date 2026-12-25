// 瘦命令行的 orca journal：真跑 buildThinOrcaCliScript() 生成的脚本，后台换成只记请求的本机小服务。
// 参数跟契约字段一一对得上、不认识的参数报错、记一笔自己生成请求编号、失败时把编号印出来。
import { execFile } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contract, parseJson } from "@orca-board/contract";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { JOURNAL_COMMAND_FLAGS } from "./work-group-thin-cli-journal.ts";
import { buildThinOrcaCliScript } from "./work-group-thin-cli.ts";

const REQUEST_ID = "3f2b8c1e-5d4a-4e6f-9a7b-0c1d2e3f4a5b";
const GROUP = "wg-101-abc123";
const COMMIT = "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d";
const NOTE = ["journal", "note", "--kind", "mistake", "--issue", "101", "--note", "忘了跑类型检查"];
const NoteBodySchema = z.looseObject({ requestId: z.uuid() });

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function recorder(seen: Seen[], status: number): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(status, { "content-type": "application/json" }).end('{"ok":true}');
    });
  });
  await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
  onTestFinished(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => { done(); }); }));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("本机小服务没有端口");
  return `http://127.0.0.1:${String(address.port)}`;
}

async function thinCli(status = 200) {
  const root = mkdtempSync(join(tmpdir(), "orca-thin-journal-"));
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); });
  const seen: Seen[] = [];
  const url = await recorder(seen, status);
  const script = join(root, "orca");
  const tokenFile = join(root, "token.json");
  const scriptTmp = `${script}.${String(process.pid)}.tmp`;
  writeFileSync(scriptTmp, buildThinOrcaCliScript(), { mode: 0o700 });
  renameSync(scriptTmp, script);
  writeFileSync(tokenFile, JSON.stringify({ token: "tok-test", backendUrl: url }), { mode: 0o600 });
  const env = { PATH: "/usr/bin:/bin", HOME: root, ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: url, ORCA_WORK_GROUP_ID: GROUP };
  const run = (args: readonly string[]): Promise<Run> => new Promise((done) => {
    execFile(process.execPath, [script, ...args], { env, timeout: 4_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout, stderr });
    });
  });
  return { seen, run };
}

const sentId = (seen: readonly Seen[], index = 0): string => parseJson(seen[index]?.body ?? "", NoteBodySchema).requestId;

const PROCEDURES = {
  note: contract.journal.note,
  "list-by-issue": contract.journal.listByIssue,
  "list-by-time": contract.journal.listByTime,
  "list-open": contract.journal.listOpen,
} as const;

it("四个命令认的参数跟契约里的字段一一对得上", () => {
  const fromContract = Object.fromEntries(Object.entries(PROCEDURES).map(([command, procedure]) => {
    const fields = Object.keys(procedure["~orpc"].inputSchema?.shape ?? {});
    return [command, fields.map((field) => field.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)).sort()];
  }));
  const fromCommand = Object.fromEntries(Object.entries(JOURNAL_COMMAND_FLAGS).map(([command, flags]) => [command, [...flags].sort()]));

  expect(Object.keys(fromContract).sort(), "契约里的命令都有").toEqual(Object.keys(JOURNAL_COMMAND_FLAGS).sort());
  expect(Object.keys(contract.journal), "契约加了命令，瘦命令行也要加").toHaveLength(Object.keys(PROCEDURES).length);
  expect(fromCommand).toEqual(fromContract);
});

it("记一笔：每个参数都原样发出去，单号是数字", async () => {
  const { seen, run } = await thinCli();
  const result = await run([
    "journal", "note", "--kind", "review_passed", "--issue", "101", "--note", "看过没问题", "--request-id", REQUEST_ID,
    "--review-terminal-id", "m2:t_9", "--commit", COMMIT, "--group-id", GROUP, "--json",
  ]);

  expect(result).toEqual({ code: 0, stdout: '{"ok":true}\n', stderr: "" });
  expect(seen).toMatchObject([{ method: "POST", path: "/journal/note" }]);
  expect(parseJson(seen[0]?.body ?? "", z.unknown())).toEqual({
    kind: "review_passed", issue: 101, note: "看过没问题", requestId: REQUEST_ID, reviewTerminalId: "m2:t_9", commit: COMMIT, groupId: GROUP,
  });
});

it("三个查询：参数都进查询串，类型可以给几个", async () => {
  const { seen, run } = await thinCli();
  const [from, to] = ["2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z"];
  const project = ["--project-id", "repo:0123456789abcdef"];
  await run(["journal", "list-by-issue", ...project, "--issue", "101", "--kinds", "merged", "--kinds", "mistake", "--group-id", GROUP]);
  await run(["journal", "list-by-time", "--from", from, "--to", to, "--kinds", "merged", ...project]);
  await run(["journal", "list-open", ...project]);

  const asked = seen.map(({ method, path }) => {
    const url = new URL(path, "http://127.0.0.1");
    return [method, url.pathname, [...url.searchParams]];
  });
  const projectId = ["projectId", "repo:0123456789abcdef"];
  expect(asked).toEqual([
    ["GET", "/journal/by-issue", [projectId, ["issue", "101"], ["kinds[]", "merged"], ["kinds[]", "mistake"], ["groupId", GROUP]]],
    ["GET", "/journal/by-time", [["from", from], ["to", to], ["kinds[]", "merged"], projectId]],
    ["GET", "/journal/open", [projectId]],
  ]);
});

it("不认识的参数、多余的字、不是数字的单号：写明是哪个，不发请求，也不印编号", async () => {
  const { seen, run } = await thinCli();
  const unknownFlags = await Promise.all(Object.keys(JOURNAL_COMMAND_FLAGS).map((command) => run(["journal", command, "--nope", "1"])));
  for (const result of unknownFlags) expect(result).toEqual({ code: 1, stdout: "", stderr: "Unknown flag: --nope\n" });
  expect(await run([...NOTE, "多余"])).toEqual({ code: 1, stdout: "", stderr: "Unexpected argument: 多余\n" });
  expect(await run(["journal", "note", "--issue", "abc"])).toEqual({ code: 1, stdout: "", stderr: "Invalid positive integer for --issue: abc\n" });
  expect(seen).toEqual([]);
});

it("不带请求编号：自己生成，每次都不同；成功时不印", async () => {
  const { seen, run } = await thinCli();
  expect(await run(NOTE)).toMatchObject({ code: 0, stderr: "" });
  expect(await run(NOTE)).toMatchObject({ code: 0, stderr: "" });
  expect(sentId(seen, 0)).not.toBe(sentId(seen, 1));
});

it("后台没存上：多印一行自动生成的编号；编号是自己带的就不印", async () => {
  const { seen, run } = await thinCli(503);
  const failed = await run(NOTE);
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain("HTTP 503");
  expect(failed.stderr.endsWith(`\nResend with this ID: --request-id ${sentId(seen)}\n`)).toBe(true);

  const given = await run([...NOTE, "--request-id", REQUEST_ID]);
  expect(given.code).toBe(1);
  expect(given.stderr).not.toContain("Resend");
});
