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
  /** 本 PR 新增的仓内包。 */
  readonly newPackages: ReadonlySet<string>;
  /** 仓内包（给包名或目录）的这个出口在 PR 版本里是否指向产品代码。 */
  readonly isProductExport: (nameOrDir: string, subpath: string) => boolean;
  /** 仅在「旧夹具留旧版」回放模式下置 true：识别注入到旧夹具里的缺导出桩抛出的错误。 */
  readonly checkMissingOldFixtureExport?: boolean;
  /** 「旧夹具留旧版」回放里保留在旧版的夹具路径，用于在报错被截断时还原是哪份夹具。 */
  readonly keptOldFixtures?: readonly string[];
}

export interface UncountedFailure {
  readonly kind: "missing_file" | "missing_module" | "syntax_error" | "missing_fixture_export" | "no_detail";
  readonly what: string;
}

const ENOENT = /ENOENT: no such file or directory, \w+ '([^']+)'/gu;
const UNRESOLVED = [
  /Cannot find (?:module|package) '([^']+)'(?: imported from '?([^'\n]+)'?)?/gu,
  // 词法扫描（依赖检查用的那种）不认得正则，`import` 后面直接跟引号会被当成一条引入语句。
  /Failed to resolve import\s"([^"]+)" from "([^"]+)"/gu,
  /Failed to load url (\S+) \(resolved id: [^)]*\)(?: in (\S+?))?\. /gu,
];
const NOT_EXPORTED = /"([^"]+)" is not exported under the conditions .* from package (\S+)/gu;
const MISSING_SPECIFIER = /Missing "([^"]+)" specifier in "([^"]+)" package/gu;
const TRANSFORM_ERROR = /^(?:Error: )?(?:Transform failed with \d+ error|\[PARSE_ERROR\])/u;
/** 构建工具解析 `.json` 的报错不带错误类名；运行时 `JSON.parse` 的以 `SyntaxError:` 开头。 */
const JSON_IMPORT_ERROR =
  /^(?:Error: )?(?:expected .+|key must be a string|trailing (?:comma|characters)|EOF while parsing .+|invalid .+|control character .+) at line \d+ column \d+$/u;
const TRANSFORM_LOCATION = /\[\s*([^\]\s]+):\d+:\d+\s*\]/u;

function toRepoPath(roots: readonly string[], path: string): string | null {
  const bare = path.startsWith("file://") ? path.slice("file://".length) : path;
  if (!posix.isAbsolute(bare)) return posix.normalize(bare);
  const root = roots.find((dir) => bare.startsWith(`${dir}/`));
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
    const path = toRepoPath(context.roots, match[1] ?? "");
    return path !== null && context.isMissingRepoPath(path) ? [{ kind: "missing_file" as const, what: path }] : [];
  });
}

export function moduleCandidates(path: string): readonly string[] {
  const suffixes = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"];
  return [...suffixes.map((suffix) => `${path}${suffix}`), path.replace(/\.js$/u, ".ts")];
}

function isNewPackageExport(context: ReplayContext, specifier: string): boolean {
  const parts = specifier.split("/");
  const length = specifier.startsWith("@") ? 2 : 1;
  const name = parts.slice(0, length).join("/");
  return context.newPackages.has(name) && context.isProductExport(name, [".", ...parts.slice(length)].join("/"));
}

/** 解析不到的引入算不算数：指向本 PR 新增的产品模块（含新仓内包）才算。 */
function unresolvedImport(context: ReplayContext, specifier: string, importer: string | undefined): UncountedFailure | null {
  const from = importer === undefined ? null : toRepoPath(context.roots, importer.trim());
  // 引入方在工作树外（临时目录里的演示工程之类）：与仓库缺什么无关。
  if (importer !== undefined && from === null) return null;
  const missing: UncountedFailure = { kind: "missing_module", what: specifier };
  const relative = specifier.startsWith(".");
  if (!relative && !posix.isAbsolute(specifier)) {
    return from === null || isNewPackageExport(context, specifier) ? null : missing;
  }
  let target: string | null;
  if (relative) target = from === null ? null : posix.join(posix.dirname(from), specifier);
  // 构建工具会把仓库内模块写成以仓库根开头的 `/packages/…`。
  else target = toRepoPath(context.roots, specifier) ?? (from === null ? null : specifier.slice(1));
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
  // 已有的包缺子路径：仓内包新开的、指向产品代码的出口才算（同新增产品模块）。
  for (const [, specifier = "", dir = ""] of message.matchAll(NOT_EXPORTED)) {
    const path = toRepoPath(context.roots, dir);
    const inRepo = path !== null && !path.includes("node_modules");
    if (!inRepo || !context.isProductExport(path, specifier)) {
      found.push({ kind: "missing_module", what: `${path ?? dir} 的 ${specifier}` });
    }
  }
  for (const [, specifier = "", name = ""] of message.matchAll(MISSING_SPECIFIER)) {
    if (!context.isProductExport(name, specifier)) found.push({ kind: "missing_module", what: `${name} 的 ${specifier}` });
  }
  return found.filter((item) => item !== null);
}

