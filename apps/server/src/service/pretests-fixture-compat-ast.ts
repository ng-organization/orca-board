// Parsing and generic tree helpers for the shared-fixture compatibility check (ADR 0024, #1223).
import { parse } from "@babel/parser";

export interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

/** Where a node hangs: the parent node and the parent's key holding it. */
export type AstVisitor = (node: AstNode, parent: AstNode | undefined, key: string) => void;

export interface ParsedFixture {
  readonly program: AstNode;
  /** Comments that change how JSX compiles, in source order; every other comment is inert. */
  readonly jsxPragmas: readonly string[];
}

/** Position, comment and punctuation bookkeeping that carries no meaning. */
const IGNORED_KEYS: ReadonlySet<string> = new Set([
  "start", "end", "loc", "range", "leadingComments", "innerComments", "trailingComments",
  "parenStart", "trailingComma", "trailingCommaLoc",
]);
const JSX_PRAGMA_PATTERN = /@jsx/u;

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNode(value: unknown): value is AstNode {
  return isRecord(value) && typeof value["type"] === "string";
}

export function childNode(node: AstNode | undefined, key: string): AstNode | undefined {
  const value = node?.[key];
  return isNode(value) ? value : undefined;
}

export function childNodes(node: AstNode | undefined, key: string): readonly AstNode[] {
  const value = node?.[key];
  return Array.isArray(value) ? value.filter(isNode) : [];
}

export function meaningfulKeys(record: Readonly<Record<string, unknown>>): readonly string[] {
  return Object.keys(record).filter((key) => !IGNORED_KEYS.has(key));
}

export function identifierName(node: AstNode | undefined): string | undefined {
  return node?.type === "Identifier" && typeof node["name"] === "string" ? node["name"] : undefined;
}

/** The property name when it is fixed by the source text; undefined when it is computed at run time. */
export function staticKey(node: AstNode, keyField = "key"): string | undefined {
  const key = childNode(node, keyField);
  if (key?.type === "StringLiteral" || key?.type === "NumericLiteral") return String(key["value"]);
  return node["computed"] === true ? undefined : identifierName(key);
}

export function walkAst(node: AstNode, visit: AstVisitor, parent?: AstNode, key = ""): void {
  visit(node, parent, key);
  for (const childKey of meaningfulKeys(node)) {
    const value = node[childKey];
    for (const child of Array.isArray(value) ? value : [value]) {
      if (isNode(child)) walkAst(child, visit, node, childKey);
    }
  }
}

export function someNode(node: AstNode, matches: (candidate: AstNode) => boolean): boolean {
  let found = false;
  walkAst(node, (candidate) => {
    found ||= matches(candidate);
  });
  return found;
}

/** Throws when the source is not valid TypeScript / TSX; the caller turns that into a refusal. */
export function parseFixture(path: string, source: string): ParsedFixture {
  const file: unknown = parse(source, {
    sourceType: "module",
    createImportExpressions: true,
    plugins: path.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
  });
  const program = isNode(file) ? childNode(file, "program") : undefined;
  if (!isNode(file) || program === undefined) throw new Error("parser returned no program");
  const jsxPragmas = childNodes(file, "comments")
    .map((comment) => String(comment["value"]).trim())
    .filter((text) => JSX_PRAGMA_PATTERN.test(text));
  return { program, jsxPragmas };
}
