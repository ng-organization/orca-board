import { isContractProcedure, type AnyContractRouter, type AnySchema } from "@orpc/contract";
import { z } from "zod";
import type { ContractPart, ContractPartModule, ContractPartRegistry } from "./contract-part.ts";
import { listContractProcedures, readRecordProperty } from "./procedure.ts";

const PART_FILE_SUFFIX = ".part.ts";
/** How error messages name the hand-written list the parts are merged into. */
const BASE_CONTRACT_FILE = "contract.ts";

type PartKey = Extract<keyof ContractPartRegistry, string>;
type RegisteredPart = { [Key in PartKey]: ContractPartRegistry[Key] }[PartKey];
type UnionToIntersection<Union> =
  (Union extends unknown ? (value: Union) => void : never) extends (value: infer Merged) => void ? Merged : never;
/** `Added` is a union with one member per part, or `never` while nothing is registered, which leaves `Base` untouched. */
type MergeInto<Base, Added> = UnionToIntersection<Base | Added>;
type FieldOf<Part, Field extends keyof ContractPart> = Part extends Readonly<Record<Field, infer Value>> ? Value : never;

/** Every registered part, keyed by `<feature>/<name>`. */
type ContractParts = { readonly [Key in PartKey]: ContractPartRegistry[Key] };

export interface BaseContract<Router, CommonSchemas> {
  readonly contract: Router;
  readonly commonSchemas: CommonSchemas;
}

export interface AssembledContract<Router, CommonSchemas> {
  readonly contract: MergeInto<Router, FieldOf<RegisteredPart, "contract">>;
  readonly commonSchemas: MergeInto<CommonSchemas, FieldOf<RegisteredPart, "commonSchemas">>;
  readonly parts: ContractParts;
}

type UntypedCommonSchemas = Readonly<Record<string, unknown>>;

interface ContractSource extends BaseContract<AnyContractRouter, UntypedCommonSchemas> {
  readonly file: string;
}

function isPlainObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRouter(value: unknown): value is AnyContractRouter {
  return isContractProcedure(value) || isRouterGroup(value);
}

function isRouterGroup(value: unknown): value is Readonly<Record<string, AnyContractRouter>> {
  return isPlainObject(value) && !isContractProcedure(value) && Object.values(value).every(isRouter);
}

function isSchema(value: unknown): value is AnySchema {
  return isPlainObject(value) && "~standard" in value;
}

/** Strict, because `defineContractPart` infers the exact type and so cannot report a misspelled field. */
const ContractPartSchema = z.strictObject({
  contract: z.custom<ContractPart["contract"]>(isRouterGroup, "must be an object whose leaves are all procedures"),
  commonSchemas: z.record(z.string(), z.strictObject({ schema: z.custom<AnySchema>(isSchema, "must be a schema") })).optional(),
  cliAliases: z.record(z.string(), z.array(z.array(z.string().min(1)).min(1))).optional(),
  cliSummaryKeys: z.record(z.string(), z.string().min(1)).optional(),
  values: z.record(z.string(), z.unknown()).optional(),
});

function assertContractPart(file: string, value: unknown): asserts value is ContractPart {
  const checked = ContractPartSchema.safeParse(value);
  if (!checked.success) {
    throw new Error(
      `Contract part ${file} must export "part" made with defineContractPart({ contract, ... }):\n${z.prettifyError(checked.error)}`,
    );
  }
}

/** CLI text for a procedure lives with that procedure; anything else is a typo or would override another file. */
function assertCliKeysAreOwn(file: string, part: ContractPart): void {
  const own = new Set(listContractProcedures(part.contract).map((entry) => entry.keyPath));
  for (const keyPath of [...Object.keys(part.cliAliases ?? {}), ...Object.keys(part.cliSummaryKeys ?? {})]) {
    if (!own.has(keyPath)) {
      throw new Error(`Contract part ${file} declares CLI text for "${keyPath}", which is not one of its own procedures`);
    }
  }
}

function readPart({ file, module }: ContractPartModule): ContractPart {
  const part = readRecordProperty(module, "part");
  assertContractPart(file, part);
  assertCliKeysAreOwn(file, part);
  return part;
}

function throwDuplicate(what: string, files: readonly string[]): never {
  throw new Error(`${what} is registered more than once: ${files.join(" and ")}`);
}