const MISSING_FIXTURE_EXPORT_MARKER = "旧夹具缺导出";
const MISSING_FIXTURE_EXPORT_PREFIX = `${MISSING_FIXTURE_EXPORT_MARKER}：`;
const MISSING_FIXTURE_EXPORT_PATTERN =
  /旧夹具缺导出：([^\n]+?) 缺 ([A-Za-z_$][\w$]*|"[^"\n]+")(?![\w$…]|\.{3})/gu;
const TRUNCATED_FIXTURE_EXPORT_PATTERN = /旧夹具缺导出：([^\n'"]*)/u;
const TRUNCATED_EXPORT_NOTE = "（报错被截断，导出名未完整显示）";
const JS_IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

export function formatMissingFixtureExportMessage(fixture: string, exportName: string): string {
  const formattedName = JS_IDENTIFIER.test(exportName) ? exportName : JSON.stringify(exportName);
  return `${MISSING_FIXTURE_EXPORT_PREFIX}${fixture} 缺 ${formattedName}`;
}

function describeTruncatedMissingExport(message: string, keptOldFixtures: readonly string[]): string {
  const snippet = TRUNCATED_FIXTURE_EXPORT_PATTERN.exec(message)?.[1]?.trim() ?? "";
  const barePrefix = snippet.split(" 缺 ")[0]?.replace(/(?:…|\.{3})$/u, "").trim() ?? "";
  const matched =
    barePrefix.length > 0 ? keptOldFixtures.filter((path) => path.startsWith(barePrefix)) : [];
  if (matched.length > 0) return `${matched.join("、")}${TRUNCATED_EXPORT_NOTE}`;
  if (snippet.length > 0) {
    if (keptOldFixtures.length === 0) return `${snippet}${TRUNCATED_EXPORT_NOTE}`;
    return `${snippet}（报错被截断，导出名未完整显示；留旧版的夹具：${keptOldFixtures.join("、")}）`;
  }
  return keptOldFixtures.length > 0
    ? `${keptOldFixtures.join("、")}${TRUNCATED_EXPORT_NOTE}`
    : TRUNCATED_EXPORT_NOTE;
}

function findMissingFixtureExportMessages(
  message: string,
  keptOldFixtures: readonly string[],
): readonly UncountedFailure[] {
  const full = [...message.matchAll(MISSING_FIXTURE_EXPORT_PATTERN)].map(
    (match) => `${match[1] ?? ""} 缺 ${match[2] ?? ""}`,
  );
  if (full.length > 0) {
    return full.map((what) => ({ kind: "missing_fixture_export" as const, what }));
  }
  // 断言库（如 toThrow / rejects.toThrow）会把长说明截断；只要还留着开头记号就认。
  if (!message.includes(MISSING_FIXTURE_EXPORT_MARKER)) return [];
  return [{ kind: "missing_fixture_export" as const, what: describeTruncatedMissingExport(message, keptOldFixtures) }];
}

/** 返回这条错误不算复现的原因；空数组表示算复现。被包住的原因（Caused by）一起看。 */
export function findUncountedReasons(
  context: ReplayContext,
  rawMessage: string,
): readonly UncountedFailure[] {
  const message = stripVTControlCharacters(rawMessage).trim();
  if (message === "") return [{ kind: "no_detail", what: "错误没有任何说明" }];
  const syntax = message.split("\nCaused by: ").map(syntaxError).find((found) => found !== null);
  if (syntax !== undefined) return [syntax];
  const missingFixtureExports =
    context.checkMissingOldFixtureExport === true
      ? findMissingFixtureExportMessages(message, context.keptOldFixtures ?? [])
      : [];
  return [...missingFiles(context, message), ...missingModules(context, message), ...missingFixtureExports];
}

const TITLES = {
  missing_file: "缺仓库文件",
  missing_module: "装不上模块",
  syntax_error: "语法错",
  missing_fixture_export: "旧夹具缺导出",
  no_detail: "报不出原因",
} as const;

export function describeUncounted(failures: readonly UncountedFailure[]): string {
  return (["missing_file", "missing_module", "syntax_error", "missing_fixture_export", "no_detail"] as const)
    .flatMap((kind) => {
      const names = [...new Set(failures.filter((item) => item.kind === kind).map((item) => item.what))];
      return names.length === 0 ? [] : [`${TITLES[kind]}：${names.join("、")}`];
    })
    .join("；");
}
