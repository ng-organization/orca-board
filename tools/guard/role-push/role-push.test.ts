import { describe, expect, it } from "vitest";
import { formatRoleRefusal, readPushRole, refuseRoleCommand, refuseRoleUpdates, roleEnv } from "./role-push.ts";

const OWN = { ownBranch: "feat/own" };
const [OLD_SHA, NEW_SHA, NO_SHA] = ["a".repeat(40), "b".repeat(40), "0".repeat(40)];

interface FakeRepo {
  /** 每项是一条设置，写成「名字=值」；没有等号的就是只写了名字。 */
  readonly settings?: readonly string[];
  readonly head?: string;
  readonly remoteHeads?: Readonly<Record<string, string>>;
  readonly movesAhead?: boolean;
  /** 这个子命令出错。 */
  readonly broken?: string;
}

function fakeGit({ settings = [], head = "refs/heads/feat/own", remoteHeads = {}, movesAhead = true, broken }: FakeRepo) {
  return (args: readonly string[]): Promise<{ readonly exitCode: number; readonly stdout: string }> => {
    const command = args.find((arg) => ["config", "rev-parse", "symbolic-ref", "merge-base"].includes(arg));
    if (command === undefined) throw new Error(`没料到的调用：${args.join(" ")}`);
    if (command === broken) return Promise.resolve({ exitCode: 128, stdout: "" });
    if (command === "config") {
      const all = ["remote.origin.url=../remote.git", ...settings];
      return Promise.resolve({ exitCode: 0, stdout: all.map((line) => `${line.replace("=", "\n")}\0`).join("") });
    }
    if (command === "rev-parse") return Promise.resolve({ exitCode: 0, stdout: `${head}\n` });
    if (command === "merge-base") return Promise.resolve({ exitCode: movesAhead ? 0 : 1, stdout: "" });
    const target = remoteHeads[args.at(-1) ?? ""];
    return Promise.resolve(target === undefined ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: `${target}\n` });
  };
}

const command = (line: string, repo: FakeRepo = {}, role = OWN) =>
  refuseRoleCommand({ globalArgs: [], pushArgs: line.split(" ").filter((arg) => arg !== "") }, role, fakeGit(repo));

describe("谁在推", () => {
  it.each([{}, { ORCA_ROLE: "" }, { ORCA_ROLE_BRANCH: "feat/own" }])("没有角色记号就是人在推，什么都不带过去：%o", (env) => {
    expect(readPushRole(env)).toBeUndefined();
    expect(roleEnv(env)).toEqual({});
  });

  it("有角色记号时只带那两个变量", () => {
    const env = { ORCA_ROLE: "worker", ORCA_ROLE_BRANCH: "feat/own", OTHER: "x" };
    expect(readPushRole(env)).toEqual(OWN);
    expect(roleEnv(env)).toEqual({ ORCA_ROLE: "worker", ORCA_ROLE_BRANCH: "feat/own" });
    const leased = roleEnv(env, ["--force-with-lease", "origin"]);
    expect(readPushRole(leased)).toEqual({ ...OWN, leased: true });
    expect(roleEnv({}, ["--force-with-lease"])).toEqual({});
    expect(readPushRole({ ORCA_ROLE: "worker", ORCA_ROLE_BRANCH: "" })).toEqual({ ownBranch: null });
  });
});

describe("命令这一道", () => {
  it.each([
    ["不强推地全推同名映射，只推写明的那条", "origin feat/own", ["remote.origin.push=refs/heads/*:refs/heads/*"]],
    ["设置里的强推管的是别的分支", "origin feat/own", ["remote.origin.push=+refs/heads/feat/x:refs/heads/feat/x"]],
    ["两头都写明了，设置不起作用", "origin feat/own:feat/own", ["remote.origin.push=+refs/heads/*:refs/heads/*"]],
    ["镜像写成了关", "origin feat/own", ["remote.origin.mirror=true", "remote.origin.mirror=off"]],
    ["没写去向，设置里是别人的分支、不强推", "", ["remote.origin.push=refs/heads/feat/own:refs/heads/feat/x"]],
    ["远端直接写地址，普通推", "../remote.git feat/x", []],
  ])("放：%s", async (name, line, settings) => {
    expect(await command(line, { settings }), name).toBeNull();
  });

  it.each([
    ["设置里的通配符强推管到自己的分支", "origin feat/own", ["remote.origin.push=+refs/heads/*:refs/heads/*"], "force_push"],
    ["设置里的通配符强推管到标签", "origin v1", ["remote.origin.push=+refs/tags/*:refs/tags/*"], "force_push"],
    ["镜像只写了名字没写值", "origin", ["remote.origin.mirror"], "whole_repository"],
    ["没写去向，设置里是通配符", "", ["remote.origin.push=refs/heads/*:refs/heads/*"], "whole_repository"],
    ["没写去向，设置里是主干", "", ["remote.origin.push=HEAD:refs/heads/main"], "protected_branch"],
    ["没写去向，设置里是删除", "", ["remote.origin.push=:refs/heads/feat/x"], "delete_remote"],
    ["设置读不懂", "origin feat/own", ["remote.origin.push=a:b:c"], "unrecognized"],
    ["带保护，设置换成别人的", "--force-with-lease origin feat/own", ["remote.origin.push=refs/heads/feat/own:refs/heads/feat/x"], "not_own_branch"],
    ["带保护，远端直接写地址", "--force-with-lease https://example.invalid/r.git feat/own", [], "lease_unclear"],
    ["带保护，顺带推标签", "--force-with-lease --follow-tags origin feat/own", [], "lease_unclear"],
    ["远端不在设置里", "elsewhere feat/own", [], "unknown_remote"],
    ["前面写的远端又作废", "--repo=origin --no-repo", [], "unrecognized"],
    ["选项写缩写", "--force-with-le origin feat/own", [], "unrecognized"],
  ])("拒：%s", async (name, line, settings, code) => {
    expect(await command(line, { settings }), name).toBe(code);
  });

  it.each([
    ["这条分支专门的推送远端", ["remote.pushdefault=b", "branch.feat/own.remote=b", "branch.feat/own.pushremote=a"], "a"],
    ["默认的推送远端", ["remote.pushdefault=a", "branch.feat/own.remote=b"], "a"],
    ["这条分支的远端", ["branch.feat/own.remote=a"], "a"],
    ["都没写就是 origin", [], "origin"],
  ])("没写远端时，照 git 的顺序找：%s", async (name, settings, remote) => {
    const remotes = ["remote.a.url=../a.git", "remote.b.url=../b.git"];
    expect(await command("", { settings: [...remotes, ...settings, `remote.${remote}.mirror=true`] }), name).toBe("whole_repository");
    expect(await command("", { settings: [...remotes, ...settings] })).toBeNull();
  });

  it.each(["config", "rev-parse"])("问 git %s 出错，按拦处理", async (broken) => {
    expect(await command("", { broken })).toBe("settings_unreadable");
  });

  it("远端的主干叫别的名字也不能推；远端写成地址时一样", async () => {
    const remoteHeads = { "refs/remotes/origin/HEAD": "refs/remotes/origin/trunk" };
    for (const line of ["origin trunk", "origin HEAD:refs/heads/trunk", "../remote.git trunk", "origin main"]) {
      expect(await command(line, { remoteHeads })).toBe("protected_branch");
    }
    expect(await command("origin trunk")).toBeNull();
  });
});

