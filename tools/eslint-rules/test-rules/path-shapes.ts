import { AST_NODE_TYPES, type TSESTree } from "@typescript-eslint/utils";
import { extractStaticString, getStaticMemberName } from "../core/ast-nodes.ts";
import { ANY_KEY } from "./value-origin-syntax.ts";
import type { OriginTracer, ValueOrigin } from "./value-origins.ts";

/** temp：系统临时目录里；repo：仓库里（含相对当前目录的路径）；unknown：看不出来。 */
type PathRoot = "repo" | "temp" | "unknown";

interface PathShape {
  readonly root: PathRoot;
  /** 能确定的结尾文字；isOpen 表示它前面还有看不出来的部分。 */
  readonly tail: string;
  readonly isOpen: boolean;
  /** 相对路径：单独用时算仓库里的，接在别的路径后面时跟着前面那段走。 */
  readonly isRelative: boolean;
}

export interface ModuleExport {
  readonly module: string;
  /** 从模块到这个值经过的名字，如 ["promises", "readFile"]；default 和命名空间导入不占位。 */
  readonly path: readonly string[];
}

const UNKNOWN_PATH: PathShape = { root: "unknown", tail: "", isOpen: true, isRelative: false };
const REPO_DIR: PathShape = { root: "repo", tail: "", isOpen: true, isRelative: false };
const TEMP_DIR: PathShape = { root: "temp", tail: "", isOpen: true, isRelative: false };
const MAX_SHAPES = 64;
const SOURCE_FILE_RE = /\.tsx?$/iu;
const ABSOLUTE_RE = /^(?:\/|[a-z]:[\\/]|file:)/iu;
const TEMP_LITERAL_RE = /^(?:file:\/\/)?(?:\/private)?(?:\/var)?\/tmp(?:\/|$)/u;
const SAME_PATH_FUNCTIONS: ReadonlySet<string> = new Set([
  "path.normalize", "path.toNamespacedPath", "url.fileURLToPath", "url.pathToFileURL",
  "fs.realpathSync", "fs.realpath", "fs.promises.realpath", "fs/promises.realpath", "fs.realpathSync.native",
]);
const TEMP_DIR_FUNCTIONS: ReadonlySet<string> = new Set([
  "os.tmpdir", "fs.mkdtempSync", "fs.mkdtemp", "fs.promises.mkdtemp", "fs/promises.mkdtemp",
]);
const TEMP_ENV_NAMES: ReadonlySet<string> = new Set(["TMPDIR", "TMP", "TEMP"]);
const SAME_TEXT_METHODS: ReadonlySet<string> = new Set(["toString", "trim", "valueOf", "normalize"]);

function literalShape(text: string): PathShape {
  if (TEMP_LITERAL_RE.test(text)) return { root: "temp", tail: text, isOpen: false, isRelative: false };
  if (ABSOLUTE_RE.test(text)) return { root: "unknown", tail: text, isOpen: false, isRelative: false };
  return { root: "repo", tail: text, isOpen: false, isRelative: true };
}

function appendText(left: PathShape, right: PathShape): PathShape {
  if (left.tail === "" && !left.isOpen) return right;
  return { ...left, tail: right.isOpen ? right.tail : left.tail + right.tail, isOpen: left.isOpen || right.isOpen };
}

function appendSegment(left: PathShape, right: PathShape, isResolve: boolean): PathShape {
  if (isResolve && !right.isRelative && right.root !== "unknown") return right;
  if (isResolve && !right.isOpen && ABSOLUTE_RE.test(right.tail)) return right;
  if (right.tail === "" && !right.isOpen) return left;
  return appendText(appendText(left, literalShape("/")), right);
}

/** 结尾是源码扩展名（yes）、不是（no），还是看不出来（unclear）。 */
function sourceEnding(shape: PathShape): "no" | "unclear" | "yes" {
  if (SOURCE_FILE_RE.test(shape.tail)) return "yes";
  return shape.isOpen && [".ts", ".tsx"].some((ext) => ext.endsWith(shape.tail)) ? "unclear" : "no";
}

