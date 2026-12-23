import { AST_NODE_TYPES, ASTUtils, TSESLint, type TSESTree } from "@typescript-eslint/utils";
import { getObjectPropertyName, getStaticMemberName } from "../core/ast-nodes.ts";
import {
  ANY_KEY,
  guaranteedEnding,
  isEmptyArray,
  isEmptyPlaceholder,
  isExported,
  isFunctionNode,
  memberKey,
  patternDefault,
  patternKeys,
  returnedExpressions,
  unwrap,
  type FunctionNode,
  type OriginKey,
} from "./value-origin-syntax.ts";

/** 一个表达式的值追到头的来处：追不下去的节点，加上还没用掉的成员名。 */
export interface ValueOrigin {
  readonly node: TSESTree.Node;
  readonly keys: readonly OriginKey[];
  /** 经过 `.filter`、`.find` 挑选，已经保证的非源码结尾，如 ".md"。 */
  readonly ending?: string;
}

export type OriginTracer = (node: TSESTree.Node) => readonly ValueOrigin[];

const MAX_TRACE_DEPTH = 40;
const MAX_TRACE_STEPS = 2_000;
const ELEMENT_CALLBACK_METHODS: ReadonlySet<string> = new Set([
  "every", "filter", "find", "findLast", "flatMap", "forEach", "map", "some",
]);
const SAME_ELEMENTS_METHODS: ReadonlySet<string> = new Set([
  "filter", "reverse", "slice", "sort", "toReversed", "toSorted",
]);
const SELECT_METHODS: ReadonlySet<string> = new Set(["filter", "find", "findLast"]);
const ADD_ELEMENT_METHODS: ReadonlySet<string> = new Set(["add", "push", "unshift"]);
const SINGLE_ELEMENT_METHODS: ReadonlySet<string> = new Set(["at", "find", "findLast", "pop", "shift"]);

/** Promise.all、Object.values 这类调用的结果取某个成员，等于对第一个参数取哪个成员；不认识的给 null。 */
function staticHelperKeys(name: string, keys: readonly OriginKey[]): readonly OriginKey[] | null {
  if (["Promise.all", "Object.freeze", "Array.from"].includes(name)) return keys;
  const [first, second, ...rest] = keys;
  if (name === "Object.values" && first !== undefined) return [ANY_KEY, ...keys.slice(1)];
  return name === "Object.entries" && second === "1" ? [ANY_KEY, ...rest] : null;
}

class Tracer {
  private readonly active = new Set<string>();
  private readonly ids = new Map<TSESTree.Node, number>();
  private readonly scopeManager: TSESLint.Scope.ScopeManager;
  private steps = 0;

  constructor(scopeManager: TSESLint.Scope.ScopeManager) {
    this.scopeManager = scopeManager;
  }

  run(node: TSESTree.Node): readonly ValueOrigin[] {
    this.steps = 0;
    return this.trace(node, []);
  }

  private trace(rawNode: TSESTree.Node, keys: readonly OriginKey[]): readonly ValueOrigin[] {
    const node = unwrap(rawNode);
    const id = this.ids.get(node) ?? this.ids.size;
    this.ids.set(node, id);
    const token = `${String(id)}|${keys.join("|")}`;
    this.steps += 1;
    if (this.active.has(token) || this.active.size > MAX_TRACE_DEPTH || this.steps > MAX_TRACE_STEPS) {
      return [{ node, keys: [...keys, ANY_KEY] }];
    }
    this.active.add(token);
    const origins = this.step(node, keys);
    this.active.delete(token);
    return origins.length === 0 ? [{ node, keys }] : origins;
  }

  /** 往前追一步；空数组表示到头了。 */
  private step(node: TSESTree.Node, keys: readonly OriginKey[]): readonly ValueOrigin[] {
    if (node.type === AST_NODE_TYPES.Identifier) return this.traceIdentifier(node, keys);
    if (node.type === AST_NODE_TYPES.MemberExpression) return this.trace(node.object, [memberKey(node), ...keys]);
    if (node.type === AST_NODE_TYPES.ConditionalExpression) {
      return this.traceResults([node.consequent, node.alternate], keys);
    }
    if (node.type === AST_NODE_TYPES.LogicalExpression) {
      return [...this.trace(node.left, keys), ...this.trace(node.right, keys)];
    }
    if (node.type === AST_NODE_TYPES.SequenceExpression) {
      return node.expressions.slice(-1).flatMap((last) => this.trace(last, keys));
    }
    if (node.type === AST_NODE_TYPES.ObjectExpression) return this.traceObject(node, keys);
    if (node.type === AST_NODE_TYPES.ArrayExpression) return this.traceArray(node, keys);
    if (node.type === AST_NODE_TYPES.CallExpression) return this.traceCall(node, keys);
    return node.type === AST_NODE_TYPES.NewExpression ? this.traceNewCollection(node, keys) : [];
  }

