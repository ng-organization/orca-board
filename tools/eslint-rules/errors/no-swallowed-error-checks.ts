import { AST_NODE_TYPES, type TSESLint, type TSESTree } from "@typescript-eslint/utils";

export const SWALLOW_CALLBACK_NAMES: ReadonlySet<string> = new Set([
  "Boolean",
  "String",
  "Number",
  "noop",
]);

export function isEmptyOrSwallowExpr(expr: TSESTree.Expression | null): boolean {
  if (expr === null) {
    return true;
  }
  if (expr.type === AST_NODE_TYPES.Identifier) {
    return expr.name === "undefined";
  }
  if (expr.type === AST_NODE_TYPES.UnaryExpression) {
    return expr.operator === "void";
  }
  if (expr.type === AST_NODE_TYPES.Literal) {
    return (
      expr.value === null ||
      expr.value === false ||
      expr.value === true ||
      expr.value === 0 ||
      expr.value === ""
    );
  }
  if (expr.type === AST_NODE_TYPES.TemplateLiteral) {
    return (
      expr.expressions.length === 0 &&
      expr.quasis.every((quasi) => quasi.value.cooked === "")
    );
  }
  if (expr.type === AST_NODE_TYPES.ArrayExpression) {
    return expr.elements.length === 0;
  }
  if (expr.type === AST_NODE_TYPES.ObjectExpression) {
    return expr.properties.length === 0;
  }
  if (expr.type === AST_NODE_TYPES.CallExpression) {
    return isSwallowPromiseResolve(expr);
  }
  return false;
}

function isSwallowPromiseResolve(expr: TSESTree.CallExpression): boolean {
  const { callee, arguments: args } = expr;
  if (
    callee.type !== AST_NODE_TYPES.MemberExpression ||
    callee.computed ||
    callee.object.type !== AST_NODE_TYPES.Identifier ||
    callee.object.name !== "Promise" ||
    callee.property.type !== AST_NODE_TYPES.Identifier ||
    callee.property.name !== "resolve"
  ) {
    return false;
  }
  if (args.length === 0) {
    return true;
  }
  const first = args[0];
  if (first === undefined || first.type === AST_NODE_TYPES.SpreadElement) {
    return false;
  }
  return isEmptyOrSwallowExpr(first);
}

export function isNoopStatement(stmt: TSESTree.Statement): boolean {
  if (
    stmt.type === AST_NODE_TYPES.EmptyStatement ||
    stmt.type === AST_NODE_TYPES.BreakStatement ||
    stmt.type === AST_NODE_TYPES.ContinueStatement
  ) {
    return true;
  }
  if (stmt.type === AST_NODE_TYPES.BlockStatement) {
    return stmt.body.every(isNoopStatement);
  }
  if (stmt.type !== AST_NODE_TYPES.ExpressionStatement) {
    return false;
  }
  const expr = stmt.expression;
  if (expr.type === AST_NODE_TYPES.UnaryExpression && expr.operator === "void") {
    return true;
  }
  return expr.type === AST_NODE_TYPES.Identifier || expr.type === AST_NODE_TYPES.Literal;
}

export function isConsoleCallStatement(stmt: TSESTree.Statement): boolean {
  if (stmt.type !== AST_NODE_TYPES.ExpressionStatement) {
    return false;
  }
  const expr = stmt.expression;
  if (expr.type !== AST_NODE_TYPES.CallExpression) {
    return false;
  }
  const { callee } = expr;
  return (
    callee.type === AST_NODE_TYPES.MemberExpression &&
    callee.object.type === AST_NODE_TYPES.Identifier &&
    callee.object.name === "console"
  );
}

export function isFunctionPrototypeRef(node: TSESTree.CallExpressionArgument): boolean {
  return (
    node.type === AST_NODE_TYPES.MemberExpression &&
    !node.computed &&
    node.object.type === AST_NODE_TYPES.Identifier &&
    node.object.name === "Function" &&
    node.property.type === AST_NODE_TYPES.Identifier &&
    node.property.name === "prototype"
  );
}

function isMeaninglessIdentifierRef(id: TSESTree.Identifier | TSESTree.JSXIdentifier): boolean {
  const parent = id.parent;
  if (parent.type === AST_NODE_TYPES.UnaryExpression && parent.operator === "void") {
    return true;
  }
  return parent.type === AST_NODE_TYPES.ExpressionStatement && parent.expression === id;
}

export function hasMeaningfulErrorParamUsage(
  sourceCode: Readonly<TSESLint.SourceCode>,
  ownerNode: TSESTree.CatchClause | TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression,
): boolean {
  const variables = sourceCode.getDeclaredVariables(ownerNode);
  for (const variable of variables) {
    for (const ref of variable.references) {
      if (ref.isRead() && !isMeaninglessIdentifierRef(ref.identifier)) {
        return true;
      }
    }
  }
  return false;
}

export function getRejectedCallbackArg(
  node: TSESTree.CallExpression,
): { readonly kind: "catch" | "then"; readonly arg: TSESTree.CallExpressionArgument | undefined } | null {
  const { callee, arguments: args } = node;
  if (
    callee.type !== AST_NODE_TYPES.MemberExpression ||
    callee.computed ||
    callee.property.type !== AST_NODE_TYPES.Identifier
  ) {
    return null;
  }
  if (callee.property.name === "catch") {
    return { kind: "catch", arg: args[0] };
  }
  if (callee.property.name === "then" && args.length >= 2) {
    return { kind: "then", arg: args[1] };
  }
  return null;
}

export function isDirectRejectedHandler(
  node: TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression,
): boolean {
  const parent = node.parent;
  if (parent.type !== AST_NODE_TYPES.CallExpression) {
    return false;
  }
  const rejected = getRejectedCallbackArg(parent);
  return rejected !== null && rejected.arg === node;
}
