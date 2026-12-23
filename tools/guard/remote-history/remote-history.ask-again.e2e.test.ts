// 问远端没问出来时再问一次：验收测试没覆盖的几种情形（主干不叫 main、别的真分支、问了几次、怎么认远端是空的、时限）。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AskAgainRepos, HOST } from "./remote-history-ask-again-test-fixture.ts";

let fx: AskAgainRepos;

beforeEach(() => { fx = new AskAgainRepos(); });
afterEach(() => {
  vi.restoreAllMocks();
  fx.cleanup();
});

it.each([
  { label: "叫 develop，本地记着远端的 HEAD", trunk: "develop", hasHead: true },
  { label: "叫 master，本地没记远端的 HEAD", trunk: "master", hasHead: false },
])("远端主干不叫 main（$label），旁边有孤儿跟踪分支：再问一次就答得出，只查新加的提交", async ({ trunk, hasHead }) => {
  const fresh = fx.setUp(trunk);
  if (hasHead) fx.git(fx.local, ["remote", "set-head", "origin", trunk]);
  fx.plantOrphan();
  expect(await fx.checkPush()).toEqual({ scanned: [fresh], reasons: [], notice: "" });
  expect(fx.countAsks()).toEqual({ negotiate: 2, list: 1 });
});

it("本地记的远端 HEAD 指着早没了的分支：改拿 main 问", async () => {
  const fresh = fx.setUp("main");
  fx.git(fx.local, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone"]);
  fx.plantOrphan();
  expect(await fx.checkPush()).toEqual({ scanned: [fresh], reasons: [], notice: "" });
});

it("找不到主干：不猜，靠远端自己列的分支认", async () => {
  const fresh = fx.setUp("trunk");
  fx.plantOrphan();
  expect(await fx.checkPush()).toEqual({ scanned: [fresh], reasons: [], notice: "" });
  expect(fx.countAsks()).toEqual({ negotiate: 1, list: 1 });
});

it("远端有分支，但跟本地没有共同历史：查全部历史，说的是 git 的真报错", async () => {
  const fresh = fx.setUp("main");
  const old = fx.git(fx.local, ["rev-parse", "HEAD~1"]);
  fx.git(fx.local, ["update-ref", "refs/heads/unrelated", fx.commit("unrelated", [])]);
  // 让远端自己来取：从本地推的话，有的 git 会顺手把跟踪分支也改了。
  fx.git(fx.remote, ["fetch", "-q", "--no-tags", fx.local, "+refs/heads/unrelated:refs/heads/main"]);
  fx.git(fx.remote, ["prune", "--expire=now"]);
  const { scanned, reasons, notice } = await fx.checkPush();
  expect({ scanned, reasons }).toEqual({ scanned: [old, fresh], reasons: ["unaskable"] });
  expect(notice).toContain("git 报错：fatal: expected 'acknowledgments', received 'packfile'");
});

/** 从主干长出一条分支 name，上面有一个带编的密钥的旧提交；再在它上面加一个新提交，停在新提交上。 */
function growSide(name: string): { readonly side: string; readonly fresh: string; readonly ref: string } {
  const side = fx.commit("旧提交 token=fake-zq7-secret", ["refs/remotes/origin/main"]);
  const fresh = fx.commit("side fresh", [side]);
  fx.git(fx.local, ["update-ref", "HEAD", fresh]);
  return { side, fresh, ref: `refs/remotes/origin/${name}` };
}

const SIDE_NAMES = ["aa-side", "zz-side"] as const;

it.each(SIDE_NAMES)("一条孤儿、main、从 main 长出的真分支 %s 都在：推它上面的新提交，早推过的不重查", async (name) => {
  fx.setUp("main");
  fx.plantOrphan();
  const { side, fresh } = growSide(name);
  fx.git(fx.local, ["push", "-q", "origin", `${side}:refs/heads/${name}`]);
  expect(await fx.checkPush()).toEqual({ scanned: [fresh], reasons: [], notice: "" });
  expect(fx.countAsks()).toEqual({ negotiate: 2, list: 1 });
});

it("没有孤儿，只有 main 和一条排在它前面的真分支：早推过的不重查（git 2.56 一起问会报错）", async () => {
  fx.setUp("main");
  const { side, fresh } = growSide("aa-side");
  fx.git(fx.local, ["push", "-q", "origin", `${side}:refs/heads/aa-side`]);
  expect(await fx.checkPush()).toEqual({ scanned: [fresh], reasons: [], notice: "" });
});

interface UnlistedCase {
  readonly label: string;
  readonly leave: (side: string, name: string) => void;
}

const UNLISTED: readonly UnlistedCase[] = [
  { label: "伪造的", leave: () => undefined },
  {
    label: "远端早删的",
    leave: (side, name) => {
      fx.git(fx.local, ["push", "-q", "origin", `${side}:refs/heads/${name}`]);
      fx.git(fx.remote, ["update-ref", "-d", `refs/heads/${name}`]);
      fx.git(fx.remote, ["prune", "--expire=now"]);
    },
  },
  { label: "远端只在 refs/pull 下有的", leave: (side) => { fx.git(fx.local, ["push", "-q", fx.remote, `${side}:refs/pull/1/head`]); } },
];

it.each(UNLISTED.flatMap((item) => SIDE_NAMES.map((name) => ({ ...item, name }))))("跟踪分支 $name 是$label：照样查到", async ({ leave, name }) => {
  fx.setUp("main");
  fx.plantOrphan();
  const { side, fresh, ref } = growSide(name);
  leave(side, name);
  fx.git(fx.local, ["update-ref", ref, side]);
  expect(await fx.checkPush()).toEqual({ scanned: [side, fresh], reasons: [], notice: "" });
});

it("远端只剩一个附注标签指着那个提交：用它剥开后的提交认", async () => {
  fx.setUp("main");
  fx.plantOrphan();
  const { side, fresh, ref } = growSide("side");
  fx.git(fx.local, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "tag", "-a", "v1", "-m", "v1", side]);
  fx.git(fx.local, ["push", "-q", "origin", "v1"]);
  fx.git(fx.local, ["update-ref", ref, side]);
  expect((await fx.checkPush()).scanned).toEqual([fresh]);
});