const COMPACT_TAILS = { no: ".other", unclear: "", yes: ".ts" } as const;

/** 可能的路径太多时只留判断要用的两样：在哪个根下、结尾是不是源码。不丢掉任何一种结论。 */
function compact(shapes: readonly PathShape[]): readonly PathShape[] {
  if (shapes.length <= MAX_SHAPES) return shapes;
  const kinds = new Map<string, PathShape>();
  for (const shape of shapes) {
    const tail = COMPACT_TAILS[sourceEnding(shape)];
    kinds.set(`${shape.root}|${tail}|${String(shape.isRelative)}`, { ...shape, tail, isOpen: true });
  }
  return [...kinds.values()];
}

/** 挑选条件写明了结尾：看不出来的部分按它算；写死的文字对不上非源码结尾，说明这一种不会被挑中。 */
function withEnding(shape: PathShape, ending: string | undefined): readonly PathShape[] {
  if (ending === undefined) return [shape];
  if (SOURCE_FILE_RE.test(ending)) return [sourceEnding(shape) === "unclear" ? { ...shape, tail: ending } : shape];
  if (shape.isOpen) return [{ ...shape, tail: ending }];
  return shape.tail.endsWith(ending) ? [shape] : [];
}

/** 每一段各有几种可能时，把组合都列出来。 */
function combine(
  parts: readonly (readonly PathShape[])[], append: (left: PathShape, right: PathShape) => PathShape,
): readonly PathShape[] {
  const [first, ...rest] = parts;
  let combined = first ?? [literalShape("")];
  for (const options of rest) {
    combined = compact(combined.flatMap((left) => options.map((right) => append(left, right))));
  }
  return combined;
}

function bareModuleName(specifier: string): string {
  return specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
}

function importedModule(origin: ValueOrigin): ModuleExport | null {
  const { node, keys } = origin;
  if (node.parent?.type !== AST_NODE_TYPES.ImportDeclaration) return null;
  const module = bareModuleName(node.parent.source.value);
  if (node.type !== AST_NODE_TYPES.ImportSpecifier) return { module, path: keys };
  const { imported } = node;
  const name = imported.type === AST_NODE_TYPES.Identifier ? imported.name : imported.value;
  return { module, path: name === "default" ? keys : [name, ...keys] };
}

/** `require("node:fs")`、`await import("node:fs")`、`process.getBuiltinModule("node:fs")`、`vi.importActual("node:fs")`。 */
function loadedModule(origin: ValueOrigin): ModuleExport | null {
  const { node, keys } = origin;
  const path = keys[0] === "default" ? keys.slice(1) : keys;
  if (node.type === AST_NODE_TYPES.ImportExpression) {
    const source = extractStaticString(node.source);
    return source === null ? null : { module: bareModuleName(source), path };
  }
  if (node.type !== AST_NODE_TYPES.CallExpression) return null;
  const { callee } = node;
  const name = callee.type === AST_NODE_TYPES.MemberExpression ? getStaticMemberName(callee) : null;
  const isRequire = callee.type === AST_NODE_TYPES.Identifier && callee.name === "require";
  if (!isRequire && name !== "getBuiltinModule" && name !== "importActual") return null;
  const [arg] = node.arguments;
  const source = arg === undefined ? null : extractStaticString(arg);
  return source === null ? null : { module: bareModuleName(source), path };
}

export function toModuleExport(origin: ValueOrigin): ModuleExport | null {
  return importedModule(origin) ?? loadedModule(origin);
}

export class PathReader {
  private readonly active = new Set<TSESTree.Node>();
  private readonly trace: OriginTracer;

  constructor(trace: OriginTracer) {
    this.trace = trace;
  }

