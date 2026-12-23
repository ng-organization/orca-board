// Node-by-node comparison: every existing node must survive unchanged; additions are accepted
// only in the listed places. Anything else is reported as a difference.
import { childNode, childNodes, identifierName, isNode, isRecord, meaningfulKeys, staticKey, type AstNode } from "./pretests-fixture-compat-ast.ts";
import { compareLists, nameProblem, type CompareContext, type CompareEngine, type NodeComparer } from "./pretests-fixture-compat-context.ts";
import { compareFunctions, compareTypeMembers } from "./pretests-fixture-compat-functions.ts";
import { guardedIfProblem } from "./pretests-fixture-compat-guards.ts";
import { firstProblem, newConstProblem, type Problem } from "./pretests-fixture-compat-inert.ts";
import { jsxChildren } from "./pretests-fixture-compat-jsx.ts";
import { compareArrays, compareObjectLiterals } from "./pretests-fixture-compat-literals.ts";
import { declaredNames, isFunctionNode } from "./pretests-fixture-compat-names.ts";

function newStatementProblem(added: AstNode, ctx: CompareContext): Problem {
  if (added.type === "IfStatement") return guardedIfProblem(added, ctx);
  if (added.type !== "VariableDeclaration") return `new ${added.type} in an existing function body`;
  const problem = nameProblem(declaredNames(added), ctx.before) ?? newConstProblem(added);
  return problem === undefined ? undefined : `new declaration in an existing function body: ${problem}`;
}

function compareStatements(before: readonly AstNode[], after: readonly AstNode[], ctx: CompareContext): Problem {
  return compareLists(before, after, {
    match: (old, now) => compareNodes(old, now, ctx),
    insert: (added, { difference }) => {
      const problem = newStatementProblem(added, ctx);
      // A statement reusing old names is the old one edited, so say what was edited.
      const isEdited = difference !== undefined && (added.type !== "VariableDeclaration" || nameProblem(declaredNames(added), ctx.before) !== undefined);
      return problem !== undefined && isEdited && added.type !== "IfStatement" ? difference : problem;
    },
    missing: (old) => `existing statement was removed, changed or moved (${old.type})`,
  });
}

/** The name a call chain starts from: `expect` for `expect(x).not.toBe`, `this` for `this.a.b`. */
function calleeRoot(callee: AstNode | undefined): string | undefined {
  if (callee === undefined) return undefined;
  if (callee.type === "ThisExpression") return "this";
  return identifierName(callee) ?? calleeRoot(childNode(callee, "object") ?? childNode(callee, "callee") ?? childNode(callee, "tag"));
}

/** These hand their argument straight back, so it goes wherever the call result goes. */
const PASS_THROUGH_ROOTS: ReadonlySet<string> = new Set(["Promise", "JSON"]);

/** Only code outside this file takes the argument as plain input; anything else may spread, keep or assert on it. */
function isArgumentFrozen(root: string | undefined, callee: AstNode | undefined, ctx: CompareContext): boolean {
  if (root === undefined) return true;
  if (PASS_THROUGH_ROOTS.has(root)) return ctx.frozen || ctx.module.bindings.has(root);
  const method = callee === undefined ? undefined : staticKey(callee, "property");
  const isLocal = method !== undefined && ctx.module.functions.has(method);
  return isLocal || !(root === "this" || ctx.module.imports.has(root));
}

function compareCalls(before: AstNode, after: AstNode, ctx: CompareContext): Problem {
  const callee = childNode(before, "callee");
  const root = calleeRoot(callee);
  const args: CompareContext = {
    ...ctx,
    inTestApi: ctx.inTestApi || (root !== undefined && ctx.testApi.all.has(root)),
    frozen: isArgumentFrozen(root, callee, ctx),
    inArgument: true,
  };
  return compareFields(before, after, ctx, ["arguments"]) ?? compareValues(before["arguments"], after["arguments"], args, "arguments");
}

function compareDeclarators(before: AstNode, after: AstNode, ctx: CompareContext): Problem {
  const id = childNode(before, "id");
  const name = identifierName(id);
  const isFunction = isFunctionNode(childNode(before, "init"));
  const init: CompareContext = {
    ...ctx,
    frozen: !isFunction || name === undefined || ctx.module.used.has(name),
    // A type annotation may already let callers pass more than the function itself declares.
    functionName: isFunction && childNode(id, "typeAnnotation") === undefined ? name : undefined,
  };
  return compareFields(before, after, ctx, ["init"]) ?? compareValues(before["init"], after["init"], init, "init");
}

