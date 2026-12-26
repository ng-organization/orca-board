// 回放旧代码时带哪些文件过去。夹具由程序从改动里认（#1696）：放在夹具位置的，或只有测试代码在读的。
import { posix } from "node:path";
import ts from "typescript";
import { compareCodeUnitOrder } from "../../quality/check-shared.ts";
import type { ChangedFileEntry } from "../pr-policy/policy.ts";
import { formatMissingFixtureExportMessage } from "./replay-failures.ts";

export interface SourceText {
  readonly path: string;
  readonly text: string;
}

const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const TEST_FILE = /\.test\.tsx?$/u;
// 与 eslint.config.ts 认作测试代码的文件名同一份口径。
const TEST_HELPER_FILE = /(?:\.(?:integration|e2e)-helper|(?:^|[/-])(?:test-fixture|test-helpers?|test-utils))\.tsx?$/u;
// tools/testing/ 是跑测试用的工具本身（会是修法所在），只认 apps、packages 下的 testing/。
const FIXTURE_DIR = /(?:^|\/)(?:fixtures|__fixtures__|__snapshots__)\/|^(?:apps|packages)\/(?:.*\/)?testing\//u;
const FIXTURE_NAME = /fixture|\.test\./u;
/** 只有测试在读、但不在夹具位置的文件，限这些数据格式：脚本、清单多半是修法本身。 */
const DATA_FILE = /\.(?:json|jsonc|jsonl|ndjson|txt|sql|ya?ml|toml|csv|tsv|bin|dat|log|snap|xml)$/u;
/** 页面、文档、图片常是产品本身，只有放在不含代码的目录里（夹具目录的样子）才按夹具认。 */
const PAGE_FILE = /\.(?:md|markdown|html?|png|jpe?g|gif|webp|svg|ans|ansi)$/u;
const PUBLIC_DIR = /(?:^|\/)public\//u;
/** 配置、工作流和文档改了就是改产品；仓库根下的文件同理。 */
const NEVER_FIXTURE = /^(?:\.github|\.githooks|docs)\/|(?:^|\/)(?:package\.json|tsconfig[^/]*\.json)$|^[^/]+$/u;
const NEVER_IN_FIXTURE_PLACE = /^(?:\.github|\.githooks)\//u;

export function isCodeFile(path: string): boolean {
  return CODE_FILE.test(path);
}

/** 只给测试用的代码：测试文件、测试助手、夹具目录里的模块。 */
export function isTestCode(path: string): boolean {
  return isCodeFile(path) && (TEST_FILE.test(path) || TEST_HELPER_FILE.test(path) || FIXTURE_DIR.test(path));
}

interface Reference {
  readonly fromDir: string;
  readonly literal: string;
}

function stringArgument(node: ts.Expression): string | null {
  return ts.isStringLiteralLike(node) ? node.text : null;
}

/** 一个节点里写死的路径：字符串、模板开头的目录段、同一次调用里挨着的几个字符串参数。 */
function literalsOf(node: ts.Node): readonly string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node)) {
    const head = node.head.text;
    return head.includes("/") ? [head.slice(0, head.lastIndexOf("/"))] : [];
  }
  if (!ts.isCallExpression(node)) return [];
  const joined: string[] = [];
  let parts: string[] = [];
  for (const argument of node.arguments) {
    const text = stringArgument(argument);
    if (text === null) {
      parts = [];
      continue;
    }
    parts.push(text);
    if (parts.length > 1) joined.push(parts.join("/"));
  }
  return joined;
}

function collectReferences(sources: readonly SourceText[]): readonly Reference[] {
  const references: Reference[] = [];
  for (const source of sources) {
    const fromDir = posix.dirname(source.path);
    const visit = (node: ts.Node): void => {
      for (const literal of literalsOf(node)) {
        if (literal.length > 0 && !literal.includes("\n")) references.push({ fromDir, literal });
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(source.path, source.text, ts.ScriptTarget.Latest, false));
  }
  return references;
}

function namesFile(references: readonly Reference[], path: string): boolean {
  const name = posix.basename(path);
  return references.some((ref) => posix.basename(ref.literal) === name);
}

function resolvedPaths({ fromDir, literal }: Reference): readonly string[] {
  return [posix.join(fromDir, literal), posix.normalize(literal).replace(/\/$/u, "")];
}

/** 写的正是这个文件（按读它的代码所在目录或仓库根算）。 */
function namesPath(references: readonly Reference[], path: string): boolean {
  return references.some((ref) => resolvedPaths(ref).includes(path));
}

/**
 * 写的是装着这个文件的目录。
 * 只认不放代码的目录（claude-screens/ 一类）：源码目录被提到不等于在读里面的数据。
 */
function namesDirectoryOf(references: readonly Reference[], path: string, codeDirs: ReadonlySet<string>): boolean {
  return references.some((ref) =>
    resolvedPaths(ref).some((dir) => dir !== "." && !codeDirs.has(dir) && path.startsWith(`${dir}/`)),
  );
}

export interface ExportSurface {
  readonly names: ReadonlySet<string>;
  /** 含 `export * from ...` 时无法仅凭本文件断定全部导出名。 */
  readonly hasStarExport: boolean;
  /** 所有值级的 `export * from "..."` 模块说明符。 */
  readonly starSpecifiers: readonly string[];
}

function hasModifier(node: ts.HasModifiers, kind: ts.SyntaxKind): boolean {
  return (node.modifiers ?? []).some((modifier) => modifier.kind === kind);
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) collectBindingNames(element.name, out);
  }
}

