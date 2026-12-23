// Existing functions and type members: new trailing optional inputs, new destructured fields, new optional members.
import { childNode, childNodes, identifierName, staticKey, type AstNode } from "./pretests-fixture-compat-ast.ts";
import { carriesNewCode, compareLists, nameProblem, type CompareContext, type NodeComparer } from "./pretests-fixture-compat-context.ts";
import { addedOptionalFields } from "./pretests-fixture-compat-guards.ts";
import { firstProblem, keyProblem, newPatternProblem, type Problem } from "./pretests-fixture-compat-inert.ts";
import { literalKeys } from "./pretests-fixture-compat-literals.ts";
import { patternNames } from "./pretests-fixture-compat-names.ts";

/** Collected while walking the parameter list, then used for the function body. */
interface InputFacts {
  readonly absent: Map<string, string | undefined>;
  readonly absentFields: Map<string, (field: string) => boolean>;
  readonly plainParams: Set<string>;
}

function parameterTarget(param: AstNode): AstNode {
  return param.type === "AssignmentPattern" ? childNode(param, "left") ?? param : param;
}

function fieldBinding(property: AstNode): AstNode | undefined {
  return childNode(property, "value");
}

function recordPlainParam(pattern: AstNode | undefined, inputs: InputFacts, ctx: CompareContext): void {
  const fallback = pattern?.type === "AssignmentPattern" ? childNode(pattern, "right") : undefined;
  if (fallback !== undefined && carriesNewCode(fallback, ctx)) return;
  for (const name of patternNames(pattern)) inputs.plainParams.add(name);
}

/** Fields of this existing parameter that earlier callers cannot have set. */
function absentParameterFields(before: AstNode, after: AstNode, ctx: CompareContext): ReadonlySet<string> {
  const fields = addedOptionalFields(childNode(parameterTarget(before), "typeAnnotation"), childNode(parameterTarget(after), "typeAnnotation"), ctx.types);
  if (after.type !== "AssignmentPattern") return fields;
  const fallback = childNode(after, "right");
  const preset = fallback?.type === "ObjectExpression" ? literalKeys(childNodes(fallback, "properties")) : undefined;
  return preset === undefined ? new Set() : new Set([...fields].filter((field) => !preset.includes(field)));
}

function comparePattern(before: AstNode, after: AstNode, absent: ReadonlySet<string>, inputs: InputFacts, ctx: CompareContext): Problem {
  const oldItems = childNodes(before, "properties");
  return ctx.engine.fields(before, after, ctx, ["properties"]) ?? compareLists(oldItems, childNodes(after, "properties"), {
    match: (old, now) => ctx.engine.nodes(old, now, ctx),
    insert: (added) => {
      if (oldItems.some((item) => item.type === "RestElement")) return "new destructured field is taken out of an existing rest binding";
      const names = patternNames(added);
      const binding = fieldBinding(added);
      const key = staticKey(added);
      const problem = keyProblem(key) ?? nameProblem(names, ctx.before) ?? newPatternProblem(binding);
      if (problem !== undefined) return `new destructured field "${key ?? names.join(", ")}" ${problem}`;
      const name = identifierName(binding);
      if (name !== undefined && key !== undefined && absent.has(key)) inputs.absent.set(name, key);
      recordPlainParam(binding, inputs, ctx);
      return undefined;
    },
    missing: (old) => `existing destructured field was removed, changed or moved (${staticKey(old) ?? old.type})`,
  });
}

function compareParameter(before: AstNode, after: AstNode, inputs: InputFacts, ctx: CompareContext): Problem {
  if (before.type !== after.type) return `existing parameter ${patternNames(before).join(", ")} changed form`;
  const absent = absentParameterFields(before, after, ctx);
  const oldTarget = parameterTarget(before);
  const newTarget = parameterTarget(after);
  const name = identifierName(newTarget);
  if (name !== undefined) inputs.absentFields.set(name, (field) => absent.has(field));
  if (oldTarget.type !== "ObjectPattern" || newTarget.type !== "ObjectPattern") return ctx.engine.nodes(before, after, ctx);
  const target = comparePattern(oldTarget, newTarget, absent, inputs, ctx);
  return target ?? (before === oldTarget ? undefined : ctx.engine.fields(before, after, ctx, ["left"]));
}

