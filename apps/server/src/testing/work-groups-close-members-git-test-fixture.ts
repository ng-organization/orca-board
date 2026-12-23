// 「先关人、再收目录」验收用的假 git 仓库群：纯内存，应答 machine.exec 里的 git / gh / test / realpath / find / rm。
// 每个工作目录停在自己的分支上，合没合入、有没有没提交的改动、有没有没推的提交都能随时改；删目录、删分支的命令按先后交给 `onStep`。
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";

const [OLDER, STRAY] = ["b".repeat(40), "c".repeat(40)];
const SHA_LENGTH = 40;

/** 一个工作目录；几个开关随时能改。 */
export interface FakeTree {
  readonly machineCode: "m1" | "m2";
  readonly machine: "m1" | "box2";
  readonly path: string;
  readonly branch: string;
  readonly ticket: number;
  /** 本地分支头，每个目录各不相同。 */
  readonly tip: string;
  merged: boolean;
  /** 没干过活的空分支：一个自己的提交都没有，也没有 PR，主干已经包含它的头。 */
  readonly untouched: boolean;
  dirty: boolean;
  unpushed: boolean;
  exists: boolean;
  branchExists: boolean;
}

export type TreeOptions = Partial<Pick<FakeTree, "merged" | "untouched" | "dirty" | "unpushed">> & { readonly remote?: boolean };

const ok = (stdout = ""): HerdrExecResult => fakeHcExecResult({ stdout });
const no = (code: number, stderr = ""): HerdrExecResult => fakeHcExecResult({ code, stderr });
const trimSlash = (path: string): string => path.replace(/\/+$/u, "");

/** 只问不改的 git 命令。 */
function answerQuestion(args: readonly string[], tree: FakeTree | undefined): HerdrExecResult {
  if (tree === undefined) return ok();
  switch (args[0]) {
    case "symbolic-ref": return ok(`refs/heads/${tree.branch}\n`);
    case "rev-parse": return ok(`${tree.tip}\n`);
    case "show-ref": return ok(`${tree.tip} refs/heads/${tree.branch}\n`);
    case "status": return ok(tree.dirty ? "?? draft.md\n" : "");
    case "cherry": return ok(tree.untouched ? "" : `${tree.merged ? "-" : "+"} ${tree.tip}\n`);
    case "rev-list": return ok(tree.unpushed ? `${STRAY} ${tree.tip} ${OLDER}\n` : "");
    // 有没推的提交时，分支头不在主干里。
    case "merge-base": return tree.merged && !tree.unpushed ? ok() : no(1);
    case undefined:
    default: return ok();
  }
}

export class FakeRepos {
  readonly repoPath: string;
  /** 第一次有命令问到 git 时执行一次，然后清掉。 */
  onFirstGit: (() => void) | null = null;
  private readonly root: string;
  private readonly trees: FakeTree[] = [];
  private readonly onStep: (command: string) => void;

  constructor(root: string, onStep: (command: string) => void) {
    this.root = root;
    this.repoPath = `${root}/repo`;
    this.onStep = onStep;
  }

  add(name: string, ticket: number, options: TreeOptions = {}): FakeTree {
    const { remote = false, ...rest } = options;
    const tree: FakeTree = {
      machineCode: remote ? "m2" : "m1", machine: remote ? "box2" : "m1", path: `${this.root}/wt/${name}`, branch: `feat/${name}`, ticket,
      tip: `a${String(this.trees.length)}`.padEnd(SHA_LENGTH, "0"), merged: true, untouched: false, dirty: false, unpushed: false, exists: true, branchExists: true, ...rest,
    };
    this.trees.push(tree);
    return tree;
  }

  /** 组文档里这个工作目录的登记。 */
  record({ machineCode, branch, path, ticket }: FakeTree): Readonly<Record<string, unknown>> {
    return { machineCode, branch, repoPath: this.repoPath, worktreePath: path, issueNumber: ticket };
  }

