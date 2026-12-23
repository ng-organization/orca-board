// 验收打回（#1547 标准 1 后半、写死第 4 条）：分支合进主干、目录没再动，后来主干把这个文件删掉、改名、撤回合入的改动。
// 这几种改完，主干上这个文件跟分叉点一模一样，也还是「合进去过、主干又改了」：不列。
// 后两条现在就过，是改这一段时的护栏（埋错发现原来的测试没盖到）。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangedFilesLab, KnownMachine, lines } from "./work-group-changed-files-test-fixture.ts";

const BASE = { "edited.ts": lines(), "removed.ts": lines(), "open.ts": lines(), "tried.ts": lines() };

describe.each(["rebase", "squash"] as const)("合入用 %s，主干后来又改回分叉点的样子", (how) => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;
  const on = (name: string): readonly string[] | null => m1.paths(lab.worktreePath(name));

  beforeAll(async () => {
    lab = new ChangedFilesLab(BASE);
    lab.addMachine("m1");
    // 合入前主干先往前走一步：不然同一秒里 cherry-pick 出来的提交号会跟原来的一样。
    lab.landOnTrunk({ "unrelated.ts": "x\n" });
    const merged = (name: string, files: Readonly<Record<string, string | null>>): string => {
      const dir = lab.addWorktree(name, { branch: `feat/1-${name}` });
      lab.commit(dir, files);
      lab.mergeToTrunk(dir, how);
      return dir;
    };
    merged("added-then-deleted", { "new-a.ts": "a\n" });
    merged("added-then-renamed", { "new-b.ts": lines({ 1: "b" }) });
    merged("edit-reverted", { "edited.ts": lines({ 5: "mine" }) });
    merged("delete-restored", { "removed.ts": null });
    lab.landOnTrunk({ "new-a.ts": null, "new-b.ts": null, "moved-b.ts": lines({ 1: "b" }), "edited.ts": lines(), "removed.ts": lines() });
    lab.commit(merged("put-back-here", { "open.ts": lines({ 5: "mine" }) }), { "open.ts": lines() });
    const tried = lab.addWorktree("tried-and-undone", { branch: "feat/1-tried" });
    lab.commit(tried, { "tried.ts": lines({ 5: "tried" }) });
    lab.commit(tried, { "tried.ts": lines() });
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it.each([
    { when: "合入的新文件，主干后来删了", name: "added-then-deleted" },
    { when: "合入的新文件，主干后来改了名", name: "added-then-renamed" },
    { when: "合入的改动，主干后来撤回了", name: "edit-reverted" },
    { when: "合入的删除，主干后来把文件加回来了", name: "delete-restored" },
  ])("$when：不列", ({ name }) => {
    expect(on(name)).toBeNull();
  });

  it("合进去以后，又在目录里提交改回原样：照列", () => {
    expect(on("put-back-here")).toEqual(["open.ts"]);
  });

  it("没合入过，提交改了又提交改回原样：不列", () => {
    expect(on("tried-and-undone")).toBeNull();
  });
});
