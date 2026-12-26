// 从 PR 版本读出认夹具要看的东西，并把要带的文件按原样放进旧代码工作树。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  compareCodeUnitOrder,
  isEnoentError,
  RepoRelativePathSchema,
  runCommandBuffer,
} from "../../quality/check-shared.ts";
import type { ChangedFileEntry } from "../pr-policy/policy.ts";
import { moduleCandidates, type ReplayContext } from "./replay-failures.ts";
import {
  buildMissingExportStub,
  extractExportedNames,
  findFixtureCandidates,
  isCodeFile,
  isTestCode,
  selectFixtureFiles,
  stripTopLevelHooks,
  type FixtureSelection,
  type SourceText,
} from "./replay-files.ts";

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

export interface BatchBlobRequest {
  readonly oid: string;
  readonly path: string;
}

/** 从 `git ls-tree -r -z` 输出解析 `文件路径 -> blob 对象号`，按 NUL 分隔以兼容含换行、制表符的路径。 */
export function parseTreeBlobs(output: Buffer): ReadonlyMap<string, string> {
  const blobs = new Map<string, string>();
  for (const entry of nulList(output)) {
    const tabIndex = entry.indexOf("\t");
    if (tabIndex === -1) continue;
    const meta = entry.slice(0, tabIndex).split(" ");
    const type = meta[1];
    const oid = meta[2];
    if (type !== "blob" || oid === undefined || oid.length === 0) continue;
    blobs.set(entry.slice(tabIndex + 1), oid);
  }
  return blobs;
}

/** 解析 `git cat-file --batch` 输出并按请求对象号校验，避免缺失对象或长度异常造成后续文件错位。 */
export function parseCatFileBatch(params: {
  readonly output: Buffer;
  readonly sha: string;
  readonly requests: readonly BatchBlobRequest[];
}): ReadonlyMap<string, string> {
  const contents = new Map<string, string>();
  let offset = 0;
  for (const request of params.requests) {
    const headerEnd = params.output.indexOf(0x0a, offset);
    if (headerEnd === -1) {
      throw new Error(`无法从 ${params.sha} 读取 ${request.path}`);
    }
    const header = params.output.subarray(offset, headerEnd).toString("utf8");
    const parts = header.split(" ");
    const [actualOid, type, sizeText] = parts;
    if (
      parts.length !== 3 ||
      actualOid !== request.oid ||
      type !== "blob" ||
      sizeText === undefined ||
      !/^\d+$/u.test(sizeText)
    ) {
      throw new Error(`无法从 ${params.sha} 读取 ${request.path}`);
    }
    const size = Number(sizeText);
    const contentStart = headerEnd + 1;
    const contentEnd = contentStart + size;
    if (!Number.isSafeInteger(size) || contentEnd > params.output.length || params.output[contentEnd] !== 0x0a) {
      throw new Error(`无法从 ${params.sha} 读取 ${request.path}`);
    }
    contents.set(request.oid, params.output.subarray(contentStart, contentEnd).toString("utf8"));
    offset = contentEnd + 1;
  }
  return contents;
}

interface CatFileBatchResult {
  readonly code: number | null;
  readonly stdout: Buffer;
  readonly stderr: string;
}

