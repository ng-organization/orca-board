import { AST_NODE_TYPES, type TSESTree } from "@typescript-eslint/utils";
import { getObjectPropertyName, getStaticMemberName } from "../core/ast-nodes.ts";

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
