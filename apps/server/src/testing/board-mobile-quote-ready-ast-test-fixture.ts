import { readdirSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "vite";

// #835 静态守卫共用的语法树小工具（vite 自带的 oxc 解析器，ESTree 形状）。

export interface AstNode { readonly type: string; readonly start: number; readonly end: number; readonly [key: string]: unknown }

export interface TestCall { readonly node: AstNode; readonly title: string; readonly modifiers: readonly string[] }

const isAst = (v: unknown): v is AstNode => typeof v === "object" && v !== null && "type" in v && typeof v.type === "string" && "start" in v;

export const asList = (v: unknown): readonly AstNode[] => (Array.isArray(v) ? v.filter(isAst) : isAst(v) ? [v] : []);
export const prop = (n: AstNode | null | undefined, key: string): AstNode | null => asList(n?.[key])[0] ?? null;
export const strProp = (n: AstNode | null | undefined, key: string): string => { const v = n?.[key]; return typeof v === "string" ? v : ""; };
export const numProp = (n: AstNode | null | undefined): number | null => { const v = n?.["value"]; return n?.type === "Literal" && typeof v === "number" ? v : null; };
export const lineOf = (src: string, pos: number): number => src.slice(0, pos).split("\n").length;
export const parseProgram = (file: string, src: string): readonly AstNode[] => asList(parseSync(file, src, { lang: "ts" }).program.body);
export const isFnNode = (n: AstNode | null | undefined): boolean => n?.type === "ArrowFunctionExpression" || n?.type === "FunctionExpression" || n?.type === "FunctionDeclaration";

/** 目录下全部 .ts 文件（递归，按路径排序）。 */
export function listSourceFiles(dir: string): readonly string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() && e.name !== "node_modules" ? listSourceFiles(join(dir, e.name)) : e.isFile() && e.name.endsWith(".ts") ? [join(dir, e.name)] : []))
    .sort();
}

/** 按源码顺序列出直接子节点。 */
export function childrenOf(n: AstNode): readonly AstNode[] {
  return Object.entries(n).flatMap(([k, v]) => (k === "start" || k === "end" ? [] : asList(v))).sort((a, b) => a.start - b.start);
}

/** 先序遍历（含自身）。 */
export function visit(roots: readonly AstNode[], fn: (node: AstNode) => void): void {
  for (const n of roots) {
    fn(n);
    visit(childrenOf(n), fn);
  }
}

export function calleeOf(call: AstNode): { readonly name: string; readonly object: AstNode | null; readonly bare: boolean } {
  const c = prop(call, "callee");
  if (c?.type === "Identifier") return { name: strProp(c, "name"), object: null, bare: true };
  if (c?.type === "MemberExpression") return { name: strProp(prop(c, "property"), "name"), object: prop(c, "object"), bare: false };
  return { name: "", object: null, bare: false };
}

/** 字符串或模板字符串的文字；模板里的插值一律记成「…」。 */
function messageOf(n: AstNode | null | undefined): string | null {
  const value = n?.["value"];
  if (n?.type === "Literal" && typeof value === "string") return value;
  if (n?.type !== "TemplateLiteral") return null;
  return asList(n["quasis"]).map((q) => { const v = q["value"]; return typeof v === "object" && v !== null && "cooked" in v && typeof v.cooked === "string" ? v.cooked : ""; }).join("…");
}

/** it / test / describe 调用（含 it.skip、it.each(...)(...) 这类带修饰的写法），modifiers 是点出来的修饰名。 */
export function testCalls(body: readonly AstNode[]): readonly TestCall[] {
  const out: TestCall[] = [];
  visit(body, (n) => {
    if (n.type !== "CallExpression") return;
    const modifiers: string[] = [];
    let c = prop(n, "callee");
    while (c?.type === "MemberExpression" || c?.type === "CallExpression") {
      if (c.type === "MemberExpression") modifiers.unshift(strProp(prop(c, "property"), "name"));
      c = prop(c, c.type === "MemberExpression" ? "object" : "callee");
    }
    if (c?.type === "Identifier" && ["it", "test", "describe"].includes(strProp(c, "name"))) {
      out.push({ node: n, title: messageOf(asList(n["arguments"])[0]) ?? "", modifiers });
    }
  });
  return out;
}

/** expect(x, "消息") 与 expect.poll(fn, { message: "消息" }) 里的断言消息。 */
export function assertionMessages(roots: readonly AstNode[]): readonly string[] {
  const out: string[] = [];
  visit(roots, (node) => {
    if (node.type !== "CallExpression") return;
    const { name, object, bare } = calleeOf(node);
    const args = asList(node["arguments"]);
    const isPoll = !bare && name === "poll" && object?.type === "Identifier" && strProp(object, "name") === "expect";
    const pollMsg = isPoll ? asList(args[1]?.["properties"]).find((p) => strProp(prop(p, "key"), "name") === "message") : undefined;
    const found = bare && name === "expect" ? messageOf(args[1]) : messageOf(prop(pollMsg, "value"));
    if (found !== null) out.push(found);
  });
  return out;
}