/** 校验 `git cat-file --batch` 结果；非零退出时优先把 stderr 对象号或首个未完成条目对应回文件路径。 */
export function parseCatFileBatchResult(params: {
  readonly code: number | null;
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly sha: string;
  readonly requests: readonly BatchBlobRequest[];
}): ReadonlyMap<string, string> {
  if (params.code === 0) {
    return parseCatFileBatch({ output: params.stdout, sha: params.sha, requests: params.requests });
  }
  const suffix = params.stderr.length > 0 ? `：${params.stderr}` : "";
  const exitDetail = `git cat-file 退出码 ${String(params.code)}${suffix}`;
  const namedInStderr = params.requests.find((req) => params.stderr.includes(req.oid));
  if (namedInStderr !== undefined) {
    throw new Error(`无法从 ${params.sha} 读取 ${namedInStderr.path}（${exitDetail}）`);
  }
  try {
    parseCatFileBatch({ output: params.stdout, sha: params.sha, requests: params.requests });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${message}（${exitDetail}）`, { cause: err });
  }
  throw new Error(exitDetail);
}

function runCatFileBatch(cwd: string, input: string): Promise<CatFileBatchResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      // git 提前退出时写管道会触发 EPIPE/ECONNRESET，真正的失败原因留给 close 回调按退出码与 stderr 报。
      if (err.code !== "EPIPE" && err.code !== "ECONNRESET") rejectPromise(err);
    });
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      resolvePromise({
        code,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8").trim(),
      });
    });
    child.stdin.end(input);
  });
}

async function readTreeBlobMap(cwd: string, sha: string): Promise<ReadonlyMap<string, string>> {
  return parseTreeBlobs(await runCommandBuffer("git", ["ls-tree", "-r", "-z", "--full-tree", sha], cwd));
}

async function readBlobsFromMap(params: {
  readonly cwd: string;
  readonly sha: string;
  readonly blobMap: ReadonlyMap<string, string>;
  readonly paths: readonly string[];
}): Promise<readonly SourceText[]> {
  if (params.paths.length === 0) return [];
  // 先用 ls-tree -z 换成纯十六进制对象号再喂给 cat-file --batch，兼容老版本 Git 且路径里的换行不会拆行。
  const requests: BatchBlobRequest[] = [];
  const seenOids = new Set<string>();
  const pathOids: string[] = [];
  for (const path of params.paths) {
    const oid = params.blobMap.get(path);
    if (oid === undefined) throw new Error(`无法从 ${params.sha} 读取 ${path}`);
    pathOids.push(oid);
    if (!seenOids.has(oid)) {
      seenOids.add(oid);
      requests.push({ oid, path });
    }
  }
  const result = await runCatFileBatch(params.cwd, requests.map((req) => `${req.oid}\n`).join(""));
  const contents = parseCatFileBatchResult({ ...result, sha: params.sha, requests });
  return params.paths.map((path, index) => {
    const oid = pathOids[index];
    const text = oid === undefined ? undefined : contents.get(oid);
    if (text === undefined) throw new Error(`无法从 ${params.sha} 读取 ${path}`);
    return { path, text };
  });
}

async function readBlobs(cwd: string, sha: string, paths: readonly string[]): Promise<readonly SourceText[]> {
  if (paths.length === 0) return [];
  const blobMap = await readTreeBlobMap(cwd, sha);
  return readBlobsFromMap({ cwd, sha, blobMap, paths });
}

function isManifestOrWorkflowPath(path: string): boolean {
  return posix.basename(path) === "package.json" || path.startsWith(".github/");
}

export async function findChangedFixtureFiles(params: {
  readonly cwd: string;
  readonly headSha: string;
  readonly tree: HeadTree;
  readonly changedFiles: readonly ChangedFileEntry[];
}): Promise<FixtureSelection> {
  const candidates = findFixtureCandidates(params.changedFiles);
  if (candidates.length === 0) return { carried: [], leftBehind: [] };
  // 不再用 git grep 预筛：对象缺失时 git grep 只写 stderr 仍返回 0，会把文件悄悄漏掉。
  const blobMap = await readTreeBlobMap(params.cwd, params.headSha);
  const codePaths = [...blobMap.keys()].filter(isCodeFile);
  const manifestPaths = [...blobMap.keys()].filter(isManifestOrWorkflowPath);
  const allPaths = [...new Set([...codePaths, ...manifestPaths])];
  const allBlobs = await readBlobsFromMap({ cwd: params.cwd, sha: params.headSha, blobMap, paths: allPaths });
  const textByPath = new Map(allBlobs.map((item) => [item.path, item.text]));
  const requireText = (path: string): string => {
    const text = textByPath.get(path);
    if (text === undefined) throw new Error(`无法从 ${params.headSha} 读取 ${path}`);
    return text;
  };
  const needles = [...new Set(candidates.flatMap((path) => path.split("/")).filter((part) => !TOO_COMMON.has(part)))];
  const sources = codePaths
    .map((path) => ({ path, text: requireText(path) }))
    .filter((source) => needles.some((needle) => source.text.includes(needle)));
  const manifests = manifestPaths.map(requireText);
  return selectFixtureFiles({
    candidates,
    sources,
    manifests,
    codeDirs: directoriesOf([...params.tree.files].filter(isCodeFile)),
  });
}

const ManifestSchema = z.object({ name: z.string().optional(), exports: z.unknown().optional() });

interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly exports: unknown;
}

async function readWorkspacePackages(cwd: string, sha: string): Promise<readonly WorkspacePackage[]> {
  const blobMap = await readTreeBlobMap(cwd, sha);
  const manifests = [...blobMap.keys()].filter((path) => posix.basename(path) === "package.json");
  const blobs = await readBlobsFromMap({ cwd, sha, blobMap, paths: manifests });
  return blobs
    .map(({ path, text }) => {
      const { name, exports } = parseJson(text, ManifestSchema);
      return name === undefined ? null : { name, exports, dir: posix.dirname(path) };
    })
    .filter((item) => item !== null);
}

const GIT_OBJECT_ID_RE = /\b(?:[0-9a-f]{40}|[0-9a-f]{64})\b/giu;

/** 在 git 报错里找对象号并对照文件树补上路径（优先匹配本次请求的路径），保留 git 原话。 */
export function formatGitObjectError(params: {
  readonly sha: string;
  readonly errorMessage: string;
  readonly blobMap: ReadonlyMap<string, string>;
  readonly candidatePaths?: readonly string[];
}): string {
  const oids = new Set((params.errorMessage.match(GIT_OBJECT_ID_RE) ?? []).map((oid) => oid.toLowerCase()));
  if (oids.size === 0) return params.errorMessage;
  const matched = new Set<string>();
  if (params.candidatePaths !== undefined) {
    for (const path of params.candidatePaths) {
      const oid = params.blobMap.get(path)?.toLowerCase();
      if (oid !== undefined && oids.has(oid)) matched.add(path);
    }
  }
  if (matched.size === 0) {
    for (const [path, oid] of params.blobMap) {
      if (oids.has(oid.toLowerCase())) matched.add(path);
    }
  }
  if (matched.size === 0) return params.errorMessage;
  const named = [...matched].sort(compareCodeUnitOrder).join("、");
  return `无法从 ${params.sha} 读取 ${named}（${params.errorMessage}）`;
}

type TreeBlobLookup =
  | { readonly ok: true; readonly blobMap: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly reason: "ls_tree_failed" };

async function tryReadTreeBlobMap(cwd: string, sha: string): Promise<TreeBlobLookup> {
  try {
    return { ok: true, blobMap: await readTreeBlobMap(cwd, sha) };
  } catch {
    return { ok: false, reason: "ls_tree_failed" };
  }
}

/** 出错时拿报错里的对象号去文件树里查出路径，补进报错并保留 git 原话和 cause。 */
export async function enrichGitObjectError(params: {
  readonly cwd: string;
  readonly sha: string;
  readonly err: unknown;
  readonly candidatePaths?: readonly string[];
}): Promise<Error> {
  const errorMessage = params.err instanceof Error ? params.err.message : String(params.err);
  const fallback = params.err instanceof Error ? params.err : new Error(errorMessage, { cause: params.err });
  if ((errorMessage.match(GIT_OBJECT_ID_RE) ?? []).length === 0) return fallback;
  const lookup = await tryReadTreeBlobMap(params.cwd, params.sha);
  if (!lookup.ok) return fallback;
  const formatted = formatGitObjectError({
    sha: params.sha,
    errorMessage,
    blobMap: lookup.blobMap,
    ...(params.candidatePaths === undefined ? {} : { candidatePaths: params.candidatePaths }),
  });
  return formatted === errorMessage ? fallback : new Error(formatted, { cause: params.err });
}

/** 用 git 检出指定提交里的文件：字节、可执行位、符号链接都和该提交一样。 */
export async function checkoutCommitFiles(worktreeDir: string, sha: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const validated = paths.map((path) => RepoRelativePathSchema.parse(path));
  try {
    await runCommandBuffer("git", ["checkout", sha, "--", ...validated], worktreeDir);
  } catch (err: unknown) {
    throw await enrichGitObjectError({ cwd: worktreeDir, sha, err, candidatePaths: validated });
  }
}

async function findExistingModulePath(
  worktreeDir: string,
  fromRepoFile: string,
  specifier: string,
): Promise<string | null> {
  if (!specifier.startsWith(".")) return null;
  const target = posix.join(posix.dirname(fromRepoFile), specifier);
  for (const candidate of moduleCandidates(target)) {
    try {
      if ((await stat(join(worktreeDir, candidate))).isFile()) return candidate;
    } catch (err: unknown) {
      if (!isEnoentError(err)) throw err;
    }
  }
  return null;
}

async function collectResolvedExportNames(
  worktreeDir: string,
  repoPath: string,
  visited: Set<string>,
): Promise<{ readonly names: ReadonlySet<string>; readonly hasUnresolvedStar: boolean }> {
  if (visited.has(repoPath)) return { names: new Set(), hasUnresolvedStar: false };
  visited.add(repoPath);
  let text: string;
  try {
    text = await readFile(join(worktreeDir, repoPath), "utf8");
  } catch (err: unknown) {
    if (isEnoentError(err)) return { names: new Set(), hasUnresolvedStar: true };
    throw err;
  }
  const surface = extractExportedNames({ path: repoPath, text });
  const names = new Set(surface.names);
  let hasUnresolvedStar = false;
  for (const specifier of surface.starSpecifiers) {
    const target = await findExistingModulePath(worktreeDir, repoPath, specifier);
    if (target === null) {
      hasUnresolvedStar = true;
      continue;
    }
    const child = await collectResolvedExportNames(worktreeDir, target, visited);
    if (child.hasUnresolvedStar) hasUnresolvedStar = true;
    for (const name of child.names) {
      // ESM 规范里 export * 不转出 default。
      if (name !== "default") names.add(name);
    }
  }
  return { names, hasUnresolvedStar };
}

/**
 * 退回旧版后，给每个旧夹具补上「新版有、旧版没有」的导出桩；
 * 任何地方用到（顶层加载、铺用例、继承类、命名空间导入、经汇总夹具转出、用例或钩子里调）都会明确报出哪份夹具缺哪个导出。
 * 先读完全部旧版文件再统一追加，避免彼此污染。
 */
export async function stubMissingOldFixtureExports(params: {
  readonly cwd: string;
  readonly headSha: string;
  readonly worktreeDir: string;
  readonly keptOldFixtures: readonly string[];
}): Promise<void> {
  const codeFixtures = params.keptOldFixtures.filter(isCodeFile);
  if (codeFixtures.length === 0) return;
  const headSources = await readBlobs(params.cwd, params.headSha, codeFixtures);
  const headMap = new Map(headSources.map((source) => [source.path, source]));
  const planned: { readonly path: string; readonly stub: string }[] = [];
  for (const path of codeFixtures) {
    const headSource = headMap.get(path);
    if (headSource === undefined) continue;
    const oldText = await readFile(join(params.worktreeDir, path), "utf8");
    const oldSurface = await collectResolvedExportNames(params.worktreeDir, path, new Set());
    if (oldSurface.hasUnresolvedStar) continue;
    const headSurface = extractExportedNames(headSource);
    const missingNames = [...headSurface.names]
      .filter((name) => !oldSurface.names.has(name))
      .sort(compareCodeUnitOrder);
    if (missingNames.length === 0) continue;
    planned.push({
      path,
      stub: buildMissingExportStub({ fixturePath: path, oldText, missingNames }),
    });
  }
  await Promise.all(planned.map((item) => appendFile(join(params.worktreeDir, item.path), item.stub, "utf8")));
}

function pickUnusedCopyPath(worktreeDir: string, fixturePath: string): string {
  let index = 0;
  for (;;) {
    const suffix = index === 0 ? ".orca-new-version" : `.orca-new-version-${String(index)}`;
    const candidate = fixturePath.replace(/(\.[^./]+)$/u, `${suffix}$1`);
    if (candidate !== fixturePath && !existsSync(join(worktreeDir, candidate))) return candidate;
    index += 1;
  }
}

/**
 * 对照回放：旧夹具退回干净基准版本，只把缺的导出（含新增的 `export *`）从新版夹具补进来。
 * 补齐后旧夹具自身的直接导出仍优先于 `export *`；若旧夹具经 `export *` 转出的旧实现
 * 与新版新增的同名直接导出冲突，在 ESM 里会变成歧义导出导致对照跑不过，不会误判成假失败。
 * 补齐就全绿的，说明红只因缺导出。
 */
export async function supplyMissingOldFixtureExports(params: {
  readonly cwd: string;
  readonly mergeBaseSha: string;
  readonly headSha: string;
  readonly worktreeDir: string;
  readonly keptOldFixtures: readonly string[];
}): Promise<readonly string[]> {
  const codeFixtures = params.keptOldFixtures.filter(isCodeFile);
  if (codeFixtures.length === 0) return [];
  await checkoutCommitFiles(params.worktreeDir, params.mergeBaseSha, codeFixtures);
  const heads = await readBlobs(params.cwd, params.headSha, codeFixtures);
  const missing: string[] = [];
  const planned: {
    readonly headPath: string;
    readonly headText: string;
    readonly copyPath: string;
    readonly appendText: string;
  }[] = [];
  for (const head of heads) {
    const oldText = await readFile(join(params.worktreeDir, head.path), "utf8");
    const oldDirect = extractExportedNames({ path: head.path, text: oldText });
    const oldResolved = await collectResolvedExportNames(params.worktreeDir, head.path, new Set());
    const knownOldNames = oldResolved.hasUnresolvedStar ? oldDirect.names : oldResolved.names;
    const next = extractExportedNames(head);
    const missingNames = [...next.names]
      .filter((name) => !knownOldNames.has(name))
      .sort(compareCodeUnitOrder);
    const missingStars = next.starSpecifiers.filter((item) => !oldDirect.starSpecifiers.includes(item));
    if (missingNames.length === 0 && missingStars.length === 0) continue;
    missing.push(
      ...missingNames.map((name) => `${head.path} 缺 ${name}`),
      ...missingStars.map((item) => `${head.path} 缺 ${item} 的整份转出口`),
    );
    const copyPath = pickUnusedCopyPath(params.worktreeDir, head.path);
    const from = JSON.stringify(`./${posix.basename(copyPath)}`);
    const lines = [
      `export * from ${from};`,
      ...(missingNames.includes("default") ? [`export { default } from ${from};`] : []),
    ];
    planned.push({
      headPath: head.path,
      headText: stripTopLevelHooks(head),
      copyPath,
      appendText: `\n\n${lines.join("\n")}\n`,
    });
  }
  await Promise.all(
    planned.map(async (item) => {
      await writeFile(join(params.worktreeDir, item.copyPath), item.headText, "utf8");
      await appendFile(join(params.worktreeDir, item.headPath), item.appendText, "utf8");
    }),
  );
  return missing;
}

/** `exports` 里这个子路径指向的文件（条件导出的各个分支都算上）。 */
function exportTargets(exports: unknown, subpath: string): readonly string[] {
  const leaves = (value: unknown, star: string): readonly string[] => {
    if (typeof value === "string") return [value.replaceAll("*", star)];
    if (typeof value !== "object" || value === null) return [];
    return Object.values(value).flatMap((item) => leaves(item, star));
  };
  const map = z.record(z.string(), z.unknown()).safeParse(exports);
  const keyed = map.success && Object.keys(map.data).some((key) => key.startsWith("."));
  const entries: readonly (readonly [string, unknown])[] = keyed ? Object.entries(map.data) : [[".", exports]];
  for (const [key, value] of entries) {
    const [before = "", after] = key.split("*");
    if (after === undefined) {
      if (key === subpath) return leaves(value, "");
    } else if (subpath.startsWith(before) && subpath.endsWith(after)) {
      return leaves(value, subpath.slice(before.length, subpath.length - after.length));
    }
  }
  return [];
}

/** 判失败算不算数时要问的几件事。 */
export async function buildReplayContext(params: {
  readonly cwd: string;
  readonly mergeBaseSha: string;
  readonly headSha: string;
  readonly worktreeDir: string;
  readonly tree: HeadTree;
  readonly checkMissingOldFixtureExport?: boolean;
  readonly keptOldFixtures?: readonly string[];
}): Promise<ReplayContext> {
  const roots = [...new Set([params.worktreeDir, await realpath(params.worktreeDir)])];
  const isMissingRepoPath = (path: string): boolean =>
    params.tree.paths.has(path) && !existsSync(join(params.worktreeDir, path));
  const isProductCode = (path: string): boolean => params.tree.files.has(path) && isCodeFile(path) && !isTestCode(path);
  const [headPackages, basePackages] = await Promise.all([
    readWorkspacePackages(params.cwd, params.headSha),
    readWorkspacePackages(params.cwd, params.mergeBaseSha),
  ]);
  const baseNames = new Set(basePackages.map((item) => item.name));
  return {
    roots,
    isMissingRepoPath,
    isNewProductModule: (path) => isProductCode(path) && isMissingRepoPath(path),
    newPackages: new Set(headPackages.map((item) => item.name).filter((name) => !baseNames.has(name))),
    isProductExport: (nameOrDir, subpath) => {
      const found = headPackages.find((item) => item.name === nameOrDir || item.dir === nameOrDir);
      if (found === undefined) return false;
      return exportTargets(found.exports, subpath).some((target) => isProductCode(posix.join(found.dir, target)));
    },
    ...(params.checkMissingOldFixtureExport === true ? { checkMissingOldFixtureExport: true } : {}),
    ...(params.keptOldFixtures !== undefined && params.keptOldFixtures.length > 0
      ? { keptOldFixtures: params.keptOldFixtures }
      : {}),
  };
}