it("第一次就问得出来：只问一次", async () => {
  const fresh = fx.setUp("main");
  expect(await fx.checkPush()).toEqual({ scanned: [fresh], reasons: [], notice: "" });
  expect(fx.countAsks()).toEqual({ negotiate: 1, list: 0 });
});

it("远端一条分支都列不出来，才说没有共同历史", async () => {
  fx.setUp("main");
  const empty = join(fx.tempDir, "empty.git");
  fx.git(fx.tempDir, ["init", "-q", "--bare", empty]);
  fx.git(fx.local, ["remote", "set-url", "origin", empty]);
  expect((await fx.checkPush(empty)).reasons).toEqual(["nothing_shared"]);
  expect(fx.countAsks()).toEqual({ negotiate: 2, list: 1 });
});

it("第一次就到了时限：不再问第二次", async () => {
  fx.setUp("main");
  const limit = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
  const url = `ssh://${HOST}/repo.git`;
  fx.speakOverSsh(url, "");
  const asked = join(fx.tempDir, "said.asked");
  writeFileSync(join(fx.tempDir, "ssh"), `#!/usr/bin/env bash\necho x >> '${asked}'\nexec sleep 100000\n`, { mode: 0o755 });
  const checked = fx.checkPush(url);
  await vi.waitUntil(() => existsSync(asked), { timeout: 15_000 });
  limit.abort();
  expect((await checked).notice).toContain("等到超时");
  expect({ asks: fx.countAsks(), ssh: readFileSync(asked, "utf8") }).toEqual({ asks: { negotiate: 1, list: 0 }, ssh: "x\n" });
});

it("第一次有真报错，再问时到了时限：打第一次的报错，再说到了时限", async () => {
  fx.setUp("main");
  const limit = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
  const url = `ssh://${HOST}/repo.git`;
  fx.speakOverSsh(url, "");
  const asked = join(fx.tempDir, "said.asked");
  const second = join(fx.tempDir, "second");
  writeFileSync(
    join(fx.tempDir, "ssh"),
    `#!/usr/bin/env bash\nif [ -e '${asked}' ]; then touch '${second}'; exec sleep 100000; fi\ntouch '${asked}'\necho 'Permission denied (publickey).' >&2\nexit 255\n`,
    { mode: 0o755 },
  );
  const checked = fx.checkPush(url);
  await vi.waitUntil(() => existsSync(second), { timeout: 15_000 });
  limit.abort();
  const { reasons, notice } = await checked;
  expect(reasons).toEqual(["unaskable"]);
  expect(notice).toMatch(/Permission denied \(publickey\)\..*再问时到了几次合起来的时限/u);
});
