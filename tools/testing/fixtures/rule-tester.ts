import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  RuleTester,
  type InvalidTestCase,
  type RuleTesterConfig,
  type ValidTestCase,
} from "@typescript-eslint/rule-tester";
import { AST_NODE_TYPES, type TSESLint, type TSESTree } from "@typescript-eslint/utils";
import ts from "typescript";
import tseslint from "typescript-eslint";
import * as vitest from "vitest";
import { extractStaticString, getObjectPropertyName } from "../../eslint-rules/core/ast-nodes.ts";
import { orcaPlugin } from "../../eslint-rules/index.ts";
import { compareCodeUnitOrder } from "../../quality/check-shared.ts";

RuleTester.afterAll = vitest.afterAll;
RuleTester.it = vitest.it;
RuleTester.itOnly = vitest.it.only;
RuleTester.describe = vitest.describe;

export interface TaughtPattern {
  readonly inMessage: string;
  readonly inValid: string;
}

export interface OrcaRuleTestSpec<
  MessageIds extends string,
  Options extends readonly unknown[] = [],
> {
  readonly ruleName: string;
  readonly rule: TSESLint.RuleModule<MessageIds, Options>;
  readonly origin: string;
  readonly taught: Readonly<Record<MessageIds, readonly TaughtPattern[]>>;
  readonly valid: readonly (string | ValidTestCase<Options>)[];
  readonly invalid: readonly InvalidTestCase<MessageIds, Options>[];
  readonly ruleTesterConfig?: RuleTesterConfig;
}

export interface OrcaRuleAuditResult {
  readonly discoveredRules: readonly string[];
  readonly unmanagedRules: readonly string[];
  readonly rawRuleTesterFiles: readonly string[];
}

const DEFAULT_ESLINT_RULES_DIR = resolve(import.meta.dirname, "../../eslint-rules");
const ORIGIN_TICKET_PATTERN = /(?:^|[^A-Za-z0-9_])#[1-9]\d*(?![0-9])/u;
const SKIPPED_SCAN_DIRS: ReadonlySet<string> = new Set(["node_modules", "dist"]);
const REGISTERED_RULE_NAMES: ReadonlySet<string> = (() => {
  const rules: unknown = Reflect.get(orcaPlugin, "rules");
  if (typeof rules !== "object" || rules === null) {
    return new Set();
  }
  return new Set(Object.keys(rules));
})();

export function createRuleTester(): RuleTester {
  return new RuleTester();
}

function validateRuleNameAndMeta<MessageIds extends string, Options extends readonly unknown[]>(
  spec: OrcaRuleTestSpec<MessageIds, Options>,
): void {
  if (spec.ruleName.trim().length === 0) {
    throw new Error("runOrcaRuleTest 校验失败：ruleName 不能为空");
  }
  const docUrl = spec.rule.meta.docs?.url;
  if (docUrl !== undefined) {
    const hashIdx = docUrl.indexOf("#");
    if (hashIdx >= 0) {
      const fragment = docUrl.slice(hashIdx + 1);
      if (fragment !== spec.ruleName) {
        throw new Error(
          `runOrcaRuleTest 校验失败：ruleName "${spec.ruleName}" 与规则元数据标识 "${fragment}" 不一致`,
        );
      }
    }
  }
}

function validateOrigin(ruleName: string, origin: string): void {
  if (ORIGIN_TICKET_PATTERN.test(origin)) {
    return;
  }
  if (origin === "没查到来历") {
    if (REGISTERED_RULE_NAMES.has(ruleName)) {
      throw new Error(
        `runOrcaRuleTest(${ruleName}) 校验失败：已注册规则必须写明具体工单号 #<正整数>，不能填 "没查到来历"`,
      );
    }
    return;
  }
  throw new Error(
    `runOrcaRuleTest(${ruleName}) 校验失败：origin 必须包含具体工单号 #<正整数> 或精确等于 "没查到来历"，实际为 ${JSON.stringify(origin)}`,
  );
}

function hasJsxFeatureEnabled(config: object | undefined): boolean {
  if (config === undefined) return false;
  const lang: unknown = Reflect.get(config, "languageOptions");
  if (typeof lang !== "object" || lang === null) return false;
  const parserOpts: unknown = Reflect.get(lang, "parserOptions");
  if (typeof parserOpts !== "object" || parserOpts === null) return false;
  const ecmaFeatures: unknown = Reflect.get(parserOpts, "ecmaFeatures");
  if (typeof ecmaFeatures !== "object" || ecmaFeatures === null) return false;
  return Reflect.get(ecmaFeatures, "jsx") === true;
}