  exec({ machineName, argv }: RemoteExecParams): HerdrExecResult {
    const last = trimSlash(argv.at(-1) ?? "");
    switch (argv[0]) {
      case "gh": return this.answerGh(argv);
      case "git": return this.answerGit(machineName, argv);
      case "test": return this.trees.some((item) => item.machine === machineName && item.path === last && !item.exists) ? no(1) : ok();
      case "realpath": return ok(`${last}\n`);
      case "find": return ok(this.trees.some((item) => item.path === argv[1]) ? `${argv[1] ?? ""}/.git\n` : "");
      case "rm": {
        this.onStep(argv.join(" "));
        for (const tree of this.trees) if (tree.machine === machineName && tree.path === last) tree.exists = false;
        return ok();
      }
      case undefined:
      default: return ok();
    }
  }

  private answerGh(argv: readonly string[]): HerdrExecResult {
    const branch = argv[argv.indexOf("--head") + 1];
    const tree = this.trees.find((item) => item.branch === branch);
    // 有没推的提交时，PR 头提交对不上本地分支头，只能靠 git cherry 证明合入。
    return ok(JSON.stringify(tree?.merged === true && !tree.untouched ? [{ number: 701, state: "MERGED", headRefName: branch, headRefOid: tree.unpushed ? OLDER : tree.tip }] : []));
  }

  /** 命令说的是哪个工作目录：在它里面跑的，或参数里点到它的路径、分支、提交。 */
  private subject(machine: string, dir: string, args: readonly string[]): FakeTree | undefined {
    const here = this.trees.filter((item) => item.machine === machine);
    return here.find((item) => item.path === dir)
      ?? here.find((item) => [item.path, item.branch, `refs/heads/${item.branch}`, item.tip].some((name) => args.includes(name)));
  }

  private answerGit(machine: string, argv: readonly string[]): HerdrExecResult {
    const hook = this.onFirstGit;
    this.onFirstGit = null;
    hook?.();
    const dir = trimSlash(argv[2] ?? "");
    const args = argv.slice(3);
    const tree = this.subject(machine, dir, args);
    if (args[0] === "worktree") return this.answerWorktree(machine, argv, tree);
    if ((args[0] === "branch" && args.some((arg) => /^(?:-d|-D|--delete)$/u.test(arg))) || (args[0] === "update-ref" && args[1] === "-d")) return this.dropBranch(argv, tree);
    if (tree !== undefined && !tree.exists && dir === tree.path) return no(128, `fatal: cannot change to '${dir}'`);
    if (tree !== undefined && !tree.branchExists && dir !== tree.path) return no(128, "fatal: Needed a single revision");
    return answerQuestion(args, tree);
  }

  private answerWorktree(machine: string, argv: readonly string[], tree: FakeTree | undefined): HerdrExecResult {
    if (argv[4] === "list") return ok(this.listing(machine));
    if (argv[4] !== "remove" || tree === undefined) return ok();
    this.onStep(argv.join(" "));
    if (tree.dirty && !argv.includes("--force")) return no(128, `fatal: '${tree.path}' contains modified or untracked files, use --force to delete it`);
    tree.exists = false;
    return ok();
  }

  private dropBranch(argv: readonly string[], tree: FakeTree | undefined): HerdrExecResult {
    this.onStep(argv.join(" "));
    if (tree?.branchExists !== true) return no(1, "error: branch not found");
    if (tree.exists) return no(1, `error: cannot delete branch '${tree.branch}' used by worktree at '${tree.path}'`);
    tree.branchExists = false;
    return ok();
  }

  private listing(machine: string): string {
    const here = this.trees.filter((item) => item.machine === machine && item.exists);
    return [`worktree ${this.repoPath}\nHEAD ${OLDER}\nbranch refs/heads/main\n`, ...here.map((item) => `worktree ${item.path}\nHEAD ${item.tip}\nbranch refs/heads/${item.branch}\n`)].join("\n");
  }
}
