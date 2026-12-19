// #751 验收测试用：GitHub Actions 表达式（if / ${{ }}）的小型求值器，只覆盖工作流里常见的写法：
// 上下文取值、字符串/数字/true/false/null、! && || == != < > <= >=、括号，
// 以及 success() always() failure() cancelled() contains() startsWith() endsWith() format() hashFiles()。
// 遇到不认识的写法直接报错，不静默放过。比较、取值按 GitHub 规则不分大小写。
import { z } from "zod";

const RecordSchema = z.record(z.string(), z.unknown());

interface Token {
  readonly kind: "str" | "num" | "op" | "ident";
  readonly text: string;
}

const TOKEN_RE =
  /\s*(?:(?<str>'(?:[^']|'')*')|(?<num>\d+(?:\.\d+)?)|(?<op>&&|\|\||==|!=|<=|>=|[()!,<>])|(?<ident>[A-Za-z_][\w-]*(?:\.[A-Za-z_*][\w-]*)*))/uy;

function tokenize(expr: string): readonly Token[] {
  const tokens: Token[] = [];
  TOKEN_RE.lastIndex = 0;
  while (expr.slice(TOKEN_RE.lastIndex).trim().length > 0) {
    const m = TOKEN_RE.exec(expr);
    const groups = m?.groups;
    if (groups === undefined) {
      throw new Error(`验收测试解析不了表达式「${expr}」（第 ${String(TOKEN_RE.lastIndex)} 个字符起）`);
    }
    const kind = (["str", "num", "op", "ident"] as const).find((k) => groups[k] !== undefined) ?? "op";
    tokens.push({ kind, text: groups[kind] ?? "" });
  }
  return tokens;
}

export function isTruthy(value: unknown): boolean {
  return !(value === null || value === undefined || value === false || value === 0 || value === "");
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (value === null || value === false || value === "") return 0;
  if (value === true) return 1;
  return typeof value === "string" ? Number(value) : Number.NaN;
}

function looseEquals(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  if (typeof a === typeof b) return a === b;
  return toNumber(a) === toNumber(b);
}

function compareNumbers(op: string, l: number, r: number): boolean {
  if (op === "<=") return l <= r;
  if (op === ">=") return l >= r;
  return op === "<" ? l < r : l > r;
}

export function toText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function lookupPath(root: unknown, segments: readonly string[]): unknown {
  let current: unknown = root;
  for (const seg of segments) {
    const rec = RecordSchema.safeParse(current);
    const key = rec.success ? Object.keys(rec.data).find((k) => k.toLowerCase() === seg.toLowerCase()) : undefined;
    current = rec.success && key !== undefined ? rec.data[key] : null;
  }
  return current ?? null;
}

function callFunction(name: string, args: readonly unknown[]): unknown {
  const [a, b] = args;
  switch (name.toLowerCase()) {
    case "success":
    case "always":
      return true;
    case "failure":
    case "cancelled":
      return false;
    case "contains":
      return Array.isArray(a) ? a.some((item) => looseEquals(item, b)) : toText(a).toLowerCase().includes(toText(b).toLowerCase());
    case "startswith":
      return toText(a).toLowerCase().startsWith(toText(b).toLowerCase());
    case "endswith":
      return toText(a).toLowerCase().endsWith(toText(b).toLowerCase());
    case "format":
      return toText(a).replace(/\{(\d+)\}/gu, (slot: string) => toText(args[Number(slot.slice(1, -1)) + 1]));
    case "hashfiles":
      return "acceptance-hash";
    default:
      throw new Error(`验收测试的表达式求值不认识函数 ${name}()`);
  }
}

class ExprParser {
  private pos = 0;
  private readonly tokens: readonly Token[];
  private readonly ctx: Readonly<Record<string, unknown>>;

  constructor(tokens: readonly Token[], ctx: Readonly<Record<string, unknown>>) {
    this.tokens = tokens;
    this.ctx = ctx;
  }

  parse(): unknown {
    const value = this.parseOr();
    if (this.pos !== this.tokens.length) throw new Error(`表达式多出无法解析的部分：${this.peekText()}`);
    return value;
  }

  private peekText(): string {
    return this.tokens[this.pos]?.text ?? "";
  }

  private takeOp(op: string): boolean {
    const tok = this.tokens[this.pos];
    if (tok?.kind !== "op" || tok.text !== op) return false;
    this.pos += 1;
    return true;
  }

  private parseOr(): unknown {
    let left = this.parseAnd();
    while (this.takeOp("||")) {
      const right = this.parseAnd();
      left = isTruthy(left) ? left : right;
    }
    return left;
  }

  private parseAnd(): unknown {
    let left = this.parseUnary();
    while (this.takeOp("&&")) {
      const right = this.parseUnary();
      left = isTruthy(left) ? right : left;
    }
    return left;
  }

  private parseUnary(): unknown {
    return this.takeOp("!") ? !isTruthy(this.parseUnary()) : this.parseCompare();
  }

  private parseCompare(): unknown {
    const left = this.parsePrimary();
    const op = ["==", "!=", "<=", ">=", "<", ">"].find((candidate) => this.takeOp(candidate));
    if (op === undefined) return left;
    const right = this.parsePrimary();
    if (op === "==") return looseEquals(left, right);
    if (op === "!=") return !looseEquals(left, right);
    return compareNumbers(op, toNumber(left), toNumber(right));
  }

  private parsePrimary(): unknown {
    if (this.takeOp("(")) {
      const inner = this.parseOr();
      if (!this.takeOp(")")) throw new Error("表达式括号不配对");
      return inner;
    }
    const tok = this.tokens[this.pos];
    this.pos += 1;
    if (tok === undefined) throw new Error("表达式意外结束");
    if (tok.kind === "str") return tok.text.slice(1, -1).replaceAll("''", "'");
    if (tok.kind === "num") return Number(tok.text);
    if (tok.kind === "op") throw new Error(`表达式在「${tok.text}」处无法解析`);
    if (this.takeOp("(")) return callFunction(tok.text, this.parseArgs());
    const literals: Readonly<Record<string, unknown>> = { true: true, false: false, null: null };
    return tok.text in literals ? literals[tok.text] : lookupPath(this.ctx, tok.text.split("."));
  }

  private parseArgs(): readonly unknown[] {
    const args: unknown[] = [];
    if (this.takeOp(")")) return args;
    do {
      args.push(this.parseOr());
    } while (this.takeOp(","));
    if (!this.takeOp(")")) throw new Error("函数调用缺右括号");
    return args;
  }
}

/** 按给定上下文求值一条 GitHub Actions 表达式（不含外层 ${{ }}）。 */
export function evaluateExpression(expr: string, ctx: Readonly<Record<string, unknown>>): unknown {
  return new ExprParser(tokenize(expr), ctx).parse();
}
