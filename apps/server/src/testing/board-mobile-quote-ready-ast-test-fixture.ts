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
  const out: AstNode[] = [];
  const add = (v: unknown): void => { if (isAst(v)) out.push(v); };
  for (const key in n) {
    const v = n[key];
    if (Array.isArray(v)) v.forEach(add);
    else add(v);
  }
  return out.length > 1 ? out.sort((x, y) => x.start - y.start) : out;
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

/** 模板里一段固定文字，转义之后的样子；String.raw 里不成转义的写法取原文。 */
function cookedText(quasi: AstNode): string {
  const v = quasi["value"];
  if (typeof v !== "object" || v === null) return "";
  if ("cooked" in v && typeof v.cooked === "string") return v.cooked;
  return "raw" in v && typeof v.raw === "string" ? v.raw : "";
}

/** 字符串或模板字符串的文字；模板里的插值一律记成「…」。 */
function messageOf(n: AstNode | null | undefined): string | null {
  const value = n?.["value"];
  if (n?.type === "Literal" && typeof value === "string") return value;
  if (n?.type !== "TemplateLiteral") return null;
  return asList(n["quasis"]).map(cookedText).join("…");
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

/** 测试和测试辅助文件（*.test.ts、*-test-fixture.ts、*-helper.ts、testing/ 下的）；file 是相对 apps/server/src 的路径。 */
export const isTestSupportFile = (file: string): boolean => /\.test\.ts$|-test-fixture\.ts$|-helper\.ts$|(?:^|\/)testing\//u.test(file);

/** 有把普通字母写成转义的（\x76ite）或用反斜杠续行的，关键字对不上，一律去解析。 */
export const hidesWords = (src: string): boolean => /\\(?:x[2-7]|u00[2-7]|u\{0*[2-7]|\r?\n)/u.test(src);

/** 去掉登记过的例外；对不上任何现存问题的例外单独列出来。 */
export function applyExemptions<P, E>(problems: readonly P[], exemptions: readonly E[], keyOf: (item: P | E) => string): { readonly kept: readonly P[]; readonly stale: readonly E[] } {
  const found = new Set(problems.map(keyOf));
  const exempt = new Set(exemptions.map(keyOf));
  return { kept: problems.filter((p) => !exempt.has(keyOf(p))), stale: exemptions.filter((e) => !found.has(keyOf(e))) };
}

const WRAPPERS: ReadonlySet<string> = new Set(["AwaitExpression", "ParenthesizedExpression", "ChainExpression", "TSNonNullExpression", "TSAsExpression", "TSSatisfiesExpression", "SpreadElement"]);

/** 剥掉 await、括号、可选链、非空断言、类型断言和展开。 */
export function unwrap(n: AstNode | null | undefined): AstNode | null {
  let cur = n ?? null;
  while (cur !== null && WRAPPERS.has(cur.type)) cur = prop(cur, cur.type === "ChainExpression" || cur.type.startsWith("TS") || cur.type === "ParenthesizedExpression" ? "expression" : "argument");
  return cur;
}

/** 内联脚本的正文：转义后的文字；插值记成 HOLE_OPEN + 源码里的名字 + HOLE_CLOSE（${JSON.stringify(X)}、${String(X)} 都记成 X）。 */
export interface ScriptText { readonly text: string; readonly parts: readonly { readonly offset: number; readonly node: AstNode }[] }
export const HOLE_OPEN = "\u0001";
export const HOLE_CLOSE = "\u0002";
/** 字符串正文本身：剥掉 [...].join("\n") 和 String.raw 这类标签。 */
function textSource(raw: AstNode | null | undefined): AstNode | null {
  const n = unwrap(raw);
  if (n?.type === "TaggedTemplateExpression") return prop(n, "quasi");
  return n?.type === "CallExpression" && calleeOf(n).name === "join" ? textSource(calleeOf(n).object) : n;
}
const isTextNode = (n: AstNode): boolean =>
  n.type === "TemplateLiteral" || n.type === "ArrayExpression" || (n.type === "Literal" && typeof n["value"] === "string") || (n.type === "BinaryExpression" && n["operator"] === "+");

class ScriptTextBuilder {
  readonly used = new Set<AstNode>();
  readonly inlined = new Set<AstNode>();
  private readonly here = new Set<AstNode>();
  private text = "";
  private parts: { offset: number; node: AstNode }[] = [];
  private readonly src: string;
  private readonly consts: ReadonlyMap<string, readonly AstNode[]>;
  private readonly inlineAll: boolean;

  constructor(src: string, consts: ReadonlyMap<string, readonly AstNode[]>, inlineAll: boolean) {
    this.src = src;
    this.consts = consts;
    this.inlineAll = inlineAll;
  }

  build(roots: readonly AstNode[]): ScriptText {
    this.text = "";
    this.parts = [];
    this.here.clear();
    this.lines(roots, 0);
    return { text: this.text, parts: this.parts };
  }

  private lines(items: readonly AstNode[], depth: number): void {
    items.forEach((item, i) => {
      if (i > 0) this.text += "\n";
      this.item(item, depth);
    });
  }

  /** 引用的同文件常量的正文，引用的不是这种常量时返回 null；几处同名又分不清是哪个时，inlineAll 全拼进来（每个在一段里只拼一次），否则取最后一个。 */
  private constTexts(raw: AstNode, depth: number): readonly AstNode[] | null {
    const n = textSource(raw);
    const inits = n?.type === "Identifier" && depth < 4 ? this.consts.get(strProp(n, "name")) : undefined;
    if (inits === undefined) return null;
    const picked = this.inlineAll ? inits.filter((init) => !this.here.has(init)) : inits.slice(-1);
    picked.forEach((init) => { this.here.add(init); this.inlined.add(init); });
    return picked;
  }

  /** 数组里的一项：引用同文件常量的（[HEAD, ...BODY]）把常量的正文拼进来。 */
  private item(raw: AstNode, depth: number): void {
    (this.constTexts(raw, depth) ?? [raw]).forEach((n) => { this.add(n, depth + 1); });
  }

  /** 加号的一边、模板的一个插值：inlineAll 时跟数组里的一项一样拼常量，否则只记名字。 */
  private piece(raw: AstNode, depth: number): void {
    const inits = this.inlineAll ? this.constTexts(raw, depth) : null;
    if (inits === null) this.add(raw, depth);
    else inits.forEach((n) => { this.add(n, depth + 1); });
  }

  private add(raw: AstNode, depth: number): void {
    const n = (this.inlineAll ? textSource(raw) : unwrap(raw)) ?? raw;
    this.used.add(n);
    if (n.type === "Literal") this.literal(n);
    else if (n.type === "TemplateLiteral") this.template(n, depth);
    else if (n.type === "ArrayExpression") this.lines(asList(n["elements"]), depth);
    else if (n.type === "BinaryExpression" && n["operator"] === "+") asList([n["left"], n["right"]]).forEach((side) => { this.piece(side, depth); });
    else if (n.type === "ConditionalExpression") this.lines(asList([n["consequent"], n["alternate"]]), depth);
    else this.hole(n);
  }

  private literal(n: AstNode): void {
    this.parts.push({ offset: this.text.length, node: n });
    this.text += String(n["value"]);
  }

  private template(n: AstNode, depth: number): void {
    const holes = asList(n["expressions"]);
    asList(n["quasis"]).forEach((quasi, i) => {
      this.parts.push({ offset: this.text.length, node: quasi });
      this.text += cookedText(quasi);
      const hole = holes[i];
      if (hole !== undefined && this.inlineAll) this.piece(hole, depth);
      else if (hole !== undefined) this.hole(hole);
    });
  }

  private hole(n: AstNode): void {
    const { name, object } = n.type === "CallExpression" ? calleeOf(n) : { name: "", object: null };
    const isText = (name === "stringify" && strProp(object, "name") === "JSON") || (name === "String" && object === null);
    const shown = isText ? asList(n["arguments"])[0] : n.type === "Identifier" || n.type === "MemberExpression" ? n : undefined;
    this.text += HOLE_OPEN + (shown === undefined ? "expression" : this.src.slice(shown.start, shown.end)) + HOLE_CLOSE;
  }
}

/**
 * 文件里每一段字符串正文：单个字符串、模板、加号拼接、逐行数组、一次 push 进数组的几行，各算一段；被拼进别段的不重复列。
 * inlineAll：加号和插值引用的同文件常量也拼进正文；不开时只记名字（要按名字认文件的用这种）。
 */
export function scriptTexts(src: string, body: readonly AstNode[], { inlineAll }: { readonly inlineAll: boolean }): readonly ScriptText[] {
  const consts = new Map<string, readonly AstNode[]>();
  const roots: { readonly at: AstNode; readonly items: readonly AstNode[] }[] = [];
  visit(body, (n) => {
    const init = n.type === "VariableDeclarator" ? textSource(prop(n, "init")) : null;
    if (init !== null && isTextNode(init)) {
      const name = strProp(prop(n, "id"), "name");
      consts.set(name, [...(consts.get(name) ?? []), init]);
    }
    if (n.type === "CallExpression" && calleeOf(n).name === "push") roots.push({ at: n, items: asList(n["arguments"]) });
    if (isTextNode(n)) roots.push({ at: n, items: [n] });
  });
  const builder = new ScriptTextBuilder(src, consts, inlineAll);
  const texts = roots.flatMap(({ at, items }) => (builder.used.has(at) && !builder.inlined.has(at) ? [] : [{ at, text: builder.build(items) }]));
  return texts.filter(({ at }) => !builder.inlined.has(at)).map(({ text }) => text);
}

/** 正文里 index 处的 word 在源码的第几行。 */
export function lineOfScriptText(src: string, script: ScriptText, index: number, word: string): number {
  const part = script.parts.findLast((p) => p.offset <= index);
  if (part === undefined) return 1;
  const nth = script.text.slice(part.offset, index).split(word).length;
  let at = part.node.start - 1;
  for (let i = 0; i < nth; i += 1) at = src.indexOf(word, at + 1);
  return lineOf(src, at < 0 || at > part.node.end ? part.node.start : at);
}
