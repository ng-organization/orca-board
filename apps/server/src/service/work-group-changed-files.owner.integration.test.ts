// 验收（#1547 标准 4、5）：工作目录是哪张单的；认不出的，里面有没有活着的终端。
// 每个目录都放一个没跟踪的文件，好让它列出来；一个仓库只扫一次，每条各看一个目录。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangedFilesLab, KnownMachine } from "./work-group-changed-files-test-fixture.ts";
import type { WorktreeOwner } from "./work-group-changed-files.ts";
import { resolveTerminalRef } from "./work-group-terminal-address.ts";

const NOTE = { "note.txt": "x\n" };
const UNKNOWN: WorktreeOwner = { kind: "unknown", liveTerminalId: null };
const issue = (issueNumber: number, by: "registered" | "branch" | "commit"): WorktreeOwner => ({ kind: "issue", issueNumber, by });

describe("挂着分支的目录", () => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  beforeAll(async () => {
    lab = new ChangedFilesLab({ "a.ts": "a\n" });
    lab.addMachine("m1");
    const tree = (name: string, branch: string): string => {
      const path = lab.addWorktree(name, { branch });
      lab.write(path, NOTE);
      return path;
    };
    lab.registered.push(
      { machineCode: "m1", worktreePath: tree("by-path", "feat/22-path"), branch: "feat/22-path", issueNumber: 11 },
      { machineCode: "m2", worktreePath: tree("path-elsewhere", "feat/23-elsewhere"), branch: "feat/other", issueNumber: 12 },
      { machineCode: "m1", branch: "topic", issueNumber: 33 },
      { machineCode: "m1", branch: "feat/44-renumbered", issueNumber: 45 },
    );
    tree("by-registered-branch", "topic");
    tree("registered-beats-number", "feat/44-renumbered");
    tree("by-number", "feat/1547-changed-files");
    tree("no-number", "spike/try-42-things");
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it.each([
    { when: "登记了路径：认登记，不看分支名里的数字", name: "by-path", expected: issue(11, "registered") },
    { when: "同一个路径登记在别的机器上：不算登记过，看分支", name: "path-elsewhere", expected: issue(23, "branch") },
    { when: "没登记路径，分支登记过：用登记的单号", name: "by-registered-branch", expected: issue(33, "branch") },
    { when: "分支登记过、名字里又有别的数字：用登记的单号", name: "registered-beats-number", expected: issue(45, "branch") },
    { when: "都没登记：取分支名里「类型/数字-」的数字", name: "by-number", expected: issue(1547, "branch") },
    { when: "数字不在「类型/」后面：认不出", name: "no-number", expected: UNKNOWN },
  ])("$when", ({ name, expected }) => {
    expect(m1.owner(lab.worktreePath(name))).toEqual(expected);
  });
});

/** 一个只有主干的仓库；`branch` 不建工作目录就造出一条分支，`stopAt` 建一个停在某个提交上的目录。 */
function detachedLab() {
  const lab = new ChangedFilesLab({ "a.ts": "a\n" });
  const commitOn = (dir: string, from: string, branch: string): string => {
    const tip = lab.emptyCommit(dir, from, branch);
    lab.git(dir, "branch", branch, tip);
    return tip;
  };
  const stopAt = (name: string, at: string): void => { lab.write(lab.addWorktree(name, { at }), NOTE); };
  return { lab, commitOn, stopAt };
}

describe("没挂分支的目录，停在某张单的提交上", () => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  beforeAll(async () => {
    const made = detachedLab();
    const { commitOn, stopAt } = made;
    lab = made.lab;
    commitOn(lab.origin, "main", "feat/91-pushed");
    const repo = lab.addMachine("m1");

    const middle = lab.emptyCommit(repo, "origin/main", "first half");
    const firstTip = commitOn(repo, middle, "feat/55-first");
    const secondTip = commitOn(repo, firstTip, "feat/66-second");
    stopAt("on-first-tip", firstTip);
    stopAt("on-first-middle", middle);
    stopAt("on-second-tip", secondTip);

    lab.registered.push({ machineCode: "m1", branch: "topic", issueNumber: 33 });
    stopAt("on-registered", commitOn(repo, "origin/main", "topic"));
    stopAt("on-pushed", "origin/feat/91-pushed");

    const twice = commitOn(repo, "origin/main", "feat/73-one");
    lab.git(repo, "branch", "review/73-again", twice);
    stopAt("on-same-issue", twice);
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it.each([
    { when: "两张单叠着做，停在前一张的分支头上：是前一张", name: "on-first-tip", expected: issue(55, "commit") },
    { when: "两张单叠着做，停在前一张中间的提交上：还是前一张", name: "on-first-middle", expected: issue(55, "commit") },
    { when: "两张单叠着做，停在后一张的分支头上：是后一张", name: "on-second-tip", expected: issue(66, "commit") },
    { when: "那条分支名字里没有数字、但登记过：用登记的单号", name: "on-registered", expected: issue(33, "commit") },
    { when: "那条分支只在 origin 上有，本地没有同名的", name: "on-pushed", expected: issue(91, "commit") },
    { when: "同一个提交上有两条分支，都是同一张单的", name: "on-same-issue", expected: issue(73, "commit") },
  ])("$when", ({ name, expected }) => {
    expect(m1.owner(lab.worktreePath(name))).toEqual(expected);
  });
});

describe("没挂分支的目录，停着的提交认不出是哪张单的", () => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  beforeAll(async () => {
    const made = detachedLab();
    const { commitOn, stopAt } = made;
    lab = made.lab;
    const repo = lab.addMachine("m1");

    const shared = commitOn(repo, "origin/main", "feat/71-one");
    lab.git(repo, "branch", "feat/72-two", shared);
    stopAt("on-shared-tip", shared);
    const fork = lab.emptyCommit(repo, "origin/main", "fork point");
    commitOn(repo, fork, "feat/75-one");
    commitOn(repo, fork, "feat/76-two");
    stopAt("on-fork", fork);

    lab.git(repo, "branch", "feat/81-empty", "origin/main");
    stopAt("on-old-trunk", "origin/main");
    const landed = commitOn(repo, "origin/main", "feat/82-landed");
    lab.git(lab.origin, "pull", "-q", "--ff-only", repo, "feat/82-landed");
    stopAt("on-landed", landed);
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  it.each([
    { when: "同一个提交上有两张单的分支头", name: "on-shared-tip" },
    { when: "两张单从这个提交分开、各多一个提交，一样近", name: "on-fork" },
    { when: "提交已在主干里，就算有张单的分支停在这儿", name: "on-old-trunk" },
    { when: "提交刚合进主干，本地还不知道", name: "on-landed" },
  ])("$when：认不出", ({ name }) => {
    expect(m1.owner(lab.worktreePath(name))).toEqual(UNKNOWN);
  });
});

describe("认不出是哪张单的目录", () => {
  let lab: ChangedFilesLab;
  let m1: KnownMachine;

  beforeAll(async () => {
    lab = new ChangedFilesLab({ "a.ts": "a\n" });
    lab.addMachine("m1");
    lab.addMachine("m2");
    const tree = (name: string): string => {
      const path = lab.addWorktree(name, { branch: `spike-${name}` });
      lab.write(path, NOTE);
      return path;
    };
    const inside = join(tree("inside"), "deep");
    mkdirSync(inside);
    lab.addTerminal("t1", inside);
    lab.addTerminal("t2", lab.root, { foregroundCwd: tree("foreground") });
    lab.addTerminal("t3", tree("finished"), { state: "finished" });
    lab.addTerminal("box-m2/t4", tree("other-machine"));
    lab.addTerminal("t5", `${tree("sibling")}-2`);
    m1 = new KnownMachine(await lab.scan());
  });
  afterAll(() => { lab.dispose(); });

  /** 终端写成 `t1` 还是 `m1:t1` 都行，认的是同一个终端。 */
  const liveTerminal = (name: string): string | null => {
    const owner = m1.owner(lab.worktreePath(name));
    if (owner?.kind !== "unknown") throw new Error(`${name} 应当列出来、而且认不出是哪张单的：${JSON.stringify(owner)}`);
    return owner.liveTerminalId === null ? null : resolveTerminalRef(owner.liveTerminalId, lab.liveView().machineCtx).terminalId;
  };

  it("里面有活着的终端：写明是哪个", () => {
    expect(liveTerminal("inside")).toBe("m1:t1");
  });

  it("终端开在别处，前台程序在里面：也算", () => {
    expect(liveTerminal("foreground")).toBe("m1:t2");
  });

  it.each([
    { when: "里面的终端已经结束", name: "finished" },
    { when: "另一台机器上的终端，路径碰巧一样", name: "other-machine" },
    { when: "终端在名字开头相同的隔壁目录", name: "sibling" },
  ])("$when：没人在里面，照样列出来", ({ name }) => {
    expect(liveTerminal(name)).toBeNull();
  });
});
