// 验收（#1547 标准 1、2、3、8）：真 git 里，哪些文件算「这个工作目录改过的」。
// 一个仓库只建一次、只扫一次，下面每条各看一个目录；扫描不改东西，互不影响。
import { renameSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangedFilesLab, KnownMachine, lines } from "./work-group-changed-files-test-fixture.ts";

const BASE = {
  "docs/guide.md": lines(), "src/app.ts": lines(), "src/gone.ts": lines(), "src/old-name.ts": lines({ 1: "rename me" }), "src/shared.ts": lines(),
  ".gitignore": "ignored/\n*.log\n",
};

describe("一个目录里改过的文件", () => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;
  let m2: KnownMachine;
  const on = (name: string): readonly string[] | null => m1.paths(lab.worktreePath(name));

  beforeAll(async () => {
    lab = new ChangedFilesLab(BASE);
    const repo = lab.addMachine("m1");
    lab.addMachine("m2");
    const tree = (name: string): string => lab.addWorktree(name, { branch: `feat/1-${name}` });

    lab.commit(tree("committed"), { "src/app.ts": lines({ 3: "mine" }), "docs/new.md": "new\n" });
    lab.write(tree("unstaged"), { "src/app.ts": lines({ 3: "mine" }) });
    const staged = tree("staged");
    lab.write(staged, { "src/app.ts": lines({ 3: "mine" }), "src/added.ts": "added\n" });
    lab.git(staged, "add", "-A");
    lab.write(tree("untracked"), { "top.ts": "new\n", "fresh/deep/file.ts": "new\n" });
    lab.write(tree("deleted"), { "src/gone.ts": null });
    lab.commit(tree("deleted-committed"), { "src/gone.ts": null });
    const renamed = tree("renamed");
    renameSync(join(renamed, "src/old-name.ts"), join(renamed, "src/new-name.ts"));
    const renamedCommitted = tree("renamed-committed");
    lab.git(renamedCommitted, "mv", "src/old-name.ts", "src/new-name.ts");
    lab.commit(renamedCommitted, {});
    lab.write(tree("mixed"), { "src/app.ts": lines({ 3: "mine" }), "ignored/cache.txt": "x\n", "debug.log": "x\n" });
    lab.write(tree("only-ignored"), { "ignored/cache.txt": "x\n", "debug.log": "x\n" });
    lab.write(lab.addWorktree("remote-uncommitted", { branch: "feat/2-remote" }, "m2"), { "docs/guide.md": lines({ 9: "from m2" }) });
    lab.write(repo, { "docs/guide.md": lines({ 9: "in the main checkout" }) });

    const scanned = await lab.scan();
    m1 = new KnownMachine(scanned);
    m2 = new KnownMachine(scanned, "m2");
  });
  afterAll(() => { lab.dispose(); });

  it.each([
    { when: "已提交的改动和新文件", name: "committed", expected: ["docs/new.md", "src/app.ts"] },
    { when: "没提交的改动", name: "unstaged", expected: ["src/app.ts"] },
    { when: "暂存了没提交", name: "staged", expected: ["src/added.ts", "src/app.ts"] },
    { when: "新建没跟踪，新文件夹里的列到文件", name: "untracked", expected: ["fresh/deep/file.ts", "top.ts"] },
    { when: "删了没提交", name: "deleted", expected: ["src/gone.ts"] },
    { when: "删除已提交", name: "deleted-committed", expected: ["src/gone.ts"] },
    { when: "改名没提交，新旧两个路径都在", name: "renamed", expected: ["src/new-name.ts", "src/old-name.ts"] },
    { when: "改名已提交，新旧两个路径都在", name: "renamed-committed", expected: ["src/new-name.ts", "src/old-name.ts"] },
    { when: "忽略的不在，别的照列", name: "mixed", expected: ["src/app.ts"] },
  ])("$when", ({ name, expected }) => {
    expect(on(name)).toEqual(expected);
  });

  it("只有忽略的文件：整个目录不列", () => {
    expect(on("only-ignored")).toBeNull();
  });

  it("主仓库自己也是一个工作目录，一样扫", () => {
    expect(m1.paths(join(lab.root, "on-m1", "repo"))).toEqual(["docs/guide.md"]);
  });

  it("只在另一台机器的目录里改过、还没提交的，也列出来", () => {
    expect(m2.worktrees.map(({ worktreePath }) => worktreePath)).toEqual([lab.worktreePath("remote-uncommitted", "m2")]);
    expect(m2.paths(lab.worktreePath("remote-uncommitted", "m2"))).toEqual(["docs/guide.md"]);
  });
});

