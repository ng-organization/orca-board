// Existing functions and type members: new trailing optional inputs, new destructured fields, new optional members.
import { childNode, childNodes, identifierName, staticKey, type AstNode } from "./pretests-fixture-compat-ast.ts";
import { compareLists, nameProblem, type CompareContext, type NodeComparer } from "./pretests-fixture-compat-context.ts";
import { addedOptionalFields } from "./pretests-fixture-compat-guards.ts";
import { firstProblem, keyProblem, newPatternProblem, type Problem } from "./pretests-fixture-compat-inert.ts";
import { patternNames } from "./pretests-fixture-compat-names.ts";

/** Collected while walking the parameter list, then used for the function body. */
interface CollectedInputs {
  readonly names: Set<string>;
  readonly fields: Map<string, ReadonlySet<string>>;
}

function parameterTarget(param: AstNode): AstNode {
  return param.type === "AssignmentPattern" ? childNode(param, "left") ?? param : param;
}

/** Fields of this existing parameter that no earlier caller, no default and no code of this file can have set. */
function absentParameterFields(before: AstNode, after: AstNode, ctx: CompareContext): ReadonlySet<string> {
  const fallback = childNode(after, "right");
  const isDefaultReadable = after.type !== "AssignmentPattern"
    || (fallback?.type === "ObjectExpression" && childNodes(fallback, "properties").every((property) => staticKey(property) !== undefined));
  if (!isDefaultReadable) return new Set();
  const fields = addedOptionalFields(childNode(parameterTarget(before), "typeAnnotation"), childNode(parameterTarget(after), "typeAnnotation"), ctx.types);
  return new Set([...fields].filter((field) => keyProblem(field) === undefined && !ctx.module.writtenKeys.has(field)));
}

function comparePattern(before: AstNode, after: AstNode, absent: ReadonlySet<string>, inputs: CollectedInputs, ctx: CompareContext): Problem {
  const oldItems = childNodes(before, "properties");
  return ctx.engine.fields(before, after, ctx, ["properties"]) ?? compareLists(oldItems, childNodes(after, "properties"), {
    match: (old, now) => ctx.engine.nodes(old, now, ctx),
    insert: (added) => {
      if (oldItems.some((item) => item.type === "RestElement")) return "new destructured field is taken out of an existing rest binding";
      const names = patternNames(added);
      const binding = childNode(added, "value");
      const key = staticKey(added);
      const problem = keyProblem(key) ?? nameProblem(names, ctx.before) ?? newPatternProblem(binding);
      if (problem !== undefined) return `new destructured field "${key ?? names.join(", ")}" ${problem}`;
      const name = identifierName(binding);
      if (name !== undefined && key !== undefined && absent.has(key)) inputs.names.add(name);
      return undefined;
    },
    missing: (old) => `existing destructured field was removed, changed or moved (${staticKey(old) ?? old.type})`,
  });
}

function compareParameter(before: AstNode, after: AstNode, inputs: CollectedInputs, ctx: CompareContext): Problem {
  if (before.type !== after.type) return `existing parameter ${patternNames(before).join(", ")} changed form`;
  const absent = absentParameterFields(before, after, ctx);
  const oldTarget = parameterTarget(before);
  const newTarget = parameterTarget(after);
  const name = identifierName(newTarget);
  if (name !== undefined) inputs.fields.set(name, absent);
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

function compareParameters(before: AstNode, after: AstNode, name: string | undefined, inputs: CollectedInputs, ctx: CompareContext): Problem {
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
    const added = identifierName(param);
    if (onlyCalledDirectly && added !== undefined) inputs.names.add(added);
    return undefined;
  });
}

export function compareFunctions(before: AstNode, after: AstNode, outer: CompareContext): Problem {
  const inputs: CollectedInputs = { names: new Set(outer.inputs.names), fields: new Map(outer.inputs.fields) };
  const signature: CompareContext = { ...outer, inBody: false, functionName: undefined };
  const name = before.type === "FunctionDeclaration" ? identifierName(childNode(before, "id")) : outer.functionName;
  return compareParameters(before, after, name, inputs, signature)
    ?? outer.engine.fields(before, after, signature, ["params", "body"])
    ?? outer.engine.values(before["body"], after["body"], { ...signature, inputs, inBody: true }, "body");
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
