// #1035 验收测试 第 5 条：外部命令的等待真有上限——到点就返回「暂时查不到」，不等被杀的子进程慢慢退出，事后也不留孤儿进程。
// 找对话文件用的外部命令（ps、lsof 等）统一经「有上限的外部命令执行器」跑。本测试约定它的对外入口是：
//   apps/server/src/adapters/bounded-command.ts 导出 runBoundedCommand({ argv, timeoutMs })，返回 Promise；
//   正常跑完时结果里带子进程的 stdout（字符串、Buffer，或 { stdout } 对象均可）；
//   超时时要么 reject，要么 resolve 为 ok: false 的结果（与同目录 runQuotaCommand 的约定一致）。
// 入口经动态导入取得，执行器还没写时本测试照样能通过类型检查，跑起来则失败。
// 「到点不退」的子进程是真进程：注册空的 SIGTERM 处理（忽略 SIGTERM）后把自己的 pid 写进文件，再睡 5 秒。
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

type BoundedRunner = (options: { readonly argv: readonly string[]; readonly timeoutMs: number }) => Promise<unknown>;

const RUNNER_MODULE = new URL("./bounded-command.ts", import.meta.url).href;
const RUNNER_EXPORT = "runBoundedCommand";
const SHORT_TIMEOUT_MS = 300;
const SETTLE_LIMIT_MS = 1_500;
const tempDirs: string[] = [];
const spawnedPids: number[] = [];

async function loadRunner(): Promise<BoundedRunner> {
  const mod: unknown = await import(RUNNER_MODULE);
  const entry: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, RUNNER_EXPORT) : undefined;
  if (typeof entry !== "function") throw new Error(`${RUNNER_MODULE} does not export function ${RUNNER_EXPORT}`);
  return async (options) => {
    const result: unknown = await Promise.resolve(Reflect.apply(entry, undefined, [options]));
    return result;
  };
}

function errorCode(err: unknown): unknown {
  return err instanceof Error && "code" in err ? err.code : undefined;
}

function isPidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err: unknown) {
    if (errorCode(err) === "ESRCH") return true;
    throw err;
  }
}

afterEach(() => {
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (err: unknown) {
      if (errorCode(err) !== "ESRCH") throw err;
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stubbornChildArgv(pidFile: string): readonly string[] {
  const script = [
    "process.on('SIGTERM', () => {});",
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    "setTimeout(() => {}, 5000);",
  ].join("\n");
  return [process.execPath, "-e", script];
}

function stdoutText(result: unknown): string {
  if (typeof result === "string") return result;
  if (Buffer.isBuffer(result)) return result.toString("utf8");
  const stdout: unknown = typeof result === "object" && result !== null ? Reflect.get(result, "stdout") : undefined;
  if (typeof stdout === "string") return stdout;
  return Buffer.isBuffer(stdout) ? stdout.toString("utf8") : "";
}

type Outcome = { readonly kind: "resolved"; readonly value: unknown } | { readonly kind: "rejected"; readonly error: unknown };

async function settle(promise: Promise<unknown>): Promise<Outcome> {
  try {
    return { kind: "resolved", value: await promise };
  } catch (error: unknown) {
    return { kind: "rejected", error };
  }
}

function isTimedOutOutcome(outcome: Outcome): boolean {
  if (outcome.kind === "rejected") return true;
  const value = outcome.value;
  return typeof value === "object" && value !== null && Reflect.get(value, "ok") === false;
}

it("#1035 第 5 条（对照）：有上限的外部命令执行器正常跑完一条快命令时，拿到它的输出", async () => {
  const run = await loadRunner();
  const outcome = await settle(run({ argv: [process.execPath, "-e", "process.stdout.write('bounded-ok-1035')"], timeoutMs: 3_000 }));
  expect(outcome.kind).toBe("resolved");
  expect(outcome.kind === "resolved" ? stdoutText(outcome.value) : "").toContain("bounded-ok-1035");
});

it("#1035 第 5 条：子进程到点后忽略 SIGTERM 迟迟不退时，调用方在上限后立即拿到超时，不干等它退出，事后也不留孤儿进程", async () => {
  const run = await loadRunner();
  const dir = mkdtempSync(join(tmpdir(), "orca-1035-bounded-"));
  tempDirs.push(dir);
  const pidFile = join(dir, "child.pid");
  const startedMs = performance.now();
  const pending = settle(run({ argv: stubbornChildArgv(pidFile), timeoutMs: SHORT_TIMEOUT_MS }));
  const childPid = await vi.waitFor(() => {
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    return pid;
  }, { timeout: SETTLE_LIMIT_MS, interval: 10 });
  spawnedPids.push(childPid);
  const outcome = await pending;
  const elapsedMs = performance.now() - startedMs;
  expect(isTimedOutOutcome(outcome)).toBe(true);
  expect(elapsedMs).toBeGreaterThanOrEqual(SHORT_TIMEOUT_MS - 50);
  expect(elapsedMs).toBeLessThan(SETTLE_LIMIT_MS);
  await vi.waitFor(() => {
    expect(isPidGone(childPid)).toBe(true);
  }, { timeout: 2_000, interval: 25 });
});

it("#1035 第 5 条：超时清理整个进程组，子进程拉起的孙进程也不留孤儿", async () => {
  const run = await loadRunner();
  const dir = mkdtempSync(join(tmpdir(), "orca-1035-bounded-group-"));
  tempDirs.push(dir);
  const grandchildPidFile = join(dir, "grandchild.pid");
  const grandScript = [
    "require('node:fs').writeFileSync(process.argv[1], String(process.pid));",
    "setTimeout(() => {}, 5000);",
  ].join("\n");
  const parentScript = [
    "const { spawn } = require('node:child_process');",
    "const grand = spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], { stdio: 'ignore' });",
    "setTimeout(() => { grand.unref(); }, 5000);",
  ].join("\n");
  const pending = settle(
    run({
      argv: [process.execPath, "-e", parentScript, grandScript, grandchildPidFile],
      timeoutMs: 600,
    }),
  );
  const grandchildPid = await vi.waitFor(() => {
    expect(existsSync(grandchildPidFile)).toBe(true);
    const pid = Number.parseInt(readFileSync(grandchildPidFile, "utf8").trim(), 10);
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    return pid;
  }, { timeout: SETTLE_LIMIT_MS, interval: 10 });
  spawnedPids.push(grandchildPid);
  const outcome = await pending;
  expect(isTimedOutOutcome(outcome)).toBe(true);
  await vi.waitFor(() => {
    expect(isPidGone(grandchildPid)).toBe(true);
  }, { timeout: 2_000, interval: 25 });
});
