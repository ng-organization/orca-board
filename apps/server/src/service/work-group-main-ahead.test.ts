// 验收测试：#1029（#1013 子单 2）第 4 条——主干有新合入时提醒，过滤规则可配（只改文档不报）、同一 headSha 只报一次、git 出错跳过不抛。
// git 全部走注入的假执行器：按参数回放「仓库 / 已部署目录」的状态，不起子进程、不联网、不碰真实仓库。目录全是假的。
//
// 待实现（apps/server/src/service/work-group-main-ahead.ts）的公开契约（见 #1029 评论）：
//   matchesGlobPattern(filePath, pattern) → boolean
//   areAllChangedFilesIgnored(changedFiles, ignorePatterns) → boolean
//   checkMainAheadWatches({ watches, seenHeadByWatchId, runGit? }) → Promise<readonly {
//     kind: "main_ahead", dedupeKey: "main-ahead:<watchId>:<headSha>", watchId, repoDir, deployedDir, aheadCount, latestCommit, headSha, summary }[]>
//
// 这里的约定：
//   - watches 每项同子单 1 的 MainAheadWatchEntry：{ id, repoDir, deployedDir, remote, branch, ignorePatterns }（watchId = id）。
//   - seenHeadByWatchId 是 Map<watchId, headSha>，由本函数读写（报过的、全被过滤掉的 headSha 都记进去）。
//   - runGit 与 adapters/project-resolver-git.ts 的 GitRunner 同形：(cwd, args) → Promise<{ ok: true, stdout } | { ok: false, kind, reason }>；
//     参数顺序写成 (args, cwd)、传 { cwd, args } 或用 `-C <目录>` 也认。git 命令失败时可能回 ok: false，也可能直接抛错。
//   - 假 git 认得：fetch、rev-parse（含 <remote>/<branch> 的回最新主干，已部署目录里的 HEAD 回部署所用提交）、
//     rev-list / log（--count 回条数，否则每行「<sha> <标题>」，新的在前）、diff --name-only（回改动文件）；其余命令回空输出。
import { expect, it } from "vitest";
import { z } from "zod";

// ───────── 按约定对齐：只改这一节 ─────────
const MODULE_PATH = "./work-group-main-ahead.ts";
const pick = async (name: string): Promise<(...args: unknown[]) => Promise<unknown>> => {
  const loaded: unknown = await import(MODULE_PATH);
  const target: unknown = loaded !== null && typeof loaded === "object" ? Reflect.get(loaded, name) : null;
  if (typeof target === "function") return (...args) => Promise.resolve<unknown>(Reflect.apply(target, undefined, args));
  throw new Error(`#1029 待实现：${MODULE_PATH} 没有导出函数 ${name}`);
};
// ─────────────────────────────────────────

const DEFAULT_IGNORE = ["docs/**", "*.md"];
const HEAD = "b".repeat(40);
const USED = "a".repeat(40);
const MIDDLE = "c".repeat(40);
const NoticesSchema = z.array(z.object({
  kind: z.string(), dedupeKey: z.string(), watchId: z.string(), repoDir: z.string(), deployedDir: z.string(),
  aheadCount: z.number(), latestCommit: z.string(), headSha: z.string(),
}));

interface Watch {
  readonly id: string;
  readonly repoDir: string;
  readonly deployedDir: string;
  readonly remote: string;
  readonly branch: string;
  readonly ignorePatterns: readonly string[];
}
interface RepoScene {
  readonly watch: Watch;
  readonly changed: readonly string[];
  readonly fetch?: "ok" | "fails" | "throws";
}
type GitOutcome = { readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly kind: "transient"; readonly reason: string };

const watchOf = (id: string, ignorePatterns: readonly string[] = DEFAULT_IGNORE): Watch => ({
  id, repoDir: `/work/${id}-repo`, deployedDir: `/work/${id}-deployed`, remote: "origin", branch: "main", ignorePatterns,
});

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function readGitCall(params: readonly unknown[]): { readonly cwd: string; readonly args: readonly string[] } {
  const [first] = params;
  const bag = typeof first === "object" && first !== null && !isStringList(first) ? first : null;
  const rawArgs: unknown = bag !== null ? Reflect.get(bag, "args") ?? Reflect.get(bag, "argv") : params.find(isStringList);
  const rawCwd: unknown = bag !== null ? Reflect.get(bag, "cwd") : params.find((p) => typeof p === "string");
  const args = isStringList(rawArgs) ? rawArgs : [];
  const dashC = args.indexOf("-C");
  const cwd = dashC >= 0 ? args[dashC + 1] : rawCwd;
  return { cwd: typeof cwd === "string" ? cwd : "", args };
}

function commitListing(args: readonly string[]): string {
  if (args.includes("--count")) return "2\n";
  const rows = [`${HEAD} feat(server): touch entry point`, `${MIDDLE} chore: earlier change`];
  const onlyLatest = args.some((a) => a === "-1" || a === "-n1" || a === "--max-count=1");
  return `${(onlyLatest ? rows.slice(0, 1) : rows).join("\n")}\n`;
}

