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
import { moduleCandidates, toRepoPath, type MissingFixtureExport, type ReplayContext } from "./replay-failures.ts";
import {
  extractExportedNames,
  extractImportedBindings,
  findFixtureCandidates,
  isCodeFile,
  isTestCode,
  selectFixtureFiles,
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

function readBlobs(cwd: string, sha: string, paths: readonly string[]): Promise<readonly SourceText[]> {
  if (paths.length === 0) return Promise.resolve([]);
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
}): Promise<FixtureSelection> {
  const candidates = findFixtureCandidates(params.changedFiles);
  if (candidates.length === 0) return { carried: [], leftBehind: [] };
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

const ManifestSchema = z.object({ name: z.string().optional(), exports: z.unknown().optional() });

interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly exports: unknown;
}

async function readWorkspacePackages(cwd: string, sha: string): Promise<readonly WorkspacePackage[]> {
  const listed = nulList(await runCommandBuffer("git", ["ls-tree", "-r", "-z", "--name-only", sha], cwd));
  const manifests = listed.filter((path) => posix.basename(path) === "package.json");
  const packages = await Promise.all(
    manifests.map(async (path) => {
      const text = await readGitBlobText(cwd, sha, path);
      if (text === null) return null;
      const { name, exports } = parseJson(text, ManifestSchema);
      return name === undefined ? null : { name, exports, dir: posix.dirname(path) };
    }),
  );
  return packages.filter((item) => item !== null);
}

/** 用 git 检出指定提交里的文件：字节、可执行位、符号链接都和该提交一样。 */
export async function checkoutCommitFiles(worktreeDir: string, sha: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const validated = paths.map((path) => RepoRelativePathSchema.parse(path));
  await runCommandBuffer("git", ["checkout", sha, "--", ...validated], worktreeDir);
}

interface ResolvedFixtureBinding {
  readonly fixture: string;
  readonly importedName: string;
  readonly localName: string;
  readonly isNamespace: boolean;
}