function collectCommentRanges(code: string, isJsx: boolean): readonly (readonly [number, number])[] {
  const sourceFile = ts.createSourceFile(
    isJsx ? "sample.tsx" : "sample.ts",
    code,
    ts.ScriptTarget.Latest,
    true,
    isJsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const ranges = new Map<string, readonly [number, number]>();
  const addRanges = (items: readonly ts.CommentRange[] | undefined): void => {
    if (items === undefined) return;
    for (const item of items) {
      ranges.set(`${String(item.pos)}:${String(item.end)}`, [item.pos, item.end]);
    }
  };
  const visit = (node: ts.Node): void => {
    addRanges(ts.getLeadingCommentRanges(code, node.getFullStart()));
    addRanges(ts.getTrailingCommentRanges(code, node.getEnd()));
    const children = node.getChildren(sourceFile);
    for (const child of children) {
      visit(child);
    }
  };
  visit(sourceFile);
  return [...ranges.values()].sort((a, b) => a[0] - b[0]);
}

function stripCommentsFromCode(code: string, isJsx: boolean): string {
  const ranges = collectCommentRanges(code, isJsx);
  if (ranges.length === 0) {
    return code;
  }
  let result = "";
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start < cursor) continue;
    result += `${code.slice(cursor, start)} `;
    cursor = end;
  }
  result += code.slice(cursor);
  return result;
}

interface ValidCaseHaystacks {
  readonly raw: string;
  readonly withoutComments: string;
}

function buildValidCaseHaystacks<Options extends readonly unknown[]>(
  item: string | ValidTestCase<Options>,
  ruleTesterConfig: RuleTesterConfig | undefined,
): ValidCaseHaystacks {
  if (typeof item === "string") {
    const isJsx = hasJsxFeatureEnabled(ruleTesterConfig);
    return { raw: item, withoutComments: stripCommentsFromCode(item, isJsx) };
  }
  const filename = item.filename;
  const isJsx =
    (filename !== undefined && (filename.endsWith(".tsx") || filename.endsWith(".jsx"))) ||
    hasJsxFeatureEnabled(item) ||
    hasJsxFeatureEnabled(ruleTesterConfig);
  const stripped = stripCommentsFromCode(item.code, isJsx);
  if (filename === undefined) {
    return { raw: item.code, withoutComments: stripped };
  }
  return {
    raw: `${filename}\n${item.code}`,
    withoutComments: `${filename}\n${stripped}`,
  };
}

function validateMessageKeyAlignment(
  ruleName: string,
  messages: Readonly<Record<string, string>>,
  taught: Readonly<Record<string, readonly TaughtPattern[]>>,
): readonly string[] {
  const messageIds = Object.keys(messages).sort(compareCodeUnitOrder);
  if (messageIds.length === 0) {
    throw new Error(`runOrcaRuleTest(${ruleName}) 校验失败：rule.meta.messages 至少需要 1 个 messageId`);
  }
  const taughtIds = Object.keys(taught).sort(compareCodeUnitOrder);
  if (
    messageIds.length !== taughtIds.length ||
    messageIds.some((id, idx) => id !== taughtIds[idx])
  ) {
    throw new Error(
      `runOrcaRuleTest(${ruleName}) 校验失败：taught 登记的 messageId [${taughtIds.join(", ")}] 与 rule.meta.messages [${messageIds.join(", ")}] 不一致`,
    );
  }
  return messageIds;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function matchesInValidBoundary(haystack: string, needle: string): boolean {
  if (!haystack.includes(needle)) {
    return false;
  }
  const startsWithIdent = /^[A-Za-z0-9_$]/u.test(needle);
  const endsWithIdent = /[A-Za-z0-9_$]$/u.test(needle);
  if (!startsWithIdent && !endsWithIdent) {
    return true;
  }
  const prefix = startsWithIdent ? "(?<![A-Za-z0-9_$])" : "";
  const suffix = endsWithIdent ? "(?![A-Za-z0-9_$])" : "";
  return new RegExp(`${prefix}${escapeRegExp(needle)}${suffix}`, "u").test(haystack);
}

function validateTaughtPatternsForMessage(
  ruleName: string,
  messageId: string,
  template: string,
  patterns: readonly TaughtPattern[],
  haystacks: readonly ValidCaseHaystacks[],
): void {
  if (patterns.length === 0) {
    throw new Error(`runOrcaRuleTest(${ruleName}) 校验失败：taught.${messageId} 不能为空数组`);
  }
  const seenPairs = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.inMessage.trim().length === 0) {
      throw new Error(`runOrcaRuleTest(${ruleName}) 校验失败：taught.${messageId} 的 inMessage 不能为空白`);
    }
    if (pattern.inValid.trim().length === 0) {
      throw new Error(`runOrcaRuleTest(${ruleName}) 校验失败：taught.${messageId} 的 inValid 不能为空白`);
    }
    const pairKey = JSON.stringify([pattern.inMessage, pattern.inValid]);
    if (seenPairs.has(pairKey)) {
      throw new Error(
        `runOrcaRuleTest(${ruleName}) 校验失败：taught.${messageId} 重复登记了相同的 (inMessage, inValid)：${pairKey}`,
      );
    }
    seenPairs.add(pairKey);
    if (!template.includes(pattern.inMessage)) {
      throw new Error(
        `runOrcaRuleTest(${ruleName}) 校验失败：taught.${messageId} 的 inMessage ${JSON.stringify(pattern.inMessage)} 未出现在对应报错原文中`,
      );
    }
    const allowCommentMatch = pattern.inValid.includes("//");
    if (
      !haystacks.some((entry) =>
        matchesInValidBoundary(
          allowCommentMatch ? entry.raw : entry.withoutComments,
          pattern.inValid,
        ),
      )
    ) {
      throw new Error(
        `runOrcaRuleTest(${ruleName}) 校验失败：taught.${messageId} 的 inValid ${JSON.stringify(pattern.inValid)} 未出现在任何 valid 用例中`,
      );
    }
  }
}

