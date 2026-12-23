import ts from "typescript";

export interface I18nViolation {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface ParsedMessageEntry {
  readonly key: string;
  readonly file: string;
  readonly line: number;
  readonly placeholders: readonly string[];
  readonly branches: readonly { readonly name: string; readonly text: string }[];
  readonly isPlural: boolean;
}

export interface ParsedDictionaryModule {
  readonly file: string;
  readonly exportName: string | null;
  readonly entries: ReadonlyMap<string, ParsedMessageEntry>;
  readonly violations: readonly I18nViolation[];
}

export interface ParsedIndexModule {
  readonly importedFeatures: ReadonlySet<string>;
  readonly spreadIdentifiers: ReadonlySet<string>;
  readonly featureToIdentifier: ReadonlyMap<string, string>;
  readonly violations: readonly I18nViolation[];
}

const VALID_PLACEHOLDER_TOKEN = /\{([A-Za-z][A-Za-z0-9_]*)\}/gu;

export function getNodeLine(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

export function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

export function unwrapDictionaryObject(
  init: ts.Expression,
): ts.ObjectLiteralExpression | null {
  const unwrapped = unwrapExpression(init);
  if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped;
  if (!ts.isCallExpression(unwrapped) || unwrapped.arguments.length !== 1) return null;
  const arg = unwrapped.arguments[0];
  if (arg === undefined) return null;
  const inner = unwrapExpression(arg);
  return ts.isObjectLiteralExpression(inner) ? inner : null;
}

export function readStaticString(expr: ts.Expression): string | null {
  const unwrapped = unwrapExpression(expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  return null;
}

export function readPropertyName(name: ts.PropertyName): string | null {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text;
  }
  return null;
}

export function isExportedVariableStatement(
  stmt: ts.Statement,
): stmt is ts.VariableStatement {
  if (!ts.isVariableStatement(stmt)) return false;
  return (
    stmt.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword) ?? false
  );
}

export function validateAndExtractPlaceholders(
  text: string,
  file: string,
  line: number,
  key: string,
  violations: I18nViolation[],
): readonly string[] {
  const stripped = text.replace(VALID_PLACEHOLDER_TOKEN, "");
  if (stripped.includes("{") || stripped.includes("}")) {
    violations.push({
      file,
      line,
      message: `词条 "${key}" 含非法或不完整的花括号占位符（占位符须写成 "{name}"，且名称仅含字母、数字与下划线）；请修正模板文字。`,
    });
  }
  const names = new Set<string>();
  for (const match of text.matchAll(VALID_PLACEHOLDER_TOKEN)) {
    const name = match[1];
    if (name !== undefined) names.add(name);
  }
  return [...names].sort();
}

export function formatPlaceholders(placeholders: readonly string[]): string {
  return placeholders.length > 0 ? placeholders.map((name) => `{${name}}`).join(", ") : "无";
}

export function isProductSourceForKeyScan(filePath: string): boolean {
  if (filePath.startsWith("packages/i18n/")) return false;
  if (!/^(?:apps|packages)\/.+\.(?:ts|tsx|js|jsx)$/u.test(filePath)) return false;
  return !(filePath.endsWith(".d.ts") || /\.test\.(?:ts|tsx|js|jsx)$/u.test(filePath));
}

function collectFeatureImport(
  stmt: ts.ImportDeclaration,
  importedFeatures: Set<string>,
  featureToIdentifier: Map<string, string>,
): void {
  if (
    !ts.isStringLiteral(stmt.moduleSpecifier) ||
    stmt.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
  ) {
    return;
  }
  const match = /^\.\/([a-z][a-z0-9_]*)\.ts$/u.exec(stmt.moduleSpecifier.text);
  const featureName = match?.[1];
  const bindings = stmt.importClause?.namedBindings;
  if (featureName === undefined || bindings === undefined || !ts.isNamedImports(bindings)) {
    return;
  }
  for (const spec of bindings.elements) {
    if (!spec.isTypeOnly) {
      importedFeatures.add(featureName);
      featureToIdentifier.set(featureName, spec.name.text);
    }
  }
}

function validateIndexProperty(
  file: string,
  sourceFile: ts.SourceFile,
  prop: ts.ObjectLiteralElementLike,
  importedIdentifiers: ReadonlySet<string>,
  spreadIdentifiers: Set<string>,
  violations: I18nViolation[],
): void {
  const line = getNodeLine(sourceFile, prop);
  if (!ts.isSpreadAssignment(prop)) {
    violations.push({
      file,
      line,
      message: `${file} 只允许展开已导入的功能词典模块（...moduleMessages），禁止直接声明词条或属性；请将词条移到对应功能文件 <feature>.ts。`,
    });
    return;
  }
  if (!ts.isIdentifier(prop.expression)) {
    violations.push({
      file,
      line,
      message: `${file} 只允许展开已导入的功能词典模块标识符（...moduleMessages），禁止展开字面量或表达式。`,
    });
    return;
  }
  if (!importedIdentifiers.has(prop.expression.text)) {
    violations.push({
      file,
      line,
      message: `${file} 展开了非功能模块标识符 "${prop.expression.text}"；只允许展开从 "./<feature>.ts" 导入的词典模块。`,
    });
    return;
  }
  spreadIdentifiers.add(prop.expression.text);
}

function collectSpreadIdentifiers(
  file: string,
  sourceFile: ts.SourceFile,
  stmt: ts.VariableStatement,
  importedIdentifiers: ReadonlySet<string>,
  spreadIdentifiers: Set<string>,
  violations: I18nViolation[],
): void {
  for (const decl of stmt.declarationList.declarations) {
    if (decl.initializer === undefined) continue;
    const obj = unwrapDictionaryObject(decl.initializer);
    if (obj === null) continue;
    for (const prop of obj.properties) {
      validateIndexProperty(
        file,
        sourceFile,
        prop,
        importedIdentifiers,
        spreadIdentifiers,
        violations,
      );
    }
  }
}

/**
 * 解析 `packages/i18n/<locale>/index.ts`，确认它只通过 `...spread` 汇总已导入的功能模块。
 */
export function parseIndexModule(file: string, content: string): ParsedIndexModule {
  const sourceFile = ts.createSourceFile(
    file,
    content,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const importedFeatures = new Set<string>();
  const featureToIdentifier = new Map<string, string>();
  const spreadIdentifiers = new Set<string>();
  const violations: I18nViolation[] = [];

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt)) {
      collectFeatureImport(stmt, importedFeatures, featureToIdentifier);
    }
  }
  const importedIdentifiers = new Set(featureToIdentifier.values());
  for (const stmt of sourceFile.statements) {
    if (isExportedVariableStatement(stmt)) {
      collectSpreadIdentifiers(
        file,
        sourceFile,
        stmt,
        importedIdentifiers,
        spreadIdentifiers,
        violations,
      );
    }
  }

  if (spreadIdentifiers.size === 0 && violations.length === 0) {
    violations.push({
      file,
      line: 1,
      message: `${file} 未导出汇总各功能词典的对象；请导入各功能文件并用 "...moduleMessages" 汇总导出。`,
    });
  }
  return { importedFeatures, spreadIdentifiers, featureToIdentifier, violations };
}

function resolveScriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * 收集产品源码文件里出现的全部静态字符串字面量（跳过 import/export 路径），用于判定词典键是否被使用。
 */
export function collectReferencedStringLiterals(
  file: string,
  content: string,
): ReadonlySet<string> {
  const sourceFile = ts.createSourceFile(
    file,
    content,
    ts.ScriptTarget.Latest,
    false,
    resolveScriptKind(file),
  );
  const refs = new Set<string>();

  function visit(node: ts.Node): void {
    if (
      ts.isImportDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isExternalModuleReference(node)
    ) {
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      refs.add(node.text);
      return;
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return refs;
}
