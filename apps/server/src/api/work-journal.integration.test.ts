// 验收测试：#1351 流水账真起后台走通一遍：甲组的 AI 用瘦命令行记一笔、查得到，查乙组被拒，看板事件流多一条不带原文的；
// 交办人用完整命令也能记、能查。规则和边界在 work-journal-write.test.ts、journal.part.test.ts 里测，这里不重测。
// 后台用假 herdr-core；ORCA_TAILSCALE_BIN 指到假命令，碰不到这台机器上真的 Tailscale。命令的 HOME、ORCA_HOME 都是临时目录。
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { startServer, type RunningServer } from "../index.ts";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";
import { BoardStream } from "../testing/project-other-group-upgrade-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { PROJECT_ID, call, okJson } from "../testing/work-groups-805-test-fixture.ts";
import { roleToken } from "../testing/work-groups-855-test-fixture.ts";

const FULL_CLI = resolve(import.meta.dirname, "../../../cli/src/bin.ts");
const SECRET_NOTE = "只有自己人看的原文";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function boot(root: string): Promise<RunningServer> {
  const home = join(root, "home");
  const tailscale = join(root, "fake-tailscale");
  writeFileSync(tailscale, `#!/bin/sh\nprintf '%s\\n' '{"BackendState":"Stopped"}'\n`, "utf8");
  chmodSync(tailscale, 0o755);
  const core = new FakeWorkGroupCore(root);
  await core.addTerminal("m1:t1");
  await core.addTerminal("m1:t2");
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscale }, homeDir: home },
    boardDistDir: "", herdrClient: core.client, herdrDispatch: core.dispatch, sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) },
  });
  cleanups.push(() => server.stop());
  return server;
}

async function startGroup(server: RunningServer, issueNumber: number, leadTerminalId: string): Promise<string> {
  const body = okJson(await call(server, "POST", "/work-groups", { projectId: PROJECT_ID, issueNumber, leadTerminalId }), "workGroups.start");
  return z.looseObject({ groupId: z.string() }).parse(body).groupId;
}

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly output: string;
}
type Cli = (...args: readonly string[]) => Promise<CliRun>;

const runner = (script: string, env: Readonly<Record<string, string>>): Cli => (...args) =>
  new Promise((done) => {
    execFile(process.execPath, [script, ...args], { env, timeout: 4_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : 1, stdout, output: `${stdout}${stderr}` });
    });
  });

/** 投放给角色的那份单文件命令，带 `groupId` 组的角色凭证。 */
function thinCli(root: string, server: RunningServer, groupId: string): Cli {
  const script = join(root, "orca");
  const tokenFile = join(root, "token.json");
  const apiUrl = `${server.baseUrl}/api`;
  writeFileSync(script, buildThinOrcaCliScript(), { mode: 0o700 });
  writeFileSync(tokenFile, JSON.stringify({ token: roleToken(server, "worker", groupId), backendUrl: apiUrl }), { mode: 0o600 });
  return runner(script, { PATH: "/usr/bin:/bin", HOME: root, ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: apiUrl, ORCA_WORK_GROUP_ID: groupId });
}

function ownerCli(root: string, server: RunningServer): Cli {
  const home = join(root, "cli-home");
  mkdirSync(join(home, "config"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config", "owner-credential.json"), `${JSON.stringify({ token: server.ownerToken })}\n`, { mode: 0o600 });
  return runner(FULL_CLI, { PATH: "/usr/bin:/bin", HOME: home, ORCA_HOME: home, ORCA_URL: server.baseUrl, HC_SESSION: "orca-journal-cli-isolated" });
}

const NotedSchema = z.looseObject({ duplicate: z.boolean(), entry: z.looseObject({ groupId: z.string(), note: z.string() }) });
const ListedSchema = z.looseObject({ entries: z.array(z.looseObject({ note: z.string().nullable() })), unrecordedCount: z.number() });

function okOutput<T>(run: CliRun, schema: z.ZodType<T>): T {
  expect(run.code, run.output).toBe(0);
  return parseJson(run.stdout, schema);
}

it("甲组的 AI 记一笔、查得到、查乙组被拒，事件流多一条不带原文的；交办人用完整命令也能记和查", async () => {
  const root = mkdtempSync(join(tmpdir(), "orca-work-journal-api-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); });
  const server = await boot(root);
  const groupA = await startGroup(server, 101, "m1:t1");
  const groupB = await startGroup(server, 102, "m1:t2");
  const stream = await BoardStream.open(server, null);
  cleanups.push(() => { stream.close(); });
  const thin = thinCli(root, server, groupA);
  const query = (issue: number): string[] => ["journal", "list-by-issue", "--project-id", PROJECT_ID, "--issue", String(issue)];

  const noteArgs = ["journal", "note", "--kind", "mistake", "--issue", "101", "--note", SECRET_NOTE];
  expect(okOutput(await thin(...noteArgs), NotedSchema), "请求编号由命令自己生成").toMatchObject({ duplicate: false, entry: { groupId: groupA, note: SECRET_NOTE } });
  const requestId = randomUUID();
  const sent = okOutput(await thin(...noteArgs, "--request-id", requestId), NotedSchema);
  const resent = okOutput(await thin(...noteArgs, "--request-id", requestId), NotedSchema);
  expect([sent.duplicate, resent], "拿同一个请求编号重发").toEqual([false, { ...sent, duplicate: true }]);
  const [listed, denied] = await Promise.all([thin(...query(101)), thin(...query(102), "--group-id", groupB)]);
  const notes = okOutput(listed, ListedSchema).entries.map((entry) => entry.note);
  expect(notes.filter((text) => text === SECRET_NOTE)).toHaveLength(2);
  expect(denied.code).not.toBe(0);
  expect(denied.output).toContain("FORBIDDEN");

  await vi.waitFor(() => {
    const changed = stream.frames.filter((frame) => JSON.stringify(frame).includes("journal_changed"));
    const expected = { kind: "journal_changed", projectId: PROJECT_ID, issue: 101 };
    expect(changed.map((frame) => frame.data)).toMatchObject([expected, expected]);
  }, { timeout: 2_000, interval: 20 });
  expect(JSON.stringify(stream.frames)).not.toContain(SECRET_NOTE);

  const owner = ownerCli(root, server);
  okOutput(await owner("journal", "note", "--kind", "rework_reason", "--issue", "102", "--note", "接口改了", "--group-id", groupB), NotedSchema);
  expect(okOutput(await owner(...query(102)), ListedSchema).entries.map((entry) => entry.note)).toContain("接口改了");
});
