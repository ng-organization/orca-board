// Object and array literals inside existing function bodies: which additions keep the old result intact.
import { childNode, childNodes, isNode, staticKey, type AstNode } from "./pretests-fixture-compat-ast.ts";
import { carriesNewCode, compareLists, type CompareContext } from "./pretests-fixture-compat-context.ts";
import { guardedSpreadProblem, isAbsentInput, markUnreached } from "./pretests-fixture-compat-guards.ts";
import { newPropertyProblem, type Problem } from "./pretests-fixture-compat-inert.ts";

/** Keys an existing spread may write; undefined when the source does not show them all. */
function spreadKeys(node: AstNode | undefined): readonly string[] | undefined {
  if (node?.type === "ConditionalExpression") {
    const parts = [spreadKeys(childNode(node, "consequent")), spreadKeys(childNode(node, "alternate"))];
    return parts.includes(undefined) ? undefined : parts.flatMap((part) => part ?? []);
  }
  return node?.type === "ObjectExpression" ? literalKeys(childNodes(node, "properties")) : undefined;
}

/** Keys the listed properties may write; undefined when some of them are unknown. */
export function literalKeys(properties: readonly AstNode[]): readonly string[] | undefined {
  const keys: string[] = [];
  for (const property of properties) {
    const own = property.type === "SpreadElement" ? spreadKeys(childNode(property, "argument")) : [staticKey(property)];
    for (const key of own ?? [undefined]) {
      if (key === undefined || key === "__proto__") return undefined;
      keys.push(key);
    }
  }
  return keys;
}

export function compareObjectLiterals(before: AstNode, after: AstNode, ctx: CompareContext): Problem {
  const oldItems = childNodes(before, "properties");
  const added = new Set<string>();
  const insertProperty = (property: AstNode, matched: number): Problem => {
    if (property.type === "SpreadElement") return guardedSpreadProblem(property, ctx);
    if (ctx.inTestApi) return "new property changes what the test runner is given";
    const key = staticKey(property);
    if (key === undefined) return "new property has a computed name";
    const isPassedOn = isAbsentInput(childNode(property, "value"), ctx);
    if (ctx.frozen && (!isPassedOn || ctx.module.keys.has(key))) return `new property "${key}" is added to an object that existing code stores, spreads or hands on`;
    if (isPassedOn) markUnreached(property, ctx);
    if (literalKeys(oldItems.slice(0, matched)) === undefined) return `new property "${key}" may overwrite values spread in before it`;
    const existing = oldItems.flatMap((item) => literalKeys([item]) ?? []);
    if (existing.includes(key) || added.has(key)) return `new property "${key}" repeats an existing one`;
    if (oldItems.some((item) => staticKey(item) === "__proto__")) return `new property "${key}" may hide an inherited one`;
    added.add(key);
    const problem = newPropertyProblem(property);
    if (problem !== undefined) return `new property "${key}" ${problem}`;
    return ctx.inArgument && carriesNewCode(property, ctx) ? `new property "${key}" hands new code to an existing call` : undefined;
  };
  return compareLists(oldItems, childNodes(after, "properties"), {
    match: (old, now) => ctx.engine.nodes(old, now, ctx),
    insert: (property, { matched }) => insertProperty(property, matched),
    missing: (old) => `existing property was removed, changed or moved (${staticKey(old) ?? old.type})`,
  });
}

function hasHoles(array: AstNode): boolean {
  const elements = array["elements"];
  return !Array.isArray(elements) || !elements.every(isNode);
}

export function compareArrays(before: AstNode, after: AstNode, ctx: CompareContext): Problem {
  // Holes are not nodes, so arrays containing them are compared as they are.
  if (hasHoles(before) || hasHoles(after)) return ctx.engine.fields(before, after, ctx);
  return compareLists(childNodes(before, "elements"), childNodes(after, "elements"), {
    match: (old, now) => ctx.engine.nodes(old, now, ctx),
    insert: (added) => (added.type === "SpreadElement" ? guardedSpreadProblem(added, ctx) : "new array element"),
    missing: (old) => `existing array element was removed, changed or moved (${old.type})`,
  });
}
