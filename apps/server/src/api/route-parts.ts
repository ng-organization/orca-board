import { contractParts, listContractProcedures, type AnyContractRouter } from "@orca-board/contract";
import { loadPartModules } from "@orca-board/host-runtime";
import { implement, isProcedure, type AnyProcedure, type ImplementerInternalWithMiddlewares, type Router } from "@orpc/server";
import type { ServicePartDeps, ServicePartRegistry, ServicePartsRunner } from "../service/service-parts.ts";
import { createContractAuthMiddleware, type RequestContext, type ResolvedAuthContext } from "./orpc-shared.ts";

const DEFAULT_ROUTE_PARTS_DIR = import.meta.dirname;
/** How error messages name the hand-written router the parts are merged into. */
const BASE_ROUTER_FILE = "orpc-router.ts";

type ContractParts = typeof contractParts;
type ContractPartKey = Extract<keyof ContractParts, string>;
type ContractOf<Key extends ContractPartKey> =
  ContractParts[Key] extends { readonly contract: infer Contract extends AnyContractRouter } ? Contract : never;

/** Handlers go through services; these are what services themselves are built on. Left out of the type only: the object still holds them. */
type NotForHandlers = "config" | "getOrchestration" | "store" | "herdrClient" | "herdrDispatch" | "githubCli" | "eventBus";

export interface RoutePartServices extends Omit<ServicePartDeps, NotForHandlers> {
  /** Services made by `*.part.ts` files, by name. Partial because one exists only if its file was loaded. */
  readonly serviceParts: Readonly<Partial<ServicePartRegistry>>;
}

interface RoutePartContext<Contract extends AnyContractRouter> extends RoutePartServices {
  /** Implements this part's contract behind the same version, identity and access checks as the hand-written router. */
  readonly guarded: ImplementerInternalWithMiddlewares<Contract, RequestContext, RequestContext & ResolvedAuthContext>;
}

interface RoutePart<Key extends ContractPartKey> {
  /** `<feature>/<name>` of the contract part whose procedures this file handles, all of them and no others. */
  readonly contractPart: Key;
  build(ctx: RoutePartContext<ContractOf<Key>>): Router<ContractOf<Key>, RequestContext>;
}

/** What is known about a part that was found by file name: its shape was checked, its types are gone. */
interface LoadedRoutePart {
  readonly contractPart: string;
  build(ctx: RoutePartServices & { readonly guarded: unknown }): unknown;
}

export interface FoundRoutePart {
  readonly file: string;
  readonly part: LoadedRoutePart;
}

type ContractGroup = Readonly<Record<string, AnyContractRouter>>;

export interface RoutePartSources {
  readonly routeParts: readonly FoundRoutePart[];
  readonly contractParts: Readonly<Record<string, { readonly contract: ContractGroup }>>;
  readonly ctx: RoutePartServices;
}

interface HandlerGroup {
  readonly [key: string]: AnyProcedure | HandlerGroup;
}

/**
 * Returns its argument unchanged; it only checks the types.
 * @public Only `*.part.ts` files import it, and those are found by name.
 */
export function defineRoutePart<Key extends ContractPartKey>(part: RoutePart<Key>): RoutePart<Key> {
  return part;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isRoutePart(value: unknown): value is LoadedRoutePart {
  return isObject(value)
    && "contractPart" in value && typeof value.contractPart === "string"
    && "build" in value && typeof value.build === "function";
}

/** Loads every `*.part.ts` under `dir`, at any depth, ordered by path. */
export async function loadRouteParts(dir: string = DEFAULT_ROUTE_PARTS_DIR): Promise<readonly FoundRoutePart[]> {
  return (await loadPartModules(dir)).map(({ file, module }) => {
    const part: unknown = isObject(module) ? Reflect.get(module, "part") : undefined;
    if (!isRoutePart(part)) {
      throw new Error(`Route part ${file} must export "part" made with defineRoutePart({ contractPart, build })`);
    }
    return { file, part };
  });
}

/** Everything `createHttpApp` needs to serve the route parts. Call it once the service parts have started. */
export async function loadPartRoutes({ deps, services }: Pick<ServicePartsRunner, "deps" | "services">, dir?: string): Promise<RoutePartSources> {
  return { contractParts, routeParts: await loadRouteParts(dir), ctx: { ...deps, serviceParts: services } };
}

/** Copies a tree of handlers into plain objects, or throws at the first leaf that is not a finished handler. */
function readHandlers(file: string, value: unknown, path: readonly string[] = []): HandlerGroup {
  if (!isObject(value) || "~orpc" in value) {
    throw new Error(`Route part ${file} must return handlers grouped like its contract part, but "${path.join(".")}" is not a finished handler`);
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]: [string, unknown]) =>
    [key, isProcedure(child) ? child : readHandlers(file, child, [...path, key])]));
}

function mergeHandlers(existing: HandlerGroup, added: HandlerGroup): HandlerGroup {
  const merged: Record<string, AnyProcedure | HandlerGroup> = { ...existing };
  for (const [key, child] of Object.entries(added)) {
    const current = Object.hasOwn(merged, key) ? merged[key] : undefined;
    merged[key] = current === undefined || isProcedure(current) || isProcedure(child) ? child : mergeHandlers(current, child);
  }
  return merged;
}

