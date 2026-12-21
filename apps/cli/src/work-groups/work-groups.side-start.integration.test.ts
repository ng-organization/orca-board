// #1085 验收测试（#1011 子单 3）标准 2、4：`orca side start` 起旁活，把它输出的 outputFile 交给 `orca side wait` 等结论。
// 只经公开入口 runOrcaCli + createDefaultCliDeps：后台是 fetchImpl 假替身，拦 POST /api/side/start，回包照 #1085 评论
// 「接口与数据契约约定」第 2 节出参给齐字段，outputFile 指向 mkdtemp 临时目录里的真文件；不起子进程、不碰真实 herdr。
// 「假旁活」就是测试自己往结论文件里写字。「没醒」不靠固定睡眠：在同一文件上并行起一条 1 秒超时的探针等待，
// 探针按超时结束时，被测等待必须仍未返回。
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../index.ts";

const OWNER_TOKEN = "owner_token_1085side00112233445566778899aabb";
const MARKER = "REVIEW-DONE";
const SIDE_ID = "side-1085-a1b2c3";
const SIDE_TERMINAL = "m1:t185";
const PURPOSE = "Blind review of the liaison draft";
const PROMPT = "Review the liaison draft independently and end the conclusion file with REVIEW-DONE.";
const HEADLINE = "旁活审查结论：契约与实现一致";
const PARTIAL = `${HEADLINE}\n\n一、接口字段已逐项核对；二、标签`;
const COMPLETE_OLD = `${HEADLINE}\n\n上一轮留下的旧结论。\n\n${MARKER}\n`;
const POLL_FAST: readonly string[] = ["--poll-ms", "100"];
const START_OPTIONS: readonly string[] = [
  "--role", "--purpose", "--prompt", "--project-id", "--output-file",
  "--cwd", "--machine", "--author-role", "--author-vendor", "--marker",
];
const HAN = /\p{Script=Han}/u;

interface Sandbox {
  readonly orcaHome: string;
  readonly outputFile: string;
}
interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}
interface Finished {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly seen: readonly SeenRequest[];
}
interface Running {
  readonly finished: Promise<Finished>;
  readonly returned: () => boolean;
}

