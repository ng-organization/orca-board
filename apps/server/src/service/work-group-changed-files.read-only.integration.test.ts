// 验收（#1547「只看不动」）：除了取主干，扫描前后仓库的索引、暂存、没提交的内容、分支、对象库都一模一样；不碰别人的锁。
import { join } from "node:path";
import { utimesSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangedFilesLab, KnownMachine, lines, snapshotFiles } from "./work-group-changed-files-test-fixture.ts";

/** 取主干会动的：FETCH_HEAD，和本地分支、标签、暂存栈以外的记录。 */
const FETCHED = /^(?:FETCH_HEAD|(?:logs\/)?refs\/(?!heads\/|tags\/|stash))/u;
const LONG_AGO = new Date("2020-01-01T00:00:00Z");

describe("只看不动", () => {
  let lab: ChangedFilesLab;
  let repo: string;
  let busy: string;
  let lock: string;
  let scanned: KnownMachine;
  let before: ReturnType<typeof look>;
  let after: ReturnType<typeof look>;

  const look = () => ({
    git: snapshotFiles(join(repo, ".git"), (path) => FETCHED.test(path)),
    trees: [repo, busy, lab.worktreePath("locked")].map((dir) => snapshotFiles(dir, (path) => path.startsWith(".git/"))),
    refs: lab.git(repo, "for-each-ref", "refs/heads", "refs/tags", "refs/stash"),
    staged: lab.git(busy, "diff", "--cached", "--raw"),
  });

  beforeAll(async () => {
    lab = new ChangedFilesLab({ "a.ts": lines(), "b.ts": lines(), "c.ts": lines(), "touched.ts": lines() });
    repo = lab.addMachine("m1");
    busy = lab.addWorktree("busy", { branch: "feat/1-busy" });
    lab.commit(busy, { "a.ts": lines({ 3: "committed" }) });
    lab.write(busy, { "c.ts": lines({ 3: "stashed" }) });
    lab.git(busy, "stash");
    lab.write(busy, { "b.ts": lines({ 3: "staged" }), "staged.ts": "staged\n" });
    lab.git(busy, "add", "-A");
    lab.write(busy, { "b.ts": lines({ 3: "staged", 9: "not staged" }), "loose.ts": "untracked\n" });
    // 内容没变、时间变了：git status 默认会顺手重写索引。
    utimesSync(join(busy, "touched.ts"), LONG_AGO, LONG_AGO);
    const locked = lab.addWorktree("locked", { branch: "feat/2-locked" });
    lab.write(locked, { "a.ts": lines({ 3: "in the middle of something" }) });
    lock = join(lab.git(locked, "rev-parse", "--absolute-git-dir"), "index.lock");
    writeFileSync(lock, "held by someone");

    before = look();
    scanned = new KnownMachine(await lab.scan());
    after = look();
  });
  afterAll(() => { lab.dispose(); });

  it("该列的都列了：不是没看才没动", () => {
    expect(scanned.paths(busy)).toEqual(["a.ts", "b.ts", "loose.ts", "staged.ts"]);
  });

  it("索引、对象库、配置都没变，也没留下新文件", () => {
    expect(after.git).toEqual(before.git);
  });

  it("工作目录里的文件没变，也没留下新文件", () => {
    expect(after.trees).toEqual(before.trees);
  });

  it("暂存的内容没变", () => {
    expect(after.staged).toBe(before.staged);
  });

  it("本地分支、标签、stash 没变", () => {
    expect(after.refs).toBe(before.refs);
  });

  it("目录里有 index.lock：照样扫得出来", () => {
    expect(scanned.paths(lab.worktreePath("locked"))).toEqual(["a.ts"]);
  });

  it("目录里有 index.lock：不删也不改", () => {
    const name = lock.slice(join(repo, ".git").length + 1);
    expect(before.git[name]).toBeDefined();
    expect(after.git[name]).toBe(before.git[name]);
  });
});
