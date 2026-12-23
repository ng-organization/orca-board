// Node-by-node comparison: every existing node must survive unchanged; additions are accepted
// only in the listed places. Anything else is reported as a difference.
import { childNode, childNodes, identifierName, isNode, isRecord, meaningfulKeys, staticKey, type AstNode } from "./pretests-fixture-compat-ast.ts";
import { compareLists, type CompareContext, type CompareEngine, type NodeComparer } from "./pretests-fixture-compat-context.ts";
import { compareFunctions, compareTypeMembers } from "./pretests-fixture-compat-functions.ts";
import { guardedSpreadProblem } from "./pretests-fixture-compat-guards.ts";
import { firstProblem, type Problem } from "./pretests-fixture-compat-inert.ts";
import { jsxChildren } from "./pretests-fixture-compat-jsx.ts";
import { isFunctionNode } from "./pretests-fixture-compat-names.ts";

/** Object and array literals in function bodies keep every item and may only gain guarded conditional spreads. */
function compareLiterals(listKey: string): NodeComparer {
  return (before, after, ctx) => {
    const lists = [before[listKey], after[listKey]];
    // Array holes are not nodes, so arrays containing them are compared as they are.
    if (!ctx.inBody || !lists.every((list) => Array.isArray(list) && list.every(isNode))) return compareFields(before, after, ctx);
    return compareLists(childNodes(before, listKey), childNodes(after, listKey), {
      match: (old, now) => compareNodes(old, now, ctx),
      insert: (added) => {
        const problem = guardedSpreadProblem(added, ctx.inputs, ctx.before);
        return problem === undefined ? undefined : `new or changed item "${staticKey(added) ?? added.type}" in an existing literal ${problem}`;
      },
      missing: (old) => `existing item "${staticKey(old) ?? old.type}" of a literal was removed, changed or moved`,
    });
  };
}

/** A type annotation may already let callers pass more than the function itself declares, so it gets no name. */
function compareDeclarators(before: AstNode, after: AstNode, ctx: CompareContext): Problem {
  const id = childNode(before, "id");
  const isPlainFunction = isFunctionNode(childNode(before, "init")) && childNode(id, "typeAnnotation") === undefined;
  return compareFields(before, after, { ...ctx, functionName: isPlainFunction ? identifierName(id) : undefined });
}

const compareJsx: NodeComparer = (before, after, ctx) =>
  compareFields(before, after, ctx, ["children"]) ?? compareValues(jsxChildren(before), jsxChildren(after), ctx, "children");

const COMPARERS: Readonly<Record<string, NodeComparer>> = {
  ObjectExpression: compareLiterals("properties"),
  ArrayExpression: compareLiterals("elements"),
  // The fallback of a destructured field is a default value, which must not change.
  AssignmentPattern: (before, after, ctx) => compareFields(before, after, { ...ctx, inBody: false }),
  TSTypeLiteral: compareTypeMembers("members"),
  TSInterfaceBody: compareTypeMembers("body"),
  VariableDeclarator: compareDeclarators,
  JSXElement: compareJsx,
  JSXFragment: compareJsx,
};

/** Compares two nodes; the functions they contain may be extended, everything else must be the same. */
function compareNodes(before: AstNode, after: AstNode, ctx: CompareContext): Problem {
  if (before.type !== after.type) return `existing ${before.type} was replaced by ${after.type}`;
  if (isFunctionNode(before) || before.type === "TSDeclareFunction" || before.type === "TSDeclareMethod") return compareFunctions(before, after, ctx);
  return (COMPARERS[before.type] ?? compareFields)(before, after, ctx);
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
