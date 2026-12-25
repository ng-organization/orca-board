// #1670：检查跑不起来（崩了、被系统杀掉、超时）说一声照样推，只有真查出毛病才拦；中途叫停时子进程和临时工作区收干净。
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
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

async function expectPushAllowedWithNotice(sha: string, env: Readonly<Record<string, string>>): Promise<string> {
  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"], env);
  expect(res.code, res.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(sha);
  expect(res.combined).toMatch(/\[pre-push\].*放行/u);
  return res.combined;
}

function commitChange(): Promise<string> {
  return fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 2;\n" }, "change");
}

it.each([
  ["检查命令自己崩了", PUSH_CHECK_ENTRY_REL, `exec ${JSON.stringify(process.execPath)} -e 'throw new Error("boom")'`],
  ["检查命令被系统杀掉", PUSH_CHECK_ENTRY_REL, "kill -9 $$"],
  ["钩子的辅助程序自己坏了", HELPER_ENTRY_REL, "exit 1"],
])("#1670 %s：说一声照样推（埋错：跑不起来当成拦下）", async (_name, entryRel, action) => {
  const sha = await commitChange();
  await expectPushAllowedWithNotice(sha, { PATH: await shimNodeFor(entryRel, action) });
});

it("#1670 某一步被系统杀掉不算查出毛病：说一声照样推", async () => {
  const sha = await fx.commitFiles({ "tools/quality/check-dup.ts": 'process.kill(process.pid, "SIGKILL");\n' }, "killed step");
  await expectPushAllowedWithNotice(sha, {});
});

/** 让重复率那一步记下自己的进程号后一直不退。 */
async function commitHangingStep(): Promise<{ readonly sha: string; readonly pidFile: string }> {
  const pidFile = join(fx.tempDir, "hanging-step.pid");
  const source = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 60_000);\n`;
  return { sha: await fx.commitFiles({ "tools/quality/check-dup.ts": source }, "hanging step"), pidFile };
}

async function waitForPid(pidFile: string): Promise<number> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const text = await readFile(pidFile, "utf8").catch(() => "");
    if (Number(text) > 0) {
      recordedPids.push(Number(text));
      return Number(text);
    }
    await sleep(50);
  }
  throw new Error("挂住的那一步没起来");
}

async function expectPidGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && isPidAlive(pid); attempt += 1) {
    await sleep(50);
  }
  expect(isPidAlive(pid)).toBe(false);
}

async function expectNoLeftoverWorktree(): Promise<void> {
  expect((await fx.git(["worktree", "list", "--porcelain"])).match(/^worktree /gmu)).toHaveLength(1);
}

it("#1670 检查超过时限：说一声照样推，挂住的进程停干净", async () => {
  const { sha, pidFile } = await commitHangingStep();
  const env = { PATH: await shimNodeFor(HELPER_ENTRY_REL, `exec ${JSON.stringify(process.execPath)} "$@" --check-timeout-ms 4000`) };

  const output = await expectPushAllowedWithNotice(sha, env);
  expect(output).toContain("超过 4 秒");
  await expectPidGone(await waitForPid(pidFile));
  await expectNoLeftoverWorktree();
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
  await expectPidGone(stepPid);
  for (let attempt = 0; attempt < 100 && (await fx.git(["worktree", "list", "--porcelain"])).includes("orca-pre-push-wt-"); attempt += 1) {
    await sleep(50);
  }
  await expectNoLeftoverWorktree();
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);
});
