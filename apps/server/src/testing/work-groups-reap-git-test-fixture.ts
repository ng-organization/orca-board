// #1139 验收夹具：全在临时目录里的一套真 git 仓库（不联网、不 push、不碰真实仓库）。
// - remote.git：本地 bare 远端，整段提交历史用一次 `git fast-import` 造好（逐条 git commit 太慢）：
//   主干 main 从初始提交起，依次把各「已合入」分支并进来（merged：合并提交；rebased：主干上另起一个补丁相同的提交），
//   最后再补一个无关提交，让 origin/main 的顶端不等于任何 PR 头提交；
// - repo（repoPath）：从 remote.git 克隆的主仓库，origin 指向 remote.git；每条分支在 wt/ 下建一个独立工作目录，
//   本地分支名与远端分支同名（fresh 分支只在本地，从 origin/main 新建、0 个提交）。
// git 一律带 #1030 夹具的隔离环境：不读本机全局 / 系统配置，作者是假名、不留邮箱，禁止弹凭据提示。
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedGitEnv } from "./work-groups-supervisor-git-test-fixture.ts";

/**
 * merged：PR 以合并提交合入，PR 头提交 = 本地分支头提交（正证据 ①）；
 * rebased：PR 以 rebase / squash 合入，PR 头提交 ≠ 本地分支头提交，但主干上有补丁相同的提交（正证据 ②：git cherry 全是 -）；
 * open：有提交、PR 还开着没合；fresh：刚从 origin/main 新建、0 个提交、没有 PR。
 */
type BranchKind = "merged" | "rebased" | "open" | "fresh";

export interface BranchSpec {
  readonly branch: string;
  readonly kind: BranchKind;
}

/** 假 GitHub 上的一个 PR（fresh 分支没有）。 */
export interface FakePr {
  readonly number: number;
  readonly branch: string;
  readonly headRefOid: string;
  readonly state: "MERGED" | "OPEN";
}

export interface ReapWorld {
  readonly root: string;
  readonly repoPath: string;
  readonly prs: readonly FakePr[];
  worktreePath(branch: string): string;
  /** 在该分支的工作目录里改已跟踪文件并提交（本地补一个新提交）。 */
  commitLocally(branch: string): void;
  /** 在该分支的工作目录里留一个未提交的新文件。 */
  makeDirty(branch: string): void;
  branchExists(branch: string): boolean;
  /** 主仓库 `git worktree list --porcelain` 的原样输出。 */
  worktreeList(): string;
  /** 在 `dir` 里用 `git worktree add --detach` 建一个额外 worktree（验收临时目录里跑预写测试那种），返回它的路径。 */
  addNestedWorktree(dir: string): string;
  /** 在 root 下建一个带文件的普通目录（验收临时目录、角色临时目录）。 */
  makeDir(name: string): string;
}

function git(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync("git", args, {
    cwd, env: isolatedGitEnv(), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...(input !== undefined ? { input } : {}),
  }).trim();
}

function gitSucceeds(cwd: string, args: readonly string[]): boolean {
  return spawnSync("git", args, { cwd, env: isolatedGitEnv(), stdio: "ignore" }).status === 0;
}

const slug = (branch: string): string => branch.replaceAll("/", "-");
const trackedFile = (branch: string): string => `src/${slug(branch)}.txt`;
const data = (text: string): string => `data ${String(Buffer.byteLength(text, "utf8"))}\n${text}`;

interface CommitBlock {
  readonly ref: string;
  readonly mark: number;
  readonly message: string;
  readonly from?: number;
  readonly merge?: number;
  readonly file: string;
  readonly content: string;
}

function commitBlock(block: CommitBlock): string {
  const lines = [
    `commit ${block.ref}`, `mark :${String(block.mark)}`, `committer orca-fixture <> ${String(1_767_000_000 + block.mark * 60)} +0000`,
    data(`${block.message}\n`),
    ...(block.from !== undefined ? [`from :${String(block.from)}`] : []),
    ...(block.merge !== undefined ? [`merge :${String(block.merge)}`] : []),
    `M 100644 inline ${block.file}`, data(block.content),
  ];
  return `${lines.join("\n")}\n`;
}

const INITIAL_MARK = 1;
const FINAL_MARK = 9_999;
const branchMark = (index: number): number => 100 + index;
const mainMark = (index: number): number => 5_000 + index;
const prNumber = (index: number): number => 700 + index;

