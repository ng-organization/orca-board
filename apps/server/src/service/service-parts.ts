import { loadPartModules, type LoadedOrchestrationConfig } from "@orca-board/host-runtime";
import type { ServerConfig } from "../adapters/config.ts";
import type { GithubCliAdapter } from "../adapters/github-cli.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AgentActionService } from "./agent-action-service.ts";
import type { AgentFilesService } from "./agent-files-service.ts";
import type { AgentLaunchService } from "./agent-launch-service.ts";
import type { AgentSlashCommandsService } from "./agent-slash-commands-service.ts";
import type { AlertsService } from "./alerts-service.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import type { CiService } from "./ci-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import type { BoardEventBus } from "./event-bus.ts";
import type { IssuesService } from "./issues-service.ts";
import type { OwnerSendService } from "./owner-send-service.ts";
import type { QuestionService } from "./question-service.ts";
import type { QuotaService } from "./quota-service.ts";
import type { RecentErrorsService } from "./recent-errors-service.ts";
import type { WorkGroupService } from "./work-group-service.ts";

const DEFAULT_SERVICE_PARTS_DIR = import.meta.dirname;

/** Not exported: only keeps the registry from being an empty interface, and `ServicePartName` leaves it out. */
declare const registryMarker: unique symbol;

/**
 * Service name -> service type. Every `*.part.ts` adds its own line:
 *
 *   declare module "./service-parts.ts" {
 *     interface ServicePartRegistry { readonly demoService: DemoService }
 *   }
 */
export interface ServicePartRegistry {
  readonly [registryMarker]?: never;
}

type ServicePartName = Extract<keyof ServicePartRegistry, string>;

/** What a part may build on. Services made by other parts are deliberately absent: parts must not depend on each other. */
export interface ServicePartDeps {
  readonly config: ServerConfig;
  /** Reads the orchestration config as it is now; call it each time instead of keeping the result. */
  readonly getOrchestration: () => Promise<LoadedOrchestrationConfig>;
  readonly store: StoragePort;
  readonly logger: ServerLogger;
  readonly herdrClient: HerdrClientPort;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly projectResolver: ProjectResolverPort;
  /**
   * The one adapter the whole server shares. No `dispose` here: the server closes it after every part, so a part must not.
   * Optional only until `startServer` passes it (#1329); it becomes required in the same change.
   */
  readonly githubCli?: Pick<GithubCliAdapter, "readJson" | "readApi">;
  readonly eventBus: BoardEventBus;
  readonly now: () => Date;
  readonly authService: AuthService;
  readonly boardService: BoardService;
  readonly conversationService: ConversationService;
  readonly agentActionService: AgentActionService;
  readonly agentSlashCommandsService: AgentSlashCommandsService;
  readonly agentFilesService: AgentFilesService;
  readonly ownerSendService: OwnerSendService;
  readonly questionService: QuestionService;
  readonly workGroupService: WorkGroupService;
  readonly agentLaunchService: AgentLaunchService;
  readonly issuesService: IssuesService;
  readonly quotaService: QuotaService;
  readonly ciService: CiService;
  readonly alertsService: AlertsService;
  readonly recentErrorsService: RecentErrorsService;
}

interface ServicePartInstance<Service> {
  readonly service: Service;
  /** Runs after the board service has started and before the port is opened. */
  start?(): void | Promise<void>;
  /** Runs once for every part that was created, even if its `start` failed or was never reached. */
  close?(): void | Promise<void>;
}

export interface ServicePart<Name extends ServicePartName = ServicePartName> {
  readonly name: Name;
  create(deps: ServicePartDeps): ServicePartInstance<ServicePartRegistry[Name]> | Promise<ServicePartInstance<ServicePartRegistry[Name]>>;
}

export function defineServicePart<Name extends ServicePartName>(part: ServicePart<Name>): ServicePart<Name> {
  return part;
}

/** Partial because a service exists only if its file was in the scanned directory. */
type ServicePartServices = Partial<ServicePartRegistry>;

export interface ServicePartsRunner {
  /** What every part is given. */
  readonly deps: ServicePartDeps;
  readonly services: Readonly<ServicePartServices>;
  /** Creates every part, starts the existing services, then starts the parts in path order. */
  startAround(startExistingServices: () => Promise<unknown>): Promise<void>;
  /** Closes the parts in reverse order, logging failures instead of throwing, then stops the existing services. */
  closeBefore(stopExistingServices: () => Promise<void>): Promise<void>;
}

