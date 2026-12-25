import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRunLocalGit } from "./project-resolver-runner.ts";

// 不理 SIGTERM 的假 git：取消（停后台）和 3 秒超时两条路都要在宽限期后强杀收住，不能等它睡完。

const tempDirs: string[] = [];
const spawnedPids: number[] = [];

function getErrorCode(err: unknown): string | undefined {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

function isPidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err: unknown) {
    if (getErrorCode(err) === "ESRCH") return true;
    throw err;
  }
}

async function waitForPidFile(filePath: string, timeoutMs: number): Promise<number> {
  return await vi.waitFor(
    () => {
      expect(existsSync(filePath)).toBe(true);
      const pid = Number.parseInt(readFileSync(filePath, "utf8").trim(), 10);
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      return pid;
    },
    { timeout: timeoutMs, interval: 25 },
  );
}

async function waitForPidFileWithoutTimers(filePath: string, deadlineMs: number): Promise<number> {
  while (Date.now() < deadlineMs) {
    if (existsSync(filePath)) {
      const pid = Number.parseInt(readFileSync(filePath, "utf8").trim(), 10);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  throw new Error(`Timed out waiting for pid file: ${filePath}`);
}

function installStubbornGit(options: { readonly holdMs: number; readonly pidFile: string; readonly doneFile: string }): void {
  const binDir = mkdtempSync(join(tmpdir(), "orca-git-kill-"));
  tempDirs.push(binDir);
  const source = [
    `#!${process.execPath}`,
    'import { renameSync, writeFileSync } from "node:fs";',
    'process.on("SIGTERM", () => {});',
    `const pidFile = ${JSON.stringify(options.pidFile)};`,
    `const doneFile = ${JSON.stringify(options.doneFile)};`,
    'writeFileSync(`${pidFile}.tmp`, String(process.pid), "utf8");',
    'renameSync(`${pidFile}.tmp`, pidFile);',
    `setTimeout(() => { writeFileSync(\`\${doneFile}.tmp\`, "done\\n", "utf8"); renameSync(\`\${doneFile}.tmp\`, doneFile); process.exit(0); }, ${String(options.holdMs)});`,
  ].join("\n");
  writeFileSync(join(binDir, "git"), `${source}\n`, { encoding: "utf8", mode: 0o755 });
  vi.stubEnv("PATH", [binDir, process.env["PATH"] ?? ""].join(delimiter));
}

function installStubbornShellWrapperGit(options: { readonly holdSeconds: number; readonly pidFile: string; readonly doneFile: string }): void {
  const binDir = mkdtempSync(join(tmpdir(), "orca-git-kill-sh-"));
  tempDirs.push(binDir);
  const script = [
    "#!/bin/sh",
    "trap '' TERM",
    `echo "$$" > ${JSON.stringify(`${options.pidFile}.tmp`)}`,
    `mv ${JSON.stringify(`${options.pidFile}.tmp`)} ${JSON.stringify(options.pidFile)}`,
    `sleep ${String(options.holdSeconds)}`,
    `echo done > ${JSON.stringify(`${options.doneFile}.tmp`)}`,
    `mv ${JSON.stringify(`${options.doneFile}.tmp`)} ${JSON.stringify(options.doneFile)}`,
  ].join("\n");
  writeFileSync(join(binDir, "git"), `${script}\n`, { encoding: "utf8", mode: 0o755 });
  vi.stubEnv("PATH", [binDir, process.env["PATH"] ?? ""].join(delimiter));
}

function createTempFiles(): { readonly dir: string; readonly pidFile: string; readonly doneFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "orca-git-kill-state-"));
  tempDirs.push(dir);
  mkdirSync(dir, { recursive: true });
  return { dir, pidFile: join(dir, "git.pid"), doneFile: join(dir, "git.done") };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (err: unknown) {
      if (getErrorCode(err) !== "ESRCH") throw err;
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("defaultRunLocalGit 强杀兜底", () => {
  it("取消时假 git 不理 SIGTERM：宽限期后强杀收住，不等满 6 秒", async () => {
    const { dir, pidFile, doneFile } = createTempFiles();
    installStubbornGit({ holdMs: 6_000, pidFile, doneFile });
    const controller = new AbortController();

    const startedMs = Date.now();
    const run = defaultRunLocalGit(dir, ["status"], controller.signal);
    const pid = await waitForPidFile(pidFile, 3_000);
    spawnedPids.push(pid);

    controller.abort();
    const outcome = await run;
    const elapsedMs = Date.now() - startedMs;

    expect(outcome).toMatchObject({ ok: false, kind: "transient", reason: "local_git_aborted" });
    expect(elapsedMs).toBeLessThan(3_000);
    expect(isPidGone(pid)).toBe(true);
    expect(existsSync(doneFile)).toBe(false);
  });

  it("取消时 shell 包装的假 git 不理 SIGTERM 且挂着 sleep 子进程：整个进程组一并强杀收住", async () => {
    const { dir, pidFile, doneFile } = createTempFiles();
    installStubbornShellWrapperGit({ holdSeconds: 6, pidFile, doneFile });
    const controller = new AbortController();

    const startedMs = Date.now();
    const run = defaultRunLocalGit(dir, ["status"], controller.signal);
    const pid = await waitForPidFile(pidFile, 3_000);
    spawnedPids.push(pid);

    controller.abort();
    const outcome = await run;
    const elapsedMs = Date.now() - startedMs;

    expect(outcome).toMatchObject({ ok: false, kind: "transient", reason: "local_git_aborted" });
    expect(elapsedMs).toBeLessThan(3_000);
    expect(isPidGone(pid)).toBe(true);
    expect(existsSync(doneFile)).toBe(false);
  });

  it("3 秒超时时假 git 不理 SIGTERM：宽限期后强杀收住，不等满 8 秒", async () => {
    const { dir, pidFile, doneFile } = createTempFiles();
    installStubbornGit({ holdMs: 8_000, pidFile, doneFile });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const run = defaultRunLocalGit(dir, ["status"]);
    const pid = await waitForPidFileWithoutTimers(pidFile, Date.now() + 3_000);
    spawnedPids.push(pid);

    vi.advanceTimersByTime(3_000);
    expect(isPidGone(pid)).toBe(false);

    vi.advanceTimersByTime(1_000);
    const outcome = await run;

    expect(outcome).toMatchObject({ ok: false, kind: "transient", reason: "local_git_timeout" });
    expect(isPidGone(pid)).toBe(true);
    expect(existsSync(doneFile)).toBe(false);
  });
});