const cleanups: Array<() => Promise<void>> = [];
const inFlight: Array<Promise<Finished>> = [];
afterEach(async () => {
  await Promise.allSettled(inFlight.splice(0));
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function makeSandbox(): Promise<Sandbox> {
  const orcaHome = await mkdtemp(join(tmpdir(), "orca-1085-side-start-"));
  cleanups.push(() => rm(orcaHome, { recursive: true, force: true }));
  await mkdir(join(orcaHome, "config"), { recursive: true });
  await mkdir(join(orcaHome, "home"), { recursive: true });
  await writeFile(join(orcaHome, "config", "owner-credential.json"), `${JSON.stringify({ token: OWNER_TOKEN })}\n`, { mode: 0o600 });
  return { orcaHome, outputFile: join(orcaHome, "state", "side", SIDE_ID, "report.md") };
}

/** 后台给 side.start 的回包（契约第 2 节出参）。 */
function startedSide(box: Sandbox): Record<string, unknown> {
  return {
    sideId: SIDE_ID, role: "side_reviewer", terminalId: SIDE_TERMINAL, machine: "m1", aiProgram: "agy",
    model: "gemini-4-neon-high", vendor: "google", outputFile: box.outputFile, marker: MARKER, degradedToSameVendor: false,
    labels: {
      group: "side", "orca.managed": "1", "orca.side": "1", "orca.role": "side_reviewer", "orca.provider": "agy",
      "orca.name": "Side Reviewer", "orca.model": "gemini-4-neon-high", "orca.side.output": box.outputFile,
    },
  };
}

async function readBody(request: Request): Promise<unknown> {
  const text = await request.text();
  return text.length > 0 ? parseJson(text, z.unknown()) : null;
}

function fakeBackend(box: Sandbox, seen: SeenRequest[]): (request: Request) => Promise<Response> {
  return async (request) => {
    const path = new URL(request.url).pathname.replace(/^\/api(?=\/)/u, "");
    seen.push({ method: request.method, path, body: await readBody(request) });
    const isStart = request.method === "POST" && path === "/side/start";
    const payload = isStart ? startedSide(box) : { code: "NOT_FOUND", message: "NOT_FOUND" };
    return new Response(JSON.stringify(payload), { status: isStart ? 200 : 404, headers: { "content-type": "application/json" } });
  };
}

/** lang 为 null 时不设 ORCA_LANG（默认中文）。timed=true 的调用在 afterEach 里等它收尾，免得残留轮询碰到已删的临时目录。 */
function launch(box: Sandbox, argv: readonly string[], lang: "en" | null = null, timed = true): Running {
  const out: string[] = [];
  const err: string[] = [];
  const seen: SeenRequest[] = [];
  let returned = false;
  const home = join(box.orcaHome, "home");
  const deps = createDefaultCliDeps({
    env: { ORCA_HOME: box.orcaHome, ...(lang !== null ? { ORCA_LANG: lang } : {}) },
    homeDir: home,
    realHomeDir: home,
    fetchImpl: fakeBackend(box, seen),
    writeStdout: (text) => { out.push(text); },
    writeStderr: (text) => { err.push(text); },
  });
  const finished = runOrcaCli(argv, deps).then((code): Finished => {
    returned = true;
    return { code, stdout: out.join(""), stderr: err.join(""), seen };
  });
  if (timed) inFlight.push(finished);
  return { finished, returned: () => returned };
}

const StartStdoutSchema = z.looseObject({ outputFile: z.string().min(1), marker: z.string().min(1), terminalId: z.string().min(1) });

async function sideStart(box: Sandbox): Promise<{ readonly run: Finished; readonly out: z.infer<typeof StartStdoutSchema> }> {
  const run = await launch(box, ["side", "start", "--role", "side_reviewer", "--purpose", PURPOSE, "--prompt", PROMPT]).finished;
  expect({ code: run.code, stderr: run.stderr }).toMatchObject({ code: 0 });
  return { run, out: StartStdoutSchema.parse(parseJson(run.stdout, z.unknown())) };
}

/** 一条 1 秒超时的探针等待：从 sinceMs 起算，按超时结束（非 0），说明这段时间里文件不算写完。 */
async function expectProbeTimesOut(box: Sandbox, file: string, sinceMs: number, phase: string): Promise<void> {
  const argv = ["side", "wait", "--file", file, "--marker", MARKER, "--since-ms", String(sinceMs), "--timeout-seconds", "1", ...POLL_FAST];
  const probe = await launch(box, argv).finished;
  expect({ phase, code: probe.code === 0 ? 0 : "non-zero", stdout: probe.stdout })
    .toEqual({ phase, code: "non-zero", stdout: "" });
}

it("#1085 标准2：orca side start 把 --role/--purpose/--prompt 发到 POST /api/side/start，stdout JSON 带 outputFile / marker / terminalId", async () => {
  const box = await makeSandbox();
  const { run, out } = await sideStart(box);

  const starts = run.seen.filter((req) => req.path === "/side/start");
  expect(starts.map((req) => req.method)).toEqual(["POST"]);
  expect(starts[0]?.body).toMatchObject({ role: "side_reviewer", purpose: PURPOSE, prompt: PROMPT });
  expect(out).toMatchObject({ outputFile: box.outputFile, marker: MARKER, terminalId: SIDE_TERMINAL });
});

it("#1085 标准2：side start 输出的 outputFile 交给 side wait——旧文件不算、半截正文不醒，最后一行写上 REVIEW-DONE 才以 0 醒来并输出 completed", async () => {
  const box = await makeSandbox();
  const { out } = await sideStart(box);
  await mkdir(dirname(out.outputFile), { recursive: true });
  await writeFile(out.outputFile, COMPLETE_OLD);
  const longAgo = (Date.now() - 60_000) / 1000;
  await utimes(out.outputFile, longAgo, longAgo);
  const sinceMs = Date.now();

  const waiting = launch(box, ["side", "wait", "--file", out.outputFile, "--marker", out.marker, "--timeout-seconds", "4", ...POLL_FAST]);
  await expectProbeTimesOut(box, out.outputFile, sinceMs, "old file already ending with REVIEW-DONE");
  expect({ wokeOnOldFile: waiting.returned() }).toEqual({ wokeOnOldFile: false });

  await writeFile(out.outputFile, PARTIAL);
  await expectProbeTimesOut(box, out.outputFile, sinceMs, "half-written body");
  expect({ wokeOnHalfBody: waiting.returned() }).toEqual({ wokeOnHalfBody: false });

  await appendFile(out.outputFile, `\n\n${MARKER}\n`);
  const done = await waiting.finished;
  expect({ code: done.code, stderr: done.stderr }).toMatchObject({ code: 0 });
  expect(parseJson(done.stdout, z.unknown())).toMatchObject({ status: "completed" });
});

it("#1085 标准4：orca side --help 中英文都退出 0，并列出 start 与 wait 两个子命令", async () => {
  const box = await makeSandbox();
  for (const lang of [null, "en"] as const) {
    const run = await launch(box, ["side", "--help"], lang, false).finished;
    expect({ lang, code: run.code, stderr: run.stderr }).toMatchObject({ lang, code: 0 });
    expect({ lang, start: /\bstart\b/u.test(run.stdout), wait: /\bwait\b/u.test(run.stdout) })
      .toEqual({ lang, start: true, wait: true });
  }
});

it("#1085 标准4：orca side start --help 在英文（ORCA_LANG=en）与默认中文下都退出 0，列出全部参数；英文不含汉字、中文含中文", async () => {
  const box = await makeSandbox();
  for (const lang of [null, "en"] as const) {
    const run = await launch(box, ["side", "start", "--help"], lang, false).finished;
    expect({ lang, code: run.code, stderr: run.stderr }).toMatchObject({ lang, code: 0 });
    expect({ lang, missing: START_OPTIONS.filter((option) => !run.stdout.includes(option)) }).toEqual({ lang, missing: [] });
    expect({ lang, han: HAN.test(run.stdout) }).toEqual({ lang, han: lang === null });
    expect({ lang, calledBackend: run.seen.length }).toEqual({ lang, calledBackend: 0 });
  }
});
