import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { fakeHcExecResult, type FakeHcExecOutput } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import {
  checkFreshness, formatUnverifiedMessage, refuseUnlessFresh, sideNeedsFreshWorktree, spawnNeedsFreshWorktree,
  type FreshnessDeps, type FreshnessResult, type FreshnessTarget,
} from "./work-group-freshness.ts";

const COMMIT = "a".repeat(40);
const TIP = "b".repeat(40);
const PLACE = { repoPath: "/repo", worktreePath: "/wt/new", branch: "feat/x" };
const RESUME: FreshnessTarget = { kind: "resume_branch", ...PLACE };
const NEW: FreshnessTarget = { kind: "new_branch", baseRef: "v1", ...PLACE };

type Answers = Readonly<Record<string, FakeHcExecOutput | Error>>;

/** 按 git 子命令给的回答：默认是「在最新主干上」。 */
const FRESH: Answers = {
  "rev-parse --show-toplevel": { stdout: "/land\n" },
  "ls-remote": { stdout: `ref: refs/heads/main\tHEAD\n${TIP}\tHEAD\n` },
  fetch: {},
  "rev-parse --verify": { stdout: `${COMMIT}\n` },
  "rev-list": { stdout: "2\t0\n" },
  "rev-parse --git-path": { stdout: ".git/state\n" },
  "test -e": { code: 1 },
  "printenv HOME": { stdout: "/home/bob\n" },
  "sh -c": { stdout: "/home/bob\n" },
};
const counts = (own: number, missing: number): Answers => ({ "rev-list": { stdout: `${String(own)}\t${String(missing)}\n` } });

function fakeDeps(answers: Answers, calls: RemoteExecParams[] = []): FreshnessDeps {
  const table = { ...FRESH, ...answers };
  const execOnMachine = (params: RemoteExecParams): Promise<ReturnType<typeof fakeHcExecResult>> => {
    calls.push(params);
    const isGit = params.argv[0] === "git";
    const args = params.argv.slice(params.argv[1] === "-C" ? 3 : 1);
    const key = !isGit ? params.argv.slice(0, 2).join(" ") : args[0] === "rev-parse" ? `rev-parse ${args[1] ?? ""}` : args[0] ?? "";
    const answer = table[key] ?? new Error(`unexpected git command: ${key}`);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(fakeHcExecResult(answer));
  };
  return { client: { execOnMachine } };
}

async function check(target: FreshnessTarget, answers: Answers = {}, machine = "box2"): Promise<{ result: FreshnessResult; calls: RemoteExecParams[] }> {
  const calls: RemoteExecParams[] = [];
  return { result: await checkFreshness(fakeDeps(answers, calls), machine, target), calls };
}

async function behind(target: FreshnessTarget, answers: Answers): Promise<{ message: string; command: string; prose: string }> {
  const { result } = await check(target, answers);
  if (result.state !== "behind") throw new Error(`expected behind, got ${JSON.stringify(result)}`);
  const lines = result.message.split("\n");
  const commands = lines.filter((line) => line.startsWith("git "));
  expect(commands).toHaveLength(1);
  return { message: result.message, command: commands[0] ?? "", prose: lines.filter((line) => !line.startsWith("git ")).join("\n") };
}

async function unverified(target: FreshnessTarget, answers: Answers): Promise<string> {
  const { result } = await check(target, answers);
  if (result.state !== "unverified") throw new Error(`expected unverified, got ${JSON.stringify(result)}`);
  expect(result.message).toContain("could not verify");
  expect(result.message).not.toMatch(/behind|\n/u);
  return result.message;
}

describe("哪些角色要查", () => {
  it.each([
    ["worker", undefined, true],
    ["worker", ["verdict"], true],
    ["verifier", undefined, true],
    ["verifier", ["acceptance_tests"], true],
    ["verifier", ["verdict"], false],
    ["verifier", [], false],
    ["read_only", undefined, false],
    ["read_only", ["acceptance_tests"], false],
  ] as const)("toolPolicy=%s、这一步产出 %j：%s", (toolPolicy, outputs, expected) => {
    expect(spawnNeedsFreshWorktree({ toolPolicy }, outputs === undefined ? undefined : { outputs: [...outputs] })).toBe(expected);
  });

  it("旁活只查带了 cwd 的 prototyper", () => {
    expect(sideNeedsFreshWorktree({ role: "prototyper", cwd: "/x" })).toBe(true);
    expect(sideNeedsFreshWorktree({ role: "prototyper" })).toBe(false);
    expect(sideNeedsFreshWorktree({ role: "researcher", cwd: "/x" })).toBe(false);
  });
});

