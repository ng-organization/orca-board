// 验收打回（#1547 标准 1、标准 4、写死第 4 条）：三种漏列。漏列会让两个 AI 改同一个文件。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangedFilesLab, KnownMachine, lines } from "./work-group-changed-files-test-fixture.ts";

describe("合进去以后，在目录里改回分叉点的样子：照列", () => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  beforeAll(async () => {
    lab = new ChangedFilesLab({ "hot.ts": lines(), "long.ts": lines() });
    lab.addMachine("m1");
    const hot = lab.addWorktree("hot", { branch: "feat/1-hot" });
    const long = lab.addWorktree("long", { branch: "feat/1-long" });
    // 合入前主干改过两个文件的别处。
    lab.landOnTrunk({ "hot.ts": lines({ 20: "a" }), "long.ts": lines({ 35: "trunk" }) });
    lab.landOnTrunk({ "hot.ts": lines({ 20: "b" }) });
    lab.commit(hot, { "hot.ts": lines({ 5: "mine" }) });
    lab.mergeToTrunk(hot, "squash");
    lab.commit(long, { "long.ts": lines({ 5: "mine" }) });
    lab.mergeToTrunk(long, "squash");
    // hot：合入那一版前后主干各有两版以上，夹在中间。
    lab.landOnTrunk({ "hot.ts": lines({ 5: "rewritten", 20: "b" }) });
    lab.landOnTrunk({ "hot.ts": lines({ 5: "rewritten", 20: "c" }) });
    lab.write(hot, { "hot.ts": lines() });
    // long：合入以后目录里又提交了几次，最后整个改回原样。
    for (const at of [10, 11, 12, 13]) lab.commit(long, { "long.ts": lines({ 5: "mine", [at]: "more" }) });
    lab.commit(long, { "long.ts": lines() });
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it("主干这个文件改过好几次，合入那一版夹在中间", () => {
    expect(m1.paths(lab.worktreePath("hot"))).toEqual(["hot.ts"]);
  });

  it("合入以后又提交了四次以上才改回原样", () => {
    expect(m1.paths(lab.worktreePath("long"))).toEqual(["long.ts"]);
  });
});

describe("从来没合入过、也没提交，只是跟主干中途有过又撤掉的样子一样：照列", () => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  beforeAll(async () => {
    lab = new ChangedFilesLab({ "gone.ts": lines(), "redo.ts": lines() });
    lab.addMachine("m1");
    const dir = lab.addWorktree("work", { branch: "feat/1-work" });
    lab.landOnTrunk({ "gone.ts": null, "redo.ts": lines({ 5: "theirs" }) });
    lab.landOnTrunk({ "gone.ts": lines(), "redo.ts": lines() });
    lab.write(dir, { "gone.ts": null, "redo.ts": lines({ 5: "theirs" }) });
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it("删除和改动都列", () => {
    expect(m1.paths(lab.worktreePath("work"))).toEqual(["gone.ts", "redo.ts"]);
  });
});