function answer(scene: RepoScene, cwd: string, args: readonly string[]): string {
  const { watch } = scene;
  if (args.includes("diff")) return `${scene.changed.join("\n")}\n`;
  if (args.includes("rev-list") || args.includes("log")) return commitListing(args);
  if (!args.includes("rev-parse")) return "";
  const asksRemote = args.some((a) => a.includes(`${watch.remote}/${watch.branch}`));
  return `${!asksRemote && cwd === watch.deployedDir ? USED : HEAD}\n`;
}

function fakeGit(scenes: readonly RepoScene[]): (...params: unknown[]) => Promise<GitOutcome> {
  return (...params: unknown[]): Promise<GitOutcome> => {
    const { cwd, args } = readGitCall(params);
    const scene = scenes.find((s) => s.watch.repoDir === cwd || s.watch.deployedDir === cwd);
    if (scene === undefined) return Promise.resolve({ ok: false, kind: "transient", reason: `unknown dir ${cwd}` });
    if (args.includes("fetch") && scene.fetch === "throws") return Promise.reject(new Error("fatal: unable to access remote: network is unreachable"));
    if (args.includes("fetch") && scene.fetch === "fails") return Promise.resolve({ ok: false, kind: "transient", reason: "network is unreachable" });
    return Promise.resolve({ ok: true, stdout: answer(scene, cwd, args) });
  };
}

async function scan(scenes: readonly RepoScene[], seen = new Map<string, string>()): Promise<z.infer<typeof NoticesSchema>> {
  const check = await pick("checkMainAheadWatches");
  const out = await check({ watches: scenes.map((s) => s.watch), seenHeadByWatchId: seen, runGit: fakeGit(scenes) });
  return NoticesSchema.parse(out);
}

it("#1029 标准4：默认过滤 docs/**、*.md 命中 docs/guide.md 与 README.md，不命中 apps/server/src/index.ts", async () => {
  const matches = await pick("matchesGlobPattern");
  expect(await matches("docs/guide.md", "docs/**")).toBe(true);
  expect(await matches("docs/deep/nested/plan.png", "docs/**")).toBe(true);
  expect(await matches("README.md", "*.md")).toBe(true);
  expect(await matches("apps/server/src/index.ts", "docs/**")).toBe(false);
  expect(await matches("apps/server/src/index.ts", "*.md")).toBe(false);
  const allIgnored = await pick("areAllChangedFilesIgnored");
  expect(await allIgnored(["docs/guide.md"], DEFAULT_IGNORE)).toBe(true);
  expect(await allIgnored(["README.md"], DEFAULT_IGNORE)).toBe(true);
  expect(await allIgnored(["docs/guide.md", "README.md"], DEFAULT_IGNORE)).toBe(true);
  expect(await allIgnored(["docs/guide.md", "apps/server/src/index.ts"], DEFAULT_IGNORE)).toBe(false);
});

it.each([
  [["docs/guide.md"]],
  [["README.md"]],
  [["docs/guide.md", "README.md"]],
])("#1029 标准4：主干新合入只改了 %j（命中默认过滤）时不报", async (changed) => {
  expect(await scan([{ watch: watchOf("demo"), changed }])).toEqual([]);
});

it("#1029 标准4：改了 apps/server/src/index.ts 时报 1 次，同一 headSha 再扫不重复报", async () => {
  const seen = new Map<string, string>();
  const scene: RepoScene = { watch: watchOf("demo"), changed: ["apps/server/src/index.ts"] };
  const first = await scan([scene], seen);
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({
    kind: "main_ahead", watchId: "demo", headSha: HEAD, aheadCount: 2, dedupeKey: `main-ahead:demo:${HEAD}`,
    repoDir: scene.watch.repoDir, deployedDir: scene.watch.deployedDir,
  });
  expect(await scan([scene], seen)).toEqual([]);
  expect(await scan([scene], new Map([["demo", HEAD]]))).toEqual([]);
});

it("#1029 标准4：自定义 ignorePatterns（notes/**）生效：同样只改 notes/ 下的文件，按自定义规则不报、按默认规则要报", async () => {
  const changed = ["notes/plan.txt"];
  expect(await scan([{ watch: watchOf("demo", ["notes/**"]), changed }])).toEqual([]);
  expect(await scan([{ watch: watchOf("demo"), changed }])).toHaveLength(1);
});

it.each(["fails", "throws"] as const)("#1029 标准4：git fetch 失败（%s）时跳过这一项、不抛错，其它监视照常检查", async (fetch) => {
  const broken: RepoScene = { watch: watchOf("broken"), changed: ["apps/server/src/index.ts"], fetch };
  const healthy: RepoScene = { watch: watchOf("healthy"), changed: ["apps/server/src/index.ts"] };
  const notices = await scan([broken, healthy]);
  expect(notices.map((n) => n.watchId)).toEqual(["healthy"]);
});
