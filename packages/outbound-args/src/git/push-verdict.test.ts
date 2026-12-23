import { expect, it } from "vitest";
import { classifyGitPush, judgeGitPush, parseGitPushInvocation } from "../index.ts";

// 推送的判断只有这一份。前半验 classifyGitPush，计划一律由现成解析给出，不手造；
// 解析时就拒掉的（比如分支前面加 +）走不到它，在后半的 judgeGitPush 里验。

interface PushSetup {
  readonly ownBranch?: string | null;
  readonly protectedBranches?: readonly string[];
}

/** 每行：git push 后面的参数，为什么这样判。 */
type PushRow = readonly [args: string, why: string];

function classify(args: string, setup: PushSetup = {}): unknown {
  const plan = parseGitPushInvocation([], args.split(" ").filter((arg) => arg.length > 0));
  if (plan.kind !== "push") throw new Error(`现成解析没有当成推送：git push ${args}`);
  const classifier: unknown = classifyGitPush;
  if (typeof classifier !== "function") throw new Error("classifyGitPush 不是函数");
  const verdict: unknown = Reflect.apply(classifier, undefined, [
    plan,
    {
      ownBranch: setup.ownBranch === undefined ? "feat/a" : setup.ownBranch,
      protectedBranches: setup.protectedBranches ?? ["main"],
    },
  ]);
  return verdict;
}

const PLAIN = { kind: "plain" };
const OWN_BRANCH_LEASE = { kind: "own_branch_lease" };
const DELETE_REMOTE = { kind: "delete_remote" };
const NOT_EMPTY: unknown = expect.stringMatching(/\S/u);
const REFUSED = { kind: "refused", code: NOT_EMPTY };

const PLAIN_PUSHES: readonly PushRow[] = [
  ["origin feat/a", "推自己的分支"],
  ["-u origin feat/a", "第一次推送"],
  ["origin HEAD:feat/a", "从当前提交推过去"],
  ["origin refs/heads/feat/a", "分支写全名"],
  ["origin feat/b", "推别的分支，不带强推"],
  ["origin feat/a feat/b", "一次推两条，都不带强推"],
  ["origin fix/main-menu", "分支名里有 main，不是主干"],
];

const OWN_LEASES: readonly PushRow[] = [
  ["--force-with-lease origin feat/a", "参数在前"],
  ["origin feat/a --force-with-lease", "参数在后"],
  ["-u --force-with-lease origin feat/a", "带着别的无关参数"],
  ["--force-with-lease=feat/a origin feat/a", "写明保护哪条分支"],
  ["--force-with-lease=feat/a:abc1234 origin feat/a", "写明远端应该是哪个提交"],
  ["--force-with-lease origin HEAD:feat/a", "从当前提交推过去"],
  ["--force-with-lease origin feat/a:feat/a", "来去都写明"],
  ["--force-with-lease origin refs/heads/feat/a", "分支写全名"],
  ["--force-with-lease origin HEAD:refs/heads/feat/a", "目标写全名"],
];

const DELETIONS: readonly PushRow[] = [
  ["origin --delete feat/old", "长参数"],
  ["-d origin feat/old", "短参数"],
  ["origin :feat/old", "冒号写法"],
  ["origin :refs/heads/feat/old", "冒号写法，写全名"],
  ["origin --delete feat/old feat/older", "一次删两条"],
];

const REFUSED_MAIN: readonly PushRow[] = [
  ["origin main", "直接推主干"],
  ["origin HEAD:main", "从当前提交推到主干"],
  ["origin feat/a:refs/heads/main", "主干写全名"],
  ["origin HEAD:heads/main", "主干写半截名，git 照认"],
  ["origin feat/a main", "两条里夹了主干"],
  ["--force-with-lease origin main", "带保护推主干"],
  ["origin --delete main", "删主干"],
  ["origin :main", "删主干，冒号写法"],
  ["origin --delete feat/old main", "删两条，夹了主干"],
  ["--all origin", "全部分支，里面有主干"],
  ["origin refs/heads/*:refs/heads/*", "通配符，里面有主干"],
];

