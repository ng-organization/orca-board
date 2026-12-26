// 认出哪些测试会读真实文档（#1265）。用法：
//   node tools/testing/runner-isolation/doc-reading-tests.ts --project <unit|integration|e2e>
// 只看源码、不跑测试，也不引任何包。宁可多认：多认只是纯文档的改动多跑几个测试。
// 一个测试文件连同它引到的夹具里，出现下面任一种就算会读：
//   1. 写了一行 // @reads-real-docs: <为什么>（只看测试文件自己）；
//   2. 从文件所在目录往上数的相对路径，正好落到真实文档或装着文档的目录；
//   3. 有以仓库根开头的文档路径，又有地方算出了仓库根（或直接拿这个路径去读）。
// 引用只跟到夹具、helper 和 testing/ 目录下的文件，不进产品代码：公共包里提到文档路径，会把大半测试都算进来。
// 产品代码里只认一样：按名字引进来的常量，值正好是文档路径（例如 ADR_RELATIVE_DIR）。
// 因此经产品代码、经子进程读的，以及路径在运行时拼的，这里可能认不出，由 test-runner-isolation-docs-guard.ts 在跑测试时兜住。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { isRealDocPath } from "./real-docs-paths.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const TEST_ROOTS = ["apps", "packages", "tools"] as const;
const SKIPPED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git"]);
const ROOT_DOC_GIT_SOURCES: readonly (readonly string[])[] = [
  ["log", "--no-renames", "--diff-filter=D", "--name-only", "--format=", "-z", "--", "*.md"],
  ["ls-tree", "--name-only", "-z", "HEAD", "--"],
  ["ls-tree", "--name-only", "-z", "refs/remotes/origin/main", "--"],
];

const PROJECT_FILE_PATTERNS = {
  unit: /(?<!\.integration|\.e2e)\.test\.tsx?$/u,
  integration: /\.integration\.test\.tsx?$/u,
  e2e: /\.e2e\.test\.tsx?$/u,
} as const;
type TestProject = keyof typeof PROJECT_FILE_PATTERNS;

