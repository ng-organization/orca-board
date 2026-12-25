import { AST_NODE_TYPES, type TSESLint, type TSESTree } from "@typescript-eslint/utils";

export const SWALLOW_CALLBACK_NAMES: ReadonlySet<string> = new Set([
  "Boolean",
  "String",
  "Number",
  "noop",
]);

const REASON_PROPERTY_NAMES: ReadonlySet<string> = new Set(["reason", "kind", "code"]);

function unwrapTypeWrapper(expr: TSESTree.Expression): TSESTree.Expression {
  let current = expr;
  while (
    current.type === AST_NODE_TYPES.TSAsExpression ||
    current.type === AST_NODE_TYPES.TSSatisfiesExpression
  ) {
    current = current.expression;
  }
  return current;
}

export function isEmptyOrSwallowExpr(rawExpr: TSESTree.Expression | null): boolean {
  if (rawExpr === null) return true;
  const expr = unwrapTypeWrapper(rawExpr);
  if (expr.type === AST_NODE_TYPES.Identifier) return expr.name === "undefined";
  if (expr.type === AST_NODE_TYPES.UnaryExpression) return expr.operator === "void";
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
  if (expr.type === AST_NODE_TYPES.ArrayExpression) return expr.elements.length === 0;
  if (expr.type === AST_NODE_TYPES.ObjectExpression) return expr.properties.length === 0;
  if (expr.type === AST_NODE_TYPES.CallExpression) return isSwallowPromiseResolve(expr);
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
  if (args.length === 0) return true;
  const first = args[0];
  if (first === undefined || first.type === AST_NODE_TYPES.SpreadElement) return false;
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
  if (stmt.type === AST_NODE_TYPES.BlockStatement) return stmt.body.every(isNoopStatement);
  if (stmt.type !== AST_NODE_TYPES.ExpressionStatement) return false;
  const expr = stmt.expression;
  if (expr.type === AST_NODE_TYPES.UnaryExpression && expr.operator === "void") return true;
  return expr.type === AST_NODE_TYPES.Identifier || expr.type === AST_NODE_TYPES.Literal;
}

export function isConsoleCallStatement(stmt: TSESTree.Statement): boolean {
  if (stmt.type !== AST_NODE_TYPES.ExpressionStatement) return false;
  const expr = stmt.expression;
  if (expr.type !== AST_NODE_TYPES.CallExpression) return false;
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
  if (parent.type === AST_NODE_TYPES.UnaryExpression && parent.operator === "void") return true;
  return parent.type === AST_NODE_TYPES.ExpressionStatement && parent.expression === id;
}

