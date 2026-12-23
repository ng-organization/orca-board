import { AST_NODE_TYPES, type TSESTree } from "@typescript-eslint/utils";
import { extractStaticString, getObjectPropertyName, getStaticMemberName } from "../core/ast-nodes.ts";

/** 成员名、数组下标，或 ANY_KEY（循环变量、动态下标：任意一个元素）。 */
export type OriginKey = string;
export const ANY_KEY = "*";

export type FunctionNode =
  | TSESTree.ArrowFunctionExpression
  | TSESTree.FunctionDeclaration
  | TSESTree.FunctionExpression;

export function isFunctionNode(node: TSESTree.Node): node is FunctionNode {
  return (
    node.type === AST_NODE_TYPES.ArrowFunctionExpression ||
    node.type === AST_NODE_TYPES.FunctionDeclaration ||
    node.type === AST_NODE_TYPES.FunctionExpression
  );
}

export function memberKey(node: TSESTree.MemberExpression): OriginKey {
  const name = getStaticMemberName(node);
  if (name !== null) return name;
  return node.property.type === AST_NODE_TYPES.Literal ? String(node.property.value) : ANY_KEY;
}

export function unwrap(node: TSESTree.Node): TSESTree.Node {
  if (node.type === AST_NODE_TYPES.AwaitExpression) return unwrap(node.argument);
  if (node.type === AST_NODE_TYPES.AssignmentExpression) return node.operator === "=" ? unwrap(node.right) : node;
  if (
    node.type === AST_NODE_TYPES.TSAsExpression ||
    node.type === AST_NODE_TYPES.TSSatisfiesExpression ||
    node.type === AST_NODE_TYPES.TSNonNullExpression ||
    node.type === AST_NODE_TYPES.TSTypeAssertion ||
    node.type === AST_NODE_TYPES.TSInstantiationExpression ||
    node.type === AST_NODE_TYPES.ChainExpression
  ) {
    return unwrap(node.expression);
  }
  return node;
}

/** 解构写法的下一层：每个子模式，和从外层走进去要经过的成员名（剩余参数不多走一层）。 */
function childPatterns(pattern: TSESTree.Node): readonly (readonly [TSESTree.Node, readonly OriginKey[]])[] {
  if (pattern.type === AST_NODE_TYPES.AssignmentPattern) return [[pattern.left, []]];
  if (pattern.type === AST_NODE_TYPES.RestElement) return [[pattern.argument, []]];
  if (pattern.type === AST_NODE_TYPES.ArrayPattern) {
    return pattern.elements.flatMap((element, index) => {
      if (element === null) return [];
      return [[element, element.type === AST_NODE_TYPES.RestElement ? [] : [String(index)]] as const];
    });
  }
  if (pattern.type !== AST_NODE_TYPES.ObjectPattern) return [];
  return pattern.properties.map((property) =>
    property.type === AST_NODE_TYPES.RestElement
      ? ([property, []] as const)
      : ([property.value, [getObjectPropertyName(property) ?? ANY_KEY]] as const),
  );
}

/** 解构写法里，从整个值走到某个名字要经过的成员名；走不到时给 null。 */
export function patternKeys(pattern: TSESTree.Node, target: TSESTree.Node): readonly OriginKey[] | null {
  if (pattern === target) return [];
  for (const [child, keys] of childPatterns(pattern)) {
    const rest = patternKeys(child, target);
    if (rest !== null) return [...keys, ...rest];
  }
  return null;
}

/** 解构里给的默认值（`{ file = "x.ts" }`、`(file = "x.ts")`）。 */
export function patternDefault(target: TSESTree.Node): TSESTree.Node | null {
  const parent = target.parent;
  return parent?.type === AST_NODE_TYPES.AssignmentPattern && parent.left === target ? parent.right : null;
}

export function isEmptyPlaceholder(node: TSESTree.Node): boolean {
  if (node.type === AST_NODE_TYPES.Literal) return node.value === "" || node.value === null;
  return node.type === AST_NODE_TYPES.Identifier && node.name === "undefined";
}

export function isEmptyArray(node: TSESTree.Node): boolean {
  return node.type === AST_NODE_TYPES.ArrayExpression && node.elements.length === 0;
}

export function isExported(fn: TSESTree.Node): boolean {
  const statement = fn.type === AST_NODE_TYPES.FunctionDeclaration ? fn : fn.parent?.parent;
  const parentType = statement?.parent?.type;
  return parentType === AST_NODE_TYPES.ExportNamedDeclaration || parentType === AST_NODE_TYPES.ExportDefaultDeclaration;
}

export function returnedExpressions(fn: FunctionNode): readonly TSESTree.Node[] {
  if (fn.body.type !== AST_NODE_TYPES.BlockStatement) return [fn.body];
  const found: TSESTree.Node[] = [];
  const visit = (statement: TSESTree.Node): void => {
    if (statement.type === AST_NODE_TYPES.ReturnStatement) {
      if (statement.argument !== null) found.push(statement.argument);
      return;
    }
    for (const child of childStatements(statement)) visit(child);
  };
  visit(fn.body);
  return found;
}

