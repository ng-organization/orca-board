// 旧代码上的一条失败算不算复现（#1696）：缺仓库文件、装不上模块、语法错说明测试根本没跑到 bug 上。
import { posix } from "node:path";
import { stripVTControlCharacters } from "node:util";

export interface ReplayContext {
  /** 旧代码临时工作树的绝对路径（含解开符号链接后的写法）。 */
  readonly roots: readonly string[];
  /** PR 版本里有、旧代码那份没有的文件或目录。 */
  readonly isMissingRepoPath: (path: string) => boolean;
  /** 本 PR 新增的产品代码模块。 */
  readonly isNewProductModule: (path: string) => boolean;
  readonly workspacePackages: ReadonlySet<string>;
}

export interface UncountedFailure {
  readonly kind: "missing_file" | "missing_module" | "syntax_error";
  readonly what: string;
}

const ENOENT = /ENOENT: no such file or directory, \w+ '([^']+)'/gu;
const UNRESOLVED = [
  /Cannot find (?:module|package) '([^']+)'(?: imported from '?([^'\n]+)'?)?/gu,
  /Failed to resolve import "([^"]+)" from "([^"]+)"/gu,
  /Failed to load url (\S+) \(resolved id: [^)]*\)(?: in (\S+?))?\. /gu,
];
const NOT_EXPORTED = /"([^"]+)" is not exported under the conditions .* from package (\S+)/gu;
const MISSING_SPECIFIER = /Missing "([^"]+)" specifier in "([^"]+)" package/gu;
const TRANSFORM_ERROR = /^(?:Error: )?(?:Transform failed with \d+ error|\[PARSE_ERROR\])/u;
/** 构建工具解析 `.json` 的报错不带错误类名；运行时 `JSON.parse` 的以 `SyntaxError:` 开头。 */
const JSON_IMPORT_ERROR =
  /^(?:Error: )?(?:expected .+|key must be a string|trailing (?:comma|characters)|EOF while parsing .+|invalid .+|control character .+) at line \d+ column \d+$/u;
const TRANSFORM_LOCATION = /\[\s*([^\]\s]+):\d+:\d+\s*\]/u;

function toRepoPath(context: ReplayContext, path: string): string | null {
  const bare = path.startsWith("file://") ? path.slice("file://".length) : path;
  if (!posix.isAbsolute(bare)) return posix.normalize(bare);
  const root = context.roots.find((dir) => bare.startsWith(`${dir}/`));
  return root === undefined ? null : bare.slice(root.length + 1);
}

function syntaxError(message: string): UncountedFailure | null {
  const firstLine = message.split("\n", 1)[0] ?? "";
  if (TRANSFORM_ERROR.test(message)) {
    return { kind: "syntax_error", what: TRANSFORM_LOCATION.exec(message)?.[1] ?? "转译失败" };
  }
  return JSON_IMPORT_ERROR.test(firstLine) ? { kind: "syntax_error", what: firstLine } : null;
}

function missingFiles(context: ReplayContext, message: string): readonly UncountedFailure[] {
  return [...message.matchAll(ENOENT)].flatMap((match) => {
    const path = toRepoPath(context, match[1] ?? "");
    return path !== null && context.isMissingRepoPath(path) ? [{ kind: "missing_file" as const, what: path }] : [];
  });
}

function moduleCandidates(path: string): readonly string[] {
  const suffixes = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"];
  return [...suffixes.map((suffix) => `${path}${suffix}`), path.replace(/\.js$/u, ".ts")];
}

function packageName(specifier: string): string {
  return specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
}

/** 解析不到的引入算不算数：指向本 PR 新增的产品模块（含新工作区包）才算。 */
function unresolvedImport(context: ReplayContext, specifier: string, importer: string | undefined): UncountedFailure | null {
  const from = importer === undefined ? null : toRepoPath(context, importer.trim());
  // 引入方在工作树外（临时目录里的演示工程之类）：与仓库缺什么无关。
  if (importer !== undefined && from === null) return null;
  const missing: UncountedFailure = { kind: "missing_module", what: specifier };
  const relative = specifier.startsWith(".");
  if (!relative && !posix.isAbsolute(specifier)) {
    return from === null || context.workspacePackages.has(packageName(specifier)) ? null : missing;
  }
  let target: string | null;
  if (relative) target = from === null ? null : posix.join(posix.dirname(from), specifier);
  // 构建工具会把仓库内模块写成以仓库根开头的 `/packages/…`。
  else target = toRepoPath(context, specifier) ?? (from === null ? null : specifier.slice(1));
  if (target === null) return null;
  return moduleCandidates(target).some((path) => context.isNewProductModule(path)) ? null : missing;
}

function missingModules(context: ReplayContext, message: string): readonly UncountedFailure[] {
  const found: (UncountedFailure | null)[] = [];
  for (const pattern of UNRESOLVED) {
    for (const match of message.matchAll(pattern)) {
      found.push(unresolvedImport(context, match[1] ?? "", match[2]));
    }
  }
  // 已有的包缺子路径：仓内的包是本 PR 新开的出口（新增产品模块），装来的包才是装不上。
  for (const [, specifier = "", dir = ""] of message.matchAll(NOT_EXPORTED)) {
    const path = toRepoPath(context, dir);
    const inRepo = path !== null && !path.includes("node_modules");
    if (!inRepo) found.push({ kind: "missing_module", what: `${dir} 的 ${specifier}` });
  }
  for (const [, specifier = "", name = ""] of message.matchAll(MISSING_SPECIFIER)) {
    if (!context.workspacePackages.has(name)) found.push({ kind: "missing_module", what: `${name} 的 ${specifier}` });
  }
  return found.filter((item) => item !== null);
}

/** 返回这条失败不算复现的原因；空数组表示算复现。 */
export function findUncountedReasons(context: ReplayContext, rawMessage: string): readonly UncountedFailure[] {
  const message = stripVTControlCharacters(rawMessage).trim();
  const syntax = syntaxError(message);
  if (syntax !== null) return [syntax];
  return [...missingFiles(context, message), ...missingModules(context, message)];
}

export function describeUncounted(failures: readonly UncountedFailure[]): string {
  const titles = { missing_file: "缺仓库文件", missing_module: "装不上模块", syntax_error: "语法错" } as const;
  return (["missing_file", "missing_module", "syntax_error"] as const)
    .flatMap((kind) => {
      const names = [...new Set(failures.filter((item) => item.kind === kind).map((item) => item.what))];
      return names.length === 0 ? [] : [`${titles[kind]}：${names.join("、")}`];
    })
    .join("；");
}