const REFUSED_FORCE: readonly PushRow[] = [
  ["--force origin feat/a", "强推自己的分支"],
  ["-f origin feat/a", "短参数"],
  ["-uf origin feat/a", "短参数合写"],
  ["--mirror origin", "镜像推送"],
  ["--prune origin feat/a", "会顺带删远端分支"],
  ["--force-with-lease --force origin feat/a", "带保护，又混了 --force"],
  ["-f --force-with-lease origin feat/a", "带保护，又混了 -f"],
  ["--force-with-lease --mirror origin", "带保护，又混了 --mirror"],
];

const REFUSED_LEASE: readonly PushRow[] = [
  ["--force-with-lease origin feat/b", "别人的分支"],
  ["--force-with-lease origin feat/a:feat/b", "从自己的分支推到别人的分支"],
  ["--force-with-lease origin feat/a-2", "名字开头一样，不是同一条"],
  ["--force-with-lease origin feat/a feat/b", "两条里夹了别人的"],
  ["--force-with-lease origin feat/a HEAD:main", "两条里夹了主干"],
  ["--force-with-lease", "远端和分支都没写"],
  ["--force-with-lease origin", "没写分支"],
  ["--force-with-lease=feat/a origin", "只在保护参数里写了分支"],
  ["--force-with-lease origin :", "冒号两边都空，推哪些要看远端"],
];

it.each(PLAIN_PUSHES)("平常推送｜git push %s｜%s", (args) => {
  expect(classify(args)).toEqual(PLAIN);
});

it.each(OWN_LEASES)("带保护地推自己的分支｜git push %s｜%s", (args) => {
  expect(classify(args)).toEqual(OWN_BRANCH_LEASE);
});

it.each(DELETIONS)("只删远端分支｜git push %s｜%s", (args) => {
  expect(classify(args)).toEqual(DELETE_REMOTE);
});

it.each([...REFUSED_MAIN, ...REFUSED_FORCE, ...REFUSED_LEASE])("拒｜git push %s｜%s", (args) => {
  expect(classify(args)).toEqual(REFUSED);
});

it.each([
  ["--no-verify origin feat/a", "参数在前"],
  ["origin feat/a --no-verify", "参数在后"],
  ["-u --no-verify origin feat/a", "带着别的无关参数"],
  ["--no-verify --force-with-lease origin feat/a", "带保护地推自己的分支也不行"],
  ["--verify --no-verify origin feat/a", "两个都写，后一个算数"],
])("拒：跳过推送前的检查｜git push %s｜%s", (args) => {
  expect(classify(args)).toEqual(REFUSED);
});

it("明写不跳过检查的，跟没写一样", () => {
  expect(classify("--verify origin feat/a")).toEqual(PLAIN);
  expect(classify("--no-verify --verify origin feat/a")).toEqual(PLAIN);
  expect(classify("--verify --force-with-lease origin feat/a")).toEqual(OWN_BRANCH_LEASE);
});

it("拒：一次又推又删，算不上平常推送，也算不上只删", () => {
  expect(classify("origin feat/a :feat/old")).toEqual(REFUSED);
});

it("不知道自己是哪条分支：强推一律拒，平常推送和删远端分支照旧", () => {
  const unknown = { ownBranch: null };
  expect(classify("--force-with-lease origin feat/a", unknown)).toEqual(REFUSED);
  expect(classify("--force origin feat/a", unknown)).toEqual(REFUSED);
  expect(classify("origin feat/a", unknown)).toEqual(PLAIN);
  expect(classify("origin :feat/old", unknown)).toEqual(DELETE_REMOTE);
});

it("自己是哪条分支、哪些是主干，都照传进来的算", () => {
  expect(classify("--force-with-lease origin feat/b", { ownBranch: "feat/b" })).toEqual(OWN_BRANCH_LEASE);
  expect(classify("--force-with-lease origin main", { ownBranch: "main" })).toEqual(REFUSED);
  expect(classify("origin release", { protectedBranches: ["main", "release"] })).toEqual(REFUSED);
  expect(classify("origin release", { protectedBranches: ["main"] })).toEqual(PLAIN);
});

function judge(args: string, setup: PushSetup = {}): string {
  const { decision, code } = judgeGitPush(args.split(" ").filter((arg) => arg.length > 0), {
    ownBranch: setup.ownBranch === undefined ? "feat/a" : setup.ownBranch,
    protectedBranches: setup.protectedBranches ?? ["main"],
  });
  return `${decision} ${code}`;
}

