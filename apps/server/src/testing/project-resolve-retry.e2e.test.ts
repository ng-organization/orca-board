import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { CoreTerminalSpec } from "./project-other-group-core-test-fixture.ts";
import { OTHER_KIND, makeFolder, makeRepo } from "./project-other-group-test-fixture.ts";
import {
  AgentsWatch, MISSING, isGitFailureRecord, leakedPaths, namesRemoteMachine, readDiagnosticLog, withRetryEnv,
  type AgentsSample, type FlakyGit, type RetryEnv,
} from "./project-resolve-retry-test-fixture.ts";

// #1064 验收第 1–4 条（接口这一层）：后台用假的 herdr-core 摆出终端，PATH 上的 git 换成能「卡住不答」的替身，
// 看 `/api/agents` 里每个 AI 归在哪、诊断日志里记了什么。
// - 本机 git「超时」：替身对坏掉的目录（`git -C <目录> …`）一直不答，只有后台自己的时限能停掉它（停掉时替身记一笔）；
//   远端 git「超时」：herdr-core 对坏掉的目录直接答「超时」。恢复（heal）后两边都照常跑真 git。
// - 「归在哪」：`other`（「其他」组）、`<种类>:<项目名>`、列出来但不在任何项目组里、没列出来。
//   「正在识别」在接口里怎么表示不判（看板文字由 board 那个文件判），只判还没认出来时 AI 列着、且不在「其他」组。
// - 项目缓存是默认的 5 分钟，测试里没有任何东西靠缓存过期重认；herdr-core 那边也不推任何变化。
// - 每个用例都在 e2e 的 20 秒里跑完，所以重认的退避头几步要在几秒内（本机一次超时就要 3 秒）。

const ALPHA_ORIGIN = "https://example.com/example-org/alpha-repo.git";
const GAMMA_ORIGIN = "https://example.com/example-org/gamma-repo.git";
const ALPHA = "remote_repo:alpha-repo";
const BETA = "local:beta-repo";
const GAMMA = "remote_repo:gamma-repo";
// t1 在本机仓库 alpha（带远端）、t2 在它的子目录、t3 在本机仓库 beta（没远端）、t4 在 box2 上的仓库 gamma（带远端）。
const EXPECTED: Readonly<Record<string, string>> = { "m1:t1": ALPHA, "m1:t2": ALPHA, "m1:t3": BETA, "m2:t4": GAMMA };
const REPO_AIS = Object.keys(EXPECTED);

interface Dirs {
  readonly alpha: string;
  readonly alphaSrc: string;
  readonly beta: string;
  readonly scratchX: string;
  readonly gammaOnBox2: string;
  readonly scratchYOnBox2: string;
}

function buildDirs(root: string): Dirs {
  const alpha = makeRepo(join(root, "work", "alpha-repo"), ALPHA_ORIGIN);
  return {
    alpha,
    alphaSrc: makeFolder(join(alpha, "src")),
    beta: makeRepo(join(root, "work", "beta-repo"), null),
    scratchX: makeFolder(join(root, "loose", "scratch-x")),
    gammaOnBox2: makeRepo(join(root, "box2-disk", "gamma-repo"), GAMMA_ORIGIN),
    scratchYOnBox2: makeFolder(join(root, "box2-disk", "scratch-y")),
  };
}

function repoAis(d: Dirs): readonly CoreTerminalSpec[] {
  return [
    { address: "t1", name: "alpha-lead", kind: "claude", cwd: d.alpha, parent: null },
    { address: "t2", name: "alpha-sub", kind: "claude", cwd: d.alphaSrc, parent: null },
    { address: "t3", name: "beta-solo", kind: "claude", cwd: d.beta, parent: null },
    { address: "box2/t4", name: "gamma-remote", kind: "claude", cwd: d.gammaOnBox2, parent: null },
  ];
}