export interface ServicePartSources extends Omit<ServicePartDeps, "getOrchestration" | "now"> {
  readonly loadOrchestration: (localCoreId: string | null) => Promise<LoadedOrchestrationConfig>;
}

export interface ServicePartsOptions {
  readonly servicePartsDir?: string;
  readonly now?: () => Date;
}

interface FoundPart {
  readonly file: string;
  readonly part: ServicePart;
}

interface CreatedPart {
  readonly file: string;
  readonly instance: ServicePartInstance<unknown>;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isServicePart(value: unknown): value is ServicePart {
  return isObject(value)
    && "name" in value && typeof value.name === "string" && value.name.length > 0
    && "create" in value && typeof value.create === "function";
}

function isOptionalFunction(owner: object, key: string): boolean {
  const value: unknown = Reflect.get(owner, key);
  return value === undefined || typeof value === "function";
}

function assertInstanceShape(value: unknown): void {
  if (!isObject(value) || !("service" in value) || !isOptionalFunction(value, "start") || !isOptionalFunction(value, "close")) {
    throw new Error("create() must return { service, start?, close? }");
  }
}

function describeFailure(file: string, step: string, err: unknown): Error {
  return new Error(`Service part ${file} failed to ${step}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
}

async function findServiceParts(dir: string): Promise<readonly FoundPart[]> {
  const fileByName = new Map<string, string>();
  const found: FoundPart[] = [];
  for (const { file, module } of await loadPartModules(dir)) {
    const part: unknown = isObject(module) ? Reflect.get(module, "part") : undefined;
    if (!isServicePart(part)) {
      throw new Error(`Service part ${file} must export "part" made with defineServicePart({ name, create })`);
    }
    const name: string = part.name;
    const earlierFile = fileByName.get(name);
    if (earlierFile !== undefined) {
      throw new Error(`Service name "${name}" is used by two service parts: ${earlierFile} and ${file}`);
    }
    fileByName.set(name, file);
    found.push({ file, part });
  }
  return found;
}

async function createInstance<Name extends ServicePartName>(
  part: ServicePart<Name>, deps: ServicePartDeps, services: ServicePartServices,
): Promise<ServicePartInstance<ServicePartRegistry[Name]>> {
  const instance = await part.create(deps);
  assertInstanceShape(instance);
  services[part.name] = instance.service;
  return instance;
}

async function createParts(found: readonly FoundPart[], deps: ServicePartDeps, services: ServicePartServices, created: CreatedPart[]): Promise<void> {
  for (const { file, part } of found) {
    try {
      created.push({ file, instance: await createInstance(part, deps, services) });
    } catch (err: unknown) {
      throw describeFailure(file, "create", err);
    }
  }
}

async function startParts(created: readonly CreatedPart[]): Promise<void> {
  for (const { file, instance } of created) {
    try {
      await instance.start?.();
    } catch (err: unknown) {
      throw describeFailure(file, "start", err);
    }
  }
}

async function closeParts(parts: readonly CreatedPart[], logger: ServerLogger): Promise<void> {
  for (const { file, instance } of parts) {
    try {
      await instance.close?.();
    } catch (err: unknown) {
      logger.error("service_part_close_failed", { file, error: err });
    }
  }
}

export function createServicePartsRunner(sources: ServicePartSources, options?: ServicePartsOptions): ServicePartsRunner {
  const { loadOrchestration, ...existing } = sources;
  const deps: ServicePartDeps = {
    ...existing,
    getOrchestration: () => loadOrchestration(existing.boardService.getLocalCoreId?.() ?? null),
    now: options?.now ?? (() => new Date()),
  };
  const services: ServicePartServices = {};
  const created: CreatedPart[] = [];
  return {
    deps,
    services,
    async startAround(startExistingServices): Promise<void> {
      await createParts(await findServiceParts(options?.servicePartsDir ?? DEFAULT_SERVICE_PARTS_DIR), deps, services, created);
      await startExistingServices();
      await startParts(created);
    },
    async closeBefore(stopExistingServices): Promise<void> {
      await closeParts(created.splice(0).reverse(), deps.logger);
      await stopExistingServices();
    },
  };
}
