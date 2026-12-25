import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { isProcessAlive } from "../testing/host-process-inspection-test-fixture.ts";
import { writeFakeGh } from "./github-cli-test-fixture.ts";
import { createGithubCliAdapter } from "./github-cli.ts";

const REMOTE = "github.com/acme/widgets";
const tempDirs: string[] = [];

/**
 * 预加载进假 gh：在写 calls.jsonl 那一刻停住。
 * - 若 gh.pid 已存在（先写进程号、后记调用的旧次序），原地卡住等待被 dispose() 停掉，稳定复现 0 次调用；
 * - 若 gh.pid 尚未存在（先记调用、后写进程号的新次序），停顿一下再继续写日志和进程号，验证新次序下仍稳定绿。
 */
function writeCallsPausePreload(logFile: string, pidFile: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orca-gh-calls-pause-")));
  tempDirs.push(dir);
  const preload = join(dir, "pause-calls.cjs");
  writeFileSync(
    preload,
    [
      `const fs = require("node:fs");`,
      `const realAppendFileSync = fs.appendFileSync;`,
      `fs.appendFileSync = (file, data, ...rest) => {`,
      `  if (file === ${JSON.stringify(logFile)}) {`,
      `    const pauseMs = fs.existsSync(${JSON.stringify(pidFile)}) ? 5_000 : 200;`,
      `    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pauseMs);`,
      `  }`,
      `  return realAppendFileSync(file, data, ...rest);`,
      `};`,
    ].join("\n"),
    "utf8",
  );
  return preload;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("标准 4、6、7：在写 calls.jsonl 那一下停顿后立即 dispose()，先记调用再写进程号时仍记录 1 次", async () => {
  using gh = writeFakeGh({ sleepMs: 60_000, stdout: "[]" });
  const preload = writeCallsPausePreload(join(gh.root, "calls.jsonl"), gh.pidFile);
  const prevNodeOptions = process.env["NODE_OPTIONS"] ?? "";
  vi.stubEnv("NODE_OPTIONS", `${prevNodeOptions} --require=${preload}`.trim());

  const adapter = createGithubCliAdapter({ ghCommand: gh.command, timeoutMs: 30_000, cacheTtlMs: 0 });
  try {
    const inflight = adapter.readJson(REMOTE, ["issue", "list", "--json", "number"]);
    await vi.waitFor(() => {
      expect(existsSync(gh.pidFile)).toBe(true);
    }, { timeout: 2_000 });
    const pid = Number(readFileSync(gh.pidFile, "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 0, "gh.pid 内容应为正整数进程号").toBe(true);

    adapter.dispose();
    expect(await inflight).toEqual({ ok: false, reason: "failed" });
    await vi.waitFor(() => {
      expect(isProcessAlive(pid)).toBe(false);
    }, { timeout: 1_500 });

    expect(await adapter.readApi(REMOTE, "repos/{owner}/{repo}/issues")).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(gh.calls()).toHaveLength(1);
  } finally {
    adapter.dispose();
    vi.unstubAllEnvs();
  }
});
