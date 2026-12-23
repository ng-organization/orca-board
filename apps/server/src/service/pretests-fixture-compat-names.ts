// Which names a piece of fixture code uses, binds, reassigns or passes around as values.
import { childNode, childNodes, identifierName, isNode, walkAst, type AstNode } from "./pretests-fixture-compat-ast.ts";

export interface NameFacts {
  /** Every name the code mentions as a value, a type or a binding. */
  readonly mentioned: ReadonlySet<string>;
  /** How many times each name is bound, as a value or as a type. */
  readonly bindings: ReadonlyMap<string, number>;
  readonly reassigned: ReadonlySet<string>;
  /** Names used other than by a plain direct call, so somebody else may choose the arguments. */
  readonly escaped: ReadonlySet<string>;
  /** Names that may hold a function: imports, functions, classes. */
  readonly callables: ReadonlySet<string>;
}

/** `parent type -> key` slots that hold a label or property name instead of a reference. */
const NAME_ONLY_SLOTS: Readonly<Record<string, string>> = {
  MemberExpression: "property",
  OptionalMemberExpression: "property",
  ObjectProperty: "key",
  ObjectMethod: "key",
  ClassMethod: "key",
  ClassProperty: "key",
  TSDeclareMethod: "key",
  TSPropertySignature: "key",
  TSMethodSignature: "key",
  TSEnumMember: "id",
  TSQualifiedName: "right",
  ImportSpecifier: "imported",
  ExportSpecifier: "exported",
  ExportNamespaceSpecifier: "exported",
};
/** Slots where mentioning a function does not hand it to unknown callers. */
const NON_ESCAPING_PARENTS: ReadonlySet<string> = new Set([
  "FunctionDeclaration", "TSDeclareFunction", "TSTypeQuery", "ExportSpecifier", "ExportDefaultDeclaration",
]);
const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod",
]);

const NAMED_DECLARATION_PATTERN = /^(?:Function|Class(?:Declaration|Expression)$|TSDeclareFunction$|TS(?:Enum|Interface|TypeAlias)Declaration$)/u;

export function isFunctionNode(node: AstNode | undefined): boolean {
  return node !== undefined && FUNCTION_TYPES.has(node.type);
}

export function patternNames(pattern: AstNode | undefined): readonly string[] {
  switch (pattern?.type) {
    case "Identifier":
      return [String(pattern["name"])];
    case "AssignmentPattern":
      return patternNames(childNode(pattern, "left"));
    case "RestElement":
      return patternNames(childNode(pattern, "argument"));
    case "TSParameterProperty":
      return patternNames(childNode(pattern, "parameter"));
    case "ObjectProperty":
      return patternNames(childNode(pattern, "value"));
    case "ObjectPattern":
      return childNodes(pattern, "properties").flatMap(patternNames);
    case "ArrayPattern":
      return childNodes(pattern, "elements").flatMap(patternNames);
    case undefined:
    default:
      return [];
  }
}

function boundNames(node: AstNode): readonly string[] {
  // Babel 7 keeps a type parameter's name as a plain string.
  if (node.type === "TSTypeParameter") return [String(node["name"])];
  const own = node.type === "VariableDeclarator" || NAMED_DECLARATION_PATTERN.test(node.type)
    ? patternNames(childNode(node, "id"))
    : [];
  if (isFunctionNode(node)) return [...own, ...childNodes(node, "params").flatMap(patternNames)];
  if (node.type === "CatchClause") return patternNames(childNode(node, "param"));
  return /^Import.*Specifier$/u.test(node.type) ? patternNames(childNode(node, "local")) : own;
}

function reassignedNames(node: AstNode): readonly string[] {
  if (node.type === "AssignmentExpression" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
    return patternNames(childNode(node, "left"));
  }
  return node.type === "UpdateExpression" ? patternNames(childNode(node, "argument")) : [];
}

function mentionedName(node: AstNode, parent: AstNode | undefined, key: string): string | undefined {
  if (node.type === "TSTypeParameter") return String(node["name"]);
  if (node.type === "JSXIdentifier") {
    return parent?.type === "JSXOpeningElement" || (parent?.type === "JSXMemberExpression" && key === "object") ? String(node["name"]) : undefined;
  }
  const isLabelOnly = parent !== undefined && parent["computed"] !== true && NAME_ONLY_SLOTS[parent.type] === key;
  return isLabelOnly ? undefined : identifierName(node);
}

function isPlainCall(call: AstNode): boolean {
  return childNodes(call, "arguments").every((arg) => arg.type !== "SpreadElement");
}

function escapes(parent: AstNode | undefined, key: string): boolean {
  if (parent === undefined || NON_ESCAPING_PARENTS.has(parent.type)) return false;
  if (parent.type === "VariableDeclarator" && key === "id") return false;
  return !(parent.type === "CallExpression" && key === "callee" && isPlainCall(parent));
}

function callableNames(node: AstNode): readonly string[] {
  if (node.type === "VariableDeclarator") return isFunctionNode(childNode(node, "init")) ? patternNames(childNode(node, "id")) : [];
  return /^(?:Function|Class|Import)/u.test(node.type) ? patternNames(childNode(node, "local") ?? childNode(node, "id")) : [];
}

export function collectNames(root: AstNode): NameFacts {
  const mentioned = new Set<string>();
  const bindings = new Map<string, number>();
  const reassigned = new Set<string>();
  const escaped = new Set<string>();
  const callables = new Set<string>();
  walkAst(root, (node, parent, key) => {
    for (const name of boundNames(node)) bindings.set(name, (bindings.get(name) ?? 0) + 1);
    for (const name of reassignedNames(node)) reassigned.add(name);
    for (const name of callableNames(node)) callables.add(name);
    const name = mentionedName(node, parent, key);
    if (name === undefined) return;
    mentioned.add(name);
    if (escapes(parent, key)) escaped.add(name);
  });
  return { mentioned, bindings, reassigned, escaped, callables };
}

/** Names a top-level statement introduces into the module. */
export function declaredNames(statement: AstNode): readonly string[] {
  if (statement.type === "ImportDeclaration") {
    return childNodes(statement, "specifiers").flatMap((specifier) => patternNames(childNode(specifier, "local")));
  }
  if (statement.type === "VariableDeclaration") {
    return childNodes(statement, "declarations").flatMap((declarator) => patternNames(childNode(declarator, "id")));
  }
  const id = statement["id"];
  const name = isNode(id) ? identifierName(id) : undefined;
  return name === undefined ? [] : [name];
}