function newParameterProblem(param: AstNode, ctx: CompareContext): Problem {
  const label = `new parameter "${patternNames(param).join(", ")}"`;
  if (param.type === "Identifier" && param["optional"] !== true) return `${label} is required`;
  if (param.type !== "Identifier" && param.type !== "AssignmentPattern") return `${label} is neither optional nor defaulted (${param.type})`;
  const problem = nameProblem(patternNames(param), ctx.before) ?? newPatternProblem(param);
  return problem === undefined ? undefined : `${label}: ${problem}`;
}

/** Earlier callers pass nothing here, so the parameter is undefined or its empty default. */
function recordAbsentParameter(param: AstNode, inputs: InputFacts): void {
  const target = parameterTarget(param);
  const name = identifierName(target);
  if (param.type === "Identifier" && name !== undefined) inputs.absent.set(name, undefined);
  const fallback = childNode(param, "right");
  if (fallback?.type !== "ObjectExpression" || childNodes(fallback, "properties").length > 0) return;
  if (name !== undefined) inputs.absentFields.set(name, () => true);
  for (const property of childNodes(target, "properties")) {
    const field = property.type === "RestElement" ? undefined : identifierName(fieldBinding(property));
    if (field !== undefined) inputs.absent.set(field, undefined);
  }
}

function compareParameters(before: AstNode, after: AstNode, name: string | undefined, inputs: InputFacts, ctx: CompareContext): Problem {
  const oldParams = childNodes(before, "params");
  const newParams = childNodes(after, "params");
  if (newParams.length < oldParams.length) return "existing parameter was removed";
  const changed = firstProblem([...oldParams.entries()], ([index, param]) => {
    const now = newParams[index];
    const problem = now === undefined ? "was removed" : compareParameter(param, now, inputs, ctx);
    return problem === undefined ? undefined : `parameter "${patternNames(param).join(", ")}": ${problem}`;
  });
  if (changed !== undefined) return changed;
  // Passed around as a value or overloaded, the function may already receive extra arguments.
  const onlyCalledDirectly = name !== undefined && !ctx.module.escaped.has(name) && ctx.module.bindings.get(name) === 1;
  return firstProblem(newParams.slice(oldParams.length), (param) => {
    const problem = newParameterProblem(param, ctx);
    if (problem !== undefined) return problem;
    if (onlyCalledDirectly) recordAbsentParameter(param, inputs);
    recordPlainParam(param, inputs, ctx);
    return undefined;
  });
}

/** What the function returns may be stored, spread or asserted on wherever this file uses the function. */
function isResultReused(node: AstNode, outer: CompareContext): boolean {
  const own = node.type === "FunctionDeclaration" ? identifierName(childNode(node, "id")) : staticKey(node);
  const isReused = own !== undefined && outer.module.used.has(own);
  return node.type === "FunctionDeclaration" ? isReused : isReused || outer.frozen;
}

export function compareFunctions(before: AstNode, after: AstNode, outer: CompareContext): Problem {
  const inputs: InputFacts = {
    absent: new Map(outer.facts.absent),
    absentFields: new Map(outer.facts.absentFields),
    plainParams: new Set(outer.plainParams),
  };
  const signature: CompareContext = { ...outer, inBody: false, frozen: isResultReused(before, outer), functionName: undefined };
  const name = before.type === "FunctionDeclaration" ? identifierName(childNode(before, "id")) : outer.functionName;
  const problem = compareParameters(before, after, name, inputs, signature) ?? outer.engine.fields(before, after, signature, ["params", "body"]);
  if (problem !== undefined) return problem;
  const body: CompareContext = { ...signature, facts: inputs, plainParams: inputs.plainParams, inBody: true };
  return outer.engine.values(before["body"], after["body"], body, "body");
}

export function compareTypeMembers(listKey: string): NodeComparer {
  return (before, after, ctx) => {
    const oldMembers = childNodes(before, listKey);
    const taken = new Set(oldMembers.map((member) => staticKey(member)));
    return compareLists(oldMembers, childNodes(after, listKey), {
      match: (old, now) => {
        const difference = ctx.engine.nodes(old, now, ctx);
        return difference === undefined ? undefined : `existing member "${staticKey(old) ?? old.type}" was changed: ${difference}`;
      },
      insert: (added) => {
        const key = staticKey(added);
        if (key === undefined || (added.type !== "TSPropertySignature" && added.type !== "TSMethodSignature")) return `new type member is not a plain field (${added.type})`;
        if (taken.has(key)) return `type member "${key}" was changed, moved or declared again`;
        taken.add(key);
        return added["optional"] === true ? undefined : `new member "${key}" is required`;
      },
      missing: (old) => `existing member "${staticKey(old) ?? old.type}" was removed or moved`,
    });
  };
}