/** 摆好仓库和终端（四个仓库里的 AI，加 `extra` 给的），box2 连着。 */
async function withRepos(
  extra: (d: Dirs) => readonly CoreTerminalSpec[],
  body: (env: RetryEnv, d: Dirs) => Promise<void>,
): Promise<void> {
  let dirs: Dirs | null = null;
  await withRetryEnv({
    machines: { box2: "connected" },
    layout: (root) => {
      const built = buildDirs(root);
      dirs = built;
      return [...repoAis(built), ...extra(built)];
    },
  }, async (env) => {
    if (dirs === null) throw new Error("layout did not run");
    await body(env, dirs);
  });
}

function localFolders(d: Dirs): readonly string[] {
  return [d.alpha, d.alphaSrc, d.beta];
}

/** 本机每个仓库目录的 git 调用里，`pick` 那一项最少的数。 */
function fewestLocal(git: FlakyGit, d: Dirs, pick: "hung" | "stopped" | "ran"): number {
  return Math.min(...localFolders(d).map((folder) => git.local(folder)[pick]));
}

function pickRepoAis(sample: AgentsSample): Record<string, string | undefined> {
  return Object.fromEntries(REPO_AIS.map((id) => [id, sample.places[id]]));
}

/** 还没认出来时：每个 AI 都列着（不是没列出来），而且不在「其他」组。 */
function expectListedNotOther(sample: AgentsSample, where: string): void {
  for (const id of REPO_AIS) {
    expect(sample.places[id], `${id} 还没认出来时要列着：${where}`).not.toBe(MISSING);
    expect(sample.places[id], `${id} 还没认出来时不进「其他」：${where}`).not.toBe(OTHER_KIND);
  }
}

function expectNeverOther(watch: AgentsWatch, ids: readonly string[]): void {
  for (const id of ids) {
    expect(watch.history(id), `${id} 从头到尾没进过「其他」`).not.toContain(OTHER_KIND);
  }
}

it("#1064 第 1 条 端到端：后台启动时本机 git 连续超时 2 次、远端连续超时 3 次后恢复，中间这些 AI 列着但不进「其他」，恢复后一个重认周期内都归到正确项目", async () => {
  await withRepos(() => [], async ({ boot, git }, d) => {
    git.breakLocal("all");
    git.breakRemote("all");
    const watch = new AgentsWatch(await boot(), REPO_AIS);
    await watch.until((sample) => {
      const counts = JSON.stringify({ local: localFolders(d).map((f) => git.local(f)), remote: git.remote(d.gammaOnBox2) });
      expect(fewestLocal(git, d, "hung"), `本机每个仓库目录的 git 都卡住过 2 次（第 2 次是后台自己重认）：${counts}`).toBeGreaterThanOrEqual(2);
      expect(git.remote(d.gammaOnBox2).timedOut, `远端 gamma 的 git 超时过 3 次：${counts}`).toBeGreaterThanOrEqual(3);
      expectListedNotOther(sample, JSON.stringify(sample.places));
    }, 12_000);
    git.heal();
    await watch.until((sample) => {
      expect(pickRepoAis(sample), "git 恢复后一个重认周期内都归到正确项目").toEqual(EXPECTED);
    }, 8_000);
    expectNeverOther(watch, REPO_AIS);
  });
});