/** 整段历史：初始提交、各分支一个提交、主干依次并入已合入分支、最后一个无关提交。 */
function historyStream(specs: readonly BranchSpec[]): string {
  const blocks = [commitBlock({ ref: "refs/heads/main", mark: INITIAL_MARK, message: "chore: initial layout", file: "README.md", content: "# fixture\n" })];
  specs.forEach((spec, index) => {
    if (spec.kind === "fresh") return;
    blocks.push(commitBlock({
      ref: `refs/heads/${spec.branch}`, mark: branchMark(index), message: `feat: ${spec.branch}`, from: INITIAL_MARK,
      file: trackedFile(spec.branch), content: `work for ${spec.branch}\n`,
    }));
  });
  let mainTip = INITIAL_MARK;
  specs.forEach((spec, index) => {
    if (spec.kind !== "merged" && spec.kind !== "rebased") return;
    blocks.push(commitBlock({
      ref: "refs/heads/main", mark: mainMark(index), from: mainTip,
      ...(spec.kind === "merged" ? { merge: branchMark(index), message: `Merge pull request #${String(prNumber(index))}` } : { message: `feat: ${spec.branch} (#${String(prNumber(index))})` }),
      file: trackedFile(spec.branch), content: `work for ${spec.branch}\n`,
    }));
    mainTip = mainMark(index);
  });
  blocks.push(commitBlock({ ref: "refs/heads/main", mark: FINAL_MARK, from: mainTip, message: "chore: unrelated follow-up", file: "docs/after.md", content: "later\n" }));
  return `${blocks.join("")}done\n`;
}

function readMarks(file: string): ReadonlyMap<number, string> {
  const marks = new Map<number, string>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^:(\d+) ([0-9a-f]{40})$/u.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) marks.set(Number(match[1]), match[2]);
  }
  return marks;
}

function markSha(marks: ReadonlyMap<number, string>, mark: number): string {
  const sha = marks.get(mark);
  if (sha === undefined) throw new Error(`fast-import exported no sha for mark :${String(mark)}`);
  return sha;
}

function fakePrs(specs: readonly BranchSpec[], marks: ReadonlyMap<number, string>): FakePr[] {
  return specs.flatMap((spec, index): FakePr[] => {
    if (spec.kind === "fresh") return [];
    const headMark = spec.kind === "rebased" ? mainMark(index) : branchMark(index);
    return [{ number: prNumber(index), branch: spec.branch, headRefOid: markSha(marks, headMark), state: spec.kind === "open" ? "OPEN" : "MERGED" }];
  });
}

/** 在 `baseDir`（须是真实路径）下建好远端、主仓库与每条分支的工作目录。 */
export function createReapWorld(baseDir: string, specs: readonly BranchSpec[]): ReapWorld {
  const root = join(baseDir, "git");
  mkdirSync(join(root, "wt"), { recursive: true });
  const remote = join(root, "remote.git");
  const repoPath = join(root, "repo");
  const marksFile = join(root, "marks.txt");
  git(root, ["init", "-q", "--bare", "-b", "main", remote]);
  git(remote, ["fast-import", `--export-marks=${marksFile}`], historyStream(specs));
  git(root, ["clone", "-q", remote, repoPath]);
  const worktreePath = (branch: string): string => join(root, "wt", slug(branch));
  for (const spec of specs) {
    const start = spec.kind === "fresh" ? "origin/main" : `origin/${spec.branch}`;
    git(repoPath, ["worktree", "add", "-q", "-b", spec.branch, worktreePath(spec.branch), start]);
  }
  return {
    root, repoPath, prs: fakePrs(specs, readMarks(marksFile)), worktreePath,
    commitLocally: (branch) => {
      writeFileSync(join(worktreePath(branch), trackedFile(branch)), `work for ${branch}\nmore after the merge\n`, "utf8");
      git(worktreePath(branch), ["commit", "-q", "-a", "-m", `fix: follow-up on ${branch}`]);
    },
    makeDirty: (branch) => { writeFileSync(join(worktreePath(branch), "UNCOMMITTED.md"), "draft\n", "utf8"); },
    branchExists: (branch) => gitSucceeds(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]),
    worktreeList: () => git(repoPath, ["worktree", "list", "--porcelain"]),
    addNestedWorktree: (dir) => {
      const nested = join(dir, "pretests");
      git(repoPath, ["worktree", "add", "-q", "--detach", nested, "origin/main"]);
      return nested;
    },
    makeDir: (name) => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "notes.md"), `${name}\n`, "utf8");
      return dir;
    },
  };
}