export function runOrcaRuleTest<
  MessageIds extends string,
  Options extends readonly unknown[] = [],
>(spec: OrcaRuleTestSpec<MessageIds, Options>): void {
  validateRuleNameAndMeta(spec);
  validateOrigin(spec.ruleName, spec.origin);
  if (spec.valid.length === 0) {
    throw new Error(`runOrcaRuleTest(${spec.ruleName}) 校验失败：valid 正例不能为空数组`);
  }
  if (spec.invalid.length === 0) {
    throw new Error(`runOrcaRuleTest(${spec.ruleName}) 校验失败：invalid 反例不能为空数组`);
  }
  const messages: Readonly<Record<string, string>> = spec.rule.meta.messages;
  const taught: Readonly<Record<string, readonly TaughtPattern[]>> = spec.taught;
  const messageIds = validateMessageKeyAlignment(spec.ruleName, messages, taught);
  const haystacks = spec.valid.map((item) => buildValidCaseHaystacks(item, spec.ruleTesterConfig));
  for (const messageId of messageIds) {
    validateTaughtPatternsForMessage(
      spec.ruleName,
      messageId,
      messages[messageId] ?? "",
      taught[messageId] ?? [],
      haystacks,
    );
  }
  new RuleTester(spec.ruleTesterConfig).run(spec.ruleName, spec.rule, {
    valid: [...spec.valid],
    invalid: [...spec.invalid],
  });
}

function collectTsFiles(rootDir: string, relPrefix = ""): readonly string[] {
  if (!existsSync(rootDir)) return [];
  const dirPath = relPrefix.length === 0 ? rootDir : join(rootDir, relPrefix);
  const results: string[] = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const relPath = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_SCAN_DIRS.has(entry.name)) {
        results.push(...collectTsFiles(rootDir, relPath));
      }
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(relPath);
    }
  }
  return results;
}

function isProgramAst(value: unknown): value is TSESTree.Program {
  return isAstNode(value) && value.type === AST_NODE_TYPES.Program;
}

function parseProgramAst(filePath: string): TSESTree.Program {
  const code = readFileSync(filePath, "utf8");
  const { ast } = tseslint.parser.parseForESLint(code);
  if (!isProgramAst(ast)) {
    throw new Error(`解析语法树失败：${filePath}`);
  }
  return ast;
}

function isAstNode(value: unknown): value is TSESTree.Node {
  return (
    value !== null &&
    typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string"
  );
}

function pushValueIfAst(stack: TSESTree.Node[], val: unknown): void {
  if (Array.isArray(val)) {
    for (const item of val) {
      if (isAstNode(item)) stack.push(item);
    }
  } else if (isAstNode(val)) {
    stack.push(val);
  }
}

