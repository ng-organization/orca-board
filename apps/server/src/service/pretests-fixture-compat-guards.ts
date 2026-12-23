// Proves that a newly added conditional spread is empty for callers written before the change:
// its condition must be "<newly added optional parameter or field> !== undefined".
import { childNode, childNodes, identifierName, staticKey, type AstNode } from "./pretests-fixture-compat-ast.ts";
import { declaredNames, type NameFacts } from "./pretests-fixture-compat-names.ts";

/** Top-level interfaces and type aliases by name; a name that is bound more than once maps to undefined. */
type TypeTable = ReadonlyMap<string, AstNode | undefined>;

export interface TypeTables {
  readonly before: TypeTable;
  readonly after: TypeTable;
}

/** Optional inputs added in this change without a default, so earlier callers always leave them undefined. */
export interface AbsentInputs {
  /** New parameters and new destructured fields, by local name. */
  readonly names: ReadonlySet<string>;
  /** Existing parameter -> optional fields its type gained. */
  readonly fields: ReadonlyMap<string, ReadonlySet<string>>;
}

export const NO_ABSENT_INPUTS: AbsentInputs = { names: new Set(), fields: new Map() };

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

/** Is this a new optional input? `statement` holds the names of the enclosing top-level statement before the change. */
function isAbsentInput(node: AstNode | undefined, inputs: AbsentInputs, statement: NameFacts): boolean {
  const direct = identifierName(node);
  if (direct !== undefined) return inputs.names.has(direct);
  if (node?.type !== "MemberExpression" && node?.type !== "OptionalMemberExpression") return false;
  const base = identifierName(childNode(node, "object"));
  const field = node["computed"] === true ? undefined : staticKey(node, "property");
  if (base === undefined || field === undefined) return false;
  // Another binding or a reassignment means the name may not hold what the caller passed.
  return inputs.fields.get(base)?.has(field) === true && statement.bindings.get(base) === 1 && !statement.reassigned.has(base);
}

/** `...(<new input> !== undefined ? <anything> : <empty literal>)` adds nothing for earlier callers. */
export function guardedSpreadProblem(added: AstNode, inputs: AbsentInputs, statement: NameFacts): string | undefined {
  const choice = added.type === "SpreadElement" ? childNode(added, "argument") : undefined;
  const test = choice?.type === "ConditionalExpression" ? childNode(choice, "test") : undefined;
  const isGuarded = test?.type === "BinaryExpression" && test["operator"] === "!==" && identifierName(childNode(test, "right")) === "undefined"
    && isAbsentInput(childNode(test, "left"), inputs, statement);
  if (!isGuarded) return 'is not a conditional spread guarded by "<newly added optional parameter or field> !== undefined"';
  const fallback = childNode(choice, "alternate");
  const items = fallback?.type === "ObjectExpression" ? fallback["properties"] : fallback?.type === "ArrayExpression" ? fallback["elements"] : undefined;
  return Array.isArray(items) && items.length === 0 ? undefined : "adds something for earlier callers";
}
