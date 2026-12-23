// 假 GitHub 夹具的收尾：返回时，还在往自己目录里写的假 gh 已经结束，目录也删掉了，不报错。
// 用真适配器（adapterFor）起真的子进程；只把 github.command 那个文件换成「先不停地写一阵，再照原样回包」的慢版本。
// 先后靠两个标记文件对齐，不靠估时间：慢 gh 写了第一个文件才放 started；测试放了 release，慢 gh 才开始数最后那一小段。
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GithubMergeAdapter } from "../adapters/github-merge.ts";
import { MERGE_PR, MERGE_REMOTE } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { findRunningProcessesByCmdline } from "./host-process-inspection-test-fixture.ts";
import { PR, adapterFor, createFakeGithub, onMergeCleanup, runMergeCleanups } from "./work-group-merge-fake-github-test-fixture.ts";

/** 放行后还接着写多久。 */
const KEEP_WRITING_MS = 500;
/** 一直没人放行时写到多久为止（比适配器的 4 秒超时短）：测试中途失败也不留下进程。 */
const GIVE_UP_MS = 3_000;
const STARTED = { timeout: 3_000, interval: 10 };
const PARAMS = { remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1 };

interface SlowGithub {
  readonly dir: string;
  readonly signals: string;
  /** 经真适配器发起一次调用，等到假 gh 已经在写了才返回。 */
  startAndWaitUntilWriting(run: (adapter: GithubMergeAdapter) => Promise<unknown>): Promise<void>;
  /** 让假 gh 写完最后一小段就结束。 */
  release(): void;
  /** 发起过的调用都有了结果（假 gh 都退出了）。 */
  settled(): Promise<unknown>;
  /** 还活着的假 gh：命令行里带这份假 gh 路径的进程。 */
  running(): readonly string[];
}

const slowGithubs: SlowGithub[] = [];

function slowDown(command: string, signals: string): void {
  const [shebang = "", ...body] = readFileSync(command, "utf8").split("\n");
  const slowPart = String.raw`{
  const { appendFileSync, existsSync } = require("node:fs");
  const { join } = require("node:path");
  const signals = ${JSON.stringify(signals)};
  const write = (n) => {
    try { appendFileSync(join(__dirname, "slow-" + String(n % 200)), "x"); }
    catch (err) { if (err.code !== "ENOENT") throw err; } // 目录被删了也接着跑，跟真的写到一半一样
  };
  write(0);
  appendFileSync(join(signals, "started"), "");
  let stopAt = Date.now() + ${String(GIVE_UP_MS)};
  let released = false;
  for (let n = 1; Date.now() < stopAt; n += 1) {
    write(n);
    if (!released && existsSync(join(signals, "release"))) {
      released = true;
      stopAt = Date.now() + ${String(KEEP_WRITING_MS)};
    }
  }
}`;
  writeFileSync(command, [shebang, slowPart, ...body].join("\n"), "utf8");
}

function createSlowGithub(): SlowGithub {
  const github = createFakeGithub({ beforeMerge: [PR.queueGreen] });
  const signals = realpathSync(mkdtempSync(join(tmpdir(), "orca-merge-gh-signals-")));
  slowDown(github.command, signals);
  const adapter = adapterFor(github);
  const calls: Promise<unknown>[] = [];
  const slow: SlowGithub = {
    dir: dirname(github.command),
    signals,
    startAndWaitUntilWriting: async (run) => {
      calls.push(run(adapter));
      await vi.waitFor(() => { expect(existsSync(join(signals, "started")), "the slow fake gh started writing").toBe(true); }, STARTED);
    },
    release: () => { writeFileSync(join(signals, "release"), ""); },
    settled: () => Promise.allSettled(calls),
    running: () => findRunningProcessesByCmdline(github.command),
  };
  slowGithubs.push(slow);
  return slow;
}

/** 跑一遍收尾，记下它返回那一刻外面看得到的样子。 */
async function cleanUpAndLook(slow: SlowGithub): Promise<{ readonly cleanup: PromiseSettledResult<void>; readonly dirLeft: boolean; readonly ghRunning: readonly string[] }> {
  const [cleanup] = await Promise.allSettled([runMergeCleanups()]);
  return { cleanup, dirLeft: existsSync(slow.dir), ghRunning: slow.running() };
}

const CLEAN = { cleanup: { status: "fulfilled", value: undefined }, dirLeft: false, ghRunning: [] };

afterEach(async () => {
  const used = slowGithubs.splice(0);
  try {
    for (const slow of used) {
      slow.release();
      await slow.settled();
    }
    await runMergeCleanups();
  } finally {
    for (const slow of used) for (const dir of [slow.dir, slow.signals]) rmSync(dir, { recursive: true, force: true });
  }
});

describe("fake GitHub cleanup while a fake gh is still writing", () => {
  it("returns only after the running gh has exited and its directory is gone", async () => {
    const slow = createSlowGithub();
    await slow.startAndWaitUntilWriting((adapter) => adapter.inspectPullRequestMergeState(PARAMS));

    slow.release();
    expect(await cleanUpAndLook(slow)).toEqual(CLEAN);
  });

  it("also covers a gh started while a later-registered cleanup (the server) is still stopping", async () => {
    const slow = createSlowGithub();
    // 后台也是这样登记的：比假 GitHub 晚登记、先收；停下之前它还可能再起一次 gh。
    onMergeCleanup(async () => {
      await slow.startAndWaitUntilWriting((adapter) => adapter.executePullRequestMerge(PARAMS));
      slow.release();
    });

    expect(await cleanUpAndLook(slow)).toEqual(CLEAN);
  });
});