it("#1064 第 1 条 诊断日志：本机、远端的 git 超时各留一条记录，带原因和耗时，不带本机绝对路径", async () => {
  await withRepos(() => [], async ({ boot, git, root }, d) => {
    git.breakLocal("all");
    git.breakRemote("all");
    const server = await boot();
    const watch = new AgentsWatch(server, REPO_AIS);
    await watch.until(() => {
      expect(fewestLocal(git, d, "stopped"), "本机每个仓库目录的 git 都已被后台的时限停掉过一次").toBeGreaterThanOrEqual(1);
      expect(git.remote(d.gammaOnBox2).timedOut, "远端 gamma 的 git 超时过").toBeGreaterThanOrEqual(1);
    }, 8_000);
    const { local, remote } = await vi.waitFor(() => {
      const failures = readDiagnosticLog(server).filter(isGitFailureRecord);
      const dump = failures.length > 0 ? failures.map((r) => r.line).join("\n") : "(没有一条带原因和耗时的 git / 认项目失败记录)";
      const split = { local: failures.filter((r) => !namesRemoteMachine(r)), remote: failures.filter((r) => namesRemoteMachine(r)) };
      expect(split.local.length, `本机 git 超时有记录：\n${dump}`).toBeGreaterThan(0);
      expect(split.remote.length, `远端（box2 / m2）git 超时有记录：\n${dump}`).toBeGreaterThan(0);
      return split;
    }, { timeout: 2_000, interval: 50 });
    for (const record of local) {
      expect(leakedPaths(record, [root, tmpdir(), process.cwd()]), `本机记录不带本机绝对路径：${record.line}`).toEqual([]);
    }
    for (const record of remote) {
      expect(leakedPaths(record, [join(root, "orca-home"), join(root, "home"), process.cwd()]), `远端记录不带本机绝对路径：${record.line}`).toEqual([]);
    }
  });
});

it("#1064 第 2 条 重启后「上次已知」立即恢复：同一个库重启，重启后本机 git 一直不答、远端 git 超时，重启前认出的项目马上原样恢复，不等 git，也不掉进「其他」或「正在识别」", async () => {
  await withRepos(() => [], async ({ boot, stop, git }, d) => {
    const first = await boot();
    await new AgentsWatch(first, REPO_AIS).until((sample) => { expect(pickRepoAis(sample), "重启前都认出来了").toEqual(EXPECTED); }, 8_000);
    await stop(first);
    git.breakLocal("all");
    git.breakRemote("all");
    const watch = new AgentsWatch(await boot(), REPO_AIS);
    await watch.until((sample) => {
      expect(pickRepoAis(sample), "重启后马上恢复成重启前的项目").toEqual(EXPECTED);
      expect(localFolders(d).map((f) => git.local(f).stopped), "这时本机 git 一次都还没答（也还没超时），恢复不是等 git 等来的").toEqual([0, 0, 0]);
    }, 2_500);
    await watch.until(() => {
      expect(fewestLocal(git, d, "stopped"), "重启后本机每个仓库目录的 git 都超时过一次").toBeGreaterThanOrEqual(1);
      expect(git.remote(d.gammaOnBox2).timedOut, "重启后远端 gamma 的 git 超时过").toBeGreaterThanOrEqual(1);
    }, 8_000);
    for (const id of REPO_AIS) {
      const seen = watch.history(id).filter((place) => place !== MISSING);
      expect(seen, `${id} 重启后一直是原来的项目（没进「其他」、没变「正在识别」）：${watch.history(id).join(" → ")}`).toEqual([EXPECTED[id]]);
    }
  });
});

it("#1064 第 3 条 确定不在仓库里的目录：git 答「不是仓库」时本机、远端的 AI 都正常归「其他」，之后不再重认（同一段时间里超时的仓库被重认了好几次）", async () => {
  const extra = (d: Dirs): readonly CoreTerminalSpec[] => [
    { address: "t5", name: "loose-local", kind: "claude", cwd: d.scratchX, parent: null },
    { address: "box2/t6", name: "loose-remote", kind: "claude", cwd: d.scratchYOnBox2, parent: null },
  ];
  await withRepos(extra, async ({ boot, git }, d) => {
    git.breakRemote([d.gammaOnBox2]);
    const watch = new AgentsWatch(await boot(), [...REPO_AIS, "m1:t5", "m2:t6"]);
    await watch.until((sample) => {
      expect({ t5: sample.places["m1:t5"], t6: sample.places["m2:t6"] }, "不在仓库里的两个 AI 归「其他」").toEqual({ t5: OTHER_KIND, t6: OTHER_KIND });
    }, 5_000);
    const settled = { local: git.local(d.scratchX).ran, remote: git.remote(d.scratchYOnBox2).ran };
    const gammaAtSettle = git.remote(d.gammaOnBox2).timedOut;
    await watch.until(() => {
      expect(git.remote(d.gammaOnBox2).timedOut, "对照：超时的仓库 gamma 在这段时间里又被重认了 2 次").toBeGreaterThanOrEqual(gammaAtSettle + 2);
    }, 10_000);
    expect({ local: git.local(d.scratchX).ran, remote: git.remote(d.scratchYOnBox2).ran }, "不在仓库里的目录这段时间里没再问 git").toEqual(settled);
    // 头一次见的目录，开头可以先是一次「正在识别」；之后只能是「其他」。
    const placed = (id: string): readonly string[] => {
      const seen = watch.history(id).filter((p) => p !== MISSING);
      return seen[0]?.startsWith("resolving:") === true ? seen.slice(1) : seen;
    };
    expect({ t5: placed("m1:t5"), t6: placed("m2:t6") }, "认完以后一直在「其他」")
      .toEqual({ t5: [OTHER_KIND], t6: [OTHER_KIND] });
  });
});