describe("在最新主干上", () => {
  it("落后 0 个就放行，自己多出多少提交不管", async () => {
    expect((await check(RESUME)).result).toEqual({ state: "fresh" });
  });

  it("比的是远端现在说的默认分支，而且先拉取再解析提交", async () => {
    const { calls } = await check(RESUME, { "ls-remote": { stdout: `ref: refs/heads/release/2\tHEAD\n${TIP}\tHEAD\n` } });
    expect(calls.map((call) => call.argv.slice(3))).toEqual([
      ["ls-remote", "--symref", "origin", "HEAD"],
      ["fetch", "origin", "+refs/heads/release/2:refs/remotes/origin/release/2", "+refs/heads/feat/x:refs/remotes/origin/feat/x"],
      ["rev-parse", "--verify", "refs/remotes/origin/feat/x^{commit}"],
      ["rev-list", "--left-right", "--count", `${COMMIT}...refs/remotes/origin/release/2`],
    ]);
  });

  it.each<{ name: string; target: FreshnessTarget; refspec: string }>([
    { name: "新建分支：origin 的分支全拉", target: NEW, refspec: "+refs/heads/*:refs/remotes/origin/*" },
    { name: "现成目录：只拉默认分支", target: { kind: "existing_dir", dir: "/x" }, refspec: "+refs/heads/main:refs/remotes/origin/main" },
  ])("$name", async ({ target, refspec }) => {
    const { calls } = await check(target);
    expect(calls.filter((call) => call.argv[3] === "fetch").map((call) => call.argv.slice(4))).toEqual([["origin", refspec]]);
  });

  it("没指定目录时，先问不带 cwd 会落在哪个仓库，后面都在那里跑；本机走本机核心", async () => {
    const { calls } = await check({ kind: "existing_dir" }, {}, LOCAL_MACHINE_CODE);
    expect(calls[0]?.argv).toEqual(["git", "rev-parse", "--show-toplevel"]);
    expect(calls.slice(1).filter((call) => call.argv[0] === "git").every((call) => call.argv[2] === "/land")).toBe(true);
    expect(calls.filter((call) => call.argv[0] === "test").map((call) => call.argv[2])).toEqual(["/land/.git/state", "/land/.git/state"]);
    expect(calls.every((call) => call.onLocalCore === true && call.cwd === undefined)).toBe(true);
  });
});

describe("落后", () => {
  it("写明目录、几个提交、默认分支，单复数分开", async () => {
    expect((await behind(RESUME, counts(2, 3))).prose).toMatch(/"\/wt\/new".*3 commits behind the default branch "main"/u);
    expect((await behind(RESUME, counts(0, 1))).prose).toContain("1 commit behind");
  });

  it("现成目录：就地变基，路径里的空格和单引号照样能进 sh", async () => {
    const { command, prose } = await behind({ kind: "existing_dir", dir: "/x" }, { "rev-parse --show-toplevel": { stdout: "/dev's dir\n" }, ...counts(1, 3) });
    expect(prose).toContain("/dev's dir");
    expect(command).toBe(
      String.raw`git -C '/dev'\''s dir' fetch origin '+refs/heads/main:refs/remotes/origin/main' && git -C '/dev'\''s dir' rebase 'refs/remotes/origin/main'`,
    );
  });

  it("接着已有分支：先快进本地分支（不强推），变基后推回去，再收掉临时目录", async () => {
    const { command } = await behind(RESUME, counts(2, 3));
    expect(command.split(" && ")).toEqual([
      "git -C '/repo' fetch origin '+refs/heads/main:refs/remotes/origin/main' 'refs/heads/feat/x:refs/heads/feat/x'",
      "git -C '/repo' worktree add -- '/wt/new.rebase' 'feat/x'",
      "git -C '/wt/new.rebase' rebase 'refs/remotes/origin/main'",
      `git -C '/wt/new.rebase' push -u '--force-with-lease=refs/heads/feat/x:${COMMIT}' origin 'refs/heads/feat/x'`,
      "git -C '/repo' worktree remove -- '/wt/new.rebase'",
    ]);
  });

  it("新建分支：从 baseRef 的提交建分支，远端已有同名分支就不推，并说明去掉 baseRef 再起", async () => {
    const { command, prose } = await behind(NEW, counts(2, 3));
    expect(command).toContain(`worktree add --no-track -b 'feat/x' -- '/wt/new.rebase' ${COMMIT} && `);
    expect(command).toContain("push -u '--force-with-lease=refs/heads/feat/x:' origin 'refs/heads/feat/x'");
    expect(prose).toContain("without baseRef");
    expect(prose).not.toContain("origin/main");
  });

  it("新建分支而且 baseRef 没有自己的提交：另说换成 origin/<默认分支>", async () => {
    expect((await behind(NEW, counts(0, 3))).prose).toContain('set baseRef to "origin/main"');
  });

  it("路径里带换行时给不出一行命令，按查不到拒绝", async () => {
    expect(await unverified({ ...RESUME, repoPath: "/re\npo" }, counts(0, 3))).toContain("line break");
  });
});