  /** 这个路径是不是（或拿不准是不是）仓库里的 .ts、.tsx。 */
  mayPointToRepoSource(node: TSESTree.Node): boolean {
    return this.shapesOf(node).some((shape) => {
      if (shape.root === "temp") return false;
      const ending = sourceEnding(shape);
      return ending === "yes" || (ending === "unclear" && shape.root === "repo");
    });
  }

  private shapesOf(node: TSESTree.Node): readonly PathShape[] {
    // `path = path + "x"` 这类自己套自己的写法：绕回来就当看不出来。
    if (this.active.has(node)) return [UNKNOWN_PATH];
    this.active.add(node);
    const shapes = this.trace(node).flatMap((origin) =>
      this.originShapes(origin).flatMap((shape) => withEnding(shape, origin.ending)),
    );
    this.active.delete(node);
    return compact(shapes);
  }

  private originShapes(origin: ValueOrigin): readonly PathShape[] {
    const { node, keys } = origin;
    if (node.type === AST_NODE_TYPES.MetaProperty) return metaShapes(keys[0]);
    if (node.type === AST_NODE_TYPES.Identifier) return globalShapes(node.name, keys);
    if (node.type === AST_NODE_TYPES.NewExpression) return this.urlShapes(node);
    if (node.type === AST_NODE_TYPES.CallExpression) return this.callShapes(node, keys);
    if (keys.length > 0) return [UNKNOWN_PATH];
    if (node.type === AST_NODE_TYPES.Literal) return [literalShape(String(node.value))];
    if (node.type === AST_NODE_TYPES.TemplateLiteral) return this.templateShapes(node);
    if (node.type !== AST_NODE_TYPES.BinaryExpression || node.operator !== "+") return [UNKNOWN_PATH];
    return combine([this.shapesOf(node.left), this.shapesOf(node.right)], appendText);
  }

  private templateShapes(node: TSESTree.TemplateLiteral): readonly PathShape[] {
    const parts = node.quasis.flatMap((quasi, index) => {
      const text = [literalShape(quasi.value.cooked ?? quasi.value.raw)];
      const expression = node.expressions[index];
      return expression === undefined ? [text] : [text, this.shapesOf(expression)];
    });
    return combine(parts, appendText);
  }