it.each(OWN_LEASES)("放：带保护地推自己的分支｜git push %s｜%s", (args) => {
  expect(judge(args)).toBe("allow own_branch_lease");
});

it.each([
  ["origin feat/a", "平常推"],
  ["-u origin feat/a", "第一次推送"],
  ["origin HEAD:feat/a", "从当前提交推过去，去向写明了"],
  ["origin feat/a:refs/heads/feat/a", "目标写全名"],
  ["origin -- feat/a", "选项到此为止"],
  ["--recurse-submodules=check origin feat/a", "只查子模块，不推"],
  ["-o ci.skip origin feat/a", "选项带值"],
  ["-o --what origin feat/a", "值长得像选项，还是值"],
])("放：只推到自己那条写明了的分支｜git push %s｜%s", (args) => {
  expect(judge(args)).toBe("allow own_branch");
});

it.each([
  ["origin feat/b", "别的分支"],
  ["origin feat/a:feat/b", "从自己的推到别的分支"],
  ["origin feat/a feat/b", "两条里有一条不是自己的"],
  ["origin feat/a refs/tags/v1", "顺带推标签"],
  ["--tags origin feat/a", "顺带推全部标签"],
  ["--follow-tags origin feat/a", "顺带推相关标签"],
  ["https://example.com/x.git feat/a", "远端直接写地址，说不准是不是自己那条"],
  ["--force-with-lease ../elsewhere feat/a", "带保护，远端直接写路径"],
])("弹：去向写明了的普通推送｜git push %s｜%s", (args) => {
  expect(judge(args)).toBe("ask named_destination");
});

it.each([
  ["", "什么都没写"],
  ["-u", "只有选项"],
  ["origin", "只写了远端"],
  ["--repo=origin", "只写了远端，换个写法"],
  ["origin HEAD", "当前分支"],
  ["-u origin @", "当前分支，换个写法"],
  ["origin feat/a HEAD", "两条里有一条看不出去向"],
  ["--recurse-submodules=on-demand origin feat/a", "连子模块一起推"],
  ["--recurse-submodules only origin feat/a", "只推子模块，值分开写"],
])("弹：去向要看 git 设置才知道｜git push %s｜%s", (args) => {
  expect(judge(args)).toBe("ask unclear_destination");
});

it.each([...REFUSED_MAIN, ...REFUSED_FORCE, ...REFUSED_LEASE, ...DELETIONS])("拒｜git push %s｜%s", (args) => {
  expect(judge(args)).toMatch(/^deny /u);
});

it.each([
  ["-f", "force_push", "没写去向，又强推"],
  ["--force origin", "force_push", "没写分支，又强推"],
  ["-f origin HEAD", "force_push", "当前分支，又强推"],
  ["origin +feat/a", "force_push", "分支前面加 +"],
  ["--force-with-lease origin +feat/a", "force_push", "带保护，又在分支前面加 +"],
  ["origin feat/a +feat/b", "force_push", "两条里有一条强推"],
  ["--force-with-lease origin HEAD", "branch_unclear", "带保护，分支没写明"],
  ["--force-with-lease", "remote_not_named", "带保护，去向没写"],
  ["--force-with-lease=feat/b origin feat/a", "not_own_branch", "保护参数里写的是别人的分支"],
  ["--force-with-lease=feat/b:abc1234 origin feat/a", "not_own_branch", "同上，带提交号"],
  ["--force-with-lease= origin feat/a", "not_own_branch", "保护参数里分支是空的"],
  ["--force-with-lease --tags origin feat/a", "lease_with_tags", "带保护，又推全部标签"],
  ["--all", "whole_repository", "没写去向，又推全部分支"],
  ["--mirror", "whole_repository", "没写去向，又镜像"],
  ["--prune origin", "whole_repository", "没写分支，又清远端"],
  ["origin :", "whole_repository", "光一个冒号"],
  ["origin feat/*", "whole_repository", "通配符"],
  ["origin feat/a refs/heads/*:refs/heads/*", "whole_repository", "两条里有一条是通配符"],
  ["origin HEAD main", "protected_branch", "看不出去向的后面夹了主干"],
  ["origin feat/b main", "protected_branch", "别的分支后面夹了主干"],
  ["origin HEAD:HEAD", "branch_unclear", "目标写成远端的 HEAD"],
  ["origin feat/a:refs/other/x", "branch_unclear", "目标不是分支"],
  ["origin :feat/a", "delete_remote", "删自己的分支"],
  ["origin -d feat/old", "delete_remote", "删远端分支"],
  ["origin feat/a :feat/old", "mixed_delete", "又推又删"],
  ["--delete origin", "branch_not_named", "删，没写哪条"],
  ["--delete origin HEAD", "branch_unclear", "删当前分支"],
  ["--no-verify", "checks_skipped", "没写去向，又跳过检查"],
  ["--no-verify origin feat/a", "checks_skipped", "推自己的，又跳过检查"],
  ["+feat/a", "remote_not_named", "远端的位置写了强推"],
  [":", "remote_not_named", "远端的位置光一个冒号"],
  ["origin a:b:c", "unrecognized", "分支写法解析不了"],
  ["--whatever origin feat/a", "unrecognized", "不认得的长选项"],
  ["-x origin feat/a", "unrecognized", "不认得的短选项"],
  ["--receive-pack=x origin feat/a", "unrecognized", "换掉远端程序"],
  ["--help", "unrecognized", "只是看帮助，不是推送"],
])("拒，原因码说得出是哪一种｜git push %s｜%s｜%s", (args, code) => {
  expect(judge(args)).toBe(`deny ${code}`);
});