describe("不露登录用户名，也不带命令打印的原话", () => {
  const HOME_PLACE = { repoPath: "/home/bob/it's a repo", worktreePath: "/home/bob/wt new", branch: "feat/x" };

  it("命令里主目录写成 \"$HOME\"，空格和单引号照样能进 sh；说明里写成 ~", async () => {
    const { command, prose, message } = await behind({ kind: "resume_branch", ...HOME_PLACE }, counts(2, 3));
    expect(command).toContain(String.raw`git -C "$HOME"/'it'\''s a repo' worktree add -- "$HOME"/'wt new.rebase' 'feat/x' && `);
    expect(command).toContain(`git -C "$HOME"/'wt new.rebase' rebase `);
    expect(prose).toContain(`worktree "~/wt new" (repository "~/it's a repo")`);
    expect(prose).toContain('finish it in "~/wt new.rebase"');
    expect(message).not.toContain("bob");
  });

  it("现成目录就是主目录本身", async () => {
    const { command, message } = await behind({ kind: "existing_dir", dir: "/root" }, { "rev-parse --show-toplevel": { stdout: "/root\n" }, "printenv HOME": { stdout: "/root/\n" }, "sh -c": { stdout: "/root\n" }, ...counts(0, 1) });
    expect(command).toMatch(/^git -C "\$HOME" fetch .* && git -C "\$HOME" rebase /u);
    expect(message).toContain('directory "~"');
  });

  const HOMES_UNKNOWN: readonly { name: string; home: FakeHcExecOutput | Error }[] = [
    { name: "主目录是别处", home: { stdout: "/home/bo\n" } },
    { name: "问不到主目录", home: { code: 1 } },
    { name: "问主目录的命令发不出去", home: new Error("down") },
    { name: "主目录不是绝对路径", home: { stdout: "\n" } },
  ];
  const answersFor = (home: FakeHcExecOutput | Error): Answers => ({ ...counts(2, 3), "printenv HOME": home, "sh -c": home });

  it.each(HOMES_UNKNOWN)("$name，路径又像别人的主目录：不给命令，只写说明", async ({ home }) => {
    for (const root of ["/home/bob", "/var/home/bob", "/data/home/bob", "/Users/bob", "/root"]) {
      const { result } = await check({ kind: "resume_branch", repoPath: `${root}/repo`, worktreePath: `${root}/wt`, branch: "feat/x" }, answersFor(home));
      expect(result).toMatchObject({ state: "behind" });
      const message = result.state === "behind" ? result.message : "";
      expect(message).not.toMatch(/bob|\/root|\ngit /u);
      expect(message).toMatch(/no command is shown/iu);
      expect(message).toContain('rebase branch "feat/x" onto "origin/main"');
    }
  });

  it.each(HOMES_UNKNOWN)("$name，路径不像主目录：命令照给", async ({ home }) => {
    const { command } = await behind(RESUME, answersFor(home));
    expect(command).toContain("git -C '/repo' worktree add -- '/wt/new.rebase'");
  });

  it("主目录是软链接：git 给的真实位置也认得出来，命令里不带账号名", async () => {
    const { command, message } = await behind({ kind: "existing_dir", dir: "/home/bob/wt" }, {
      "rev-parse --show-toplevel": { stdout: "/disk2/people/bob/wt\n" }, "sh -c": { stdout: "/disk2/people/bob\n" }, ...counts(0, 1),
    });
    expect(command).toMatch(/^git -C "\$HOME"\/'wt' fetch /u);
    expect(message).toContain('directory "~/wt"');
    expect(message).not.toContain("bob");
  });

  it("没落后就不去问主目录", async () => {
    expect((await check(RESUME)).calls.some((call) => call.argv[0] === "printenv")).toBe(false);
  });

  it.each<{ name: string; answer: FakeHcExecOutput | Error }>([
    { name: "命令失败", answer: { code: 128, stderr: "fatal: /home/bob secret" } },
    { name: "命令发不出去", answer: new Error("/home/bob secret") },
  ])("查不到：$name", async ({ answer }) => {
    const message = await unverified({ kind: "existing_dir", dir: "/home/bob/x" }, { "rev-parse --show-toplevel": answer });
    expect(message).toContain('directory "~/x"');
    expect(message).not.toMatch(/bob|secret/u);
  });
});