it("#1064 第 4 条 埋错「去掉重认」：每个仓库只超时一次就恢复，herdr-core 那边什么都不变（不新增终端、不换目录、不重连），后台也要自己再问 git 并改对归属", async () => {
  await withRepos(() => [], async ({ boot, git }, d) => {
    git.breakLocal("all");
    git.breakRemote("all");
    const watch = new AgentsWatch(await boot(), REPO_AIS);
    await watch.until(() => {
      expect(fewestLocal(git, d, "stopped"), "本机每个仓库目录的第一次 git 都超时了").toBeGreaterThanOrEqual(1);
      expect(git.remote(d.gammaOnBox2).timedOut, "远端 gamma 的第一次 git 超时了").toBeGreaterThanOrEqual(1);
    }, 8_000);
    git.heal();
    await vi.waitFor(() => {
      const ran = { local: localFolders(d).map((f) => git.local(f).ran), remote: git.remote(d.gammaOnBox2).ran };
      expect(Math.min(...ran.local, ran.remote), `恢复后（这段时间不读接口）后台自己又问了每个目录的 git：${JSON.stringify(ran)}`).toBeGreaterThanOrEqual(1);
    }, { timeout: 8_000, interval: 50 });
    await watch.until((sample) => { expect(pickRepoAis(sample), "重认后归到正确项目").toEqual(EXPECTED); }, 3_000);
  });
});

it("#1064 第 4 条 埋错「临时失败当成不在仓库缓存」：项目缓存 5 分钟，超时期间这些 AI 不进「其他」，恢复后马上改对；真正不在仓库的目录照常进「其他」", async () => {
  const extra = (d: Dirs): readonly CoreTerminalSpec[] => [{ address: "t5", name: "loose-local", kind: "claude", cwd: d.scratchX, parent: null }];
  await withRepos(extra, async ({ boot, git }, d) => {
    git.breakLocal(localFolders(d));
    git.breakRemote([d.gammaOnBox2]);
    const watch = new AgentsWatch(await boot(), [...REPO_AIS, "m1:t5"]);
    await watch.until((sample) => {
      expect(fewestLocal(git, d, "stopped"), "本机每个仓库目录的 git 都超时过").toBeGreaterThanOrEqual(1);
      expect(git.remote(d.gammaOnBox2).timedOut, "远端 gamma 的 git 超时过 2 次").toBeGreaterThanOrEqual(2);
      expect(sample.places["m1:t5"], "对照：真正不在仓库的 t5 照常进「其他」").toBe(OTHER_KIND);
      expectListedNotOther(sample, JSON.stringify(sample.places));
    }, 10_000);
    git.heal();
    await watch.until((sample) => { expect(pickRepoAis(sample), "恢复后没被当成「不在仓库」缓存住，马上改对").toEqual(EXPECTED); }, 8_000);
    expectNeverOther(watch, REPO_AIS);
  });
});
