// Decides whether newly added code can run without touching anything that already exists.
// Everything is an allow list: a syntax that is not named here is refused.
import { childNode, childNodes, identifierName, isNode, staticKey, type AstNode } from "./pretests-fixture-compat-ast.ts";

/** A sentence fragment saying what is wrong, or undefined when nothing is. */
export type Problem = string | undefined;

const INERT_LEAVES: ReadonlySet<string> = new Set([
  "StringLiteral", "NumericLiteral", "BooleanLiteral", "NullLiteral", "BigIntLiteral", "RegExpLiteral",
  "Identifier", "ThisExpression", "MetaProperty", "ArrowFunctionExpression", "FunctionExpression",
]);
const INERT_WRAPPERS: Readonly<Record<string, readonly string[]>> = {
  TemplateLiteral: ["expressions"],
  BinaryExpression: ["left", "right"],
  LogicalExpression: ["left", "right"],
  ConditionalExpression: ["test", "consequent", "alternate"],
  TSAsExpression: ["expression"],
  TSSatisfiesExpression: ["expression"],
  TSTypeAssertion: ["expression"],
  TSNonNullExpression: ["expression"],
  TSInstantiationExpression: ["expression"],
};
const INERT_UNARY_OPERATORS: ReadonlySet<unknown> = new Set(["-", "+", "!", "~", "typeof", "void"]);
/**
 * Casting or `!` hides a missing value from the type checker, so reading through it is refused. Reads that
 * can still throw (a missing nested value, a name declared later, mixed bigint math) are left to `typecheck`.
 */
const SAFE_MEMBER_OBJECTS: ReadonlySet<string> = new Set([
  "Identifier", "ThisExpression", "MetaProperty", "MemberExpression", "OptionalMemberExpression", "StringLiteral", "TemplateLiteral",
]);
/** Reaching through these gets at accessors of a newly added class. */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["prototype", "__proto__", "constructor"]);
/** Members the language or the test runner calls by itself, so adding one changes existing behaviour. */
const IMPLICITLY_USED_KEYS: ReadonlySet<string> = new Set([
  ...Object.getOwnPropertyNames(Object.prototype), "prototype", "then", "toJSON", "asymmetricMatch", "$$typeof",
]);