  private findVariable(node: TSESTree.Identifier): TSESLint.Scope.Variable | null {
    let current: TSESTree.Node = node;
    let scope = this.scopeManager.acquire(current, true);
    while (scope === null && current.type !== AST_NODE_TYPES.Program) {
      current = current.parent;
      scope = this.scopeManager.acquire(current, true);
    }
    return scope === null ? null : ASTUtils.findVariable(scope, node.name);
  }

  private traceIdentifier(node: TSESTree.Identifier, keys: readonly OriginKey[]): readonly ValueOrigin[] {
    const variable = this.findVariable(node);
    if (variable === null || variable.defs.length === 0) return [];
    const origins = variable.defs.flatMap((def) => this.traceDefinition(def, keys));
    const written = this.traceWrites(variable, keys);
    const real = [...origins, ...written].filter((origin) => !isEmptyPlaceholder(origin.node));
    return real.length > 0 ? real : origins;
  }

  private traceDefinition(def: TSESLint.Scope.Definition, keys: readonly OriginKey[]): readonly ValueOrigin[] {
    const name = def.name;
    const fallback = patternDefault(name);
    const defaults = fallback === null ? [] : this.trace(fallback, keys);
    if (def.node.type === AST_NODE_TYPES.VariableDeclarator) {
      return [...defaults, ...this.traceDeclarator(def.node, name, keys)];
    }
    if (def.type === TSESLint.Scope.DefinitionType.Parameter && isFunctionNode(def.node)) {
      return [...defaults, ...this.traceParameter(def.node, name, keys)];
    }
    return [{ node: def.node, keys }];
  }

  private traceDeclarator(
    declarator: TSESTree.VariableDeclarator, name: TSESTree.Node, keys: readonly OriginKey[],
  ): readonly ValueOrigin[] {
    const path = patternKeys(declarator.id, name);
    if (path === null) return [{ node: declarator, keys: [ANY_KEY] }];
    if (declarator.init !== null) return this.trace(declarator.init, [...path, ...keys]);
    const loop = declarator.parent.parent;
    if (loop.type === AST_NODE_TYPES.ForOfStatement) return this.trace(loop.right, [ANY_KEY, ...path, ...keys]);
    return [];
  }

  /** 声明之后的赋值：`dir = await mkdtemp(...)`、`({ dir } = await setup())`、`world.dir = ...`。 */
  private traceWrites(variable: TSESLint.Scope.Variable, keys: readonly OriginKey[]): readonly ValueOrigin[] {
    return variable.references.flatMap((ref) => {
      if (ref.isWrite() && ref.init !== true && ref.writeExpr !== undefined && ref.writeExpr !== null) {
        const assignment = ref.writeExpr.parent;
        const path = assignment?.type === AST_NODE_TYPES.AssignmentExpression ? patternKeys(assignment.left, ref.identifier) : null;
        return path === null ? [] : this.trace(ref.writeExpr, [...path, ...keys]);
      }
      const member = ref.identifier.parent;
      if (member.type !== AST_NODE_TYPES.MemberExpression || member.object !== ref.identifier) return [];
      const [first, ...rest] = keys;
      const assignment = member.parent;
      if (first === ANY_KEY && assignment.type === AST_NODE_TYPES.CallExpression && assignment.callee === member) {
        return ADD_ELEMENT_METHODS.has(memberKey(member)) ? this.traceElements(assignment.arguments, rest) : [];
      }
      if (assignment.type !== AST_NODE_TYPES.AssignmentExpression || assignment.left !== member) return [];
      return first === memberKey(member) ? this.trace(assignment.right, rest) : [];
    });
  }

