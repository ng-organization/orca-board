// 从 PR 版本读出认夹具要看的东西，并把要带的文件按原样放进旧代码工作树。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { RepoRelativePathSchema, runCommandBuffer } from "../../quality/check-shared.ts";
import { readGitBlobText } from "../pr-policy/base-config-sync.ts";
import type { ChangedFileEntry } from "../pr-policy/policy.ts";
import type { ReplayContext } from "./replay-failures.ts";
import { findFixtureCandidates, isCodeFile, isTestCode, selectFixtureFiles, type SourceText } from "./replay-files.ts";

const PackageNameSchema = z.object({ name: z.string().optional() });
/** 几乎每个文件都提到的目录名，拿来筛代码等于没筛。 */
const TOO_COMMON = new Set(["apps", "packages", "tools", "src"]);

export interface HeadTree {
  readonly files: ReadonlySet<string>;
  /** 文件与各级目录。 */
  readonly paths: ReadonlySet<string>;
}

function nulList(output: Buffer): readonly string[] {
  return output.toString("utf8").split("\0").filter((entry) => entry.length > 0);
}

export async function readHeadTree(cwd: string, headSha: string): Promise<HeadTree> {
  const files = nulList(await runCommandBuffer("git", ["ls-tree", "-r", "-z", "--name-only", headSha], cwd));
  return { files: new Set(files), paths: new Set([...files, ...directoriesOf(files)]) };
}

function directoriesOf(files: readonly string[]): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir)) dirs.add(dir);
  }
  return dirs;
}

function readBlobs(cwd: string, sha: string, paths: readonly string[]): Promise<readonly SourceText[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd, stdio: ["pipe", "pipe", "inherit"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`git cat-file 退出码 ${String(code)}`));
        return;
      }
      const output = Buffer.concat(chunks);
      let offset = 0;
      resolvePromise(
        paths.map((path) => {
          const headerEnd = output.indexOf("\n", offset);
          const size = Number(output.subarray(offset, headerEnd).toString("utf8").split(" ")[2]);
          if (!Number.isInteger(size)) throw new Error(`无法从 ${sha} 读取 ${path}`);
          const text = output.subarray(headerEnd + 1, headerEnd + 1 + size).toString("utf8");
          offset = headerEnd + size + 2;
          return { path, text };
        }),
      );
    });
    child.stdin.end(paths.map((path) => `${sha}:${path}\n`).join(""));
  });
}

async function findMentioningSources(cwd: string, headSha: string, candidates: readonly string[]): Promise<readonly string[]> {
  const needles = new Set(candidates.flatMap((path) => path.split("/")).filter((part) => !TOO_COMMON.has(part)));
  const patterns = [...needles].flatMap((needle) => ["-e", needle]);
  // 一个都没匹配到时 git grep 退出码是 1；多给一个必中的 import，免得当成出错。
  const listed = await runCommandBuffer(
    "git",
    ["grep", "-l", "-z", "-F", ...patterns, "-e", "import", headSha, "--", "*.ts", "*.tsx", "*.js", "*.mjs", "*.cjs"],
    cwd,
  );
  const paths = nulList(listed).map((entry) => entry.slice(headSha.length + 1));
  const sources = await readBlobs(cwd, headSha, paths);
  return sources.filter((source) => [...needles].some((needle) => source.text.includes(needle))).map((s) => s.path);
}

export async function findChangedFixtureFiles(params: {
  readonly cwd: string;
  readonly headSha: string;
  readonly tree: HeadTree;
  readonly changedFiles: readonly ChangedFileEntry[];
}): Promise<readonly string[]> {
  const candidates = findFixtureCandidates(params.changedFiles);
  if (candidates.length === 0) return [];
  const sourcePaths = await findMentioningSources(params.cwd, params.headSha, candidates);
  const manifestPaths = [...params.tree.files].filter(
    (path) => posix.basename(path) === "package.json" || path.startsWith(".github/"),
  );
  const [sources, manifests] = await Promise.all([
    readBlobs(params.cwd, params.headSha, sourcePaths.filter(isCodeFile)),
    readBlobs(params.cwd, params.headSha, manifestPaths),
  ]);
  return selectFixtureFiles({
    candidates,
    sources,
    manifests: manifests.map((item) => item.text),
    codeDirs: directoriesOf([...params.tree.files].filter(isCodeFile)),
  });
}

async function readWorkspacePackageNames(cwd: string, headSha: string, tree: HeadTree): Promise<ReadonlySet<string>> {
  const manifests = [...tree.files].filter((path) => posix.basename(path) === "package.json");
  const names = await Promise.all(
    manifests.map(async (path) => {
      const text = await readGitBlobText(cwd, headSha, path);
      return text === null ? undefined : parseJson(text, PackageNameSchema).name;
    }),
  );
  return new Set(names.filter((name) => name !== undefined));
}

/** 用 git 检出：字节、可执行位、符号链接都和 PR 版本一样。 */
export async function checkoutHeadFiles(worktreeDir: string, headSha: string, paths: readonly string[]): Promise<void> {
  const validated = paths.map((path) => RepoRelativePathSchema.parse(path));
  await runCommandBuffer("git", ["checkout", headSha, "--", ...validated], worktreeDir);
}

/** 判失败算不算数时要问的几件事。 */
export async function buildReplayContext(params: {
  readonly cwd: string;
  readonly headSha: string;
  readonly worktreeDir: string;
  readonly tree: HeadTree;
}): Promise<ReplayContext> {
  const isMissingRepoPath = (path: string): boolean =>
    params.tree.paths.has(path) && !existsSync(join(params.worktreeDir, path));
  return {
    roots: [...new Set([params.worktreeDir, await realpath(params.worktreeDir)])],
    isMissingRepoPath,
    isNewProductModule: (path) =>
      params.tree.files.has(path) && isCodeFile(path) && !isTestCode(path) && isMissingRepoPath(path),
    workspacePackages: await readWorkspacePackageNames(params.cwd, params.headSha, params.tree),
  };
}
