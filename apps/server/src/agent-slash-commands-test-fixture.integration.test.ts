import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

/** 预加载进假 claude：收到 SIGTERM 后慢退一小会儿，确保收尾若没等它退出就会撞上。 */
function writeSlowExitClaudePreload(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-slash-slow-exit-"));
  tempDirs.push(dir);
  const preload = join(dir, "slow-exit.cjs");
  writeFileSync(
    preload,
    [
      `if (typeof process.argv[1] === "string" && process.argv[1].endsWith("/bin/claude")) {`,
      `  process.on("SIGTERM", () => {`,
      `    setTimeout(() => process.exit(143), 250);`,
      `  });`,
      `}`,
    ].join("\n"),
    "utf8",
  );
  return preload;
}

afterEach(() => {
  fsMock.onRmSync = null;
  for (const pid of leakedPids.splice(0)) killRecordedPid(pid);
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("同类小口子（标准 1）：发起请求但不等返回就收尾，删临时目录那一刻假 claude 一个不剩", async () => {
  const preload = writeSlowExitClaudePreload();
  const prevNodeOptions = process.env["NODE_OPTIONS"];
  process.env["NODE_OPTIONS"] = `${prevNodeOptions ?? ""} --require=${preload}`.trim();

  let capturedRoot = "";
  const state: { claudePid: number | null; pending: Promise<unknown> | null } = { claudePid: null, pending: null };
  let observedRm = false;
  let claudeAliveAtRm = false;
  let aliveClaudeAtRm: string[] = [];

  fsMock.onRmSync = (target) => {
    if (capturedRoot !== "" && target === capturedRoot) {
      observedRm = true;
      claudeAliveAtRm = state.claudePid !== null && isProcessRunning(state.claudePid);
      aliveClaudeAtRm = findRunningProcessesByCmdline(join(capturedRoot, "bin", "claude"));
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
    if (prevNodeOptions === undefined) {
      Reflect.deleteProperty(process.env, "NODE_OPTIONS");
    } else {
      process.env["NODE_OPTIONS"] = prevNodeOptions;
    }
  }

  await state.pending;
  expect(observedRm, "收尾时应当删除测试临时目录").toBe(true);
  expect(state.claudePid, "应当捕获到已启动的假 claude 进程号").not.toBeNull();
  expect(claudeAliveAtRm, "删临时目录那一刻假 claude 必须已经退出").toBe(false);
  expect(aliveClaudeAtRm, "删临时目录那一刻不得残留假 claude 进程").toEqual([]);
});