function pushAstChildren(stack: TSESTree.Node[], current: TSESTree.Node): void {
  for (const [key, val] of Object.entries(current)) {
    if (key !== "parent") {
      pushValueIfAst(stack, val);
    }
  }
}

function walkAst(root: TSESTree.Node, visitor: (node: TSESTree.Node) => void): void {
  const stack: TSESTree.Node[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current !== undefined) {
      visitor(current);
      pushAstChildren(stack, current);
    }
  }
}

function getObjectProperty(obj: TSESTree.ObjectExpression, keyName: string): TSESTree.Node | null {
  for (const prop of obj.properties) {
    if (prop.type === AST_NODE_TYPES.Property && getObjectPropertyName(prop) === keyName) {
      return prop.value;
    }
  }
  return null;
}

function isCreateOrcaRuleCall(node: TSESTree.CallExpression): boolean {
  const { callee } = node;
  if (callee.type === AST_NODE_TYPES.Identifier) {
    return callee.name === "createOrcaRule";
  }
  return (
    callee.type === AST_NODE_TYPES.MemberExpression &&
    !callee.computed &&
    callee.property.type === AST_NODE_TYPES.Identifier &&
    callee.property.name === "createOrcaRule"
  );
}

function collectCreateOrcaRuleNames(ast: TSESTree.Program, target: Set<string>): void {
  walkAst(ast, (node) => {
    if (node.type !== AST_NODE_TYPES.CallExpression || !isCreateOrcaRuleCall(node)) {
      return;
    }
    const firstArg = node.arguments[0];
    if (firstArg === undefined || firstArg.type !== AST_NODE_TYPES.ObjectExpression) {
      return;
    }
    const nameValue = getObjectProperty(firstArg, "name");
    const ruleName = nameValue === null ? null : extractStaticString(nameValue);
    if (ruleName !== null && ruleName.length > 0) {
      target.add(ruleName);
    }
  });
}

function collectIndexRegisteredRuleNames(ast: TSESTree.Program, target: Set<string>): void {
  walkAst(ast, (node) => {
    if (
      node.type !== AST_NODE_TYPES.Property ||
      getObjectPropertyName(node) !== "rules" ||
      node.value.type !== AST_NODE_TYPES.ObjectExpression
    ) {
      return;
    }
    for (const prop of node.value.properties) {
      if (prop.type !== AST_NODE_TYPES.Property) continue;
      const keyName = getObjectPropertyName(prop);
      if (keyName !== null && keyName.length > 0) {
        target.add(keyName);
      }
    }
  });
}

function hasRawNewRuleTester(ast: TSESTree.Program): boolean {
  let found = false;
  walkAst(ast, (node) => {
    if (found || node.type !== AST_NODE_TYPES.NewExpression) return;
    const { callee } = node;
    const isDirect = callee.type === AST_NODE_TYPES.Identifier && callee.name === "RuleTester";
    const isMember =
      callee.type === AST_NODE_TYPES.MemberExpression &&
      !callee.computed &&
      callee.property.type === AST_NODE_TYPES.Identifier &&
      callee.property.name === "RuleTester";
    if (isDirect || isMember) {
      found = true;
    }
  });
  return found;
}

interface RuleTesterBindings {
  readonly directNames: ReadonlySet<string>;
  readonly namespaceNames: ReadonlySet<string>;
}

function isExpectedRuleTesterImport(
  sourceValue: string,
  testFilePath: string,
  expectedFixturePath: string,
): boolean {
  if (!sourceValue.startsWith(".")) {
    return false;
  }
  return resolve(dirname(testFilePath), sourceValue) === expectedFixturePath;
}

function collectRuleTesterImports(
  ast: TSESTree.Program,
  testFilePath: string,
  expectedFixturePath: string,
): RuleTesterBindings {
  const directNames = new Set<string>();
  const namespaceNames = new Set<string>();
  for (const stmt of ast.body) {
    if (
      stmt.type !== AST_NODE_TYPES.ImportDeclaration ||
      !isExpectedRuleTesterImport(stmt.source.value, testFilePath, expectedFixturePath)
    ) {
      continue;
    }
    for (const specifier of stmt.specifiers) {
      if (
        specifier.type === AST_NODE_TYPES.ImportSpecifier &&
        ((specifier.imported.type === AST_NODE_TYPES.Identifier &&
          specifier.imported.name === "runOrcaRuleTest") ||
          (specifier.imported.type === AST_NODE_TYPES.Literal &&
            specifier.imported.value === "runOrcaRuleTest"))
      ) {
        directNames.add(specifier.local.name);
      } else if (specifier.type === AST_NODE_TYPES.ImportNamespaceSpecifier) {
        namespaceNames.add(specifier.local.name);
      }
    }
  }
  return { directNames, namespaceNames };
}

