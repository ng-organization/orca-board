// #978 验收预写（验收标准 1 的桥接脚本部分）：
// - 原命令不读 stdin、输入接近 4 MiB 时：无未捕获 EPIPE（stderr 为空）、正常退出 0，且本地照样完成转存；
// - 桥接进程收到 SIGTERM 时把信号转发给下游整个进程组，下游听话或不理 SIGTERM 两种情况都要清理干净，不留孤儿进程。
// 直接起 packages/host-runtime/src/claude-statusline/bridge.ts，共用桩见 statusline-bridge.integration-helper.ts。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  RESET_5H, RESET_7D, bridgeEnv, collectRun, makeBridgeDirs, quotaFileOf, readJsonObject, removeBridgeDirs, runBridge, spawnBridge, statusLinePayload,
} from "./statusline-bridge.integration-helper.ts";

afterEach(removeBridgeDirs);

const FOUR_MIB = 4 * 1024 * 1024;

it("AC1 原命令不读 stdin 且输入接近 4 MiB：无未捕获 EPIPE、正常退出 0，本地照样完成转存", async () => {
  const dirs = await makeBridgeDirs();
  const sessionId = "verify-978-near-4mib";
  const sample = { sessionId, fivePct: 61.5, fiveReset: RESET_5H, sevenPct: 12, sevenReset: RESET_7D };
  const payload = statusLinePayload(sample, { filler: "x".repeat(FOUR_MIB - 64 * 1024) });
  expect(Buffer.byteLength(payload)).toBeGreaterThan(FOUR_MIB - 128 * 1024);
  expect(Buffer.byteLength(payload)).toBeLessThan(FOUR_MIB);
  const run = await runBridge({ env: bridgeEnv(dirs, "echo not-reading-stdin"), stdin: payload });
  expect({ code: run.code, signal: run.signal, stdout: run.stdout.toString("utf8"), stderr: run.stderr.toString("utf8") }).toEqual({
    code: 0, signal: null, stdout: "not-reading-stdin\n", stderr: "",
  });
  const record = await readJsonObject(quotaFileOf(dirs, sessionId));
  expect(record).toMatchObject({ sessionId, fiveHour: { status: "measured", usedPct: 61.5 }, sevenDay: { status: "measured", usedPct: 12 } });
});

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
    throw err;
  }
};

const readPids = (pidFile: string): readonly number[] =>
  existsSync(pidFile) ? readFileSync(pidFile, "utf8").split("\n").filter((line) => /^\d+$/u.test(line)).map(Number) : [];

const killLeftovers = (pids: readonly number[]): void => {
  for (const pid of pids.filter(isAlive)) process.kill(pid, "SIGKILL");
};

it.each([
  { label: "下游收到 SIGTERM 即退出", trap: "", limitMs: 1_000 },
  { label: "下游不理 SIGTERM（须在 1 秒等待上限后强杀整组）", trap: "trap '' TERM; ", limitMs: 2_500 },
])("AC1 桥接进程收到 SIGTERM：$label —— 信号转发到下游进程组，限时内清理完毕且无孤儿进程", async ({ trap, limitMs }) => {
  const dirs = await makeBridgeDirs();
  const pidFile = join(dirs.root, "downstream.pids");
  const prevCmd = `${trap}echo $$ > '${pidFile}'; sleep 30 & echo $! >> '${pidFile}'; wait`;
  const sample = { sessionId: "verify-978-sigterm", fivePct: 5, fiveReset: RESET_5H, sevenPct: 6, sevenReset: RESET_7D };
  const child = spawnBridge({ env: bridgeEnv(dirs, prevCmd), stdin: "" });
  const done = collectRun(child, statusLinePayload(sample));
  let pids: readonly number[] = [];
  try {
    await vi.waitFor(() => {
      pids = readPids(pidFile);
      expect(pids).toHaveLength(2);
    }, { timeout: 3_000, interval: 20 });
    expect(child.kill("SIGTERM")).toBe(true);
    await vi.waitFor(() => { expect({ exited: child.exitCode !== null || child.signalCode !== null }).toEqual({ exited: true }); }, { timeout: limitMs, interval: 10 });
    await vi.waitFor(() => { expect(pids.filter(isAlive)).toEqual([]); }, { timeout: 1_000, interval: 20 });
    await done;
  } finally {
    killLeftovers(pids);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});
