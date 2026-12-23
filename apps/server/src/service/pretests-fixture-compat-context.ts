// Shared vocabulary of the shared-fixture comparison: its context and the "old items survive in order" rule.
import { isNode, meaningfulKeys, type AstNode } from "./pretests-fixture-compat-ast.ts";
import type { CallerFacts, TypeTables } from "./pretests-fixture-compat-guards.ts";
import type { Problem } from "./pretests-fixture-compat-inert.ts";
import { isFunctionNode, type NameFacts } from "./pretests-fixture-compat-names.ts";

export type NodeComparer = (before: AstNode, after: AstNode, ctx: CompareContext) => Problem;

/** The recursive comparison, carried in the context so the special cases do not import it back. */
export interface CompareEngine {
  readonly nodes: NodeComparer;
  readonly fields: (before: AstNode, after: AstNode, ctx: CompareContext, skip?: readonly string[]) => Problem;
  readonly values: (before: unknown, after: unknown, ctx: CompareContext, where: string) => Problem;
}

export interface CompareContext {
  readonly types: TypeTables;
  readonly engine: CompareEngine;
  /** Names in the whole file before the change. */
  readonly module: NameFacts;
  /** Names in the enclosing top-level statement, before and after. */
  readonly before: NameFacts;
  readonly after: NameFacts;
  readonly assertions: AssertionFacts;
  readonly facts: CallerFacts;
  /** New parameters whose value for earlier callers cannot carry new code. */
  readonly plainParams: ReadonlySet<string>;
  readonly inBody: boolean;
  readonly inAssertion: boolean;
  /** Inside an argument of a call, where new callbacks could be invoked by the callee. */
  readonly inArgument: boolean;
  /** Name through which the function being compared is called, when it has one. */
  readonly functionName: string | undefined;
}

export interface AssertionFacts {
  /** Names that start an assertion, such as `expect`. */
  readonly roots: ReadonlySet<string>;
  /** Local values handed to an assertion. */
  readonly operands: ReadonlySet<string>;
}

interface InsertionPoint {
  /** How many old items have been found before this one. */
  readonly matched: number;
  /** How the item deviates from the old item expected next, when both have the same shape. */
  readonly difference: Problem;
}

interface ListRules {
  readonly match: (before: AstNode, after: AstNode) => Problem;
  readonly insert: (added: AstNode, at: InsertionPoint) => Problem;
  readonly missing: (before: AstNode) => string;
}

/** The old items must all appear in the new list, in order; every other item must be an accepted addition. */
export function compareLists(before: readonly AstNode[], after: readonly AstNode[], rules: ListRules): Problem {
  let matched = 0;
  for (const item of after) {
    const expected = before[matched];
    const difference = expected === undefined ? undefined : rules.match(expected, item);
    if (expected !== undefined && difference === undefined) {
      matched += 1;
      continue;
    }
    const problem = rules.insert(item, { matched, difference: expected?.type === item.type ? difference : undefined });
    if (problem !== undefined) return problem;
  }
  const missing = before[matched];
  return missing === undefined ? undefined : rules.missing(missing);
}

export function nameProblem(names: readonly string[], used: NameFacts): Problem {
  const clash = names.find((name) => name === "undefined" || used.mentioned.has(name));
  return clash === undefined ? undefined : `new name "${clash}" is already used by existing code`;
}

/** A function newly handed to an existing call could be invoked right away by the callee. */
export function carriesNewCode(node: AstNode, ctx: CompareContext): boolean {
  if (isFunctionNode(node) || node.type === "ClassExpression") return true;
  if (node.type === "Identifier") {
    const name = String(node["name"]);
    if (name === "undefined" || ctx.plainParams.has(name)) return false;
    return !ctx.module.mentioned.has(name) || ctx.module.callables.has(name);
  }
  return meaningfulKeys(node).some((key) => {
    if (key === "typeAnnotation" || (node["computed"] !== true && (key === "key" || key === "property"))) return false;
    const value = node[key];
    return (Array.isArray(value) ? value : [value]).some((child) => isNode(child) && carriesNewCode(child, ctx));
  });
}