it("拒绝用的错误：落后和查不到都是 INVALID_INPUT + worktree，在最新主干上是 null", async () => {
  expect(await refuseUnlessFresh(fakeDeps({}), "box2", RESUME)).toBeNull();
  for (const bad of [counts(1, 3), { "rev-list": { stdout: "" } }]) expect(await refuseUnlessFresh(fakeDeps(bad), "box2", RESUME)).toMatchObject({ code: "INVALID_INPUT", field: "worktree" });
});

describe("查不到", () => {
  it.each<{ name: string; answers: Answers; reason: string }>([
    { name: "拉取失败", answers: { fetch: { code: 128, stderr: "fatal: no route" } }, reason: "git fetch failed on machine \"box2\": exit code 128" },
    { name: "拉取超时", answers: { fetch: { code: null, timedOut: true } }, reason: "git fetch timed out" },
    { name: "命令发不出去", answers: { "ls-remote": new Error("link down") }, reason: "git ls-remote could not run on machine \"box2\": call_failed" },
    { name: "远端没有默认分支", answers: { "ls-remote": { stdout: "" } }, reason: "does not report a default branch" },
    { name: "远端 HEAD 不指向分支", answers: { "ls-remote": { stdout: `${TIP}\tHEAD\n` } }, reason: "does not report a default branch" },
    { name: "只有别的引用叫 HEAD", answers: { "ls-remote": { stdout: "ref: refs/heads/old\trefs/remotes/origin/HEAD\n" } }, reason: "does not report a default branch" },
    { name: "提交不存在", answers: { "rev-parse --verify": { code: 128, stderr: "fatal: Needed a single revision" } }, reason: "is not a known commit" },
    { name: "数数命令失败", answers: { "rev-list": { code: 128, stderr: "fatal: bad object" } }, reason: "git rev-list failed" },
    { name: "数出来的不是数字", answers: { "rev-list": { stdout: "" } }, reason: "unreadable commit count" },
  ])("$name", async ({ answers, reason }) => {
    expect(await unverified(RESUME, answers)).toContain(reason);
  });

  it("不是 git 仓库：没指定目录的提示用 worktree，指定了的不提", async () => {
    const answers: Answers = { "rev-parse --show-toplevel": { code: 128, stderr: "fatal: not a git repository" } };
    expect(await unverified({ kind: "existing_dir" }, answers)).toContain("Pass worktree");
    expect(await unverified({ kind: "existing_dir", dir: "/plain" }, answers)).not.toContain("Pass worktree");
  });

  it.each<{ name: string; answer: FakeHcExecOutput; fetches: number }>([
    { name: "失败的再拉一次", answer: { code: 1 }, fetches: 2 },
    { name: "超时的不再拉", answer: { code: null, timedOut: true }, fetches: 1 },
  ])("拉取$name", async ({ answer, fetches }) => {
    const { result, calls } = await check(RESUME, { fetch: answer });
    expect(result.state).toBe("unverified");
    expect(calls.filter((call) => call.argv[3] === "fetch")).toHaveLength(fetches);
  });

  it("拉取第一次失败、第二次成功就照常往下查", async () => {
    let failures = 1;
    const inner = fakeDeps({}).client;
    const execOnMachine = (params: RemoteExecParams): ReturnType<typeof inner.execOnMachine> =>
      params.argv[3] === "fetch" && failures-- > 0 ? Promise.resolve(fakeHcExecResult({ code: 1 })) : inner.execOnMachine(params);
    expect(await checkFreshness({ client: { execOnMachine } }, "box2", RESUME)).toEqual({ state: "fresh" });
  });

  it.each<{ name: string; answers: Answers; reason: string }>([
    { name: "变基做到一半", answers: { "test -e": { code: 0 } }, reason: "git rebase --continue or git rebase --abort" },
    { name: "看不出变基做没做完", answers: { "test -e": { code: 2 } }, reason: "test -e failed" },
    { name: "看不出变基做没做完（超时）", answers: { "test -e": { code: null, timedOut: true } }, reason: "test -e timed out" },
  ])("现成目录：$name", async ({ answers, reason }) => {
    expect(await unverified({ kind: "existing_dir", dir: "/x" }, answers)).toContain(reason);
  });

  it("别处的拉取失败也能用同一句说明", () => {
    expect(formatUnverifiedMessage('repository "/repo"', "git fetch origin timed out")).toMatch(/could not verify.*\/repo.*timed out/u);
  });
});
