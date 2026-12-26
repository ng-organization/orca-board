// #1670（并入 #1655）验收预写：脚本盘点超时时，屏幕不出现 Killed 和本机完整路径，
// 保留盘点自己那句说明；盘点真报错时提示一字不少；时限不变，超时的进程停干净。
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runScriptAudit } from "../audit-scripts.ts";
import { createAuditSandbox, markedScript } from "../script-audit/script-audit.acceptance-test-fixture.ts";
import {
  AUDIT_ENTRY_REL,
  REPO_ROOT,
  createHookAcceptanceFixture,
  isPidAlive,
  writeShimBinDir,
  type HookAcceptanceFixture,
} from "./pre-push-hook-test-fixture.ts";

let fx: HookAcceptanceFixture;

beforeEach(async () => {
  fx = await createHookAcceptanceFixture({ scriptsJustAudited: false });
  await fx.commitFiles({ "base.txt": "clean\n" }, "base");
  await fx.git(["push", "--no-verify", "-q", "-u", "origin", "main"]);
});

afterEach(async () => {
  await fx.cleanup();
});

it("#1655 盘点超时：推送照常成功，屏幕无 Killed、无本机完整路径，有盘点说明，超时进程停干净", async () => {
  await mkdir(dirname(fx.auditConfigFile), { recursive: true });
  await promisify(execFile)("mkfifo", [fx.auditConfigFile]);
  const pidFile = join(fx.tempDir, "audit-pid.txt");
  const launcher = join(fx.tempDir, "audit-timeout-launch.mjs");
  await writeFile(
    launcher,
    [
      'import { writeFileSync } from "node:fs";',
      `import { runAuditCommand } from ${JSON.stringify(join(REPO_ROOT, AUDIT_ENTRY_REL))};`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");`,
      'await runAuditCommand(["--weekly"], 200);',
    ].join("\n"),
    "utf8",
  );
  const { pathEnv } = await writeShimBinDir(
    fx,
    "audit-timeout-bin",
    [
      `if [[ "$1" == *${AUDIT_ENTRY_REL} ]]; then`,
      `  exec ${JSON.stringify(process.execPath)} ${JSON.stringify(launcher)}`,
      "fi",
      `exec ${JSON.stringify(process.execPath)} "$@"`,
    ].join("\n"),
  );
  const newSha = await fx.commitFiles({ "next.txt": "clean change\n" }, "audit timeout");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"], { PATH: pathEnv });
  expect(res.code, res.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(newSha);
  // git 推成功时自己打一行「To <远端地址>」，那是 git 的话；只去掉这一整行，其余（钩子、bash、盘点）一条路径都不许带。
  const gitRemoteLine = `To ${join(fx.tempDir, "origin.git")}`;
  const lines = res.combined.split("\n");
  expect(lines.filter((line) => line === gitRemoteLine)).toHaveLength(1);
  const hookOutput = lines.filter((line) => line !== gitRemoteLine).join("\n");
  expect(hookOutput).not.toContain("Killed");
  expect(hookOutput).not.toContain(fx.tempDir);
  expect(hookOutput).not.toContain(REPO_ROOT);
  expect(res.stderr).toContain("本机脚本盘点");
  expect(res.stderr).toContain("没查完");
  const pid = Number((await readFile(pidFile, "utf8")).trim());
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  expect(isPidAlive(pid)).toBe(false);
});

it("#1655 盘点真报错：推送照常成功，原来的提示一字不少（埋错：把所有输出一起吞掉）", async () => {
  const exactErr = "本机脚本盘点出错：模拟真实报错-EXACT-1655-DETAIL";
  const { pathEnv } = await writeShimBinDir(
    fx,
    "audit-real-err-bin",
    [
      `if [[ "$1" == *${AUDIT_ENTRY_REL} ]]; then`,
      `  echo ${JSON.stringify(exactErr)}`,
      "  exit 1",
      "fi",
      `exec ${JSON.stringify(process.execPath)} "$@"`,
    ].join("\n"),
  );
  const newSha = await fx.commitFiles({ "err.txt": "clean change\n" }, "audit real error");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"], { PATH: pathEnv });
  expect(res.code, res.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(newSha);
  expect(res.stderr).toContain(exactErr);
});

it("#1655 脚本盘点时限仍为 25 秒", async () => {
  const box = await createAuditSandbox();
  try {
    await box.configure('directories = ["~/scripts"]');
    await box.write("scripts/tool.sh", markedScript(11, "echo 1"));
    let resolveLookupStarted: (() => void) | undefined;
    const lookupStarted = new Promise<void>((resolve) => {
      resolveLookupStarted = resolve;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let settled = false;
    const pending = runScriptAudit({
      weekly: true,
      env: box.env,
      homeDir: box.homeDir,
      now: new Date(),
      lookupIssue: () => {
        resolveLookupStarted?.();
        return new Promise(() => undefined);
      },
    }).then((result) => {
      settled = true;
      return result;
    });
    await lookupStarted;
    await vi.advanceTimersByTimeAsync(24_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    const result = await pending;
    expect(result.exitCode).toBe(1);
    expect(result.timedOut).toBe(true);
    expect(result.output).toContain("超过 25 秒没查完");
  } finally {
    vi.useRealTimers();
    await box.cleanup();
  }
});
