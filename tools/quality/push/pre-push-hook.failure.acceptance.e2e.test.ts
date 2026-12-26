// #1670：检查跑不起来（崩了、被系统杀掉、超时）说一声照样推，只有真查出毛病才拦；中途叫停时子进程和临时工作区收干净。
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  PUSH_CHECK_ENTRY_REL,
  createSampleHookFixture,
  isPidAlive,
  seedDependencies,
  writeShimBinDir,
  type HookAcceptanceFixture,
} from "./pre-push-hook-test-fixture.ts";

const HELPER_ENTRY_REL = "tools/quality/push/pre-push-hook.ts";

let fx: HookAcceptanceFixture;
const recordedPids: number[] = [];

beforeEach(async () => {
  fx = await createSampleHookFixture();
  await seedDependencies(fx);
});

afterEach(async () => {
  for (const pid of recordedPids.splice(0)) {
    if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
  }
  await fx.cleanup();
});

async function shimNodeFor(entryRel: string, action: string): Promise<string> {
  const { pathEnv } = await writeShimBinDir(
    fx,
    "broken-bin",
    [`if [[ "$1" == *${entryRel} ]]; then`, `  ${action}`, "fi", `exec ${JSON.stringify(process.execPath)} "$@"`].join("\n"),
  );
  return pathEnv;
}

const ALLOWED_NOTICE = /\[pre-push\].*放行/u;

function commitChange(): Promise<string> {
  return fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 2;\n" }, "change");
}

/** 推一次并核对确实推上去了，返回屏幕上的话。 */
async function pushExpectingSuccess(sha: string, env: Readonly<Record<string, string>>): Promise<string> {
  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"], env);
  expect(res.code, res.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(sha);
  return res.combined;
}

it.each([
  { name: "检查命令自己崩了", entryRel: PUSH_CHECK_ENTRY_REL, action: `exec ${JSON.stringify(process.execPath)} -e 'throw new Error("boom")'` },
  { name: "检查命令被系统杀掉", entryRel: PUSH_CHECK_ENTRY_REL, action: "kill -9 $$" },
  { name: "钩子的辅助程序自己坏了", entryRel: HELPER_ENTRY_REL, action: "exit 1" },
])("#1670 $name：说一声照样推（埋错：跑不起来当成拦下）", async ({ entryRel, action }) => {
  const sha = await commitChange();
  const output = await pushExpectingSuccess(sha, { PATH: await shimNodeFor(entryRel, action) });
  expect(output).toMatch(ALLOWED_NOTICE);
});

it("#1670 某一步被系统杀掉不算查出毛病：说一声照样推", async () => {
  const sha = await fx.commitFiles({ "tools/quality/check-dup.ts": 'process.kill(process.pid, "SIGKILL");\n' }, "killed step");
  expect(await pushExpectingSuccess(sha, {})).toMatch(ALLOWED_NOTICE);
});

/** 让重复率那一步记下自己的进程号后一直不退；prelude 是它先跑的一句。 */
async function commitHangingStep(prelude = ""): Promise<{ readonly sha: string; readonly pidFile: string }> {
  const pidFile = join(fx.tempDir, "hanging-step.pid");
  const source = `import { writeFileSync } from "node:fs";\n${prelude}writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 60_000);\n`;
  return { sha: await fx.commitFiles({ "tools/quality/check-dup.ts": source }, "hanging step"), pidFile };
}

async function waitForPid(pidFile: string): Promise<number> {
  const pid = await vi.waitUntil(() => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0), {
    timeout: 15_000,
    interval: 50,
  });
  recordedPids.push(pid);
  return pid;
}

function waitForPidGone(pid: number): Promise<boolean> {
  return vi.waitUntil(() => !isPidAlive(pid), { timeout: 5_000, interval: 50 });
}

async function countWorktrees(): Promise<number> {
  return (await fx.git(["worktree", "list", "--porcelain"])).match(/^worktree /gmu)?.length ?? 0;
}

it("#1670 检查超过时限：说一声照样推，挂住的进程停干净", async () => {
  const { sha, pidFile } = await commitHangingStep();
  const env = { PATH: await shimNodeFor(HELPER_ENTRY_REL, `exec ${JSON.stringify(process.execPath)} "$@" --check-timeout-ms 4000`) };

  const output = await pushExpectingSuccess(sha, env);
  expect(output).toMatch(ALLOWED_NOTICE);
  expect(output).toContain("超过 4 秒");
  await expect(waitForPidGone(await waitForPid(pidFile))).resolves.toBe(true);
  expect(await countWorktrees()).toBe(1);
});

it("#1670 推到一半按 Ctrl-C：没推出去，检查的子进程和临时工作区都收掉", async () => {
  const baseSha = await fx.remoteRefSha("refs/heads/main");
  const { pidFile } = await commitHangingStep();
  const push = await fx.startGitPush(["origin", "HEAD:refs/heads/main"]);
  const exited = once(push, "exit");
  const stepPid = await waitForPid(pidFile);
  const groupId = push.pid;
  if (groupId === undefined) throw new Error("推送进程没起来");

  process.kill(-groupId, "SIGINT");
  await exited;
  await expect(waitForPidGone(stepPid)).resolves.toBe(true);
  await vi.waitFor(
    async () => {
      expect(await countWorktrees()).toBe(1);
    },
    { timeout: 5_000, interval: 50 },
  );
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);
});

it("#1670 检查超过时限、有一步不理 SIGTERM：照样推，那一步也停干净", async () => {
  const { sha, pidFile } = await commitHangingStep('process.on("SIGTERM", () => {});\n');
  const env = { PATH: await shimNodeFor(HELPER_ENTRY_REL, `exec ${JSON.stringify(process.execPath)} "$@" --check-timeout-ms 4000`) };

  expect(await pushExpectingSuccess(sha, env)).toMatch(ALLOWED_NOTICE);
  await expect(waitForPidGone(await waitForPid(pidFile))).resolves.toBe(true);
});

it("#1670 查出了毛病、临时目录却清不掉：照样拦下，不许变成放行", async () => {
  const baseSha = await fx.remoteRefSha("refs/heads/main");
  const tmpRoot = join(fx.tempDir, "hook-tmp");
  const stuckLog = join(fx.tempDir, "stuck-dir");
  await mkdir(tmpRoot);
  // 重复率那一步在临时目录里留下一个删不掉的目录，自己照常退出 0。
  const source = [
    'import { chmodSync, mkdirSync, writeFileSync } from "node:fs";',
    'import { resolve } from "node:path";',
    'mkdirSync("stuck/inner", { recursive: true });',
    'chmodSync("stuck", 0o500);',
    `writeFileSync(${JSON.stringify(stuckLog)}, resolve("stuck"));`,
  ].join("\n");
  await fx.commitFiles(
    { "tools/quality/check-dup.ts": `${source}\n`, "packages/sample/src/changed.ts": 'export const changed: number = "x";\n' },
    "bad type, stuck dir",
  );

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"], { TMPDIR: tmpRoot });
  if (existsSync(stuckLog)) chmodSync(readFileSync(stuckLog, "utf8"), 0o700);
  expect(res.combined).toMatch(/✗ tsc（根类型检查）/u);
  expect(res.code, res.combined).not.toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);
});