const ESM_MISSING_EXPORT = /The requested module '([^']+)' does not provide an export named '([^']+)'/gu;
const SSR_MISSING_CALL =
  /(?:\(\s*0\s*,\s*)?__vite_ssr_import_\d+__\.([A-Za-z_$][\w$]*)\)?\s+is not a (?:function|constructor)/gu;
const SSR_MISSING_INDEX =
  /(?:\(\s*0\s*,\s*)?__vite_ssr_import_\d+__\[['"]([^'"]+)['"]\]\)?\s+is not a (?:function|constructor)/gu;
const GENERIC_MISSING_EXPORT = [
  /missing export ['"]?([A-Za-z_$][\w$]*)['"]?/gu,
  /does not provide an export named '([^']+)'/gu,
];
const NS_MISSING_CALL =
  /(?:\(\s*0\s*,\s*)?([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\)?\s+is not a (?:function|constructor)/gu;

function resolveFixturePath(
  roots: readonly string[],
  fixtureSet: ReadonlySet<string>,
  fromRepoFile: string,
  specifier: string,
): string | null {
  let target: string | null;
  if (specifier.startsWith(".")) target = posix.join(posix.dirname(fromRepoFile), specifier);
  else if (posix.isAbsolute(specifier)) target = toRepoPath(roots, specifier) ?? specifier.slice(1);
  else return null;
  return moduleCandidates(target).find((candidate) => fixtureSet.has(candidate)) ?? null;
}

interface FixtureExportIndex {
  readonly roots: readonly string[];
  readonly fixtureSet: ReadonlySet<string>;
  readonly missingByFixture: ReadonlyMap<string, ReadonlySet<string>>;
  readonly starExportFixtures: ReadonlySet<string>;
  readonly bindingsByFile: ReadonlyMap<string, readonly ResolvedFixtureBinding[]>;
}

function isMissingOnFixture(index: FixtureExportIndex, fixture: string, name: string): boolean {
  return index.missingByFixture.get(fixture)?.has(name) ?? false;
}

function collectCandidateExportNames(message: string): ReadonlySet<string> {
  const names = new Set<string>();
  for (const pattern of [SSR_MISSING_CALL, SSR_MISSING_INDEX, ...GENERIC_MISSING_EXPORT]) {
    for (const [, name = ""] of message.matchAll(pattern)) {
      if (name.length > 0) names.add(name);
    }
  }
  return names;
}

function collectEsmMissingExports(
  index: FixtureExportIndex,
  primaryRepoFile: string | null,
  message: string,
  add: (fixture: string, exportName: string) => void,
): void {
  if (primaryRepoFile === null) return;
  for (const [, specifier = "", exportName = ""] of message.matchAll(ESM_MISSING_EXPORT)) {
    const fixture = resolveFixturePath(index.roots, index.fixtureSet, primaryRepoFile, specifier);
    if (fixture !== null && (isMissingOnFixture(index, fixture, exportName) || index.starExportFixtures.has(fixture))) {
      add(fixture, exportName);
    }
  }
}

function matchSingleBinding(
  index: FixtureExportIndex,
  binding: ResolvedFixtureBinding,
  candidateNames: ReadonlySet<string>,
  nsCalls: readonly { readonly localName: string; readonly memberName: string }[],
  add: (fixture: string, exportName: string) => void,
): void {
  if (!binding.isNamespace) {
    if (candidateNames.has(binding.importedName) && isMissingOnFixture(index, binding.fixture, binding.importedName)) {
      add(binding.fixture, binding.importedName);
    }
    return;
  }
  for (const call of nsCalls) {
    if (call.localName === binding.localName && isMissingOnFixture(index, binding.fixture, call.memberName)) {
      add(binding.fixture, call.memberName);
    }
  }
}

function lookupMissingOldFixtureExports(
  index: FixtureExportIndex,
  file: string,
  message: string,
): readonly MissingFixtureExport[] {
  const found = new Map<string, MissingFixtureExport>();
  const add = (fixture: string, exportName: string): void => {
    found.set(`${fixture}\0${exportName}`, { fixture, exportName });
  };
  const primaryRepoFile = toRepoPath(index.roots, file);
  const filesToCheck = new Set<string>(primaryRepoFile === null ? [] : [primaryRepoFile]);
  for (const key of index.bindingsByFile.keys()) {
    if (message.includes(key)) filesToCheck.add(key);
  }
  collectEsmMissingExports(index, primaryRepoFile, message, add);
  const candidateNames = collectCandidateExportNames(message);
  const nsCalls = [...message.matchAll(NS_MISSING_CALL)].map((match) => ({
    localName: match[1] ?? "",
    memberName: match[2] ?? "",
  }));
  for (const repoFile of filesToCheck) {
    for (const binding of index.bindingsByFile.get(repoFile) ?? []) {
      matchSingleBinding(index, binding, candidateNames, nsCalls, add);
    }
  }
  return [...found.values()];
}

/** 构造「旧夹具留旧版」模式下用于判定整份加载失败是不是旧夹具缺导出的查找器。 */
async function buildMissingOldFixtureExportFinder(params: {
  readonly cwd: string;
  readonly mergeBaseSha: string;
  readonly headSha: string;
  readonly roots: readonly string[];
  readonly keptOldFixtures: readonly string[];
  readonly importerFiles: readonly string[];
}): Promise<(file: string, message: string) => readonly MissingFixtureExport[]> {
  const codeFixtures = params.keptOldFixtures.filter(isCodeFile);
  if (codeFixtures.length === 0) return () => [];
  const fixtureSet = new Set(codeFixtures);
  const codeImporters = [...new Set(params.importerFiles.filter(isCodeFile))];
  const [headFixtures, baseFixtures, importerSources] = await Promise.all([
    readBlobs(params.cwd, params.headSha, codeFixtures),
    readBlobs(params.cwd, params.mergeBaseSha, codeFixtures),
    readBlobs(params.cwd, params.headSha, codeImporters),
  ]);
  const baseMap = new Map(baseFixtures.map((source) => [source.path, extractExportedNames(source)]));
  const missingByFixture = new Map<string, ReadonlySet<string>>();
  const starExportFixtures = new Set<string>();
  for (const source of headFixtures) {
    const baseSurface = baseMap.get(source.path);
    if (baseSurface === undefined) continue;
    if (baseSurface.hasStarExport) {
      starExportFixtures.add(source.path);
      continue;
    }
    const headSurface = extractExportedNames(source);
    const added = new Set([...headSurface.names].filter((name) => !baseSurface.names.has(name)));
    if (added.size > 0) missingByFixture.set(source.path, added);
  }
  const bindingsByFile = new Map<string, readonly ResolvedFixtureBinding[]>();
  for (const source of importerSources) {
    const resolved = extractImportedBindings(source).flatMap((binding) => {
      const fixture = resolveFixturePath(params.roots, fixtureSet, source.path, binding.specifier);
      if (fixture === null) return [];
      return [{ fixture, importedName: binding.importedName, localName: binding.localName, isNamespace: binding.isNamespace }];
    });
    if (resolved.length > 0) bindingsByFile.set(source.path, resolved);
  }
  const index: FixtureExportIndex = {
    roots: params.roots,
    fixtureSet,
    missingByFixture,
    starExportFixtures,
    bindingsByFile,
  };
  return (file, message) => lookupMissingOldFixtureExports(index, file, message);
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
  readonly keptOldFixtures?: readonly string[];
  readonly importerFiles?: readonly string[];
}): Promise<ReplayContext> {
  const roots = [...new Set([params.worktreeDir, await realpath(params.worktreeDir)])];
  const isMissingRepoPath = (path: string): boolean =>
    params.tree.paths.has(path) && !existsSync(join(params.worktreeDir, path));
  const isProductCode = (path: string): boolean => params.tree.files.has(path) && isCodeFile(path) && !isTestCode(path);
  const [headPackages, basePackages, findMissingOldFixtureExport] = await Promise.all([
    readWorkspacePackages(params.cwd, params.headSha),
    readWorkspacePackages(params.cwd, params.mergeBaseSha),
    params.keptOldFixtures !== undefined && params.keptOldFixtures.length > 0
      ? buildMissingOldFixtureExportFinder({
          cwd: params.cwd,
          mergeBaseSha: params.mergeBaseSha,
          headSha: params.headSha,
          roots,
          keptOldFixtures: params.keptOldFixtures,
          importerFiles: params.importerFiles ?? [],
        })
      : Promise.resolve(undefined),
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
    ...(findMissingOldFixtureExport === undefined ? {} : { findMissingOldFixtureExport }),
  };
}