function childStatements(node: TSESTree.Node): readonly TSESTree.Node[] {
  if (node.type === AST_NODE_TYPES.BlockStatement) return node.body;
  if (node.type === AST_NODE_TYPES.IfStatement) {
    return node.alternate === null ? [node.consequent] : [node.consequent, node.alternate];
  }
  if (node.type === AST_NODE_TYPES.TryStatement) {
    return [node.block, node.handler?.body, node.finalizer].filter((part) => part !== undefined && part !== null);
  }
  if (node.type === AST_NODE_TYPES.SwitchStatement) return node.cases.flatMap((entry) => entry.consequent);
  if (
    node.type === AST_NODE_TYPES.ForStatement ||
    node.type === AST_NODE_TYPES.ForOfStatement ||
    node.type === AST_NODE_TYPES.ForInStatement ||
    node.type === AST_NODE_TYPES.WhileStatement ||
    node.type === AST_NODE_TYPES.DoWhileStatement ||
    node.type === AST_NODE_TYPES.LabeledStatement
  ) {
    return [node.body];
  }
  return [];
}

/** 结尾是源码扩展名，或只写了半截、前面接上别的就可能是（`"ts"`、`".test.ts"`）。 */
function mayEndLikeSource(text: string): boolean {
  return /\.tsx?$/iu.test(text) || [".ts", ".tsx"].some((ext) => ext.endsWith(text.toLowerCase()));
}

interface EndingCheck {
  /** 被检查的是参数本身（空），还是它的哪个成员（`entry.name` 是 ["name"]）。 */
  readonly keys: readonly OriginKey[];
  readonly ending: string;
  readonly isNegated: boolean;
}

/** `file.endsWith(".md")`、`entry.name.endsWith(".md")`；不是这种写法给 null。 */
function toEndingCheck(node: TSESTree.Node, param: string): EndingCheck | null {
  if (node.type !== AST_NODE_TYPES.CallExpression || node.arguments.length !== 1) return null;
  const { callee, arguments: [literal] } = node;
  if (callee.type !== AST_NODE_TYPES.MemberExpression || getStaticMemberName(callee) !== "endsWith") return null;
  const ending = literal === undefined ? null : extractStaticString(literal);
  const keys: OriginKey[] = [];
  let receiver = unwrap(callee.object);
  while (receiver.type === AST_NODE_TYPES.MemberExpression) {
    keys.unshift(memberKey(receiver));
    receiver = unwrap(receiver.object);
  }
  const isParam = receiver.type === AST_NODE_TYPES.Identifier && receiver.name === param;
  return ending !== null && isParam && !keys.includes(ANY_KEY) ? { keys, ending, isNegated: false } : null;
}

/** 条件里每个 endsWith 检查，不管是不是必须成立；用来看有没有提到源码扩展名。 */
function allEndingChecks(node: TSESTree.Node, param: string): readonly EndingCheck[] {
  if (node.type === AST_NODE_TYPES.LogicalExpression) {
    return [...allEndingChecks(node.left, param), ...allEndingChecks(node.right, param)];
  }
  if (node.type === AST_NODE_TYPES.UnaryExpression) {
    return allEndingChecks(node.argument, param).map((check) => ({ ...check, isNegated: !check.isNegated }));
  }
  const check = toEndingCheck(node, param);
  return check === null ? [] : [check];
}

/** 必须全都成立的条件：`a && b` 拆开，别的原样留着（`||`、取反里的不算必须成立）。 */
function requiredConditions(node: TSESTree.Node): readonly TSESTree.Node[] {
  return node.type === AST_NODE_TYPES.LogicalExpression && node.operator === "&&"
    ? [...requiredConditions(node.left), ...requiredConditions(node.right)]
    : [node];
}

/**
 * `.filter`、`.find` 的回调写明了挑出来的元素（或它的 keys 成员）以什么结尾；看不出来给 null。
 * 非源码扩展名要必须成立、回调里又没提到源码扩展名才算；源码扩展名只要正面提到就算（可能挑中源码）。
 * 只认直接写在调用里、整个就是一个条件的回调。
 */
export function pickedEnding(callback: TSESTree.Node | undefined, keys: readonly OriginKey[]): string | null {
  if (callback === undefined || !isFunctionNode(callback)) return null;
  const [param] = callback.params;
  if (param?.type !== AST_NODE_TYPES.Identifier) return null;
  const [statement] = callback.body.type === AST_NODE_TYPES.BlockStatement ? callback.body.body : [];
  const returned = statement?.type === AST_NODE_TYPES.ReturnStatement ? statement.argument : null;
  const condition = callback.body.type === AST_NODE_TYPES.BlockStatement ? returned : callback.body;
  if (condition === null) return null;
  const isSameMember = (check: EndingCheck | null): boolean => check?.keys.join("|") === keys.join("|");
  const sourceChecks = allEndingChecks(condition, param.name).filter((check) => mayEndLikeSource(check.ending));
  if (sourceChecks.length > 0) {
    return sourceChecks.find((check) => !check.isNegated && isSameMember(check))?.ending ?? null;
  }
  const required = requiredConditions(condition).map((part) => toEndingCheck(part, param.name));
  return required.find(isSameMember)?.ending ?? null;
}
