// #298 验收预写，第 1 条：`orca --help` 不再列已移除的 push、gh、git；`orca push`、`orca gh`、`orca git` 报未知命令、退出码非 0。
// 注：安装引导命令 `orca setup` 已按 ADR 0028 / #101 / #857 重新引入，故不再列入 REMOVED_COMMANDS。
// 只看命令行外面看得到的东西：真起 bin.ts 子进程，看帮助输出、错误输出和退出码。
// 「报未知命令」以一个肯定不存在的命令为参照：四条命令的退出码和错误里的 detailKey 都要跟它一样，且错误里点名的命令就是它自己。
// 每次都在临时 ORCA_HOME / HOME / 工作目录里跑，后台地址指向不监听的端口，改前跑也不会碰到本机真目录或真后台。
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

const BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../bin.ts");
const UNREACHABLE_URL = "http://127.0.0.1:9";
const REFERENCE_UNKNOWN_COMMAND = "no-such-command-298";
const REMOVED_COMMANDS = ["push", "gh", "git"] as const;

const CliErrorSchema = z.object({
  error: z.object({
    detailKey: z.string().optional(),
    params: z.record(z.string(), z.unknown()).optional(),
  }),
});

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeWorkspace(): Promise<{ readonly root: string; readonly cwd: string }> {
  const root = await mkdtemp(join(tmpdir(), "orca-acceptance-298-cli-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "cwd");
  await mkdir(join(root, "home"), { recursive: true });
  await mkdir(join(root, "orca-home", "config"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  return { root, cwd };
}

async function runOrca(args: readonly string[]): Promise<RunResult> {
  const ws = await makeWorkspace();
  return new Promise<RunResult>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      cwd: ws.cwd,
      env: {
        PATH: process.env["PATH"],
        HOME: join(ws.root, "home"),
        ORCA_HOME: join(ws.root, "orca-home"),
        ORCA_URL: UNREACHABLE_URL,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      resolvePromise({
        exitCode: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

function listedCommandNames(helpText: string): readonly string[] {
  return helpText
    .split("\n")
    .filter((line) => /^\s+[a-z]/u.test(line))
    .map((line) => line.trim().split(/\s+/u)[0] ?? "");
}

it("#298 第 1 条：orca --help 退出码 0，命令列表里没有 setup、push、gh、git", async () => {
  const res = await runOrca(["--help"]);
  expect(res.exitCode, res.stderr).toBe(0);
  const names = listedCommandNames(res.stdout);
  // 自检：解析方式确实能认出命令行（run 是一直都有的内置命令）。
  expect(names, res.stdout).toContain("run");
  for (const removed of REMOVED_COMMANDS) {
    expect(names, `orca --help 仍列出 ${removed}：\n${res.stdout}`).not.toContain(removed);
  }
});

for (const command of REMOVED_COMMANDS) {
  it(`#298 第 1 条：orca ${command} 报未知命令（与不存在的命令同样的错误和退出码），退出码非 0`, async () => {
    const reference = await runOrca([REFERENCE_UNKNOWN_COMMAND]);
    expect(reference.exitCode).not.toBe(0);
    const referenceError = parseJson(reference.stderr, CliErrorSchema).error;
    expect(referenceError.detailKey).toBeDefined();

    const res = await runOrca([command]);
    expect(res.exitCode, `orca ${command} 退出码为 0，stdout：\n${res.stdout}`).not.toBe(0);
    expect(res.exitCode).toBe(reference.exitCode);
    const error = parseJson(res.stderr, CliErrorSchema).error;
    expect(error.detailKey).toBe(referenceError.detailKey);
    expect(error.params?.["command"]).toBe(command);
  });
}