  /** 函数参数：到本文件里每个调用处看传了什么；还可能从别处传进来时，另记一个「不知道」。 */
  private traceParameter(fn: FunctionNode, name: TSESTree.Node, keys: readonly OriginKey[]): readonly ValueOrigin[] {
    const unknown: ValueOrigin = { node: name, keys };
    for (const [index, param] of fn.params.entries()) {
      const isRest = param.type === AST_NODE_TYPES.RestElement;
      const path = patternKeys(isRest ? param.argument : param, name);
      if (path === null) continue;
      const argKeys = [...(isRest ? path.slice(1) : path), ...keys];
      const callback = this.traceCallbackArgument(fn, index, argKeys);
      if (callback !== null) return callback;
      const variable = this.functionVariable(fn);
      if (variable === null) return [unknown];
      const outside = isExported(fn) ? [unknown] : [];
      return [...outside, ...variable.references.flatMap((ref) => this.traceCallSite(ref, index, argKeys, unknown))];
    }
    return [unknown];
  }

  private functionVariable(fn: FunctionNode): TSESLint.Scope.Variable | null {
    if (fn.type === AST_NODE_TYPES.FunctionDeclaration) return fn.id === null ? null : this.findVariable(fn.id);
    const parent = fn.parent;
    if (parent.type !== AST_NODE_TYPES.VariableDeclarator || parent.id.type !== AST_NODE_TYPES.Identifier) return null;
    return this.findVariable(parent.id);
  }

  private traceCallSite(
    ref: TSESLint.Scope.Reference, index: number, keys: readonly OriginKey[], unknown: ValueOrigin,
  ): readonly ValueOrigin[] {
    if (ref.init === true) return [];
    const site = ref.identifier.parent;
    if (site.type === AST_NODE_TYPES.CallExpression && site.callee === ref.identifier) {
      const arg = site.arguments[index];
      if (arg === undefined) return [];
      return arg.type === AST_NODE_TYPES.SpreadElement ? [unknown] : this.trace(arg, keys);
    }
    return this.traceCallbackArgument(ref.identifier, index, keys) ?? [unknown];
  }

  /** 当回调传给数组方法或 it.each 时，参数就是那个数组的元素；不是这种用法给 null。 */
  private traceCallbackArgument(
    callback: TSESTree.Node, index: number, keys: readonly OriginKey[],
  ): readonly ValueOrigin[] | null {
    const call = callback.parent;
    if (call?.type !== AST_NODE_TYPES.CallExpression) return null;
    const callee = call.callee;
    if (callee.type === AST_NODE_TYPES.MemberExpression && call.arguments[0] === callback && index === 0) {
      const method = getStaticMemberName(callee);
      if (method === null || !ELEMENT_CALLBACK_METHODS.has(method)) return null;
      return this.trace(callee.object, [ANY_KEY, ...keys]);
    }
    if (callee.type !== AST_NODE_TYPES.CallExpression || callee.callee.type !== AST_NODE_TYPES.MemberExpression) return null;
    const rows = callee.arguments[0];
    if (rows === undefined || getStaticMemberName(callee.callee) !== "each") return null;
    return this.traceEachRows(rows, index, keys);
  }

  private traceEachRows(rows: TSESTree.Node, index: number, keys: readonly OriginKey[]): readonly ValueOrigin[] {
    return this.trace(rows, [ANY_KEY]).flatMap((row) => {
      if (row.keys.length > 0) return [{ node: row.node, keys: [...row.keys, ...keys] }];
      if (row.node.type === AST_NODE_TYPES.ArrayExpression) return this.trace(row.node, [String(index), ...keys]);
      return index === 0 ? this.trace(row.node, keys) : [];
    });
  }

  private traceObject(node: TSESTree.ObjectExpression, keys: readonly OriginKey[]): readonly ValueOrigin[] {
    const [first, ...rest] = keys;
    if (first === undefined) return [];
    return node.properties.flatMap((property) => {
      if (property.type === AST_NODE_TYPES.SpreadElement) return this.trace(property.argument, keys);
      const name = getObjectPropertyName(property);
      return first === ANY_KEY || name === null || name === first ? this.trace(property.value, rest) : [];
    });
  }

