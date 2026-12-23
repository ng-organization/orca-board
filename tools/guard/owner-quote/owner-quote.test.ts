import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runOwnerQuoteCli } from "./owner-quote.ts";

let dir: string;
let env: Readonly<Record<string, string>>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orca-owner-quote-cli-"));
  env = {
    HOME: join(dir, "home"),
    XDG_DATA_HOME: join(dir, "xdg-data"),
    XDG_CACHE_HOME: join(dir, "xdg-cache"),
    XDG_CONFIG_HOME: join(dir, "xdg-config"),
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function invoke(argv: readonly string[], stdinText: string | Error = ""): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runOwnerQuoteCli({
    argv,
    cwd: dir,
    env,
    readStdin: () => (stdinText instanceof Error ? Promise.reject(stdinText) : Promise.resolve(Buffer.from(stdinText, "utf8"))),
    writeStdout: (s) => { stdout += s; },
    writeStderr: (s) => { stderr += s; },
  });
  return { code, stdout, stderr };
}

const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

it("不带参数时读默认位置（~/.claude、agy、agy-swap 各槽位）；--roots=、--cache-dir= 等号写法只认指定的", async () => {
  const quote = (who: string): string => `${who}说过：每次发布之前都必须把全部自动化检查跑通并且确认没有漏掉任何一条测试`;
  const agyLine = `${JSON.stringify({ type: "USER_INPUT", content: `<USER_REQUEST>${quote("agy")}</USER_REQUEST>` })}\n`;
  const slotRoot = join(dir, "xdg-data", "agy-swap", "sessions", "7", "antigravity-cli");
  const transcript = join("brain", "conv-1", ".system_generated", "logs", "transcript.jsonl");
  for (const [file, text] of [
    [join(dir, "home", ".claude", "projects", "-repo", "s1.jsonl"), `${JSON.stringify({ type: "user", message: { role: "user", content: quote("claude") } })}\n`],
    [join(dir, "home", ".gemini", "antigravity-cli", transcript), agyLine],
    [join(slotRoot, transcript), agyLine],
  ] as const) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  expect(await invoke(["update"])).toEqual({ code: 0, stdout: matching(/^\{"files":3,/u), stderr: "" });

  const only = [`--cache-dir=${join(dir, "custom-cache")}`, `--roots=${slotRoot}`];
  expect(await invoke(["update", ...only])).toMatchObject({ code: 0, stdout: matching(/^\{"files":1,/u) });
  expect(await invoke(["check", ...only], `说明：${quote("agy")}`)).toMatchObject({ code: 1, stdout: matching(/^\{"matched":true,/u) });
});

it.each([
  { argv: [], reason: "unknown_subcommand" },
  { argv: ["inspect"], reason: "unknown_subcommand" },
  { argv: ["update", "--bogus", "/tmp/unique-secret-root"], reason: "unknown_option" },
  { argv: ["check", "--bogus=/tmp/unique-secret-root"], reason: "unknown_option" },
  { argv: ["check", "/tmp/unique-secret-root"], reason: "unknown_option" },
  { argv: ["check", "--days=0"], reason: "invalid_days" },
  { argv: ["update", "--days", "-3"], reason: "invalid_days" },
  { argv: ["check", "--days", "1.5"], reason: "invalid_days" },
  { argv: ["check", "--days"], reason: "missing_days_value" },
  { argv: ["check", "--now=not-a-date"], reason: "invalid_now" },
  { argv: ["check", "--now", "2026-13-45"], reason: "invalid_now" },
  { argv: ["check", "--now="], reason: "missing_now_value" },
  { argv: ["check", "--exclude-file="], reason: "missing_exclude_file_value" },
  { argv: ["check", "--exclude-file", ""], reason: "missing_exclude_file_value" },
  { argv: ["update", "--roots"], reason: "missing_roots_value" },
  { argv: ["update", "--cache-dir="], reason: "missing_cache_dir_value" },
  { argv: ["check", "--repo="], reason: "missing_repo_value" },
  { argv: ["check", "--repo", ".", "--remote="], reason: "missing_remote_value" },
])("参数写错退出 2，只报错误码、不回显参数：$argv", async ({ argv, reason }) => {
  expect(await invoke(argv)).toEqual({ code: 2, stdout: "", stderr: `owner-quote: ${reason}\n` });
});

it("没料到的错误也退出 2，只报固定的错误码，不带出错误原文", async () => {
  expect(await invoke(["check"], new Error("读 /tmp/unique-secret-root 时出错"))).toEqual({ code: 2, stdout: "", stderr: "owner-quote: internal_error\n" });
  expect(await invoke(["check"], Object.assign(new Error("读 /tmp/unique-secret-root 时出错"), { code: "EIO" }))).toEqual({ code: 2, stdout: "", stderr: "owner-quote: io_error (EIO)\n" });
});
