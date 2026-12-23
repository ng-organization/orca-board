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
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { isRealDocPath } from "./real-docs-paths.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const TEST_ROOTS = ["apps", "packages", "tools"] as const;
const SKIPPED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git"]);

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
const TEST_SUPPORT_NAME = /(?:fixture|helper)/u;
/** 引号里不带空白的一段；右引号不吃掉，紧挨着的下一段才认得到。 */
const QUOTED_PATH = /["'`]([^"'`\s]+)(?=["'`])/gu;
const TEMPLATE_ROOT = /^\$\{[^}]*\}\//u;
const TEMPLATE_PART = /\$\{[^}]*\}/gu;
const HAS_EXTENSION = /\.[A-Za-z]+$/u;
/** resolve(import.meta.dirname, "../..")，也认 dirname(fileURLToPath(import.meta.url)) 这种老写法。 */
const DIRNAME_CLIMB = /(?:import\.meta\.dirname|dirname\(\s*(?:import\.meta\.filename|fileURLToPath\(\s*import\.meta\.url\s*\))\s*\))((?:\s*,\s*["'`][./]+["'`])+)/gu;
const URL_CLIMB = /new URL\(\s*["'`]([./]+)["'`]\s*,\s*import\.meta\.url/gu;
/** 从当前目录、git 或名字带 repoRoot 的函数拿到的仓库根，还有直接拿文档路径去读的。 */
const ROOT_BY_LOOKUP = /process\.cwd\(\)|--show-toplevel|\b\w*[Rr]epoRoot\w*\(|\b(?:readFile|createReadStream|copyFile|open)(?:Sync)?\(\s*["'`](?:docs\/|[\w.-]+\.md["'`])/u;

interface SourceFacts {
  /** 第 2 种：相对路径直接落到文档。 */
  readonly pointsAtDocs: boolean;
  /** 第 3 种的两半。 */
  readonly namesDocs: boolean;
  readonly findsRepoRoot: boolean;
  readonly supportFiles: readonly string[];
}

function toRepoPath(absolutePath: string): string {
  return relative(REPO_ROOT, absolutePath).split(sep).join("/");
}

/** 是真实文档，或者是会装着真实文档的目录。 */
function isDocOrDocsDir(repoPath: string): boolean {
  const path = repoPath.replace(/\/$/u, "");
  return isRealDocPath(path) || (!HAS_EXTENSION.test(path) && isRealDocPath(`${path}/any.md`));
}

const docPathConstantsByFile = new Map<string, readonly string[]>();

function docPathConstantsOf(file: string): readonly string[] {
  const known = docPathConstantsByFile.get(file);
  if (known !== undefined) return known;
  const names = [...readFileSync(file, "utf8").matchAll(EXPORTED_PATH)]
    .flatMap(([, name = "", path = ""]) => (isDocOrDocsDir(path) ? [name] : []));
  docPathConstantsByFile.set(file, names);
  return names;
}

function climbsToRepoRoot(file: string, code: string): boolean {
  const climbs = [...code.matchAll(DIRNAME_CLIMB), ...code.matchAll(URL_CLIMB)];
  return climbs.some(([, steps = ""]) => {
    const segments = steps.split(/[\s,"'`]+/u).filter((step) => step.length > 0);
    return resolve(dirname(file), ...segments) === REPO_ROOT;
  });
}

function isTestSupportFile(file: string): boolean {
  return TEST_SUPPORT_NAME.test(basename(file)) || toRepoPath(dirname(file)).split("/").includes("testing");
}

/** 按名字引进来的常量里，有没有值是文档路径的。 */
function importsDocPath(file: string, code: string): boolean {
  return [...code.matchAll(NAMED_IMPORT)].some(([, names = "", specifier = ""]) => {
    const target = resolve(dirname(file), specifier);
    if (!existsSync(target)) return false;
    const imported = new Set(names.split(",").map((name) => name.trim().split(/\s+/u)[0]));
    return docPathConstantsOf(target).some((name) => imported.has(name));
  });
}

function readFacts(file: string, source: string): SourceFacts {
  const code = source.replace(COMMENT_LINE, "");
  const paths = [...code.matchAll(QUOTED_PATH)].map(([, path = ""]) =>
    path.replace(TEMPLATE_ROOT, "").replace(TEMPLATE_PART, "x"));
  const [climbing, plain] = [paths.filter((path) => path.startsWith(".")), paths.filter((path) => !path.startsWith("."))];
  return {
    pointsAtDocs: climbing.some((path) => isDocOrDocsDir(toRepoPath(resolve(dirname(file), path)))),
    namesDocs: plain.some(isDocOrDocsDir) || importsDocPath(file, code),
    findsRepoRoot: ROOT_BY_LOOKUP.test(code) || climbsToRepoRoot(file, code),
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
  const facts = [...files].map(factsOf);
  return facts.some((item) => item.pointsAtDocs)
    || (facts.some((item) => item.namesDocs) && facts.some((item) => item.findsRepoRoot));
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
