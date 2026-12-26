// 测试等不及就收尾时（用例超时、中途失败），钩子还在等 git 问远端：夹具收尾要把这次起的进程都收掉。
// 「真 git」换成一问远端就卡住的脚本，不连网，也碰不到任何凭据助手。
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { ZERO_SHA } from "../remote-history/remote-history-test-fixture.ts";
import { createGitPushFixture, type GitPushFixture } from "./git-push-test-fixture.ts";

const PRE_PUSH_HOOK = resolve(import.meta.dirname, "..", "..", "git-push-hooks", "pre-push");

interface RunningProcess {
  readonly pid: number;
  readonly command: string;
}

/** 命令行里带着 mark 的进程。 */
async function listProcesses(mark: string): Promise<readonly RunningProcess[]> {
  const res = await spawnCommand({ bin: "/bin/ps", args: ["-axww", "-o", "pid=", "-o", "command="], cwd: "/", env: {} });
  return res.stdout.split("\n").flatMap((line) => {
    const [, pid, command] = /^\s*(\d+)\s+(.*)$/u.exec(line) ?? [];
    return pid !== undefined && command?.includes(mark) === true ? [{ pid: Number(pid), command }] : [];
  });
}

interface StuckRun {
  /** 从哪条路起到钩子。 */
  readonly via: string;
  /** origin 的网址；里面要带着夹具临时目录的名字，进程才认得出来。 */
  readonly url: (fx: GitPushFixture) => string;
  readonly command: (push: { readonly fx: GitPushFixture; readonly url: string; readonly head: string }) => {
    readonly bin: string;
    readonly args: readonly string[];
    readonly stdin?: string;
  };
}

const RUNS: readonly StuckRun[] = [
  {
    via: "直接起钩子",
    url: (fx) => `http://127.0.0.1:9/${basename(fx.tempDir)}.git`,
    command: ({ url, head }) => ({
      bin: PRE_PUSH_HOOK,
      args: ["origin", url],
      stdin: `refs/heads/topic ${head} refs/heads/topic ${ZERO_SHA}\n`,
    }),
  },
  {
    // 夹具只认得最外面的替身；钩子是替身起的真 git 再起的，隔了两层。
    via: "经替身 git push 起到钩子",
    url: (fx) => fx.remoteRepo,
    command: ({ fx }) => ({ bin: fx.shimGit, args: ["push", "origin", "HEAD:refs/heads/topic"] }),
  },
];

it.each(RUNS)("钩子问远端卡住、测试先收尾（$via）：夹具收尾以后，钩子和它起的 git 一个不留", async (run) => {
  const fx = await createGitPushFixture();
  onTestFinished(fx.cleanup);
  // 临时目录名是独一份的，写进推送网址，钩子和它起的每个进程的命令行里就都有它。
  const mark = basename(fx.tempDir);
  const url = run.url(fx);
  const asked = join(fx.tempDir, "asked");
  const stuckGit = join(fx.tempDir, "stuck-git");
  await writeExecutableScript(
    stuckGit,
    [
      "#!/bin/bash",
      `case "$*" in *--negotiate-only*) : > '${asked}'; while :; do /bin/sleep 1; done ;; esac`,
      `exec '${fx.realGitPath}' "$@"`,
      "",
    ].join("\n"),
  );
  // 要有远端没有的提交，钩子才会去问远端。
  const head = await fx.commitFile("new.txt", "干净内容\n", "新提交");
  await fx.gitLocal(["remote", "set-url", "origin", url]);
  const hook = spawnCommand({
    ...run.command({ fx, url, head }),
    cwd: fx.localRepo,
    env: { ...fx.baseEnv, ORCA_BOARD_REAL_GIT: stuckGit },
  });
  onTestFinished(async () => {
    for (const { pid } of await listProcesses(mark)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (err: unknown) {
        if (!(err instanceof Error && "code" in err && err.code === "ESRCH")) throw err;
      }
    }
    await hook;
  });
  await vi.waitFor(() => { expect(existsSync(asked)).toBe(true); }, { timeout: 10_000 });
  expect((await listProcesses(mark)).some(({ command }) => command.includes("--negotiate-only"))).toBe(true);

  await fx.cleanup();

  await vi.waitFor(async () => { expect((await listProcesses(mark)).map(({ command }) => command)).toEqual([]); }, { timeout: 3_000, interval: 100 });
});
