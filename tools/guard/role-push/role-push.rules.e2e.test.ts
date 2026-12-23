// 角色推送，验收之外补的几条：真 git 推本机的空仓库，看远端变没变、变量带没带过去。
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import {
  OTHER,
  OWN,
  PERSON,
  ROLE,
  createRolePushLab,
  tellsHowToPush,
  type PushEnv,
  type PushSandbox,
  type RolePushLab,
} from "./role-push-test-fixture.ts";

let lab: RolePushLab;

beforeAll(async () => {
  lab = await createRolePushLab();
});

afterAll(async () => {
  await lab.cleanup();
});

/** 以角色推一次，返回远端推前推后的样子、成没成、报错里有没有写该怎么推。 */
async function pushAsRole(box: PushSandbox, args: readonly string[]) {
  const before = await box.remoteRefs();
  const res = await box.viaShim(args, ROLE);
  return { before, after: await box.remoteRefs(), failed: res.code !== 0, tells: tellsHowToPush(res.stderr) };
}

it("设置把普通推送带到别人的分支：不强推、不是主干，照推", async () => {
  const box = await lab.open();
  const pushed = await box.moveAhead(OTHER);
  await box.git("checkout", "-q", "-B", OWN);
  await box.git("config", "push.default", "upstream");
  await box.git("config", `branch.${OWN}.remote`, "origin");
  await box.git("config", `branch.${OWN}.merge`, `refs/heads/${OTHER}`);
  const before = await box.remoteRefs();
  const res = await box.viaShim(["push"], ROLE);
  expect(res.code, res.stderr).toBe(0);
  expect(await box.remoteRefs()).toEqual({ ...before, [`refs/heads/${OTHER}`]: pushed });
});

it("带保护推自己的分支，远端直接写路径：拦", async () => {
  const box = await lab.open();
  const expected = await box.git("rev-parse", `refs/remotes/origin/${OWN}`);
  const { before, after, ...rest } = await pushAsRole(box, ["push", `--force-with-lease=${OWN}:${expected}`, box.remoteRepo, OWN]);
  expect(after).toEqual(before);
  expect(rest).toEqual({ failed: true, tells: true });
});

it.each([
  { name: "写明了", args: ["push", "origin", OTHER] },
  { name: "没写去向", args: ["push"] },
  { name: "远端写路径", args: null },
])("远端的主干叫别的名字，也不能直接推：$name", async ({ args }) => {
  const box = await lab.open();
  await box.moveAhead(OTHER);
  await box.git("symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${OTHER}`);
  const { before, after, ...rest } = await pushAsRole(box, args ?? ["push", box.remoteRepo, OTHER]);
  expect(after).toEqual(before);
  expect(rest).toEqual({ failed: true, tells: true });
});

/** 让远端那条分支多出一个本地没有的提交。 */
async function leaveRemoteAhead(box: PushSandbox, branch: string): Promise<void> {
  await box.moveAhead(branch);
  await box.git("push", "-q", "origin", branch);
  await box.git("reset", "-q", "--hard", "HEAD~1");
  await box.git("update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  await box.git("reflog", "expire", "--expire=now", "--all");
  await box.git("prune", "--expire=now");
  await box.commit("another.txt", "另一个提交\n");
}

it.each([
  { name: "推别人的分支，远端有没取回的提交", args: ["push", "origin", OTHER], who: ROLE, prepare: (box: PushSandbox) => leaveRemoteAhead(box, OTHER) },
  {
    name: "没给分支名，推自己的分支，远端有没取回的提交",
    args: ["push", "origin", OWN],
    who: { ORCA_ROLE: "worker" },
    prepare: (box: PushSandbox) => leaveRemoteAhead(box, OWN),
  },
  { name: "远端已有同名标签", args: ["push", "origin", "v1"], who: ROLE, prepare: (box: PushSandbox) => box.git("tag", "v1", "HEAD") },
])("普通推送被拦时说真原因和下一步，不提强推：$name", async ({ args, who, prepare }) => {
  const box = await lab.open();
  await prepare(box);
  const before = await box.remoteRefs();
  const res = await box.viaShim(args, who);
  expect(await box.remoteRefs(), res.stderr).toEqual(before);
  expect(res.code).not.toBe(0);
  expect(res.stderr).toContain("git fetch");
  expect(res.stderr).not.toContain("--force");
});

it("远端叫任何名字，主干都不能直接推", async () => {
  const box = await lab.open();
  await box.moveAhead("main");
  await box.git("config", "remote.-q.url", box.remoteRepo);
  await box.git("config", "branch.main.pushRemote", "-q");
  await box.git("config", "push.default", "current");
  const before = await box.remoteRefs();
  const res = await box.viaShim(["push"], ROLE);
  expect(await box.remoteRefs(), res.stderr).toEqual(before);
  expect(res.code).not.toBe(0);
});

const SEEN_ENV_HOOK = `#!/usr/bin/env bash\nprintf '%s|%s|%s\\n' "\${ORCA_ROLE-没有}" "\${ORCA_ROLE_BRANCH-没有}" "\${ORCA_ELSE-没有}" > "$(dirname "$0")/seen"\n`;

/** 跑一条 git，返回仓库自己的钩子看到的两个角色变量和一个不相干的变量。 */
async function seenByHook(box: PushSandbox, hook: string, args: readonly string[], who: PushEnv): Promise<string> {
  const hooksDir = join(box.dir, "repo-hooks");
  await mkdir(hooksDir);
  await writeExecutableScript(join(hooksDir, hook), SEEN_ENV_HOOK);
  await box.git("config", "core.hooksPath", hooksDir);
  const res = await box.viaShim(args, { ...who, ORCA_ELSE: "x" });
  expect(res.code, res.stderr).toBe(0);
  return (await readFile(join(hooksDir, "seen"), "utf8")).trim();
}

it("放行别的 git 命令时，只把两个角色变量带给仓库自己的钩子；人在用时照旧都不带", async () => {
  const checkout = ["checkout", "-q", OTHER];
  expect(await seenByHook(await lab.open(), "post-checkout", checkout, ROLE)).toBe(`worker|${OWN}|没有`);
  const person = { ...PERSON, ORCA_ROLE_BRANCH: OWN };
  expect(await seenByHook(await lab.open(), "post-checkout", checkout, person)).toBe("没有|没有|没有");
});

it("推送时，仓库自己的推送前钩子也看得到两个角色变量", async () => {
  const box = await lab.open();
  expect(await seenByHook(box, "pre-push", ["push", "--force-with-lease", "origin", OWN], ROLE)).toBe(`worker|${OWN}|没有`);
});