const MARKER_LINE = /^[ \t]*\/\/ @reads-real-docs:[ \t]*\S/mu;
const COMMENT_LINE = /^[ \t]*(?:\/\/|\/\*|\*).*$/gmu;
const RELATIVE_IMPORT = /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/gu;
const NAMED_IMPORT = /\bimport\s*\{([^}]*)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/gu;
const EXPORTED_PATH = /^export const (\w+)(?::[^=\n]+)?\s*=\s*["'`]([^"'`\s]+)["'`]/gmu;
const LOCAL_PATH = /^[ \t]*(?:export\s+)?const (\w+)(?::[^=\n]+)?\s*=\s*["'`]([^"'`\s]+)["'`]/gmu;
const EXPORTED_ROOT_LINE = /^export const (\w+)(?::[^=\n]+)?\s*=\s*([^\n]+)$/gmu;
const LOCAL_ROOT_LINE = /^[ \t]*(?:export\s+)?const (\w+)(?::[^=\n]+)?\s*=\s*([^\n]+)$/gmu;
const JOIN_CALL = /\b(?:join|resolve)\(\s*(process\.cwd\(\)|\w+)\s*,\s*([^)]+)/gu;
const TEMPLATE_WITH_ROOT = /`\$\{\s*(process\.cwd\(\)|\w+)\s*\}\/((?:[^`$\s]|\$\{[^}]*\})+)/gu;
const DIRECT_DOC_READ = /\b(?:readFile|readdir|createReadStream|copyFile|open)(?:Sync)?\(\s*["'`]([^"'`\s]+)["'`]/gu;
const QUOTED_SEG = /^["'`]([^"'`\s]+)["'`]/u;
const LEADING_ID = /^(\w+)\b/u;
const TEST_SUPPORT_NAME = /(?:fixture|helper)/u;
/** 引号里不带空白的一段；右引号不吃掉，紧挨着的下一段才认得到。 */
const QUOTED_PATH = /["'`]([^"'`\s]+)(?=["'`])/gu;
const TEMPLATE_ROOT = /^\$\{[^}]*\}\//u;
const TEMPLATE_PART = /\$\{[^}]*\}/gu;
const HAS_EXTENSION = /\.[A-Za-z]+(?::\d+)*$/u;
/** resolve(import.meta.dirname, "../..")，也认 dirname(fileURLToPath(import.meta.url)) 这种老写法。 */
const DIRNAME_CLIMB = /(?:import\.meta\.dirname|dirname\(\s*(?:import\.meta\.filename|fileURLToPath\(\s*import\.meta\.url\s*\))\s*\))((?:\s*,\s*["'`][./]+["'`])+)/gu;
const URL_CLIMB = /new URL\(\s*["'`]([./]+)["'`]\s*,\s*import\.meta\.url/gu;
/** 从当前目录、git 或名字带 repoRoot 的函数拿到的仓库根，还有直接拿文档路径去读的。 */
const ROOT_LOOKUP_ONLY = /process\.cwd\(\)|--show-toplevel|\b\w*[Rr]epoRoot\w*\(/u;
const ROOT_BY_LOOKUP = /process\.cwd\(\)|--show-toplevel|\b\w*[Rr]epoRoot\w*\(|\b(?:readFile|readdir|createReadStream|copyFile|open)(?:Sync)?\(\s*["'`](?:docs(?:\/|["'`])|[\w.-]+\.md["'`])/u;

interface NamedSpecifier {
  readonly exported: string;
  readonly local: string;
}

interface SourceFacts {
  /** 第 2 种：相对路径直接落到文档。 */
  readonly pointsAtDocs: boolean;
  /** 第 3 种的两半。 */
  readonly namesDocs: boolean;
  readonly findsRepoRoot: boolean;
  readonly joinsImportedRootWithDoc: boolean;
  readonly supportFiles: readonly string[];
}

function toRepoPath(absolutePath: string): string {
  return relative(REPO_ROOT, absolutePath).split(sep).join("/");
}

const dirHasRealDocCache = new Map<string, boolean>();

function dirHasRealDoc(repoRelDir: string): boolean {
  const known = dirHasRealDocCache.get(repoRelDir);
  if (known !== undefined) return known;
  const full = join(REPO_ROOT, repoRelDir);
  let found = false;
  if (existsSync(full) && statSync(full).isDirectory()) {
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        found = true;
        break;
      }
      if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name) && dirHasRealDoc(join(repoRelDir, entry.name))) {
        found = true;
        break;
      }
    }
  }
  dirHasRealDocCache.set(repoRelDir, found);
  return found;
}

function dirMayHaveRealDoc(repoRelDir: string): boolean {
  const full = join(REPO_ROOT, repoRelDir);
  if (!existsSync(full)) return true;
  if (!statSync(full).isDirectory()) return false;
  return dirHasRealDoc(repoRelDir);
}

function isExplicitDocPath(repoPath: string): boolean {
  const path = posix.normalize(repoPath).replace(/\/$/u, "");
  if (path === "docs") return true;
  if (isRealDocPath(path)) return true;
  return !HAS_EXTENSION.test(path) && isRealDocPath(`${path}/any.md`) && dirMayHaveRealDoc(path);
}

let historicalRootDocsCache: ReadonlySet<string> | undefined;

function readGitNullList(args: readonly string[]): readonly string[] {
  const result = spawnSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error !== undefined) {
    if ("code" in result.error && result.error.code === "ENOENT") return [];
    throw result.error;
  }
  if (result.status !== 0) return [];
  return result.stdout.split("\0").filter((entry) => entry.length > 0);
}

function historicalRootDocs(): ReadonlySet<string> {
  if (historicalRootDocsCache !== undefined) return historicalRootDocsCache;
  const docs = new Set<string>();
  if (!existsSync(join(REPO_ROOT, ".git"))) {
    historicalRootDocsCache = docs;
    return docs;
  }
  for (const args of ROOT_DOC_GIT_SOURCES) {
    for (const entry of readGitNullList(args)) {
      if (!entry.includes("/") && isRealDocPath(entry)) docs.add(entry);
    }
  }
  historicalRootDocsCache = docs;
  return docs;
}

/** 是真实文档，或者是会装着真实文档的目录。 */
function isDocOrDocsDir(repoPath: string): boolean {
  const path = repoPath.replace(/\/$/u, "");
  if (path === "docs") return false;
  if (isRealDocPath(path)) {
    return path.includes("/") || existsSync(join(REPO_ROOT, path)) || historicalRootDocs().has(path);
  }
  return !HAS_EXTENSION.test(path) && isRealDocPath(`${path}/any.md`) && dirMayHaveRealDoc(path);
}

const docPathConstantsByFile = new Map<string, readonly string[]>();

function docPathConstantsOf(file: string): readonly string[] {
  const known = docPathConstantsByFile.get(file);
  if (known !== undefined) return known;
  const names = [...readFileSync(file, "utf8").matchAll(EXPORTED_PATH)]
    .flatMap(([, name = "", path = ""]) => (isExplicitDocPath(path) ? [name] : []));
  docPathConstantsByFile.set(file, names);
  return names;
}

function isRepoRootExpr(file: string, expr: string): boolean {
  return climbsToRepoRoot(file, expr) || ROOT_LOOKUP_ONLY.test(expr);
}

const rootConstantsByFile = new Map<string, readonly string[]>();

function rootConstantsOf(file: string): readonly string[] {
  const known = rootConstantsByFile.get(file);
  if (known !== undefined) return known;
  const code = readFileSync(file, "utf8").replace(COMMENT_LINE, "");
  const names = [...code.matchAll(EXPORTED_ROOT_LINE)]
    .flatMap(([, name = "", expr = ""]) => (isRepoRootExpr(file, expr) ? [name] : []));
  rootConstantsByFile.set(file, names);
  return names;
}

function leadingJoinedArgs(rest: string): {
  readonly segments: readonly string[];
  readonly firstId: string | undefined;
} {
  const segments: string[] = [];
  let cursor = rest;
  let firstId: string | undefined;
  for (;;) {
    const quoted = /^\s*,\s*["'`]([^"'`\s]+)["'`]/u.exec(cursor);
    if (quoted !== null) {
      segments.push((quoted[1] ?? "").replace(TEMPLATE_PART, "x"));
      cursor = cursor.slice(quoted[0].length);
      continue;
    }
    if (segments.length === 0) {
      const idMatch = /^\s*,\s*(\w+)\b/u.exec(cursor);
      if (idMatch !== null) firstId = idMatch[1];
    }
    break;
  }
  return { segments, firstId };
}

function inspectClimbs(
  file: string,
  code: string,
  docConstNames: readonly string[],
): { readonly climbsToRoot: boolean; readonly pointsAtDocs: boolean } {
  const docs = new Set(docConstNames);
  let climbsToRoot = false;
  let pointsAtDocs = false;
  for (const match of code.matchAll(DIRNAME_CLIMB)) {
    const [, steps = ""] = match;
    const climbSegments = steps.split(/[\s,"'`]+/u).filter((step) => step.length > 0);
    const baseAbs = resolve(dirname(file), ...climbSegments);
    const rest = code.slice(match.index + match[0].length);
    const { segments, firstId } = leadingJoinedArgs(rest);
    if (segments.length > 0) {
      if (isExplicitDocPath(toRepoPath(resolve(baseAbs, ...segments)))) pointsAtDocs = true;
      continue;
    }
    if (baseAbs === REPO_ROOT) {
      if (firstId !== undefined && docs.has(firstId)) pointsAtDocs = true;
      climbsToRoot = true;
    }
  }
  for (const match of code.matchAll(URL_CLIMB)) {
    const [, steps = ""] = match;
    const climbSegments = steps.split(/[\s,"'`]+/u).filter((step) => step.length > 0);
    if (resolve(dirname(file), ...climbSegments) === REPO_ROOT) climbsToRoot = true;
  }
  return { climbsToRoot, pointsAtDocs };
}

function climbsToRepoRoot(file: string, code: string): boolean {
  return inspectClimbs(file, code, []).climbsToRoot;
}

function isObjectKey(code: string, start: number, end: number): boolean {
  if (!/^[ \t]*:(?!:)/u.test(code.slice(end + 1))) return false;
  const prevChar = code.slice(0, start).trimEnd().at(-1) ?? "";
  return prevChar !== "?" && (prevChar === "" || prevChar === "{" || prevChar === "," || prevChar === ";");
}

function parseNamedSpecifiers(names: string): readonly NamedSpecifier[] {
  return names.split(",").flatMap((part) => {
    const tokens = part.trim().split(/\s+/u).filter((token) => token.length > 0);
    const first = tokens[0];
    if (first === undefined || first === "type") return [];
    const local = tokens[1] === "as" && tokens[2] !== undefined ? tokens[2] : first;
    return [{ exported: first, local }];
  });
}

function isTestSupportFile(file: string): boolean {
  return TEST_SUPPORT_NAME.test(basename(file)) || toRepoPath(dirname(file)).split("/").includes("testing");
}

function importedConstants(
  file: string,
  code: string,
  lookup: (target: string) => readonly string[],
): readonly string[] {
  return [...code.matchAll(NAMED_IMPORT)].flatMap(([, names = "", specifier = ""]) => {
    const target = resolve(dirname(file), specifier);
    if (!existsSync(target)) return [];
    const exported = new Set(lookup(target));
    return parseNamedSpecifiers(names)
      .filter((spec) => exported.has(spec.exported))
      .map((spec) => spec.local);
  });
}

function leadingQuotedSegments(args: readonly string[]): readonly string[] {
  const segments: string[] = [];
  for (const part of args) {
    const seg = QUOTED_SEG.exec(part);
    if (seg === null) break;
    segments.push((seg[1] ?? "").replace(TEMPLATE_PART, "x"));
  }
  return segments;
}

function joinCallUsesDoc(
  code: string,
  isRoot: (id: string) => boolean,
  docs: ReadonlySet<string>,
): boolean {
  for (const [, rootId = "", rawArgs = ""] of code.matchAll(JOIN_CALL)) {
    if (!isRoot(rootId)) continue;
    const args = rawArgs.split(",").map((part) => part.trim());
    const idMatch = LEADING_ID.exec(args[0] ?? "");
    if (idMatch !== null && docs.has(idMatch[1] ?? "")) return true;
    const segments = leadingQuotedSegments(args);
    if (segments.length > 0 && isExplicitDocPath(segments.join("/"))) return true;
  }
  return false;
}

function templateUsesDoc(
  code: string,
  isRoot: (id: string) => boolean,
  docs: ReadonlySet<string>,
): boolean {
  for (const [, rootId = "", rawSuffix = ""] of code.matchAll(TEMPLATE_WITH_ROOT)) {
    if (!isRoot(rootId)) continue;
    const wholeId = /^\$\{\s*(\w+)\s*\}(?:\/|$)/u.exec(rawSuffix);
    if (wholeId !== null && docs.has(wholeId[1] ?? "")) return true;
    if (isExplicitDocPath(rawSuffix.replace(TEMPLATE_PART, "x"))) return true;
  }
  return false;
}

function joinsRootWithDoc(
  code: string,
  rootNames: readonly string[],
  docConstNames: readonly string[],
): boolean {
  const roots = new Set(rootNames);
  const docs = new Set(docConstNames);
  const isRoot = (id: string): boolean => id === "process.cwd()" || roots.has(id);
  return joinCallUsesDoc(code, isRoot, docs) || templateUsesDoc(code, isRoot, docs);
}

function readFacts(file: string, source: string): SourceFacts {
  const code = source.replace(COMMENT_LINE, "");
  let pointsAtDocs = false;
  let namesDocs = false;
  for (const match of code.matchAll(QUOTED_PATH)) {
    const path = (match[1] ?? "").replace(TEMPLATE_ROOT, "").replace(TEMPLATE_PART, "x");
    if (path.startsWith(".")) {
      if (isExplicitDocPath(toRepoPath(resolve(dirname(file), path)))) pointsAtDocs = true;
    } else if (!isObjectKey(code, match.index, match.index + match[0].length) && isDocOrDocsDir(path)) {
      namesDocs = true;
    }
  }
  for (const [, rawTarget = ""] of code.matchAll(DIRECT_DOC_READ)) {
    if (isExplicitDocPath(rawTarget.replace(TEMPLATE_PART, "x"))) pointsAtDocs = true;
  }
  const importedDocs = importedConstants(file, code, docPathConstantsOf);
  const localDocs = [...code.matchAll(LOCAL_PATH)]
    .flatMap(([, name = "", path = ""]) => (isExplicitDocPath(path) ? [name] : []));
  const allDocConsts = [...importedDocs, ...localDocs];
  const importedRoots = importedConstants(file, code, rootConstantsOf);
  const localRoots = [...code.matchAll(LOCAL_ROOT_LINE)]
    .flatMap(([, name = "", expr = ""]) => (isRepoRootExpr(file, expr) ? [name] : []));
  const allRoots = [...importedRoots, ...localRoots];
  const climb = inspectClimbs(file, code, allDocConsts);
  return {
    pointsAtDocs: pointsAtDocs || climb.pointsAtDocs,
    namesDocs: namesDocs || importedDocs.length > 0,
    findsRepoRoot: ROOT_BY_LOOKUP.test(code) || climb.climbsToRoot,
    joinsImportedRootWithDoc: joinsRootWithDoc(code, allRoots, allDocConsts),
    supportFiles: [...code.matchAll(RELATIVE_IMPORT)]
      .map(([, specifier = ""]) => resolve(dirname(file), specifier))
      .filter((target) => isTestSupportFile(target) && existsSync(target)),
  };
}

const factsByFile = new Map<string, SourceFacts>();

function factsOf(file: string): SourceFacts {
  const known = factsByFile.get(file);
  if (known !== undefined) return known;
  const facts = readFacts(file, readFileSync(file, "utf8"));
  factsByFile.set(file, facts);
  return facts;
}

/** 拿这个测试文件自己去认（绝对路径，可以在仓库外）；读不了就抛错。 */
export function isRecognizedDocReader(testFile: string): boolean {
  if (MARKER_LINE.test(readFileSync(testFile, "utf8"))) return true;
  const files = new Set([testFile]);
  for (const file of files) for (const support of factsOf(file).supportFiles) files.add(support);
  return [...files].some((file) => {
    const item = factsOf(file);
    return item.pointsAtDocs || (item.namesDocs && item.findsRepoRoot) || item.joinsImportedRootWithDoc;
  });
}

function filesUnder(dir: string): readonly string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : filesUnder(path);
    return entry.isFile() ? [path] : [];
  });
}

function listDocReadingTests(project: TestProject): readonly string[] {
  return TEST_ROOTS.map((root) => join(REPO_ROOT, root))
    .filter((dir) => existsSync(dir))
    .flatMap(filesUnder)
    .filter((file) => PROJECT_FILE_PATTERNS[project].test(file) && isRecognizedDocReader(file))
    .map(toRepoPath)
    .sort();
}

function isTestProject(value: string | undefined): value is TestProject {
  return value !== undefined && Object.hasOwn(PROJECT_FILE_PATTERNS, value);
}

function main(): void {
  const { project } = parseArgs({ options: { project: { type: "string" } } }).values;
  if (!isTestProject(project)) {
    throw new Error(`--project must be one of: ${Object.keys(PROJECT_FILE_PATTERNS).join(", ")}`);
  }
  const tests = listDocReadingTests(project);
  if (tests.length === 0) throw new Error(`No ${project} test that reads the real docs was recognized.`);
  process.stdout.write(`${tests.join("\n")}\n`);
}

if (import.meta.main) {
  try {
    main();
  } catch (err: unknown) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
