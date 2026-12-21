// #1047 验收（标准 1–4）：`orca side wait` 等旁活结论文件写完再醒。
// 只经公开入口 runOrcaCli 测外面看得到的行为：结论文件是 mkdtemp 临时目录里的真文件，后台用 fetchImpl 假替身，不起子进程。
// 「等待期间没醒」不靠固定睡眠：在同一文件上并行起一条 1 秒超时的「探针」等待，探针按超时结束时，
// 被测等待必须仍未返回；随后再写入结束记号，看被测等待是否醒来。
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../index.ts";

const MARKER = "REVIEW-DONE";
const TITLE = "审查结论：旁活等待引擎可以合入";
const HALF_BODY = `${TITLE}\n\n**结论。**后文还没写完`;
const FULL_BODY = `${HALF_BODY}\n\n${MARKER}\n`;
const OWNER_TOKEN = "owner_token_10471047aaaabbbbccccddddeeeeffff";
const STOPPED_TERMINAL_ID = "m1:side-1047";
const FAST_POLL: readonly string[] = ["--poll-ms", "100"];
const WAIT_OPTIONS: readonly string[] = [
  "--file", "--marker", "--timeout-seconds", "--poll-ms", "--terminal-id", "--since-ms",
];
const HAN = /\p{Script=Han}/u;
// 后台在线终端列表里没有这条旁活终端：即「关联旁活终端已停止」。
const AGENTS_WITHOUT_SIDE_TERMINAL = { serverTime: "2026-12-20T00:00:00.000Z", latestSeq: 0, projects: [] };

interface CliRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly requests: readonly string[];
}
interface StartedCli {
  readonly done: Promise<CliRun>;
  readonly settled: () => boolean;
}
interface Workspace {
  readonly orcaHome: string;
  readonly file: string;
}

const cleanups: Array<() => Promise<void>> = [];
const timedRuns: Array<Promise<CliRun>> = [];
afterEach(async () => {
  await Promise.allSettled(timedRuns.splice(0));
  for (const fn of cleanups.splice(0)) await fn();
});

async function makeWorkspace(): Promise<Workspace> {
  const orcaHome = await mkdtemp(join(tmpdir(), "orca-1047-side-"));
  cleanups.push(() => rm(orcaHome, { recursive: true, force: true }));
  for (const sub of ["config", "home", "work"]) await mkdir(join(orcaHome, sub), { recursive: true });
  const credential = `${JSON.stringify({ token: OWNER_TOKEN })}\n`;
  await writeFile(join(orcaHome, "config", "owner-credential.json"), credential, { mode: 0o600 });
  return { orcaHome, file: join(orcaHome, "work", "side-review.md") };
}

function jsonResponse(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function fakeBackend(seen: string[]): (request: Request) => Promise<Response> {
  return (request) => {
    const path = new URL(request.url).pathname.replace(/^\/api(?=\/)/u, "");
    seen.push(`${request.method} ${path}`);
    const isAgentList = request.method === "GET" && path === "/agents";
    return Promise.resolve(
      isAgentList ? jsonResponse(AGENTS_WITHOUT_SIDE_TERMINAL, 200) : jsonResponse({ code: "NOT_FOUND" }, 404),
    );
  };
}

// timed=true 的调用带有限的 --timeout-seconds，测完统一等它收尾，免得残留轮询碰到已删的临时目录。
function startCli(ws: Workspace, argv: readonly string[], lang = "zh-CN", timed = true): StartedCli {
  const out: string[] = [];
  const err: string[] = [];
  const requests: string[] = [];
  let settled = false;
  const deps = createDefaultCliDeps({
    env: { ORCA_HOME: ws.orcaHome, ORCA_LANG: lang },
    homeDir: join(ws.orcaHome, "home"),
    realHomeDir: join(ws.orcaHome, "home"),
    fetchImpl: fakeBackend(requests),
    writeStdout: (t) => { out.push(t); },
    writeStderr: (t) => { err.push(t); },
  });
  const done = runOrcaCli(argv, deps).then((code): CliRun => {
    settled = true;
    return { code, stdout: out.join(""), stderr: err.join(""), requests };
  });
  if (timed) timedRuns.push(done);
  return { done, settled: () => settled };
}

function collectReasons(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(collectReasons);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) =>
    key === "reason" && typeof inner === "string" ? [inner] : collectReasons(inner),
  );
}

// stderr 统一错误 JSON 里所有名为 reason 的字段（不限定嵌在哪一层）。
function stderrReasons(run: CliRun): string[] {
  return collectReasons(parseJson(run.stderr, z.unknown()));
}

function expectTimedOut(run: CliRun): void {
  expect({ code: run.code, stdout: run.stdout, stderr: run.stderr }).not.toMatchObject({ code: 0 });
  expect(stderrReasons(run)).toContain("timeout");
}

function expectCompleted(run: CliRun): void {
  expect({ code: run.code, stderr: run.stderr }).toMatchObject({ code: 0 });
  expect(parseJson(run.stdout, z.unknown())).toMatchObject({ status: "completed", firstLine: TITLE });
}