function hasKeyPath(router: AnyContractRouter, path: readonly string[]): boolean {
  let node: AnyContractRouter | undefined = router;
  for (const key of path) {
    if (node === undefined || isContractProcedure(node)) return false;
    node = Object.hasOwn(node, key) ? node[key] : undefined;
  }
  return node !== undefined;
}

/** Groups merge level by level into new objects; a procedure never merges with anything. `onClash` gets the key path. */
function mergeRouters(
  existing: AnyContractRouter,
  added: AnyContractRouter,
  path: readonly string[],
  onClash: (path: readonly string[]) => never,
): AnyContractRouter {
  if (isContractProcedure(existing) || isContractProcedure(added)) return onClash(path);
  const merged: Record<string, AnyContractRouter> = { ...existing };
  for (const [key, child] of Object.entries(added)) {
    const current = Object.hasOwn(merged, key) ? merged[key] : undefined;
    merged[key] = current === undefined ? child : mergeRouters(current, child, [...path, key], onClash);
  }
  return merged;
}

function mergeContracts(sources: readonly ContractSource[], base: AnyContractRouter): AnyContractRouter {
  let merged = base;
  for (const [index, source] of sources.entries()) {
    if (index === 0) continue;
    merged = mergeRouters(merged, source.contract, [], (path) => {
      const files = sources.slice(0, index + 1).filter((other) => hasKeyPath(other.contract, path)).map((other) => other.file);
      return throwDuplicate(`Contract key "${path.join(".")}"`, files);
    });
  }
  return merged;
}

/** Path parameters match whatever they are called, so `/a/{id}` and `/a/{name}` are the same route. */
function routeIdentity(method: string, path: string): string {
  return `${method} ${path.replace(/\{(\+?)[^{}]+\}/gu, "{$1}")}`;
}

function assertRoutesAreUnique(sources: readonly ContractSource[]): void {
  const firstFileByRoute = new Map<string, string>();
  for (const source of sources) {
    for (const { procedure } of listContractProcedures(source.contract)) {
      const { method = "POST", path } = procedure["~orpc"].route;
      // A missing path is reported by check:openapi together with the other missing metadata.
      if (path === undefined) continue;
      const identity = routeIdentity(method, path);
      const firstFile = firstFileByRoute.get(identity);
      if (firstFile !== undefined) throwDuplicate(`Route "${method} ${path}"`, [firstFile, source.file]);
      firstFileByRoute.set(identity, source.file);
    }
  }
}

function mergeCommonSchemas(sources: readonly ContractSource[]): UntypedCommonSchemas {
  const firstFileByName = new Map<string, string>();
  const merged: Record<string, unknown> = {};
  for (const source of sources) {
    for (const [name, schema] of Object.entries(source.commonSchemas)) {
      const firstFile = firstFileByName.get(name);
      if (firstFile !== undefined) throwDuplicate(`Common schema "${name}"`, [firstFile, source.file]);
      firstFileByName.set(name, source.file);
      merged[name] = schema;
    }
  }
  return merged;
}

/**
 * Merges the parts into the hand-written contract without touching either, and throws, naming every file
 * involved, when a part is malformed or a key path, route or common schema name is registered twice.
 *
 * The first signature is what callers see. It relies on each part being registered in `ContractPartRegistry`
 * under its own path, which types alone cannot prove; a test compares the registry with the files.
 */
export function assembleContract<Router extends AnyContractRouter, CommonSchemas extends UntypedCommonSchemas>(
  base: BaseContract<Router, CommonSchemas>,
  modules: readonly ContractPartModule[],
): AssembledContract<Router, CommonSchemas>;
export function assembleContract(
  base: BaseContract<AnyContractRouter, UntypedCommonSchemas>,
  modules: readonly ContractPartModule[],
): BaseContract<AnyContractRouter, UntypedCommonSchemas> & { readonly parts: Readonly<Record<string, ContractPart>> } {
  const found = modules.map((entry) => ({ file: entry.file, part: readPart(entry) }));
  const sources: readonly ContractSource[] = [
    { file: BASE_CONTRACT_FILE, ...base },
    ...found.map(({ file, part }) => ({ file, contract: part.contract, commonSchemas: part.commonSchemas ?? {} })),
  ];
  const contract = mergeContracts(sources, base.contract);
  assertRoutesAreUnique(sources);
  return {
    contract,
    commonSchemas: mergeCommonSchemas(sources),
    parts: Object.fromEntries(found.map(({ file, part }) => [file.slice(0, -PART_FILE_SUFFIX.length), part])),
  };
}
