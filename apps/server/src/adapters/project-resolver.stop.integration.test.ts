import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { parseJson } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { CoreTerminalSpec } from "../testing/project-other-group-core-test-fixture.ts";
import { makeRepo, withOtherGroupEnv } from "../testing/project-other-group-test-fixture.ts";
import { AgentsWatch, withRetryEnv } from "../testing/project-resolve-retry-test-fixture.ts";

// 认过的仓库在后台重核时停后台：验收第 1–3 条（从真正的启停后台和 PATH 上的假 git 观察外部行为）。
// - 第 1 条复用共享夹具的假 git（卡住时记 hung，收到 SIGTERM 记 stopped）。
// - 第 2 条让第一条 git 命令（--git-common-dir）延迟后正常成功（留够长，机器忙时停后台也赶在它结束前），不在停后台门闩上死锁；
//   无论是「等在跑的做完」还是「停下时打断且不再起下一条」，停完以后都不应再冒出下一条 git 命令。
// - 第 3 条核对没停时行为不变：重启后认过的仓库照旧当场答出来，后台重核同时仍在跑。

const execFileAsync = promisify(execFile);

const ALPHA_ORIGIN = "https://example.com/example-org/alpha-repo.git";
const ALPHA = "remote_repo:alpha-repo";
const AGENT_ID = "m1:t1";

const DELAYED_GIT_SOURCE = String.raw`#!__NODE__
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
const folder = args[0] === "-C" ? (args[1] ?? "") : "";
const note = (event) => appendFileSync(__LOG__, JSON.stringify({ event, args }) + "\n");
if (folder === __TARGET__ && existsSync(__ARM__)) {
  note("start");
  if (args.includes("--git-common-dir")) {
    process.on("SIGTERM", () => { setTimeout(() => { note("done"); process.exit(143); }, __EXIT_MS__); });
    await new Promise((resolve) => setTimeout(resolve, __HOLD_MS__));
  }
  const status = spawnSync(__REAL_GIT__, args, { stdio: "inherit" }).status ?? 1;
  note("done");
  process.exit(status);
}
process.exit(spawnSync(__REAL_GIT__, args, { stdio: "inherit" }).status ?? 1);
`;

const LoggedGitEventSchema = z.object({ event: z.enum(["start", "done"]), args: z.array(z.string()) });

type LoggedGitEvent = z.infer<typeof LoggedGitEventSchema>;

/** holdMs：--git-common-dir 卡多久；exitMs：收到 SIGTERM 以后收尾多久才退。 */
function installDelayedGit(root: string, targetFolder: string, { holdMs = 1_500, exitMs = 0 } = {}): { arm(): void; events(kind: LoggedGitEvent["event"]): readonly string[][] } {
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const binDir = join(root, "delayed-git-bin");
  const armFile = join(root, "delayed-git-arm");
  const callLog = join(root, "delayed-git-calls.jsonl");
  mkdirSync(binDir, { recursive: true });
  const source = DELAYED_GIT_SOURCE
    .replaceAll("__NODE__", () => process.execPath)
    .replaceAll("__HOLD_MS__", () => String(holdMs))
    .replaceAll("__EXIT_MS__", () => String(exitMs))
    .replaceAll("__TARGET__", () => JSON.stringify(targetFolder))
    .replaceAll("__ARM__", () => JSON.stringify(armFile))
    .replaceAll("__LOG__", () => JSON.stringify(callLog))
    .replaceAll("__REAL_GIT__", () => JSON.stringify(realGit));
  const target = join(binDir, "git");
  const tmp = `${target}.${String(process.pid)}.tmp`;
  writeFileSync(tmp, source, { encoding: "utf8", mode: 0o755 });
  renameSync(tmp, target);
  vi.stubEnv("PATH", [binDir, process.env["PATH"] ?? ""].join(delimiter));
  return {
    arm(): void {
      writeFileSync(armFile, "on\n", "utf8");
    },
    events(kind: LoggedGitEvent["event"]): readonly string[][] {
      if (!existsSync(callLog)) return [];
      return readFileSync(callLog, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => parseJson(line, LoggedGitEventSchema))
        .filter((entry) => entry.event === kind)
        .map((entry) => entry.args);
    },
  };
}

function layoutWithAlpha(buildTarget: (dir: string) => void): (root: string) => readonly CoreTerminalSpec[] {
  return (root: string) => {
    const alpha = makeRepo(join(root, "work", "alpha-repo"), ALPHA_ORIGIN);
    buildTarget(alpha);
    return [{ address: "t1", name: "alpha-lead", kind: "claude", cwd: alpha, parent: null }];
  };
}