describe("跟主干比", () => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;
  const on = (name: string): readonly string[] | null => m1.paths(lab.worktreePath(name));

  // 默认分支叫 trunk，另有一条叫 main 的旧分支：写死 main 的会比错。各台机器的主干记录停在合入之前。
  beforeAll(async () => {
    lab = new ChangedFilesLab(BASE, "trunk");
    lab.git(lab.origin, "branch", "main");
    lab.landOnTrunk({ "docs/after-main.md": "only on trunk\n" });
    lab.addMachine("m1");
    const tree = (name: string): string => lab.addWorktree(name, { branch: `feat/1-${name}` });
    tree("clean");
    lab.commit(tree("same-as-trunk"), { "src/shared.ts": lines({ 5: "agreed" }) });
    lab.write(tree("same-uncommitted"), { "src/shared.ts": lines({ 5: "agreed" }) });
    lab.write(tree("conflicting"), { "src/shared.ts": lines({ 5: "something else" }) });
    const reverted = tree("reverted");
    lab.commit(reverted, { "src/app.ts": lines({ 7: "tried" }), "src/gone.ts": lines({ 7: "kept" }) });
    lab.write(reverted, { "src/app.ts": lines() });
    lab.commit(tree("one-change"), { "src/app.ts": lines({ 2: "mine" }) });
    lab.landOnTrunk({ "src/shared.ts": lines({ 5: "agreed" }) });
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it("没有改动的目录不列，主干往前走了也不算它改的", () => {
    expect(on("clean")).toBeNull();
  });

  it("本地的主干记录是旧的：刚合入主干的内容，已提交的不算目录改的", () => {
    expect(on("same-as-trunk")).toBeNull();
  });

  it("本地的主干记录是旧的：刚合入主干的内容，没提交的也不算目录改的", () => {
    expect(on("same-uncommitted")).toBeNull();
  });

  it("跟主干改了同一个文件、内容不一样：照列", () => {
    expect(on("conflicting")).toEqual(["src/shared.ts"]);
  });

  it("提交以后又改回原样的不列，同一个提交里别的照列", () => {
    expect(on("reverted")).toEqual(["src/gone.ts"]);
  });

  it("默认分支不叫 main：照仓库的默认分支比，主干上早有的不会算进来", () => {
    expect(on("one-change")).toEqual(["src/app.ts"]);
  });
});

describe("文件名带空格、中文、引号、换行、开头是 -", () => {
  const NAMES = [" 前后有空格 .txt", "with space.txt", "中文 文件.txt", `it's "quoted".txt`, "two\nlines.txt", "-dash.txt"];
  const each = (content: (at: number) => string | null): Readonly<Record<string, string | null>> =>
    Object.fromEntries(NAMES.map((name, at) => [name, content(at)]));
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  beforeAll(async () => {
    lab = new ChangedFilesLab(Object.fromEntries(NAMES.map((name, at) => [name, `base ${String(at)}\n`])));
    lab.addMachine("m1");
    const tree = (name: string): string => lab.addWorktree(name, { branch: `feat/1-${name}` });
    lab.commit(tree("committed"), each((at) => `committed ${String(at)}\n`));
    lab.write(tree("unstaged"), each((at) => `unstaged ${String(at)}\n`));
    lab.write(tree("deleted"), each(() => null));
    const untracked = tree("untracked");
    lab.write(untracked, Object.fromEntries(NAMES.map((name, at) => [`new/${name}`, `untracked ${String(at)}\n`])));
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it.each([{ when: "已提交", name: "committed" }, { when: "没提交", name: "unstaged" }, { when: "删掉", name: "deleted" }])("$when：名字一个字不差", ({ name }) => {
    expect(m1.paths(lab.worktreePath(name))?.toSorted()).toEqual(NAMES.toSorted());
  });

  it("新建没跟踪：名字一个字不差", () => {
    expect(m1.paths(lab.worktreePath("untracked"))?.toSorted()).toEqual(NAMES.map((name) => `new/${name}`).toSorted());
  });

  it.each(["committed", "unstaged"])("内容各不相同，fingerprint 就各不相同（%s）", (name) => {
    const prints = NAMES.map((path) => m1.file(lab.worktreePath(name), path).fingerprint);
    expect(new Set(prints).size).toBe(NAMES.length);
  });
});
