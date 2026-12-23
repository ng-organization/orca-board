// Proves that a newly added branch is unreachable for callers written before the change:
// its condition must be "<newly added optional parameter or field> !== undefined".
import { childNode, childNodes, identifierName, someNode, staticKey, type AstNode } from "./pretests-fixture-compat-ast.ts";
import { keyProblem } from "./pretests-fixture-compat-inert.ts";
import { declaredNames, type NameFacts } from "./pretests-fixture-compat-names.ts";

/** Top-level interfaces and type aliases by name; a name that is bound more than once maps to undefined. */
export type TypeTable = ReadonlyMap<string, AstNode | undefined>;

export interface TypeTables {
  readonly before: TypeTable;
  readonly after: TypeTable;
}

/** What earlier callers can never have supplied, as seen from inside one function. */
export interface CallerFacts {
  /** New optional parameters and destructured fields: always undefined for earlier callers. */
  readonly absent: ReadonlySet<string>;
  /** Parameter name -> tells whether a field of it is always undefined for earlier callers. */
  readonly absentFields: ReadonlyMap<string, (field: string) => boolean>;
}

export const NO_CALLER_FACTS: CallerFacts = { absent: new Set(), absentFields: new Map() };

const TRANSPARENT_TYPE_WRAPPERS: ReadonlySet<string> = new Set(["Partial", "Readonly"]);

export function collectTypes(statements: readonly AstNode[], names: NameFacts): TypeTable {
  const table = new Map<string, AstNode | undefined>();
  for (const statement of statements) {
    if (statement.type !== "TSInterfaceDeclaration" && statement.type !== "TSTypeAliasDeclaration") continue;
    for (const name of declaredNames(statement)) {
      table.set(name, names.bindings.get(name) === 1 ? statement : undefined);
    }
  }
  return table;
}

function membersOfDeclaration(declaration: AstNode, table: TypeTable, seen: ReadonlySet<string>): readonly AstNode[] | undefined {
  if (declaration.type === "TSTypeAliasDeclaration") return membersOfType(childNode(declaration, "typeAnnotation"), table, seen);
  return childNodes(declaration, "extends").length > 0 ? undefined : childNodes(childNode(declaration, "body"), "body");
}

function membersOfReference(type: AstNode, table: TypeTable, seen: ReadonlySet<string>): readonly AstNode[] | undefined {
  const name = identifierName(childNode(type, "typeName"));
  if (name === undefined || seen.has(name)) return undefined;
  if (!table.has(name) && TRANSPARENT_TYPE_WRAPPERS.has(name)) {
    return membersOfType(childNodes(childNode(type, "typeParameters"), "params")[0], table, seen);
  }
  const declaration = table.get(name);
  return declaration === undefined ? undefined : membersOfDeclaration(declaration, table, new Set([...seen, name]));
}

/** The full member list of an object type, or undefined when this file alone does not show it. */
function membersOfType(type: AstNode | undefined, table: TypeTable, seen: ReadonlySet<string> = new Set()): readonly AstNode[] | undefined {
  switch (type?.type) {
    case "TSTypeAnnotation":
    case "TSParenthesizedType":
      return membersOfType(childNode(type, "typeAnnotation"), table, seen);
    case "TSTypeLiteral":
      return childNodes(type, "members");
    case "TSTypeReference":
      return membersOfReference(type, table, seen);
    case "TSUnionType": {
      const present = childNodes(type, "types").filter((part) => part.type !== "TSUndefinedKeyword" && part.type !== "TSNullKeyword");
      return present.length === 1 ? membersOfType(present[0], table, seen) : undefined;
    }
    case undefined:
    default:
      return undefined;
  }
}

/** Optional fields the type gained in this change; empty when the type cannot be fully read. */
export function addedOptionalFields(before: AstNode | undefined, after: AstNode | undefined, types: TypeTables): ReadonlySet<string> {
  const oldMembers = membersOfType(before, types.before);
  const newMembers = membersOfType(after, types.after);
  if (oldMembers === undefined || newMembers === undefined) return new Set();
  const oldKeys = oldMembers.map((member) => staticKey(member));
  // An index signature or a computed key lets earlier callers pass any field.
  if (oldKeys.includes(undefined)) return new Set();
  const added = newMembers.filter((member) => member["optional"] === true && !oldKeys.includes(staticKey(member)));
  return new Set(added.flatMap((member) => staticKey(member) ?? []));
}

function isStableBinding(name: string, names: NameFacts): boolean {
  return names.bindings.get(name) === 1 && !names.reassigned.has(name) && !names.bindings.has("undefined");
}

function isNewInputPresentTest(test: AstNode | undefined, facts: CallerFacts, names: NameFacts): boolean {
  if (test?.type !== "BinaryExpression" || test["operator"] !== "!==" || identifierName(childNode(test, "right")) !== "undefined") return false;
  const left = childNode(test, "left");
  const direct = identifierName(left);
  if (direct !== undefined) return facts.absent.has(direct) && isStableBinding(direct, names);
  if (left?.type !== "MemberExpression" && left?.type !== "OptionalMemberExpression") return false;
  const base = identifierName(childNode(left, "object"));
  const field = left["computed"] === true ? undefined : staticKey(left, "property");
  if (base === undefined || field === undefined || keyProblem(field) !== undefined || !isStableBinding(base, names)) return false;
  if (left["optional"] === true && facts.absent.has(base)) return true;
  return facts.absentFields.get(base)?.(field) ?? false;
}

const GUARD_RULE = 'is not guarded by "<newly added optional parameter or field> !== undefined"';

/** `if (<new input> !== undefined) { ... }` without an else and without hoisted declarations. */
export function guardedIfProblem(statement: AstNode, facts: CallerFacts, names: NameFacts): string | undefined {
  if (!isNewInputPresentTest(childNode(statement, "test"), facts, names)) return `new "if" ${GUARD_RULE}`;
  if (childNode(statement, "alternate") !== undefined) return 'new "if" has an else branch that earlier callers would run';
  const hoists = someNode(statement, (node) => node.type === "VariableDeclaration" && node["kind"] === "var");
  return hoists ? 'new "if" declares a hoisted "var"' : undefined;
}

/** `...(<new input> !== undefined ? <anything> : <empty literal>)`. */
export function guardedSpreadProblem(spread: AstNode, facts: CallerFacts, names: NameFacts): string | undefined {
  const choice = childNode(spread, "argument");
  if (choice?.type !== "ConditionalExpression" || !isNewInputPresentTest(childNode(choice, "test"), facts, names)) return `new spread ${GUARD_RULE}`;
  const fallback = childNode(choice, "alternate");
  const items = fallback?.type === "ObjectExpression" ? fallback["properties"] : fallback?.type === "ArrayExpression" ? fallback["elements"] : undefined;
  return Array.isArray(items) && items.length === 0 ? undefined : "new conditional spread adds something for earlier callers";
}
