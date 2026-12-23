// 主干有新合入时提醒：过滤规则可配（默认只改文档不报），同一个主干提交只报一次，git 出错跳过这一项、不抛错。
// git 全部走注入的假执行器：按参数回放「仓库 / 已部署目录」的状态，不起子进程、不联网、不碰真实仓库。目录全是假的。
// 假 git 认得 rev-parse（已部署目录回部署所用提交，否则回最新主干）、rev-list --count、log、diff；其余命令回空输出。
import type { GitCommandOutcome, GitRunner } from "../adapters/project-resolver-git.ts";
import { expect, it } from "vitest";
import { areAllChangedFilesIgnored, checkMainAheadWatches, matchesGlobPattern } from "./work-group-main-ahead.ts";

const DEFAULT_IGNORE = ["docs/**", "*.md"];
const HEAD = "b".repeat(40);
const USED = "a".repeat(40);
const CODE_CHANGE = ["apps/server/src/index.ts"];

type CheckInput = Parameters<typeof checkMainAheadWatches>[0];
type Watch = CheckInput["watches"][number];

interface RepoScene {
  readonly watch: Watch;
  /** diff 回的改动文件；给函数时按 diff 的参数回。 */
  readonly changed: readonly string[] | ((args: readonly string[]) => readonly string[]);
  /** 主干比已部署的多几个提交，默认 2。 */
  readonly ahead?: number;
  readonly fetch?: "ok" | "fails" | "throws";
}

function watchOf(id: string, ignorePatterns: readonly string[] = DEFAULT_IGNORE): Watch {
  return { id, repoDir: `/work/${id}-repo`, deployedDir: `/work/${id}-deployed`, remote: "origin", branch: "main", ignorePatterns };
}

function answer({ watch, changed, ahead = 2 }: RepoScene, cwd: string, args: readonly string[]): string {
  if (args.includes("diff")) return `${(typeof changed === "function" ? changed(args) : changed).join("\n")}\n`;
  if (args.includes("rev-list")) return `${String(ahead)}\n`;
  if (args.includes("log")) return `${HEAD} feat(server): touch entry point\n`;
  if (args.includes("rev-parse")) return `${cwd === watch.deployedDir ? USED : HEAD}\n`;
  return "";
}

function fakeGit(scenes: readonly RepoScene[]): GitRunner {
  return (cwd, args): Promise<GitCommandOutcome> => {
    const scene = scenes.find((s) => s.watch.repoDir === cwd || s.watch.deployedDir === cwd);
    if (scene === undefined) return Promise.resolve({ ok: false, kind: "transient", reason: `unknown dir ${cwd}` });
    if (args.includes("fetch") && scene.fetch === "throws") return Promise.reject(new Error("fatal: unable to access remote: network is unreachable"));
    if (args.includes("fetch") && scene.fetch === "fails") return Promise.resolve({ ok: false, kind: "transient", reason: "network is unreachable" });
    return Promise.resolve({ ok: true, stdout: answer(scene, cwd, args) });
  };
}

function scan(scenes: readonly RepoScene[], seenHeadByWatchId: CheckInput["seenHeadByWatchId"] = new Map()) {
  return checkMainAheadWatches({ watches: scenes.map((s) => s.watch), seenHeadByWatchId, runGit: fakeGit(scenes) });
}

it.each([
  ["docs/guide.md", "docs/**", true], ["docs/deep/nested/plan.png", "docs/**", true], ["./docs/a.md", "docs/**", true],
  ["README.md", "*.md", true], ["apps/server/src/index.ts", "docs/**", false], ["apps/server/src/index.ts", "*.md", false],
  ["src/index.ts", "src/*.ts", true], ["src/a/index.ts", "src/*.ts", false],
  ["file1.txt", "file?.txt", true], ["file/.txt", "file?.txt", false],
  ["a/b.ts", "a/**/b.ts", true], ["a/x/y/b.ts", "a/**/b.ts", true], ["ax/b.ts", "a/**/b.ts", false], ["b.ts", "**/b.ts", true],
  ["a".repeat(80), "a*a*a*a*a*a*a*a*b", false],
])("过滤规则认路径：%s 对 %s → %s", (path, pattern, expected) => {
  expect(matchesGlobPattern(path, pattern)).toBe(expected);
});

it.each([
  [["docs/guide.md"], DEFAULT_IGNORE, true], [["README.md"], DEFAULT_IGNORE, true], [["docs/guide.md", "README.md"], DEFAULT_IGNORE, true],
  [["docs/guide.md", ...CODE_CHANGE], DEFAULT_IGNORE, false], [[], ["docs/**"], true], [["a.ts"], [], false],
])("改动 %j 按规则 %j 是否全被过滤掉：%s", (changed, patterns, expected) => {
  expect(areAllChangedFilesIgnored(changed, patterns)).toBe(expected);
});

it.each([[["docs/guide.md"]], [["README.md"]], [["docs/guide.md", "README.md"]]])("主干新合入只改了 %j（命中默认过滤）时不报", async (changed) => {
  expect(await scan([{ watch: watchOf("demo"), changed }])).toEqual([]);
});

it("改了代码时报 1 次，同一个主干提交再扫不重复报", async () => {
  const seen = new Map<string, string>();
  const scene: RepoScene = { watch: watchOf("demo"), changed: CODE_CHANGE };
  const first = await scan([scene], seen);
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({
    kind: "main_ahead", watchId: "demo", headSha: HEAD, aheadCount: 2, dedupeKey: `main-ahead:demo:${HEAD}`,
    repoDir: scene.watch.repoDir, deployedDir: scene.watch.deployedDir,
    latestCommit: `${HEAD} feat(server): touch entry point`,
  });
  expect(await scan([scene], seen)).toEqual([]);
  expect(await scan([scene], new Map([["demo", HEAD]]))).toEqual([]);
});

it("自定义 ignorePatterns 生效：同样只改 notes/ 下的文件，按 notes/** 不报，按默认规则要报", async () => {
  const changed = ["notes/plan.txt"];
  expect(await scan([{ watch: watchOf("demo", ["notes/**"]), changed }])).toEqual([]);
  expect(await scan([{ watch: watchOf("demo"), changed }])).toHaveLength(1);
});

it.each(["fails", "throws"] as const)("git fetch 失败（%s）时跳过这一项、不抛错，其他监视照常检查", async (fetch) => {
  const notices = await scan([
    { watch: watchOf("broken"), changed: CODE_CHANGE, fetch },
    { watch: watchOf("healthy"), changed: CODE_CHANGE },
  ]);
  expect(notices.map((n) => n.watchId)).toEqual(["healthy"]);
});

it("主干没有比已部署的多出提交时不报", async () => {
  expect(await scan([{ watch: watchOf("demo"), changed: CODE_CHANGE, ahead: 0 }])).toEqual([]);
});

it("已部署目录自己多出来的提交不算主干改动：用三点 diff 比，只剩文档改动就不报，并记下这个主干提交", async () => {
  const diffs: (readonly string[])[] = [];
  const seen = new Map<string, string>();
  const changed = (args: readonly string[]): readonly string[] => {
    diffs.push(args);
    return args.includes(`${USED}...${HEAD}`) ? ["docs/notes.md"] : ["apps/server/src/diverged.ts"];
  };
  expect(await scan([{ watch: watchOf("demo"), changed, ahead: 1 }], seen)).toEqual([]);
  expect(diffs).toEqual([["diff", "--name-only", `${USED}...${HEAD}`]]);
  expect(seen.get("demo")).toBe(HEAD);
});