export function firstProblem<T>(items: readonly T[], check: (item: T) => Problem): Problem {
  for (const item of items) {
    const problem = check(item);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

export function keyProblem(key: string | undefined): Problem {
  if (key === undefined) return "uses a computed property name";
  return IMPLICITLY_USED_KEYS.has(key) ? `defines the implicitly used member "${key}"` : undefined;
}

function memberProblem(node: AstNode): Problem {
  const object = childNode(node, "object");
  const key = staticKey(node, "property");
  if (key === undefined) return "reads a property whose name is computed at run time";
  if (PROTOTYPE_KEYS.has(key)) return `reads "${key}"`;
  if (object === undefined || !SAFE_MEMBER_OBJECTS.has(object.type) || identifierName(object) === "undefined") {
    return "reads a property of a value that may be missing";
  }
  return inertProblem(object);
}

/** A property written inside an object literal that runs unconditionally. */
export function newPropertyProblem(property: AstNode): Problem {
  if (property.type === "SpreadElement") return inertProblem(childNode(property, "argument"));
  if (property.type === "ObjectMethod" && property["kind"] !== "method") return "defines an accessor";
  const problem = keyProblem(staticKey(property));
  if (problem !== undefined || property.type === "ObjectMethod") return problem;
  return inertProblem(childNode(property, "value"));
}

function arrayElementProblem(element: unknown): Problem {
  if (!isNode(element)) return "contains an array hole";
  // Spreading anything but a literal may drain an existing iterator.
  if (element.type === "SpreadElement") {
    const source = childNode(element, "argument");
    return source?.type === "ArrayExpression" ? inertProblem(source) : "spreads an iterable";
  }
  return inertProblem(element);
}

/** Can evaluating this expression call code, change existing state, or wait? */
export function inertProblem(node: AstNode | undefined): Problem {
  if (node === undefined) return "has no value";
  if (INERT_LEAVES.has(node.type)) return undefined;
  const wrapped = INERT_WRAPPERS[node.type];
  if (wrapped !== undefined) {
    return firstProblem(wrapped, (key) => (key === "expressions" ? firstProblem(childNodes(node, key), inertProblem) : inertProblem(childNode(node, key))));
  }
  switch (node.type) {
    case "UnaryExpression":
      return INERT_UNARY_OPERATORS.has(node["operator"]) ? inertProblem(childNode(node, "argument")) : `runs "${String(node["operator"])}"`;
    case "MemberExpression":
    case "OptionalMemberExpression":
      return memberProblem(node);
    case "ArrayExpression":
      return firstProblem(Array.isArray(node["elements"]) ? node["elements"] : [], arrayElementProblem);
    case "ObjectExpression":
      return firstProblem(childNodes(node, "properties"), newPropertyProblem);
    case "ClassExpression":
      return classProblem(node);
    default:
      return `may run code (${node.type})`;
  }
}

/** Binding patterns only read properties; array patterns are refused because they drain iterators. */
export function newPatternProblem(pattern: AstNode | undefined): Problem {
  switch (pattern?.type) {
    case "Identifier":
      return undefined;
    case "AssignmentPattern":
      return newPatternProblem(childNode(pattern, "left")) ?? inertProblem(childNode(pattern, "right"));
    case "RestElement":
      return newPatternProblem(childNode(pattern, "argument"));
    case "ObjectPattern":
      return firstProblem(childNodes(pattern, "properties"), (property) => {
        if (property.type === "RestElement") return newPatternProblem(property);
        return keyProblem(staticKey(property)) ?? newPatternProblem(childNode(property, "value"));
      });
    case undefined:
    default:
      return `uses an unsupported binding (${pattern?.type ?? "none"})`;
  }
}

function destructuredSourceProblem(declarator: AstNode): Problem {
  const source = childNode(declarator, "init");
  const isSafe = childNode(declarator, "id")?.type === "Identifier" || (source !== undefined && SAFE_MEMBER_OBJECTS.has(source.type) && identifierName(source) !== "undefined");
  return isSafe ? undefined : "destructures a value that may be missing";
}

export function newConstProblem(declaration: AstNode): Problem {
  if (declaration["kind"] !== "const") return `declares "${String(declaration["kind"])}" instead of "const"`;
  return firstProblem(childNodes(declaration, "declarations"), (declarator) =>
    newPatternProblem(childNode(declarator, "id")) ?? destructuredSourceProblem(declarator) ?? inertProblem(childNode(declarator, "init")));
}

function classMemberProblem(member: AstNode): Problem {
  if (childNodes(member, "decorators").length > 0) return "uses a decorator";
  const isPrivate = member.type === "ClassPrivateProperty" || member.type === "ClassPrivateMethod";
  if (!isPrivate && staticKey(member) === undefined && member.type !== "TSIndexSignature") return `has a member that runs at definition time (${member.type})`;
  if (member["static"] !== true) return undefined;
  if (member["kind"] === "get" || member["kind"] === "set") return "defines a static accessor";
  const problem = isPrivate ? undefined : keyProblem(staticKey(member));
  const value = childNode(member, "value");
  return problem ?? (value === undefined ? undefined : inertProblem(value));
}

/** Defining the class must not run anything; what its methods do is up to the new callers. */
export function classProblem(node: AstNode): Problem {
  if (childNodes(node, "decorators").length > 0) return "uses a decorator";
  const parent = childNode(node, "superClass");
  return (parent === undefined ? undefined : inertProblem(parent)) ?? firstProblem(childNodes(childNode(node, "body"), "body"), classMemberProblem);
}
