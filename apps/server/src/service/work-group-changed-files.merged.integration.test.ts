// 验收（#1547 标准 1 后半、标准 2）：分支已经合进主干、目录还留着，后来主干又改了同一个文件。
// 合入会换提交号，变基和压成一个提交各来一遍；扫描前各台机器都不知道主干动过。一个仓库只扫一次，每条各看一个目录。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangedFilesLab, KnownMachine, lines } from "./work-group-changed-files-test-fixture.ts";

const CASES = ["plain", "again", "crossed", "redo", "recommit"] as const;
const BASE = Object.fromEntries([...CASES.flatMap((name) => [`${name}.ts`, `${name}-other.ts`]), "half-a.ts", "half-b.ts"].map((path) => [path, lines()]));
const HOWS = ["rebase", "squash"] as const;

/** 两个提交：第一个改 `<name>.ts`，第二个再改它、改 `<name>-other.ts`、加一个新文件。 */
function develop(lab: ChangedFilesLab, name: string): string {
  const dir = lab.addWorktree(name, { branch: `feat/1-${name}` });
  lab.commit(dir, { [`${name}.ts`]: lines({ 5: "first" }) });
  lab.commit(dir, { [`${name}.ts`]: lines({ 5: "first", 15: "second" }), [`${name}-other.ts`]: lines({ 5: "other" }), [`${name}-new.ts`]: "new\n" });
  return dir;
}

/** 合入以后，主干又改了这几个文件。 */
function trunkMovesOn(lab: ChangedFilesLab, name: string, extra: Readonly<Record<number, string>> = {}): void {
  lab.landOnTrunk({
    [`${name}.ts`]: lines({ 5: "first", 15: "second", 25: "later", ...extra }),
    [`${name}-other.ts`]: lines({ 5: "other", 25: "later" }), [`${name}-new.ts`]: "new\nlater\n",
  });
}

describe.each(HOWS)("合入用 %s，目录没再动", (how) => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;
  const on = (name: string): readonly string[] | null => m1.paths(lab.worktreePath(name));

  beforeAll(async () => {
    lab = new ChangedFilesLab(BASE);
    lab.addMachine("m1");
    lab.landOnTrunk({ "crossed.ts": lines({ 35: "someone else, before the merge" }) });
    lab.mergeToTrunk(develop(lab, "plain"), how);
    lab.mergeToTrunk(develop(lab, "again"), how);
    trunkMovesOn(lab, "again");
    lab.mergeToTrunk(develop(lab, "crossed"), how);
    trunkMovesOn(lab, "crossed", { 35: "someone else, before the merge" });
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it("刚合入，本地的主干记录还是旧的：不列", () => {
    expect(on("plain")).toBeNull();
  });

  it("合入以后主干又改了同一个文件：不列", () => {
    expect(on("again")).toBeNull();
  });

  it("合入之前主干已经改过同一个文件的别处，合入以后又改：不列", () => {
    expect(on("crossed")).toBeNull();
  });
});

describe.each(HOWS)("合入用 %s，目录里还有没合入的", (how) => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;
  const on = (name: string): readonly string[] | null => m1.paths(lab.worktreePath(name));

  beforeAll(async () => {
    lab = new ChangedFilesLab(BASE);
    lab.addMachine("m1");
    // 合入前主干先往前走一步：不然同一秒里 cherry-pick 出来的提交号会跟原来的一样。
    lab.landOnTrunk({ "unrelated.ts": "x\n" });
    const redo = develop(lab, "redo");
    lab.mergeToTrunk(redo, how);
    trunkMovesOn(lab, "redo");
    lab.write(redo, { "redo.ts": lines({ 5: "first", 15: "second", 10: "touched after the merge" }) });

    const recommit = develop(lab, "recommit");
    lab.mergeToTrunk(recommit, how);
    trunkMovesOn(lab, "recommit");
    lab.commit(recommit, { "recommit.ts": lines({ 5: "first", 15: "second", 10: "touched after the merge" }) });

    const half = lab.addWorktree("half", { branch: "feat/1-half" });
    const firstPr = lab.commit(half, { "half-a.ts": lines({ 5: "first PR" }) });
    lab.commit(half, { "half-b.ts": lines({ 5: "second PR" }) });
    lab.mergeToTrunk(half, how, firstPr);
    lab.landOnTrunk({ "half-a.ts": lines({ 5: "first PR", 25: "later" }) });

    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it("合入以后目录里又改了，没提交：只列又动过的那个", () => {
    expect(on("redo")).toEqual(["redo.ts"]);
  });

  it("合入以后目录里又改了，已提交：只列又动过的那个", () => {
    expect(on("recommit")).toEqual(["recommit.ts"]);
  });

  it("只合入了前一半：没合入的那一半照列", () => {
    expect(on("half")).toEqual(["half-b.ts"]);
  });
});