export function hasMeaningfulErrorParamUsage(
  sourceCode: Readonly<TSESLint.SourceCode>,
  ownerNode: TSESTree.CatchClause | TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression,
): boolean {
  const variables = sourceCode.getDeclaredVariables(ownerNode);
  for (const variable of variables) {
    for (const ref of variable.references) {
      if (ref.isRead() && !isMeaninglessIdentifierRef(ref.identifier)) return true;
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
  if (callee.property.name === "catch") return { kind: "catch", arg: args[0] };
  if (callee.property.name === "then" && args.length >= 2) return { kind: "then", arg: args[1] };
  return null;
}

export function getEnclosingRejectedCall(
  node: TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression,
): TSESTree.CallExpression | null {
  const parent = node.parent;
  if (parent.type !== AST_NODE_TYPES.CallExpression) return null;
  const rejected = getRejectedCallbackArg(parent);
  return rejected !== null && rejected.arg === node ? parent : null;
}

function unwrapPropertyValue(value: TSESTree.Property["value"]): TSESTree.Property["value"] {
  if (
    value.type === AST_NODE_TYPES.TSAsExpression ||
    value.type === AST_NODE_TYPES.TSSatisfiesExpression
  ) {
    return unwrapTypeWrapper(value.expression);
  }
  return value;
}

function getStaticPropertyKeyName(key: TSESTree.PropertyName): string | null {
  if (key.type === AST_NODE_TYPES.Identifier) return key.name;
  if (key.type === AST_NODE_TYPES.Literal && typeof key.value === "string") return key.value;
  return null;
}

function isValidReasonValue(rawValue: TSESTree.Property["value"]): boolean {
  const value = unwrapPropertyValue(rawValue);
  if (value.type === AST_NODE_TYPES.Literal) {
    return typeof value.value === "string" && value.value.length > 0;
  }
  if (value.type === AST_NODE_TYPES.Identifier) return value.name !== "undefined";
  return value.type === AST_NODE_TYPES.MemberExpression && !value.optional;
}

function getReasonPropertyName(prop: TSESTree.ObjectLiteralElement): string | null {
  if (
    prop.type !== AST_NODE_TYPES.Property ||
    prop.computed ||
    prop.kind !== "init" ||
    prop.method
  ) {
    return null;
  }
  const keyName = getStaticPropertyKeyName(prop.key);
  if (keyName === null || !REASON_PROPERTY_NAMES.has(keyName) || !isValidReasonValue(prop.value)) {
    return null;
  }
  return keyName;
}

function mayOverwriteReasonKey(prop: TSESTree.ObjectLiteralElement, reasonKey: string): boolean {
  if (prop.type === AST_NODE_TYPES.SpreadElement) return true;
  if (prop.computed) return true;
  return getStaticPropertyKeyName(prop.key) === reasonKey;
}

export function isReasonedReturnExpr(expr: TSESTree.Expression | null): boolean {
  if (expr === null) return false;
  const unwrapped = unwrapTypeWrapper(expr);
  if (unwrapped.type !== AST_NODE_TYPES.ObjectExpression) return false;
  const { properties } = unwrapped;
  let lastReasonIndex = -1;
  let lastReasonKey: string | null = null;
  for (let idx = 0; idx < properties.length; idx += 1) {
    const prop = properties[idx];
    if (prop === undefined) continue;
    const reasonKey = getReasonPropertyName(prop);
    if (reasonKey !== null) {
      lastReasonIndex = idx;
      lastReasonKey = reasonKey;
    }
  }
  if (lastReasonIndex === -1 || lastReasonKey === null) return false;
  for (let idx = lastReasonIndex + 1; idx < properties.length; idx += 1) {
    const prop = properties[idx];
    if (prop !== undefined && mayOverwriteReasonKey(prop, lastReasonKey)) {
      return false;
    }
  }
  return true;
}

function stmtHasUnnestedBreak(stmt: TSESTree.Statement): boolean {
  if (stmt.type === AST_NODE_TYPES.BreakStatement) return true;
  if (stmt.type === AST_NODE_TYPES.LabeledStatement) return stmtHasUnnestedBreak(stmt.body);
  if (stmt.type === AST_NODE_TYPES.BlockStatement) return stmt.body.some(stmtHasUnnestedBreak);
  if (stmt.type === AST_NODE_TYPES.IfStatement) {
    return (
      stmtHasUnnestedBreak(stmt.consequent) ||
      (stmt.alternate !== null && stmtHasUnnestedBreak(stmt.alternate))
    );
  }
  if (stmt.type === AST_NODE_TYPES.TryStatement) {
    return (
      stmtHasUnnestedBreak(stmt.block) ||
      (stmt.handler !== null && stmtHasUnnestedBreak(stmt.handler.body)) ||
      (stmt.finalizer !== null && stmtHasUnnestedBreak(stmt.finalizer))
    );
  }
  return false;
}

function switchAlwaysTerminates(stmt: TSESTree.SwitchStatement): boolean {
  if (!stmt.cases.some((switchCase) => switchCase.test === null)) return false;
  for (let idx = 0; idx < stmt.cases.length; idx += 1) {
    const switchCase = stmt.cases[idx];
    if (switchCase === undefined) return false;
    if (switchCase.consequent.length === 0) {
      if (idx === stmt.cases.length - 1) return false;
      continue;
    }
    if (
      switchCase.consequent.some(stmtHasUnnestedBreak) ||
      !switchCase.consequent.some(statementAlwaysTerminates)
    ) {
      return false;
    }
  }
  return true;
}

export function statementAlwaysTerminates(stmt: TSESTree.Statement): boolean {
  if (
    stmt.type === AST_NODE_TYPES.ReturnStatement ||
    stmt.type === AST_NODE_TYPES.ThrowStatement
  ) {
    return true;
  }
  if (stmt.type === AST_NODE_TYPES.BlockStatement) {
    return stmt.body.some(statementAlwaysTerminates);
  }
  if (stmt.type === AST_NODE_TYPES.IfStatement) {
    return (
      stmt.alternate !== null &&
      statementAlwaysTerminates(stmt.consequent) &&
      statementAlwaysTerminates(stmt.alternate)
    );
  }
  if (stmt.type === AST_NODE_TYPES.SwitchStatement) return switchAlwaysTerminates(stmt);
  if (stmt.type === AST_NODE_TYPES.TryStatement) {
    if (stmt.finalizer !== null && statementAlwaysTerminates(stmt.finalizer)) return true;
    return (
      statementAlwaysTerminates(stmt.block) &&
      (stmt.handler === null || statementAlwaysTerminates(stmt.handler.body))
    );
  }
  return false;
}