const compareFrozen: NodeComparer = (before, after, ctx) => compareFields(before, after, { ...ctx, frozen: true });

const COMPARERS: Readonly<Record<string, NodeComparer>> = {
  BlockStatement: (before, after, ctx) => ctx.inBody
    ? compareFields(before, after, ctx, ["body"]) ?? compareStatements(childNodes(before, "body"), childNodes(after, "body"), ctx)
    : compareFields(before, after, ctx),
  SwitchCase: (before, after, ctx) => ctx.inBody
    ? compareFields(before, after, ctx, ["consequent"]) ?? compareStatements(childNodes(before, "consequent"), childNodes(after, "consequent"), ctx)
    : compareFields(before, after, ctx),
  ObjectExpression: (before, after, ctx) => (ctx.inBody ? compareObjectLiterals(before, after, ctx) : compareFields(before, after, ctx)),
  ArrayExpression: (before, after, ctx) => (ctx.inBody ? compareArrays(before, after, ctx) : compareFields(before, after, ctx)),
  // The fallback of a destructured field is a default value, which must not change.
  AssignmentPattern: (before, after, ctx) => compareFields(before, after, { ...ctx, inBody: false }),
  TSTypeLiteral: compareTypeMembers("members"),
  TSInterfaceBody: compareTypeMembers("body"),
  CallExpression: compareCalls,
  OptionalCallExpression: compareCalls,
  NewExpression: compareCalls,
  VariableDeclarator: compareDeclarators,
  AssignmentExpression: compareFrozen,
  SpreadElement: compareFrozen,
  JSXSpreadAttribute: compareFrozen,
  JSXExpressionContainer: (before, after, ctx) => compareFields(before, after, { ...ctx, inArgument: true, frozen: true }),
  JSXElement: (before, after, ctx) => compareFields(before, after, ctx, ["children"]) ?? compareValues(jsxChildren(before), jsxChildren(after), ctx, "children"),
  JSXFragment: (before, after, ctx) => compareFields(before, after, ctx, ["children"]) ?? compareValues(jsxChildren(before), jsxChildren(after), ctx, "children"),
};

/** Compares two nodes; the functions they contain may be extended, everything else must be the same. */
function compareNodes(before: AstNode, after: AstNode, ctx: CompareContext): Problem {
  if (before.type !== after.type) return `existing ${before.type} was replaced by ${after.type}`;
  if (isFunctionNode(before) || before.type === "TSDeclareFunction" || before.type === "TSDeclareMethod") return compareFunctions(before, after, ctx);
  const comparer = COMPARERS[before.type] ?? compareFields;
  return comparer(before, after, ctx);
}

function compareFields(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
  ctx: CompareContext,
  skip: readonly string[] = [],
): Problem {
  const keys = [...new Set([...meaningfulKeys(before), ...meaningfulKeys(after)])].filter((key) => !skip.includes(key));
  const where = isNode(before) ? before.type : "";
  return firstProblem(keys, (key) => compareValues(before[key], after[key], ctx, `${where}.${key}`));
}

/** A record holding only punctuation bookkeeping, such as a trailing comma, is as good as none. */
function isBlank(value: unknown): boolean {
  return (value ?? null) === null || (isRecord(value) && meaningfulKeys(value).length === 0);
}

function compareValues(before: unknown, after: unknown, ctx: CompareContext, where: string): Problem {
  if (isBlank(before) && isBlank(after)) return undefined;
  if (isNode(before) && isNode(after)) return compareNodes(before, after, ctx);
  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length !== after.length) return `existing code changed (${where} has ${String(after.length)} items instead of ${String(before.length)})`;
    return firstProblem([...before.keys()], (index) => compareValues(before[index], after[index], ctx, where));
  }
  if (isRecord(before) && isRecord(after)) return compareFields(before, after, ctx);
  return before === after ? undefined : `existing code changed (${where})`;
}

export const COMPARE_ENGINE: CompareEngine = { nodes: compareNodes, fields: compareFields, values: compareValues };