describe("钩子这一道", () => {
  const update = (remoteRef: string, localSha: string, remoteSha: string) => [
    { localRef: "refs/heads/feat/own", localSha, remoteRef, remoteSha },
  ];
  const hook = (updates: ReturnType<typeof update>, repo: FakeRepo = {}, role: { readonly ownBranch: string | null } = OWN) =>
    refuseRoleUpdates(updates, "origin", role, fakeGit(repo));

  it.each([
    ["新分支", update("refs/heads/feat/x", NEW_SHA, NO_SHA), true],
    ["新标签", update("refs/tags/v2", NEW_SHA, NO_SHA), true],
    ["别人的分支往前走", update("refs/heads/feat/x", NEW_SHA, OLD_SHA), true],
    ["改写自己的分支", update("refs/heads/feat/own", NEW_SHA, OLD_SHA), false],
  ])("放：%s", async (name, updates, movesAhead) => {
    expect(await hook(updates, { movesAhead }), name).toBeNull();
  });

  it.each([
    ["改写别人的分支", update("refs/heads/feat/x", NEW_SHA, OLD_SHA), false, "remote_not_contained"],
    ["往前推主干", update("refs/heads/main", NEW_SHA, OLD_SHA), true, "protected_branch"],
    ["删自己的分支", update("refs/heads/feat/own", NO_SHA, OLD_SHA), true, "delete_remote"],
    ["动已有的标签", update("refs/tags/v1", NEW_SHA, OLD_SHA), true, "remote_not_contained"],
  ])("拒：%s", async (name, updates, movesAhead, code) => {
    expect(await hook(updates, { movesAhead }), name).toBe(code);
  });

  it("不知道自己是哪条分支时，改写哪条都不行；git 出错按拦处理", async () => {
    const own = update("refs/heads/feat/own", NEW_SHA, OLD_SHA);
    expect(await hook(own, { movesAhead: false }, { ownBranch: null })).toBe("remote_not_contained");
    expect(await hook(update("refs/heads/feat/x", NEW_SHA, OLD_SHA), { broken: "merge-base" })).toBe("remote_not_contained");
    expect(await hook(own, { broken: "config" })).toBe("settings_unreadable");
  });

  it("命令上带了保护的，钩子照旧说强推的规矩", async () => {
    const other = update("refs/heads/feat/x", NEW_SHA, OLD_SHA);
    expect(await hook(other, { movesAhead: false }, { ...OWN, leased: true })).toBe("not_own_branch");
  });

  it("远端直接写网址时，历史对不上也说远端那头的实情", async () => {
    const own = update("refs/heads/feat/own", NEW_SHA, OLD_SHA);
    expect(await refuseRoleUpdates(own, "../remote.git", OWN, fakeGit({ movesAhead: false }))).toBe("remote_not_contained");
  });

  it("远端叫任何名字，主干都不能直接推", async () => {
    const main = update("refs/heads/main", NEW_SHA, OLD_SHA);
    expect(await refuseRoleUpdates(main, "-q", OWN, fakeGit({ settings: ["remote.-q.url=../q.git"] }))).toBe("protected_branch");
    const settings = ["remote.-q.url=../q.git", "remote.pushdefault=-q", "remote.-q.push=HEAD:refs/heads/main"];
    expect(await command("", { settings })).toBe("protected_branch");
  });
});

it("钩子说远端那头的实情时，只讲下一步，不提强推", () => {
  const text = formatRoleRefusal("remote_not_contained", OWN);
  expect(text).toContain("git fetch");
  expect(text).toContain("换个新名字");
  expect(text).not.toContain("--force");
});

it("报错写清原因和该怎么推；不知道自己的分支时不教强推", () => {
  expect(formatRoleRefusal("force_push", OWN)).toBe(
    "已拦下 git push：不能强推（写在命令上、写在设置里都算）。\n普通推送这样写：git push origin <分支>\n改写自己的分支这样写：git push --force-with-lease origin feat/own\n",
  );
  expect(formatRoleRefusal("own_branch_unknown", { ownBranch: null })).not.toContain("git push --force-with-lease");
});