// 点名的强推写法，调用的把外壳、别名和全局选项剥掉以后，走到这个函数的只剩这三种参数。
it.each([
  ["-f", "短参数"],
  ["--force", "长参数"],
  ["--force origin feat/a", "写明了自己的分支"],
])("点名的强推，剥完外壳照样拒｜git push %s｜%s", (args) => {
  expect(judge(args)).toBe("deny force_push");
  expect(judge(args, { ownBranch: null })).toBe("deny force_push");
});

it("不知道自己是哪条分支：带保护的强推一律拒，普通推送弹", () => {
  const unknown = { ownBranch: null };
  for (const [args] of OWN_LEASES) expect(judge(args, unknown), args).toBe("deny own_branch_unknown");
  for (const [args] of PLAIN_PUSHES) expect(judge(args, unknown), args).toBe("ask named_destination");
  expect(judge("origin", unknown)).toBe("ask unclear_destination");
  expect(judge("origin main", unknown)).toBe("deny protected_branch");
});

it("自己的分支要是受保护的，照样拒", () => {
  expect(judge("origin main", { ownBranch: "main" })).toBe("deny protected_branch");
});

it.each([
  ["--set-up origin feat/a", "allow own_branch"],
  ["--force-w origin feat/a", "allow own_branch_lease"],
  ["--force-w=feat/a:abc1234 origin feat/a", "allow own_branch_lease"],
  ["--force-w=feat/b origin feat/a", "deny not_own_branch"],
  ["--follow origin feat/a", "ask named_destination"],
  ["--recurse=on-demand origin feat/a", "ask unclear_destination"],
  ["--push-o --what origin feat/a", "allow own_branch"],
  ["--del origin feat/old", "deny delete_remote"],
  ["--mir origin", "deny whole_repository"],
  ["--al origin", "deny whole_repository"],
  ["--no-veri origin feat/a", "deny checks_skipped"],
  ["--rece=x origin feat/a", "deny unrecognized"],
])("长选项缩写照全名算｜git push %s｜%s", (args, expected) => {
  expect(judge(args)).toBe(expected);
});

it.each(["--forc", "--f", "--pr", "--ver", "--no-ver", "--no", "--a", "--s=x", "--forced", "--=x"])(
  "缩写有歧义或认不得，拒｜git push %s origin feat/a",
  (flag) => {
    expect(judge(`${flag} origin feat/a`)).toBe("deny unrecognized");
  },
);

it("原因码是固定的词，不带命令里的内容", () => {
  for (const args of ["origin +secret-name", "--secret-name origin x", "origin secret-name", "origin a:secret-name:b"]) {
    expect(judge(args), args).not.toContain("secret-name");
  }
});