function collectExportDeclarationNames(
  stmt: ts.ExportDeclaration,
  names: Set<string>,
  starSpecifiers: string[],
): void {
  if (stmt.isTypeOnly) return;
  if (stmt.exportClause === undefined) {
    if (stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier)) {
      starSpecifiers.push(stmt.moduleSpecifier.text);
    }
    return;
  }
  if (ts.isNamespaceExport(stmt.exportClause)) {
    names.add(stmt.exportClause.name.text);
    return;
  }
  for (const el of stmt.exportClause.elements) {
    if (!el.isTypeOnly) names.add(el.name.text);
  }
}

function collectExportedStatementNames(stmt: ts.Statement, names: Set<string>, starSpecifiers: string[]): void {
  if (ts.isExportAssignment(stmt)) {
    if (stmt.isExportEquals !== true) names.add("default");
    return;
  }
  if (ts.isExportDeclaration(stmt)) {
    collectExportDeclarationNames(stmt, names, starSpecifiers);
    return;
  }
  if (!ts.canHaveModifiers(stmt) || !hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) return;
  if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) collectBindingNames(decl.name, names);
    return;
  }
  if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
    names.add(hasModifier(stmt, ts.SyntaxKind.DefaultKeyword) ? "default" : (stmt.name?.text ?? "default"));
    return;
  }
  if (ts.isEnumDeclaration(stmt)) names.add(stmt.name.text);
}

/** 提取模块的值导出名（跳过纯类型导出），用于判断旧夹具是否缺某个导出。 */
export function extractExportedNames(source: SourceText): ExportSurface {
  const names = new Set<string>();
  const starSpecifiers: string[] = [];
  const ast = ts.createSourceFile(source.path, source.text, ts.ScriptTarget.Latest, false);
  for (const stmt of ast.statements) {
    collectExportedStatementNames(stmt, names, starSpecifiers);
  }
  return { names, hasStarExport: starSpecifiers.length > 0, starSpecifiers };
}

const JS_IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

function pickUnusedPrefix(text: string): string {
  let prefix = "__orcaMissingFixtureExport";
  let index = 0;
  while (text.includes(prefix)) {
    index += 1;
    prefix = `__orcaMissingFixtureExport_${String(index)}`;
  }
  return prefix;
}

/**
 * 为退回旧版的夹具生成补缺导出的 Proxy 桩代码：谁一用就报「旧夹具缺导出」。
 * 不写类型标注以兼容 JS/TS；用 `export { id as name }` 兼容 `default` 且不与未导出局部变量冲突。
 */
export function buildMissingExportStub(params: {
  readonly fixturePath: string;
  readonly oldText: string;
  readonly missingNames: readonly string[];
}): string {
  if (params.missingNames.length === 0) return "";
  const prefix = pickUnusedPrefix(params.oldText);
  const factory = `${prefix}_make`;
  const lines = [
    `const ${factory} = (message) => {`,
    "  const fail = () => { throw new Error(message); };",
    "  return new Proxy(function () {}, {",
    "    get: fail, set: fail, has: fail, deleteProperty: fail, apply: fail, construct: fail,",
    "    ownKeys: fail, getOwnPropertyDescriptor: fail, defineProperty: fail,",
    "    getPrototypeOf: fail, setPrototypeOf: fail, isExtensible: fail, preventExtensions: fail,",
    "  });",
    "};",
  ];
  for (const [index, exportName] of params.missingNames.entries()) {
    const binding = `${prefix}_${String(index)}`;
    const asName = JS_IDENTIFIER.test(exportName) ? exportName : JSON.stringify(exportName);
    const message = JSON.stringify(formatMissingFixtureExportMessage(params.fixturePath, exportName));
    lines.push(`const ${binding} = ${factory}(${message});`);
    lines.push(`export { ${binding} as ${asName} };`);
  }
  return `\n\n${lines.join("\n")}\n`;
}

const VITEST_HOOKS = new Set(["beforeAll", "beforeEach", "afterEach", "afterAll"]);

interface VitestHookBindings {
  readonly hookNames: Set<string>;
  readonly namespaces: Set<string>;
}

function recordVitestImportClause(stmt: ts.Statement, out: VitestHookBindings): void {
  if (!ts.isImportDeclaration(stmt) || stmt.importClause === undefined) return;
  if (stmt.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword) return;
  if (!ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== "vitest") return;
  const bindings = stmt.importClause.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings)) {
    out.namespaces.add(bindings.name.text);
    return;
  }
  for (const el of bindings.elements) {
    const importedName = el.propertyName?.text ?? el.name.text;
    if (!el.isTypeOnly && VITEST_HOOKS.has(importedName)) out.hookNames.add(el.name.text);
  }
}

