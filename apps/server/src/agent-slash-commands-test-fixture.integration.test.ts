import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { failureCode } from "./adapters/failure-code.ts";
import { isProcessRunning, withSlashEnv } from "./agent-slash-commands-test-fixture.ts";
import { findRunningProcessesByCmdline } from "./testing/host-process-inspection-test-fixture.ts";

const fsMock = vi.hoisted((): { onRmSync: ((target: string) => void) | null } => ({
  onRmSync: null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrappedRmSync: typeof actual.rmSync = (path, options) => {
    if (typeof path === "string") fsMock.onRmSync?.(path);
    actual.rmSync(path, options);
  };
  return { ...actual, rmSync: wrappedRmSync };
});

const tempDirs: string[] = [];
const leakedPids: number[] = [];

function killRecordedPid(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return;
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch (err: unknown) {
      const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
      if (code !== "ESRCH" && code !== "EPERM") throw err;
    }
  }
}

/**
 * 让假 claude 收到 SIGTERM 后慢退一小会儿，收尾若没等它退出就会撞上。后台起假进程时清过环境变量，
 * NODE_OPTIONS 传不到它那里，所以直接改它的脚本。慢退走完才写标记文件：删目录时还没有这个文件，
 * 说明收尾没等它（或慢退根本没生效）。
 */
function slowDownFakeClaudeExit(claudePath: string): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-slash-slow-exit-"));
  tempDirs.push(dir);
  const marker = join(dir, "slow-exit-used");
  const source = readFileSync(claudePath, "utf8");
  const afterShebang = source.indexOf("\n") + 1;
  const slowExit = [
    `import { appendFileSync as markSlowExit } from "node:fs";`,
    `process.on("SIGTERM", () => {`,
    `  setTimeout(() => { markSlowExit(${JSON.stringify(marker)}, "done"); process.exit(143); }, 300);`,
    `});`,
    "",
  ].join("\n");
  writeFileSync(claudePath, source.slice(0, afterShebang) + slowExit + source.slice(afterShebang), "utf8");
  return marker;
}

afterEach(() => {
  fsMock.onRmSync = null;
  for (const pid of leakedPids.splice(0)) killRecordedPid(pid);
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("同类小口子（标准 1）：发起请求但不等返回就收尾，删临时目录那一刻假 claude 一个不剩", async () => {
  let capturedRoot = "";
  let slowExitMarker = "";
  const state: { claudePid: number | null; pending: Promise<unknown> | null } = { claudePid: null, pending: null };
  let observedRm = false;
  let claudeAliveAtRm = false;
  let aliveClaudeAtRm: string[] = [];
  let slowExitDoneAtRm = false;

  fsMock.onRmSync = (target) => {
    if (capturedRoot !== "" && target === capturedRoot) {
      observedRm = true;
      claudeAliveAtRm = state.claudePid !== null && isProcessRunning(state.claudePid);
      aliveClaudeAtRm = findRunningProcessesByCmdline(join(capturedRoot, "bin", "claude"));
      slowExitDoneAtRm = existsSync(slowExitMarker);
    }
  };

  try {
    await withSlashEnv(
      {
        terminals: [{ name: "claude-here", provider: "claude", dir: "alpha" }],
        behavior: { mode: "hang" },
      },
      async (env) => {
        capturedRoot = dirname(dirname(env.dirOf("alpha")));
        slowExitMarker = slowDownFakeClaudeExit(join(capturedRoot, "bin", "claude"));
        state.pending = env.slashCommands(env.agentId("claude-here")).catch((err: unknown) => ({
          ok: false,
          reason: failureCode(err),
        }));
        await vi.waitFor(
          () => {
            const runs = env.claudeRuns();
            expect(runs.length).toBeGreaterThanOrEqual(1);
            state.claudePid = runs[0]?.pid ?? null;
          },
          { timeout: 5_000, interval: 20 },
        );
      },
    );
  } finally {
    if (state.claudePid !== null) leakedPids.push(state.claudePid);
  }

  await state.pending;
  expect(observedRm, "收尾时应当删除测试临时目录").toBe(true);
  expect(state.claudePid, "应当捕获到已启动的假 claude 进程号").not.toBeNull();
  expect(claudeAliveAtRm, "删临时目录那一刻假 claude 必须已经退出").toBe(false);
  expect(aliveClaudeAtRm, "删临时目录那一刻不得残留假 claude 进程").toEqual([]);
  expect(slowExitDoneAtRm, "删临时目录那一刻假 claude 应当已经自己慢退完").toBe(true);
});

it("收尾停假进程自己出错时，用例原来的错不被盖掉", async () => {
  const realKill = process.kill.bind(process);
  let capturedRoot = "";
  let claudePid = 0;
  // 只让发给假 claude 的停止信号失败，逼出「停假进程那一步抛错」这条路。
  const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (claudePid !== 0 && Math.abs(pid) === claudePid && signal !== 0) {
      throw Object.assign(new Error("kill EINVAL"), { code: "EINVAL" });
    }
    return realKill(pid, signal);
  });

  try {
    const outcome = withSlashEnv(
      { terminals: [{ name: "claude-here", provider: "claude", dir: "alpha" }], behavior: { mode: "hang" } },
      async (env) => {
        capturedRoot = dirname(dirname(env.dirOf("alpha")));
        void env.slashCommands(env.agentId("claude-here")).catch((err: unknown) => failureCode(err));
        await vi.waitFor(() => { expect(env.claudeRuns()).toHaveLength(1); }, { timeout: 2_000, interval: 20 });
        claudePid = env.claudeRuns()[0]?.pid ?? 0;
        throw new Error("用例原来的错");
      },
    );
    await expect(outcome).rejects.toThrow("用例原来的错");
  } finally {
    spy.mockRestore();
    killRecordedPid(claudePid);
    if (capturedRoot !== "") rmSync(capturedRoot, { recursive: true, force: true });
  }
});