  private traceArray(node: TSESTree.ArrayExpression, keys: readonly OriginKey[]): readonly ValueOrigin[] {
    const [first, ...rest] = keys;
    if (first === undefined) return [];
    const picked = first === ANY_KEY || node.elements.some((el) => el?.type === AST_NODE_TYPES.SpreadElement)
      ? node.elements
      : node.elements.slice(Number(first), Number(first) + 1);
    return this.traceElements(picked, rest);
  }

  private traceElements(
    elements: readonly (TSESTree.Node | null)[], rest: readonly OriginKey[],
  ): readonly ValueOrigin[] {
    return elements.flatMap((element) => {
      if (element === null) return [];
      return element.type === AST_NODE_TYPES.SpreadElement
        ? this.trace(element.argument, [ANY_KEY, ...rest])
        : this.trace(element, rest);
    });
  }

  /** `new Set([...])` 的元素就是传进去的那些。 */
  private traceNewCollection(node: TSESTree.NewExpression, keys: readonly OriginKey[]): readonly ValueOrigin[] {
    const [items] = node.arguments;
    const isSet = node.callee.type === AST_NODE_TYPES.Identifier && node.callee.name === "Set";
    return isSet && items !== undefined && keys.length > 0 ? this.trace(items, keys) : [];
  }

  private traceCall(node: TSESTree.CallExpression, keys: readonly OriginKey[]): readonly ValueOrigin[] {
    const collection = this.traceCollectionCall(node, keys);
    if (collection !== null) return collection;
    const callees = this.trace(node.callee, []);
    const functions = callees.flatMap((origin) => (origin.keys.length === 0 && isFunctionNode(origin.node) ? [origin.node] : []));
    if (functions.length === 0 || functions.length !== callees.length) return [];
    return this.traceResults(functions.flatMap(returnedExpressions), keys);
  }

  /** 几种可能的结果都追；直接写着 `[]` 的那种一个元素也没有，跳过（存进变量再 push 的不在此列）。 */
  private traceResults(results: readonly TSESTree.Node[], keys: readonly OriginKey[]): readonly ValueOrigin[] {
    return results.filter((result) => !isEmptyArray(result)).flatMap((result) => this.trace(result, keys));
  }

  /** 数组方法和 Object.values、Promise.all 这类只搬运元素的调用；不是这类给 null。 */
  private traceCollectionCall(node: TSESTree.CallExpression, keys: readonly OriginKey[]): readonly ValueOrigin[] | null {
    if (node.callee.type !== AST_NODE_TYPES.MemberExpression) return null;
    const method = getStaticMemberName(node.callee);
    const target = node.callee.object;
    const [arg] = node.arguments;
    const [first, ...rest] = keys;
    if (method === null) return null;
    if (target.type === AST_NODE_TYPES.Identifier && arg !== undefined) {
      const passedKeys = staticHelperKeys(`${target.name}.${method}`, keys);
      if (passedKeys !== null) return this.trace(arg, passedKeys);
    }
    if (SINGLE_ELEMENT_METHODS.has(method)) return this.tracePicked(node, target, method, keys);
    if (first === undefined) return null;
    if (SAME_ELEMENTS_METHODS.has(method)) return this.tracePicked(node, target, method, rest);
    if ((method !== "map" && method !== "flatMap") || arg === undefined || !isFunctionNode(arg)) return null;
    const resultKeys = method === "map" ? rest : [ANY_KEY, ...rest];
    return returnedExpressions(arg).flatMap((result) => this.trace(result, resultKeys));
  }

  /** 从 target 里挑出来的元素；挑选条件保证了非源码结尾的，一并记下。 */
  private tracePicked(
    node: TSESTree.CallExpression, target: TSESTree.Node, method: string, elementKeys: readonly OriginKey[],
  ): readonly ValueOrigin[] {
    const origins = this.trace(target, [ANY_KEY, ...elementKeys]);
    const ending = SELECT_METHODS.has(method) ? guaranteedEnding(node.arguments[0], elementKeys) : null;
    return ending === null ? origins : origins.map((origin) => ({ ...origin, ending }));
  }
}

/** 只看语法树和作用域，把表达式追到它的来处：常量、导入、解构、赋值、push 进数组的元素、本文件里的函数返回值和实参都跟。 */
export function createOriginTracer(scopeManager: TSESLint.Scope.ScopeManager): OriginTracer {
  const tracer = new Tracer(scopeManager);
  return (node) => tracer.run(node);
}