function collectVitestHookBindings(statements: ts.NodeArray<ts.Statement>): VitestHookBindings {
  const out: VitestHookBindings = { hookNames: new Set(), namespaces: new Set() };
  for (const stmt of statements) recordVitestImportClause(stmt, out);
  return out;
}

function isTopLevelVitestHookCall(stmt: ts.Statement, bindings: VitestHookBindings): boolean {
  if (!ts.isExpressionStatement(stmt)) return false;
  let expr: ts.Expression = stmt.expression;
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (!ts.isCallExpression(expr)) return false;
  const callee = expr.expression;
  if (ts.isIdentifier(callee)) {
    return VITEST_HOOKS.has(callee.text) || bindings.hookNames.has(callee.text);
  }
  return (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    bindings.namespaces.has(callee.expression.text) &&
    VITEST_HOOKS.has(callee.name.text)
  );
}

/** 去掉顶层登记的 Vitest 钩子：对照回放的新版副本只用来提供导出，不许替旧夹具收尾。 */
export function stripTopLevelHooks(source: SourceText): string {
  const ast = ts.createSourceFile(source.path, source.text, ts.ScriptTarget.Latest, false);
  const bindings = collectVitestHookBindings(ast.statements);
  let text = source.text;
  for (const stmt of [...ast.statements].reverse()) {
    if (!isTopLevelVitestHookCall(stmt, bindings)) continue;
    text = `${text.slice(0, stmt.getStart(ast))}void 0;${text.slice(stmt.end)}`;
  }
  return text;
}

/** 改动里是否全是测试代码或认出的测试夹具（没有任何产品代码或配置改动）。 */
export function isTestOnlyChange(
  changedFiles: readonly ChangedFileEntry[],
  carriedNonCodeFixtures: readonly string[],
): boolean {
  if (changedFiles.length === 0) return false;
  const fixtureSet = new Set(carriedNonCodeFixtures);
  return changedFiles.every((entry) => isTestCode(entry.path) || fixtureSet.has(entry.path));
}

/** 从带过去的文件中挑出 merge-base 旧代码里原本就有的代码夹具（非代码数据夹具不留旧版）。 */
export function findKeptOldFixtures(
  changedFiles: readonly ChangedFileEntry[],
  carriedFiles: readonly string[],
): readonly string[] {
  const modified = new Set(changedFiles.filter((entry) => entry.status === "modified").map((entry) => entry.path));
  return [...new Set(carriedFiles.filter((path) => isCodeFile(path) && modified.has(path)))].sort(compareCodeUnitOrder);
}

/** 改动里要拿去找「谁在读」的非代码文件。 */
export function findFixtureCandidates(changedFiles: readonly ChangedFileEntry[]): readonly string[] {
  return changedFiles
    .filter((entry) => entry.status !== "deleted" && !isCodeFile(entry.path))
    .map((entry) => entry.path)
    .sort(compareCodeUnitOrder);
}

interface SelectionInput {
  readonly candidates: readonly string[];
  /** PR 版本里可能提到候选文件的代码。 */
  readonly sources: readonly SourceText[];
  /** package.json 与工作流原文：里面点到名的文件归产品。 */
  readonly manifests: readonly string[];
  /** 里面（含子目录）有代码的目录。 */
  readonly codeDirs: ReadonlySet<string>;
}

export interface FixtureSelection {
  readonly carried: readonly string[];
  /** 测试写到了、但没带的：要在报告里点出来。 */
  readonly leftBehind: readonly string[];
}

export function selectFixtureFiles(params: SelectionInput): FixtureSelection {
  const product = collectReferences(params.sources.filter((source) => !isTestCode(source.path)));
  const tests = collectReferences(params.sources.filter((source) => isTestCode(source.path)));
  const readByTests = (path: string): boolean =>
    namesFile(tests, path) || namesDirectoryOf(tests, path, params.codeDirs);
  const isFixture = (path: string): boolean => {
    const name = posix.basename(path);
    // 夹具位置里的文件：产品代码要写出完整路径才算它在读，同名的字符串不算。
    if (FIXTURE_DIR.test(path) || FIXTURE_NAME.test(name)) {
      const productReads = namesPath(product, path) || params.manifests.some((text) => text.includes(path));
      return !NEVER_IN_FIXTURE_PLACE.test(path) && !productReads;
    }
    if (NEVER_FIXTURE.test(path) || PUBLIC_DIR.test(path)) return false;
    if (namesFile(product, path) || params.manifests.some((text) => text.includes(name))) return false;
    if (namesDirectoryOf(product, path, params.codeDirs)) return false;
    const format = DATA_FILE.test(path) || (PAGE_FILE.test(path) && !params.codeDirs.has(posix.dirname(path)));
    return format && readByTests(path);
  };
  const carried = params.candidates.filter(isFixture);
  return { carried, leftBehind: params.candidates.filter((path) => !carried.includes(path) && readByTests(path)) };
}
