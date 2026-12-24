// #1547 审查打回的六处：漏列、写了子模块索引、取主干取多了、热门文件拖到超时、没提交过的嵌套仓库。
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangedFilesLab, KnownMachine, lines } from "./work-group-changed-files-test-fixture.ts";

const BOTH = { 5: "first", 15: "second" };

describe.each(["rebase", "squash"] as const)("合入用 %s 以后，又在目录里往回退：照列", (how) => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  const NAMES = ["partly-loose", "partly-committed", "other-half", "all-loose", "all-committed"] as const;

  beforeAll(async () => {
    lab = new ChangedFilesLab(Object.fromEntries(NAMES.map((name) => [`${name}.ts`, lines()])));
    lab.addMachine("m1");
    lab.landOnTrunk({ "unrelated.ts": "x\n" });
    const twoSteps = (name: (typeof NAMES)[number]): string => {
      const dir = lab.addWorktree(name, { branch: `feat/1-${name}` });
      lab.commit(dir, { [`${name}.ts`]: lines({ 5: "first" }) });
      lab.commit(dir, { [`${name}.ts`]: lines(BOTH) });
      lab.mergeToTrunk(dir, how);
      return dir;
    };
    lab.write(twoSteps("partly-loose"), { "partly-loose.ts": lines({ 5: "first" }) });
    lab.commit(twoSteps("partly-committed"), { "partly-committed.ts": lines({ 5: "first" }) });
    lab.commit(twoSteps("other-half"), { "other-half.ts": lines({ 15: "second" }) });
    // 合入前主干改过同一个文件的别处。
    const crossed = (name: (typeof NAMES)[number]): string => {
      const dir = lab.addWorktree(name, { branch: `feat/1-${name}` });
      lab.landOnTrunk({ [`${name}.ts`]: lines({ 35: "trunk" }) });
      lab.commit(dir, { [`${name}.ts`]: lines({ 5: "mine" }) });
      lab.mergeToTrunk(dir, how);
      return dir;
    };
    lab.write(crossed("all-loose"), { "all-loose.ts": lines() });
    lab.commit(crossed("all-committed"), { "all-committed.ts": lines() });
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it.each(NAMES)("%s", (name) => {
    expect(m1.paths(lab.worktreePath(name))).toEqual([`${name}.ts`]);
  });
});

describe("只改了文件权限，主干改过它的内容", () => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  beforeAll(async () => {
    lab = new ChangedFilesLab({ "a.ts": lines() });
    lab.addMachine("m1");
    const executable = (name: string): string => {
      const dir = lab.addWorktree(name, { branch: `feat/1-${name}` });
      chmodSync(join(dir, "a.ts"), 0o755);
      return dir;
    };
    executable("loose");
    lab.commit(executable("committed"), {});
    lab.landOnTrunk({ "a.ts": lines({ 5: "trunk" }) });
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it.each(["loose", "committed"])("%s：照列", (name) => {
    expect(m1.paths(lab.worktreePath(name))).toEqual(["a.ts"]);
  });
});

describe("子模块、嵌套仓库", () => {
  let lab: ChangedFilesLab;
  let dir: string;

  beforeAll(() => {
    lab = new ChangedFilesLab({ "a.ts": "a\n" });
    lab.addMachine("m1");
    dir = lab.addWorktree("work", { branch: "feat/1-work" });
  });
  afterAll(() => { lab.dispose(); });

  const nested = (name: string): string => {
    const path = join(dir, name);
    mkdirSync(path);
    lab.git(path, "init", "-q");
    writeFileSync(join(path, "inner.txt"), "inner\n");
    return path;
  };

  it("扫描不重写子模块的索引", async () => {
    const sub = nested("sub");
    lab.commit(sub, {});
    lab.commit(dir, {});
    utimesSync(join(sub, "inner.txt"), new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    const before = readFileSync(join(sub, ".git", "index"));
    await lab.scan();
    expect(readFileSync(join(sub, ".git", "index")).equals(before)).toBe(true);
  });

  it("没提交过的嵌套仓库：当改动列出来，不让整台查不到", async () => {
    nested("draft");
    expect(new KnownMachine(await lab.scan()).paths(dir)).toContain("draft/");
  });
});

describe("取主干", () => {
  let lab: ChangedFilesLab;
  let repo: string;

  beforeAll(() => {
    lab = new ChangedFilesLab({ "a.ts": "a\n" });
    lab.git(lab.origin, "branch", "other");
    repo = lab.addMachine("m1");
    lab.git(lab.origin, "checkout", "-q", "other");
    lab.commit(lab.origin, { "other.ts": "x\n" });
    lab.git(lab.origin, "checkout", "-q", "main");
  });
  afterAll(() => { lab.dispose(); });

  it("只取默认分支，不覆盖 FETCH_HEAD", async () => {
    const before = lab.git(repo, "rev-parse", "origin/other");
    writeFileSync(join(repo, ".git", "FETCH_HEAD"), "someone else's\n");
    lab.landOnTrunk({ "b.ts": "b\n" });
    expect(new KnownMachine(await lab.scan()).worktrees).toEqual([]);
    expect(lab.git(repo, "rev-parse", "origin/other")).toBe(before);
    expect(readFileSync(join(repo, ".git", "FETCH_HEAD"), "utf8")).toBe("someone else's\n");
  });

  it("引用正被别人锁着：再试一次", async () => {
    lab.landOnTrunk({ "c.ts": "c\n" });
    const lock = join(repo, ".git", "refs", "remotes", "origin", "main.lock");
    mkdirSync(join(lock, ".."), { recursive: true });
    writeFileSync(lock, "");
    lab.faults.set("m1", async (run) => {
      const res = await run();
      if (res.code !== 0) rmSync(lock, { force: true });
      return res;
    });
    expect(new KnownMachine(await lab.scan()).worktrees).toEqual([]);
    expect(existsSync(lock)).toBe(false);
    lab.faults.clear();
  });
});

describe("主干改过很多次的文件", () => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  beforeAll(async () => {
    lab = new ChangedFilesLab({ "hot.ts": lines() });
    lab.addMachine("m1");
    const dir = lab.addWorktree("middle", { branch: "feat/1-middle" });
    const others: Record<number, string> = {};
    const trunkEdits = (from: number): void => {
      for (let at = from; at < from + 5; at += 1) {
        others[at] = "trunk";
        lab.landOnTrunk({ "hot.ts": lines(others) });
      }
    };
    trunkEdits(20);
    lab.commit(dir, { "hot.ts": lines({ 5: "mine" }) });
    lab.mergeToTrunk(dir, "squash");
    // 合入以后主干又改写了同一行：只有夹在中间的那一版还带着目录的改动。
    others[5] = "rewritten";
    trunkEdits(30);
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  // 逐版本合并有上限：合入那一版夹在中间、超出上限的认不出来，认不出就列出来。
  it("超出上限认不出合没合入：列出来", () => {
    expect(m1.paths(lab.worktreePath("middle"))).toEqual(["hot.ts"]);
  });
});

describe.each(["rebase", "squash"] as const)("合入用 %s，合入那一版夹在主干历史中间认不准，又在目录里往回退：照列", (how) => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;
  const NAMES = ["buried", "buried-half"] as const;

  beforeAll(async () => {
    lab = new ChangedFilesLab(Object.fromEntries(NAMES.map((name) => [`${name}.ts`, lines()])));
    lab.addMachine("m1");
    // 合入前后主干各改两次，合入后还改写了合入的第 5 行。
    const buried = (name: (typeof NAMES)[number], mine: Readonly<Record<number, string>>): string => {
      const dir = lab.addWorktree(name, { branch: `feat/1-${name}` });
      const onTrunk = (edits: Readonly<Record<number, string>>): void => { lab.landOnTrunk({ [`${name}.ts`]: lines(edits) }); };
      onTrunk({ 30: "one" });
      onTrunk({ 30: "two" });
      lab.commit(dir, { [`${name}.ts`]: lines(mine) });
      lab.mergeToTrunk(dir, how);
      onTrunk({ ...mine, 30: "two", 5: "rewritten" });
      onTrunk({ ...mine, 30: "three", 5: "rewritten" });
      return dir;
    };
    lab.write(buried("buried", { 5: "mine" }), { "buried.ts": lines() });
    lab.write(buried("buried-half", BOTH), { "buried-half.ts": lines({ 15: "second" }) });
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it.each(NAMES)("%s", (name) => {
    expect(m1.paths(lab.worktreePath(name))).toEqual([`${name}.ts`]);
  });
});

describe.each(["rebase", "squash"] as const)("合入用 %s，合入后在目录里又提交了 4 次以上才退回原样", (how) => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  beforeAll(async () => {
    lab = new ChangedFilesLab({ "a.ts": lines() });
    lab.addMachine("m1");
    const dir = lab.addWorktree("long-after", { branch: "feat/1-long" });
    lab.landOnTrunk({ "a.ts": lines({ 35: "trunk" }) });
    lab.commit(dir, { "a.ts": lines({ 5: "mine" }) });
    lab.mergeToTrunk(dir, how);
    for (const next of ["a", "b", "c", "d"]) lab.commit(dir, { "a.ts": lines({ 5: "mine", 15: next }) });
    lab.commit(dir, { "a.ts": lines() });
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it("照列", () => {
    expect(m1.paths(lab.worktreePath("long-after"))).toEqual(["a.ts"]);
  });
});