/** The two objects that say which procedure something is, whether it is the contract's own or a handler. */
interface ProcedureIdentity {
  readonly "~orpc": { readonly route: object; readonly meta: object };
}

type ProceduresByPath = ReadonlyMap<string, ProcedureIdentity>;

function handledProcedures(group: HandlerGroup, prefix = ""): ProceduresByPath {
  return new Map(Object.entries(group).flatMap(([key, child]): readonly (readonly [string, ProcedureIdentity])[] =>
    isProcedure(child) ? [[`${prefix}${key}`, child]] : [...handledProcedures(child, `${prefix}${key}.`)]));
}

function declaredProcedures(contract: ContractGroup): ProceduresByPath {
  return new Map(listContractProcedures(contract).map((entry) => [entry.keyPath, entry.procedure]));
}

/**
 * Requests are matched and checked by what the handler carries, not by the name it is filed under. oRPC hands the
 * contract's own `route` (address) and `meta` (access) objects on to the handler; a test fails if an upgrade changes that.
 */
function implementsProcedure(handler: ProcedureIdentity | undefined, declared: ProcedureIdentity): boolean {
  return handler?.["~orpc"].route === declared["~orpc"].route && handler["~orpc"].meta === declared["~orpc"].meta;
}

function buildHandlers({ file, part }: FoundRoutePart, contract: ContractGroup, ctx: RoutePartServices): HandlerGroup {
  const guarded: unknown = implement(contract).$context<RequestContext>()
    .use(createContractAuthMiddleware(ctx.authService, ctx.logger, ctx.recentErrorsService));
  try {
    return readHandlers(file, part.build({ ...ctx, guarded }));
  } catch (err: unknown) {
    throw new Error(`Route part ${file} failed to build: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function quote(keyPaths: readonly string[]): string {
  return keyPaths.map((keyPath) => `"${keyPath}"`).join(", ");
}

/** Records who handles what, and throws when a handler is unknown to the contract part, taken, missing, or filed under another's name. */
function claimProcedures(found: FoundRoutePart, declared: ProceduresByPath, handled: ProceduresByPath, fileByProcedure: Map<string, string>): void {
  const { file, part: { contractPart } } = found;
  const handledPaths = [...handled.keys()];
  const unknown = handledPaths.filter((keyPath) => !declared.has(keyPath));
  if (unknown.length > 0) throw new Error(`Route part ${file} handles ${quote(unknown)}, not declared by contract part ${contractPart}`);
  const taken = handledPaths.filter((keyPath) => fileByProcedure.has(keyPath));
  if (taken.length > 0) {
    const files = new Set(taken.map((keyPath) => fileByProcedure.get(keyPath)));
    throw new Error(`${quote(taken)} handled more than once: ${[...files, file].join(" and ")}`);
  }
  const missing = [...declared.keys()].filter((keyPath) => !handled.has(keyPath));
  if (missing.length > 0) throw new Error(`Route part ${file} has no handler for ${quote(missing)} of contract part ${contractPart}`);
  const misfiled = [...declared].filter(([keyPath, procedure]) => !implementsProcedure(handled.get(keyPath), procedure)).map(([keyPath]) => keyPath);
  if (misfiled.length > 0) throw new Error(`Route part ${file} has the handler of a different procedure under ${quote(misfiled)}; build each one from guarded.<same name>`);
  for (const keyPath of handledPaths) fileByProcedure.set(keyPath, file);
}

/**
 * Merges the route parts into the hand-written router without touching it, and throws, naming the procedure
 * and the files, unless every procedure of every contract part has exactly one handler, made for it.
 *
 * Callers see the type of `base`: what the parts add is only reached over HTTP, never by name.
 */
export function assembleRouter<Base extends object>(sources: RoutePartSources & { readonly base: Base }): Base;
export function assembleRouter({ base, routeParts, contractParts: parts, ctx }: RoutePartSources & { readonly base: object }): object {
  const baseHandlers = readHandlers(BASE_ROUTER_FILE, base);
  const fileByProcedure = new Map([...handledProcedures(baseHandlers).keys()].map((keyPath) => [keyPath, BASE_ROUTER_FILE]));
  let router = baseHandlers;
  for (const found of routeParts) {
    const { file, part } = found;
    const contract = Object.hasOwn(parts, part.contractPart) ? parts[part.contractPart]?.contract : undefined;
    if (contract === undefined) throw new Error(`Route part ${file} is for contract part ${part.contractPart}, which does not exist`);
    const handlers = buildHandlers(found, contract, ctx);
    claimProcedures(found, declaredProcedures(contract), handledProcedures(handlers), fileByProcedure);
    router = mergeHandlers(router, handlers);
  }
  for (const [key, { contract }] of Object.entries(parts)) {
    const missing = [...declaredProcedures(contract).keys()].filter((keyPath) => !fileByProcedure.has(keyPath));
    if (missing.length > 0) throw new Error(`No route part handles ${quote(missing)} of contract part ${key}`);
  }
  return routeParts.length === 0 ? base : router;
}