async function waitUntilAlphaRecognized(server: ConstructorParameters<typeof AgentsWatch>[0]): Promise<void> {
  await new AgentsWatch(server, [AGENT_ID]).until((sample) => {
    expect(sample.places[AGENT_ID], "重启前先把仓库认出来并落盘").toBe(ALPHA);
  }, 4_000);
}

it("第 1 条 认过的仓库重启后台时假 git 卡住，停后台那一刻没有还在跑的 git 子进程", async () => {
  let alpha = "";
  await withRetryEnv({
    layout: layoutWithAlpha((dir) => { alpha = dir; }),
  }, async ({ boot, stop, git }) => {
    const first = await boot();
    await waitUntilAlphaRecognized(first);
    await stop(first);

    git.breakLocal([alpha]);
    const second = await boot();
    await vi.waitFor(() => {
      expect(git.local(alpha).hung, "后台重核的 git 子进程已起并卡住").toBeGreaterThanOrEqual(1);
    }, { timeout: 2_500, interval: 25 });
    expect(git.local(alpha).stopped, "停后台之前卡住的 git 仍在跑").toBe(0);

    await stop(second);
    const afterStop = git.local(alpha);
    expect(afterStop.stopped, `停后台那一刻卡住的 git 必须已停掉：${JSON.stringify(afterStop)}`).toBe(afterStop.hung);
  });
});

it("第 2 条 认过的仓库重启后台时停后台，停完以后不再起下一条 git 命令", async () => {
  let alpha = "";
  await withOtherGroupEnv({
    configToml: "project_cache_ttl_ms = 300000\n",
    layout: layoutWithAlpha((dir) => { alpha = dir; }),
  }, async ({ root, boot, stop }) => {
    const spy = installDelayedGit(root, alpha);
    try {
      const first = await boot();
      await waitUntilAlphaRecognized(first);
      await stop(first);

      spy.arm();
      const second = await boot();
      await vi.waitFor(() => {
        expect(spy.events("start").length, "第一条 git 命令已起并进入短暂延迟").toBeGreaterThanOrEqual(1);
      }, { timeout: 2_500, interval: 25 });

      await stop(second);
      const startsAtStop = spy.events("start");
      await vi.waitFor(() => {
        expect(spy.events("done").length, "第一条 git 命令已结束").toBeGreaterThanOrEqual(1);
      }, { timeout: 2_500, interval: 25 });
      // 对照：连续跑 3 次走同一层包装脚本的 git --version，给还没停干净的重核留出起下一条命令的调度窗口。
      for (let i = 0; i < 3; i += 1) {
        await execFileAsync("git", ["--version"]);
      }
      const startsAfter = spy.events("start");
      expect(
        startsAfter.length,
        `停后台时有 ${String(startsAtStop.length)} 条，之后又多起了：${JSON.stringify(startsAfter.slice(startsAtStop.length))}`,
      ).toBe(startsAtStop.length);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it("第 1 条 后台重核的 git 收到终止信号后还要收尾一会儿，停后台也等它退出了才返回", async () => {
  let alpha = "";
  await withOtherGroupEnv({
    configToml: "project_cache_ttl_ms = 300000\n",
    layout: layoutWithAlpha((dir) => { alpha = dir; }),
  }, async ({ root, boot, stop }) => {
    // 收尾时间远长于停后台其余步骤，不靠它们碰巧拖够久。
    const spy = installDelayedGit(root, alpha, { holdMs: 2_000, exitMs: 800 });
    try {
      const first = await boot();
      await waitUntilAlphaRecognized(first);
      await stop(first);

      spy.arm();
      const second = await boot();
      await vi.waitFor(() => {
        expect(spy.events("start").length, "后台重核的 git 已起").toBeGreaterThanOrEqual(1);
      }, { timeout: 2_500, interval: 25 });

      await stop(second);
      expect(spy.events("done").length, "停后台返回时还有 git 没退出").toBe(spy.events("start").length);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it("第 3 条 没停的时候行为不变：重启后认过的仓库照旧当场回答，同时后台继续重核", async () => {
  let alpha = "";
  await withRetryEnv({
    layout: layoutWithAlpha((dir) => { alpha = dir; }),
  }, async ({ boot, stop, git }) => {
    const first = await boot();
    await waitUntilAlphaRecognized(first);
    await stop(first);

    git.breakLocal([alpha]);
    const second = await boot();
    await new AgentsWatch(second, [AGENT_ID]).until((sample) => {
      expect(sample.places[AGENT_ID], "认过的仓库照旧当场答出来").toBe(ALPHA);
      expect(git.local(alpha).stopped, "答出来时后台 git 还没结束").toBe(0);
    }, 2_500);
    await vi.waitFor(() => {
      expect(git.local(alpha).hung, "没停的时候照旧在后台发起重核").toBeGreaterThanOrEqual(1);
    }, { timeout: 2_500, interval: 25 });

    await stop(second);
  });
});
