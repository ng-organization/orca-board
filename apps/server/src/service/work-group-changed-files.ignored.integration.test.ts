// 验收（#1547 标准 6）：标了「不算」的改动，内容没变就不列，又改了就重新列。
// 一种情形一个工作目录。先扫一次拿 fingerprint、标上，需要的再改一改，然后再扫一次；每条只看自己那个目录。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangedFilesLab, KnownMachine, lines } from "./work-group-changed-files-test-fixture.ts";
import type { IgnoredChange } from "./work-group-changed-files.ts";

const MINE = lines({ 3: "mine" });
/** 每个目录一开始的三处改动：改了 a.ts、删了 b.ts、新建 new.ts。 */
const ALL = ["a.ts", "b.ts", "new.ts"];

interface Marked { readonly name: string; readonly paths: readonly string[]; readonly reason?: IgnoredChange["reason"] }

/** 建这几个目录、各做三处改动、扫一次，照现在的内容把指定的文件标成「不算」。 */
async function markedLab(marks: readonly Marked[]) {
  const lab = new ChangedFilesLab({ "a.ts": lines(), "b.ts": lines() });
  lab.addMachine("m1");
  for (const { name } of marks) lab.write(lab.addWorktree(name, { branch: `feat/1-${name}` }), { "a.ts": MINE, "b.ts": null, "new.ts": "new\n" });
  const first = new KnownMachine(await lab.scan());
  for (const { name, paths, reason = "manual" } of marks) {
    const worktreePath = lab.worktreePath(name);
    lab.ignored.push(...paths.map((path) => ({ machineCode: "m1", worktreePath, path, fingerprint: first.file(worktreePath, path).fingerprint, reason, issueNumber: 1 })));
  }
  return { lab, first };
}

describe("标了「不算」、后来没再动", () => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  beforeAll(async () => {
    ({ lab } = await markedLab([
      { name: "merged", paths: ["a.ts"], reason: "merged" },
      { name: "closed", paths: ["a.ts"], reason: "closed" },
      { name: "manual", paths: ["a.ts"] },
      { name: "deleted", paths: ["b.ts"] },
      { name: "elsewhere", paths: [] },
    ]));
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it.each([
    { when: "合入记的不列，没标的照列", name: "merged", expected: ["b.ts", "new.ts"] },
    { when: "关掉记的不列", name: "closed", expected: ["b.ts", "new.ts"] },
    { when: "手工标的不列", name: "manual", expected: ["b.ts", "new.ts"] },
    { when: "删掉的文件标了也不列", name: "deleted", expected: ["a.ts", "new.ts"] },
    { when: "只对那一个目录：别处内容一样的照列", name: "elsewhere", expected: ALL },
  ])("$when", ({ name, expected }) => {
    expect(m1.paths(lab.worktreePath(name))).toEqual(expected);
  });
});

describe("标了「不算」以后又动过", () => {
  let lab: ChangedFilesLab;
  let first: KnownMachine;
  let m1: KnownMachine;
  const on = (name: string): readonly string[] | null => m1.paths(lab.worktreePath(name));

  beforeAll(async () => {
    ({ lab, first } = await markedLab(["all", "changed", "committed", "restored"].map((name) => ({ name, paths: ALL }))));
    lab.write(lab.worktreePath("changed"), { "a.ts": lines({ 3: "mine again" }) });
    lab.commit(lab.worktreePath("committed"), {});
    lab.write(lab.worktreePath("restored"), { "b.ts": MINE });
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it("全都标了、没再动：整个目录不列", () => {
    expect(on("all")).toBeNull();
  });

  it("又改了：重新列出来", () => {
    expect(on("changed")).toEqual(["a.ts"]);
  });

  it("又改了：fingerprint 跟标的时候不一样", () => {
    const dir = lab.worktreePath("changed");
    expect(m1.file(dir, "a.ts").fingerprint).not.toBe(first.file(dir, "a.ts").fingerprint);
  });

  it("只是提交了，内容没变：还是不列", () => {
    expect(on("committed")).toBeNull();
  });

  it("删掉的文件后来又写回别的内容：重新列", () => {
    expect(on("restored")).toEqual(["b.ts"]);
  });
});