  private urlShapes(node: TSESTree.NewExpression): readonly PathShape[] {
    if (node.callee.type !== AST_NODE_TYPES.Identifier || node.callee.name !== "URL") return [UNKNOWN_PATH];
    const [target, base] = node.arguments;
    if (target === undefined) return [UNKNOWN_PATH];
    const targets = this.shapesOf(target).map((shape) => ({ ...shape, tail: shape.tail.replace(/[?#].*$/u, "") }));
    if (base === undefined) return targets;
    // 基准是文件时先去掉文件名；只关心它在哪个根下，结尾由前一个参数定。
    const bases = this.shapesOf(base).map((shape) => ({ ...shape, tail: "", isOpen: true }));
    return combine([bases, targets], (left, right) => appendSegment(left, right, true));
  }

  private callShapes(node: TSESTree.CallExpression, keys: readonly string[]): readonly PathShape[] {
    const names = this.trace(node.callee).map((origin) => calleeName(origin));
    if (names.some((name) => name !== null && TEMP_DIR_FUNCTIONS.has(name))) return [TEMP_DIR];
    const args = node.arguments;
    const [first] = args;
    const name = names[0]?.replace(/^path(?:\/|\.)(?:posix|win32)\./u, "path.") ?? null;
    if (name === "path.join" || name === "path.resolve") return this.joinShapes(args, name === "path.resolve");
    if (name === "process.cwd") return [REPO_DIR];
    if (first !== undefined && name !== null) {
      if (SAME_PATH_FUNCTIONS.has(name) || name === "String") return this.shapesOf(first);
      if (name === "path.dirname") return this.shapesOf(first).map((shape) => ({ ...shape, tail: "", isOpen: true }));
      if (name === "import.meta.resolve" || name === "require.resolve") {
        return this.shapesOf(first).map((shape) => ({ ...shape, root: "repo" }));
      }
      if (name === "fs.readdirSync" || name === "fs.promises.readdir" || name === "fs/promises.readdir") {
        return this.entryShapes(first, keys);
      }
    }
    return this.unknownCallShapes(node, keys);
  }

  private joinShapes(args: readonly TSESTree.CallExpressionArgument[], isResolve: boolean): readonly PathShape[] {
    const parts = args.map((arg) =>
      arg.type === AST_NODE_TYPES.SpreadElement ? [UNKNOWN_PATH] : this.shapesOf(arg),
    );
    return combine(parts, (left, right) => appendSegment(left, right, isResolve));
  }

  /** 列目录拿到的名字：要接在目录后面用；withFileTypes 的 parentPath 就是那个目录。 */
  private entryShapes(dir: TSESTree.Node, keys: readonly string[]): readonly PathShape[] {
    if (keys.includes("parentPath") || keys.includes("path")) return this.shapesOf(dir);
    return [{ root: "unknown", tail: "", isOpen: true, isRelative: true }];
  }

  /**
   * 不认识的函数：对着一个路径调方法（replace 之类）算还在原来的根下、结尾不明；
   * 参数里有临时目录就算临时的，有 .ts 结尾的就当它指向那个文件，有仓库目录的就当结果在那个目录下。
   */
  private unknownCallShapes(node: TSESTree.CallExpression, keys: readonly string[]): readonly PathShape[] {
    if (keys.some((key) => key !== ANY_KEY)) return [UNKNOWN_PATH];
    if (node.callee.type === AST_NODE_TYPES.MemberExpression) {
      const method = getStaticMemberName(node.callee);
      const receiver = this.shapesOf(node.callee.object);
      if (method !== null && SAME_TEXT_METHODS.has(method)) return receiver;
      const rooted = receiver.filter((shape) => shape.root !== "unknown");
      if (rooted.length > 0) return rooted.map((shape) => ({ ...shape, tail: "", isOpen: true }));
    }
    const shapes = node.arguments.flatMap((arg) =>
      arg.type === AST_NODE_TYPES.SpreadElement ? [] : this.shapesOf(arg),
    );
    if (shapes.some((shape) => shape.root === "temp")) return [TEMP_DIR];
    const sources = shapes.filter((shape) => SOURCE_FILE_RE.test(shape.tail));
    if (sources.length > 0) return sources;
    const isInRepo = shapes.some((shape) => shape.root === "repo" && !shape.isRelative && shape.isOpen);
    return [isInRepo ? REPO_DIR : UNKNOWN_PATH];
  }
}

function metaShapes(key: string | undefined): readonly PathShape[] {
  if (key === "filename" || key === "url") return [{ ...REPO_DIR, tail: ".ts" }];
  return key === "dirname" ? [REPO_DIR] : [UNKNOWN_PATH];
}

function globalShapes(name: string, keys: readonly string[]): readonly PathShape[] {
  if (name === "__dirname") return [REPO_DIR];
  if (name === "__filename") return [{ ...REPO_DIR, tail: ".ts" }];
  const envName = keys[1];
  const isTempEnv = name === "process" && keys[0] === "env" && envName !== undefined && TEMP_ENV_NAMES.has(envName);
  return [isTempEnv ? TEMP_DIR : UNKNOWN_PATH];
}

/** 被调用的函数叫什么：模块里的写成 `path.join`，全局的写成 `process.cwd`；认不出给 null。 */
function calleeName(origin: ValueOrigin): string | null {
  const exported = toModuleExport(origin);
  if (exported !== null) return [exported.module, ...exported.path].join(".");
  if (origin.node.type === AST_NODE_TYPES.Identifier) return [origin.node.name, ...origin.keys].join(".");
  return origin.node.type === AST_NODE_TYPES.MetaProperty ? ["import.meta", ...origin.keys].join(".") : null;
}