it("#1047 标准1：开始等待前已写好、末尾带 REVIEW-DONE 的旧文件（mtime < sinceMs）不算完成，有新写入后才完成", async () => {
  const ws = await makeWorkspace();
  await writeFile(ws.file, FULL_BODY);
  const oldSeconds = (Date.now() - 60_000) / 1000;
  await utimes(ws.file, oldSeconds, oldSeconds);
  const sinceMs = Date.now();

  const waiting = startCli(ws, ["side", "wait", ws.file, "--timeout-seconds", "3", ...FAST_POLL]);
  const probe = await startCli(ws, [
    "side", "wait", "--file", ws.file, "--since-ms", String(sinceMs), "--timeout-seconds", "1", ...FAST_POLL,
  ]).done;
  expectTimedOut(probe);
  expect({ waitingReturnedOnOldFile: waiting.settled() }).toEqual({ waitingReturnedOnOldFile: false });

  await writeFile(ws.file, FULL_BODY);
  expectCompleted(await waiting.done);
});

it("#1047 标准2：异步先写半截正文（含 **结论。**后文）时不醒，追加末尾 REVIEW-DONE 后立即退出 0，stdout 含 completed 与首行标题", async () => {
  const ws = await makeWorkspace();
  const waiting = startCli(ws, ["side", "wait", ws.file, "--timeout-seconds", "3", ...FAST_POLL]);
  const probe = startCli(ws, ["side", "wait", ws.file, "--timeout-seconds", "1", ...FAST_POLL]);
  await writeFile(ws.file, HALF_BODY);

  expectTimedOut(await probe.done);
  expect({ waitingReturnedOnHalfBody: waiting.settled() }).toEqual({ waitingReturnedOnHalfBody: false });

  const appendedAt = performance.now();
  await appendFile(ws.file, `\n\n${MARKER}\n`);
  const run = await waiting.done;
  const wokeAfterMs = performance.now() - appendedAt;
  expectCompleted(run);
  expect(wokeAfterMs).toBeLessThan(1_000);
});

it("#1047 标准3：超时与「关联旁活终端已停止但文件未写完」返回不同的非 0 退出码，stderr 分别标明 timeout 与 stopped_incomplete", async () => {
  const ws = await makeWorkspace();
  const sinceMs = Date.now() - 5_000;
  await writeFile(ws.file, HALF_BODY);
  const common = ["side", "wait", ws.file, "--since-ms", String(sinceMs), ...FAST_POLL];

  const [timedOut, stopped] = await Promise.all([
    startCli(ws, [...common, "--timeout-seconds", "1"]).done,
    startCli(ws, [...common, "--timeout-seconds", "3", "--terminal-id", STOPPED_TERMINAL_ID]).done,
  ]);

  expectTimedOut(timedOut);
  expect({ code: stopped.code, stderr: stopped.stderr, requests: stopped.requests }).not.toMatchObject({ code: 0 });
  expect(stderrReasons(stopped)).toContain("stopped_incomplete");
  expect(stopped.code).not.toBe(timedOut.code);
});

it("#1047 标准4：orca side --help 与 orca side wait --help 中英文都退出 0，side 列出 wait，side wait 列出全部选项", async () => {
  const ws = await makeWorkspace();
  for (const lang of ["zh-CN", "en"]) {
    const group = await startCli(ws, ["side", "--help"], lang).done;
    const wait = await startCli(ws, ["side", "wait", "--help"], lang).done;
    expect({ lang, codes: [group.code, wait.code], stderr: group.stderr + wait.stderr })
      .toMatchObject({ lang, codes: [0, 0] });
    expect(group.stdout).toMatch(/\bwait\b/u);
    expect({ lang, missingOptions: WAIT_OPTIONS.filter((o) => !wait.stdout.includes(o)) })
      .toEqual({ lang, missingOptions: [] });
    const isZh = lang === "zh-CN";
    expect({ lang, han: [HAN.test(group.stdout), HAN.test(wait.stdout)] }).toEqual({ lang, han: [isZh, isZh] });
  }
});

it("#1047 标准4：缺文件路径或非法 --timeout-seconds 退出码 2", async () => {
  const ws = await makeWorkspace();
  await writeFile(ws.file, FULL_BODY);
  // 先确认 side wait 命令存在，排除「未知命令」同样退 2 造成的假通过。
  const help = await startCli(ws, ["side", "wait", "--help"]).done;
  expect({ helpCode: help.code, stderr: help.stderr }).toMatchObject({ helpCode: 0 });

  const bad: readonly (readonly string[])[] = [
    ["side", "wait"],
    ["side", "wait", "--marker", MARKER],
    ["side", "wait", ws.file, "--timeout-seconds", "abc"],
    ["side", "wait", "--file", ws.file, "--timeout-seconds=-5"],
  ];
  for (const argv of bad) {
    const run = await startCli(ws, argv, "zh-CN", false).done;
    expect({ argv, code: run.code }).toEqual({ argv, code: 2 });
  }
});