function collectTopLevelStringConsts(ast: TSESTree.Program): ReadonlyMap<string, string> {
  const constants = new Map<string, string>();
  for (const stmt of ast.body) {
    const decl =
      stmt.type === AST_NODE_TYPES.ExportNamedDeclaration && stmt.declaration !== null
        ? stmt.declaration
        : stmt;
    if (decl.type !== AST_NODE_TYPES.VariableDeclaration || decl.kind !== "const") {
      continue;
    }
    for (const declarator of decl.declarations) {
      if (declarator.id.type !== AST_NODE_TYPES.Identifier || declarator.init === null) {
        continue;
      }
      const str = extractStaticString(declarator.init);
      if (str !== null) {
        constants.set(declarator.id.name, str);
      }
    }
  }
  return constants;
}

function isRunOrcaRuleTestCallee(
  callee: TSESTree.Expression,
  bindings: RuleTesterBindings,
): boolean {
  if (callee.type === AST_NODE_TYPES.Identifier) {
    return bindings.directNames.has(callee.name);
  }
  return (
    callee.type === AST_NODE_TYPES.MemberExpression &&
    !callee.computed &&
    callee.object.type === AST_NODE_TYPES.Identifier &&
    bindings.namespaceNames.has(callee.object.name) &&
    callee.property.type === AST_NODE_TYPES.Identifier &&
    callee.property.name === "runOrcaRuleTest"
  );
}

function collectManagedRulesInTestAst(
  ast: TSESTree.Program,
  testFilePath: string,
  expectedFixturePath: string,
  managed: Set<string>,
): void {
  const bindings = collectRuleTesterImports(ast, testFilePath, expectedFixturePath);
  if (bindings.directNames.size === 0 && bindings.namespaceNames.size === 0) {
    return;
  }
  const topConsts = collectTopLevelStringConsts(ast);
  for (const stmt of ast.body) {
    if (
      stmt.type !== AST_NODE_TYPES.ExpressionStatement ||
      stmt.expression.type !== AST_NODE_TYPES.CallExpression ||
      !isRunOrcaRuleTestCallee(stmt.expression.callee, bindings)
    ) {
      continue;
    }
    const firstArg = stmt.expression.arguments[0];
    if (firstArg === undefined || firstArg.type !== AST_NODE_TYPES.ObjectExpression) {
      continue;
    }
    const ruleNameNode = getObjectProperty(firstArg, "ruleName");
    if (ruleNameNode === null) continue;
    const direct = extractStaticString(ruleNameNode);
    const resolved =
      direct ??
      (ruleNameNode.type === AST_NODE_TYPES.Identifier
        ? (topConsts.get(ruleNameNode.name) ?? null)
        : null);
    if (resolved !== null && resolved.length > 0) {
      managed.add(resolved);
    }
  }
}

export function checkOrcaRuleTests(
  eslintRulesDir: string = DEFAULT_ESLINT_RULES_DIR,
): OrcaRuleAuditResult {
  const allFiles = collectTsFiles(eslintRulesDir);
  const expectedFixturePath = resolve(eslintRulesDir, "../testing/fixtures/rule-tester.ts");
  const discoveredSet = new Set<string>();
  const managedSet = new Set<string>();
  const rawTesterList: string[] = [];

  for (const relPath of allFiles) {
    const fullPath = join(eslintRulesDir, relPath);
    const ast = parseProgramAst(fullPath);
    if (relPath.endsWith(".test.ts")) {
      if (hasRawNewRuleTester(ast)) {
        rawTesterList.push(relPath);
      }
      collectManagedRulesInTestAst(ast, fullPath, expectedFixturePath, managedSet);
    } else {
      collectCreateOrcaRuleNames(ast, discoveredSet);
      if (relPath === "index.ts") {
        collectIndexRegisteredRuleNames(ast, discoveredSet);
      }
    }
  }

  const discoveredRules = [...discoveredSet].sort(compareCodeUnitOrder);
  const unmanagedRules = discoveredRules.filter((ruleName) => !managedSet.has(ruleName));
  const rawRuleTesterFiles = rawTesterList.sort(compareCodeUnitOrder);
  return { discoveredRules, unmanagedRules, rawRuleTesterFiles };
}
