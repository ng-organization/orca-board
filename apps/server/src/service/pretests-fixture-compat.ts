// Shared test fixtures may grow after the pre-written tests were committed, but only by additions that
// cannot change what those tests check (ADR 0024, #1223). Pure functions, no other backend module needed.
import { childNode, childNodes, parseFixture, walkAst, type AstNode, type ParsedFixture } from "./pretests-fixture-compat-ast.ts";
import { COMPARE_ENGINE, isAssertionCall } from "./pretests-fixture-compat-compare.ts";
import { compareLists, nameProblem, type AssertionFacts, type CompareContext } from "./pretests-fixture-compat-context.ts";
import { NO_CALLER_FACTS, collectTypes, type TypeTables } from "./pretests-fixture-compat-guards.ts";
import { classProblem, firstProblem, inertProblem, newConstProblem, type Problem } from "./pretests-fixture-compat-inert.ts";
import { collectNames, declaredNames, type NameFacts } from "./pretests-fixture-compat-names.ts";

export interface FixtureCompatInput {
  /** Only its extension matters: `.ts` and `.tsx` use different grammars. */
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

export type FixtureCompatResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

interface ModuleFacts {
  readonly statements: readonly AstNode[];
  readonly names: NameFacts;
  readonly types: TypeTables;
  readonly assertionRoots: ReadonlySet<string>;
  /** `export * from` hides which names are already exported. */
  readonly reexportsAll: boolean;
}

const ASSERT_MODULE_PATTERN = /^(?:node:)?assert(?:\/strict)?$/u;
const VITEST_ASSERTIONS: ReadonlySet<string> = new Set(["expect", "assert", "expectTypeOf", "assertType", "should", "chai"]);

function nameText(node: AstNode | undefined): string {
  const text = node?.["name"] ?? node?.["value"];
  return typeof text === "string" ? text : "default";
}

/** The declaration under an `export`, or the statement itself. */
function unwrapExport(statement: AstNode): AstNode {
  return childNode(statement, "declaration") ?? statement;
}

function namesOf(statement: AstNode): readonly string[] {
  return declaredNames(unwrapExport(statement));
}

function calleePath(node: AstNode | undefined): string {
  if (node === undefined) return "";
  if (node.type === "Identifier") return nameText(node);
  const owner = calleePath(childNode(node, "object") ?? childNode(node, "callee") ?? childNode(node, "argument"));
  const property = childNode(node, "property");
  return property?.type === "Identifier" ? `${owner}.${nameText(property)}` : owner;
}

function describeStatement(statement: AstNode): string {
  const names = namesOf(statement);
  if (statement.type === "ImportDeclaration") return `import from "${nameText(childNode(statement, "source"))}" (${names.join(", ")})`;
  if (names.length > 0) return names.join(", ");
  const call = calleePath(childNode(statement, "expression"));
  return call.length > 0 ? `top-level ${call}(...)` : `top-level ${statement.type}`;
}

function assertionRootsOf(statements: readonly AstNode[]): ReadonlySet<string> {
  const roots = new Set(["expect", "assert"]);
  for (const statement of statements) {
    const source = nameText(childNode(statement, "source"));
    for (const specifier of childNodes(statement, "specifiers")) {
      const local = childNode(specifier, "local");
      const isAssertion = ASSERT_MODULE_PATTERN.test(source) || (source === "vitest" && VITEST_ASSERTIONS.has(nameText(childNode(specifier, "imported"))));
      if (statement.type === "ImportDeclaration" && isAssertion && local !== undefined) roots.add(nameText(local));
    }
  }
  return roots;
}

function assertionFactsOf(statement: AstNode, roots: ReadonlySet<string>): AssertionFacts {
  const operands = new Set<string>();
  walkAst(statement, (node) => {
    if (!isAssertionCall(node, roots)) return;
    for (const argument of childNodes(node, "arguments")) {
      walkAst(argument, (part) => {
        if (part.type === "Identifier") operands.add(nameText(part));
      });
    }
  });
  return { roots, operands };
}

function newSpecifierProblem(specifier: AstNode, owner: AstNode, facts: ModuleFacts): Problem {
  if (owner.type === "ImportDeclaration") {
    const problem = nameProblem([nameText(childNode(specifier, "local"))], facts.names);
    return problem === undefined ? undefined : `new import: ${problem}`;
  }
  return newExportProblem([nameText(childNode(specifier, "exported"))], facts);
}

function newExportProblem(exported: readonly string[], facts: ModuleFacts): Problem {
  if (facts.reexportsAll) return "new export may replace a name re-exported by an existing \"export *\"";
  // `await import()` would call an exported `then`.
  return exported.includes("then") ? 'new export is named "then"' : undefined;
}

function newDeclarationProblem(declaration: AstNode): Problem {
  switch (declaration.type) {
    case "FunctionDeclaration":
    case "TSDeclareFunction":
    case "TSInterfaceDeclaration":
    case "TSTypeAliasDeclaration":
      return undefined;
    case "ClassDeclaration":
      return classProblem(declaration);
    case "VariableDeclaration":
      return newConstProblem(declaration);
    default:
      return "is a new or changed top-level statement, which would run for existing tests";
  }
}

function newImportProblem(statement: AstNode): Problem {
  if (childNodes(statement, "specifiers").length === 0) return "is a side-effect-only import";
  return (statement["phase"] ?? null) === null ? undefined : "uses an import phase";
}

function newStatementProblem(statement: AstNode, facts: ModuleFacts): Problem {
  const clash = nameProblem(namesOf(statement), facts.names);
  if (clash !== undefined) return clash;
  if (statement.type === "ImportDeclaration") return newImportProblem(statement);
  if (statement.type === "ExportDefaultDeclaration") {
    const value = unwrapExport(statement);
    const problem = /Declaration$/u.test(value.type) ? newDeclarationProblem(value) : inertProblem(value);
    return newExportProblem([], facts) ?? problem;
  }
  if (statement.type !== "ExportNamedDeclaration") return newDeclarationProblem(statement);
  const declaration = childNode(statement, "declaration");
  if (declaration !== undefined) return newExportProblem(declaredNames(declaration), facts) ?? newDeclarationProblem(declaration);
  const specifiers = childNodes(statement, "specifiers");
  if (specifiers.length === 0) return "is an empty export";
  return firstProblem(specifiers, (specifier) => newSpecifierProblem(specifier, statement, facts));
}

function contextFor(before: AstNode, after: AstNode, facts: ModuleFacts): CompareContext {
  return {
    engine: COMPARE_ENGINE,
    types: facts.types,
    module: facts.names,
    before: collectNames(before),
    after: collectNames(after),
    assertions: assertionFactsOf(before, facts.assertionRoots),
    facts: NO_CALLER_FACTS,
    plainParams: new Set(),
    inBody: false,
    inAssertion: false,
    inArgument: false,
    functionName: undefined,
  };
}

function compareExportState(before: AstNode, after: AstNode, facts: ModuleFacts): Problem {
  const wasExported = childNode(before, "declaration") !== undefined;
  const isExported = childNode(after, "declaration") !== undefined;
  if (wasExported) return before.type === after.type ? undefined : "existing export was removed or changed";
  if (!isExported) return undefined;
  return after.type === "ExportNamedDeclaration" ? newExportProblem(namesOf(after), facts) : "existing declaration became the default export";
}

function specifierName(specifier: AstNode): string {
  return nameText(childNode(specifier, "exported") ?? childNode(specifier, "local"));
}

function missingSpecifier(specifier: AstNode): string {
  return `existing name "${specifierName(specifier)}" was removed, changed or moved`;
}

function compareStatement(before: AstNode, after: AstNode, facts: ModuleFacts): Problem {
  const ctx = contextFor(before, after, facts);
  const hasSpecifiers = before.type === after.type && childNode(before, "declaration") === undefined
    && (before.type === "ImportDeclaration" || before.type === "ExportNamedDeclaration");
  if (!hasSpecifiers) return compareExportState(before, after, facts) ?? COMPARE_ENGINE.nodes(unwrapExport(before), unwrapExport(after), ctx);
  return COMPARE_ENGINE.fields(before, after, ctx, ["specifiers"])
    ?? compareLists(childNodes(before, "specifiers"), childNodes(after, "specifiers"), {
      match: (old, now) => COMPARE_ENGINE.nodes(old, now, ctx),
      insert: (added, { matched }) => {
        const expected = childNodes(before, "specifiers")[matched];
        const isKnown = childNodes(before, "specifiers").some((old) => specifierName(old) === specifierName(added));
        return isKnown && expected !== undefined ? missingSpecifier(expected) : newSpecifierProblem(added, before, facts);
      },
      missing: missingSpecifier,
    });
}

/** Explains an unmatched statement that reuses a name from the old file. */
function reusedNameProblem(statement: AstNode, matched: number, difference: Problem, facts: ModuleFacts): Problem {
  const names = namesOf(statement);
  const expected = facts.statements[matched];
  if (expected !== undefined && namesOf(expected).some((name) => names.includes(name))) return `${describeStatement(expected)}: ${difference ?? "changed"}`;
  const origin = facts.statements.findIndex((candidate) => namesOf(candidate).some((name) => names.includes(name)));
  if (origin === -1) return undefined;
  if (origin < matched || expected === undefined) return `${names.join(", ")}: declared again`;
  return `${describeStatement(expected)}: existing top-level code was removed, renamed, changed or moved`;
}

function compareModules(statements: readonly AstNode[], facts: ModuleFacts): Problem {
  let difference: Problem;
  return compareLists(facts.statements, statements, {
    match: (old, now) => {
      difference = compareStatement(old, now, facts);
      return difference;
    },
    insert: (added, { matched }) => {
      const reused = reusedNameProblem(added, matched, difference, facts);
      if (reused !== undefined) return reused;
      const problem = newStatementProblem(added, facts);
      return problem === undefined ? undefined : `${describeStatement(added)}: ${problem}`;
    },
    missing: (old) => `${describeStatement(old)}: existing top-level code was removed, renamed, changed or moved`,
  });
}

function comparePrograms(before: ParsedFixture, after: ParsedFixture): Problem {
  const statements = childNodes(before.program, "body");
  const names = collectNames(before.program);
  const facts: ModuleFacts = {
    statements,
    names,
    types: {
      before: collectTypes(statements.map(unwrapExport), names),
      after: collectTypes(childNodes(after.program, "body").map(unwrapExport), collectNames(after.program)),
    },
    assertionRoots: assertionRootsOf(statements),
    reexportsAll: statements.some((statement) => statement.type === "ExportAllDeclaration"),
  };
  const ctx = contextFor(before.program, after.program, facts);
  if (before.jsxPragmas.join("\n") !== after.jsxPragmas.join("\n")) return "JSX pragma comments changed";
  const header = COMPARE_ENGINE.fields(before.program, after.program, ctx, ["body", "extra"]);
  return header === undefined ? compareModules(childNodes(after.program, "body"), facts) : `file directives changed: ${header}`;
}

function parseSide(side: string, path: string, source: string): { readonly parsed: ParsedFixture } | { readonly reason: string } {
  try {
    return { parsed: parseFixture(path, source) };
  } catch (error: unknown) {
    return { reason: `${side} content cannot be parsed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Extremely deep nesting exhausts the stack; that is a refusal, not a crash. */
function compareSafely(before: ParsedFixture, after: ParsedFixture): Problem {
  try {
    return comparePrograms(before, after);
  } catch (error: unknown) {
    return `content cannot be compared: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Accepts `after` only when it is `before` plus additions that existing tests cannot notice. */
export function checkFixtureCompat(input: FixtureCompatInput): FixtureCompatResult {
  const before = parseSide("pre-written", input.path, input.before);
  if ("reason" in before) return { ok: false, reason: before.reason };
  const after = parseSide("current", input.path, input.after);
  if ("reason" in after) return { ok: false, reason: after.reason };
  const reason = compareSafely(before.parsed, after.parsed);
  return reason === undefined ? { ok: true } : { ok: false, reason };
}
