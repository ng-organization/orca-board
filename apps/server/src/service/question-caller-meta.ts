import {
  resolveRemoteProjectAlias,
  type AgentId,
  type AnswerQuestionInput,
  type AnswerQuestionOutput,
  type CancelQuestionInput,
  type CancelQuestionOutput,
  type Identity,
  type ListQuestionsOutput,
  type ObservedFreeTextReason,
  type ObservedScreenMismatchReason,
  type PendingQuestion,
  type QuestionId,
  type RegisterQuestionInput,
  type RegisterQuestionOutput,
  type RoleIdentity,
  type RoleTable,
  type WaitQuestionInput,
  type WaitQuestionOutput,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { AuthenticatedCredential } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import type { LiveOrchestrationTables } from "./orchestration-config-holder.ts";
import { questionAgentNameOf, questionAgentNameOfRecord, type QuestionAgentNameFields } from "./question-agent-name.ts";

export type ObservedReadOnlyReason =
  | "observed_terminal_only"
  | "login_on_machine";

const NO_AGENT_NAME: QuestionAgentNameFields = { agentName: null, agentDefaultFolderName: null };

export type RoleEscalationPredicate = (roleId: string) => boolean;

export function createRoleEscalationPredicate(roles?: RoleTable): RoleEscalationPredicate {
  if (roles === undefined) return (roleId) => roleId === "worker";
  const escalating = new Set(roles.filter((r) => r.escalateQuestionsToParent).map((r) => r.id));
  return (roleId) => escalating.has(roleId);
}

export interface QuestionServiceOptions {
  readonly boardService: BoardService;
  readonly conversationService?: ConversationService;
  readonly herdrDispatch?: HerdrDispatchPort;
  readonly store: StoragePort;
  readonly logger: ServerLogger;
  readonly roles?: RoleTable;
  /** 当前编排配置；传了就以它为准，不再看 roles。 */
  readonly getOrchestration?: () => Pick<LiveOrchestrationTables, "roles">;
  readonly homeDir?: string;
  readonly hookIdleGraceMs?: number;
  readonly resolvedRetentionMs?: number;
  readonly sweepIntervalMs?: number;
  readonly now?: () => Date;
}

export type QuestionServiceError =
  | { readonly ok: false; readonly code: "FORBIDDEN"; readonly identity: Identity["kind"]; readonly procedure: string }
  | { readonly ok: false; readonly code: "AGENT_NOT_FOUND"; readonly agentId: AgentId }
  | { readonly ok: false; readonly code: "QUESTION_NOT_FOUND"; readonly questionId: QuestionId }
  | { readonly ok: false; readonly code: "QUESTION_ALREADY_RESOLVED"; readonly questionId: QuestionId; readonly status: "answered" | "cancelled" }
  | { readonly ok: false; readonly code: "QUESTION_CHANGED"; readonly questionId: QuestionId }
  | { readonly ok: false; readonly code: "QUESTION_NOT_ANSWERABLE_ON_BOARD"; readonly questionId: QuestionId; readonly reason: ObservedReadOnlyReason }
  | { readonly ok: false; readonly code: "BOARD_DEVICE_CREDENTIAL_REQUIRED"; readonly procedure: string }
  | { readonly ok: false; readonly code: "INVALID_QUESTION_ANSWER"; readonly questionId: QuestionId; readonly reason: string }
  | { readonly ok: false; readonly code: "OBSERVED_SCREEN_MISMATCH"; readonly questionId: QuestionId; readonly reason: ObservedScreenMismatchReason }
  | { readonly ok: false; readonly code: "OBSERVED_FREE_TEXT_NOT_ALLOWED"; readonly questionId: QuestionId; readonly reason: ObservedFreeTextReason };

export type RegisterQuestionResult = { readonly ok: true; readonly output: RegisterQuestionOutput } | QuestionServiceError;
export type WaitQuestionResult = { readonly ok: true; readonly output: WaitQuestionOutput } | QuestionServiceError;
export type CancelQuestionResult = { readonly ok: true; readonly output: CancelQuestionOutput } | QuestionServiceError;
export type AnswerQuestionResult = { readonly ok: true; readonly output: AnswerQuestionOutput } | QuestionServiceError;

export type QuestionCaller = Identity | AuthenticatedCredential;

export interface QuestionService {
  registerQuestion(caller: QuestionCaller, input: RegisterQuestionInput): RegisterQuestionResult;
  waitQuestion(caller: QuestionCaller, input: WaitQuestionInput, signal?: AbortSignal): Promise<WaitQuestionResult>;
  cancelQuestion(caller: QuestionCaller, input: CancelQuestionInput): CancelQuestionResult;
  listQuestions(): Promise<ListQuestionsOutput>;
  findPendingQuestionIdForAgent?(agentId: AgentId): QuestionId | null;
  readPendingQuestionIdForAgent(agentId: AgentId): Promise<QuestionId | null>;
  answerQuestion(auth: AuthenticatedCredential, input: AnswerQuestionInput): Promise<AnswerQuestionResult>;
  sweepStaleQuestionsOnce(): void;
  close(): void;
}

export interface ResolvedCallerMetadata {
  readonly ok: true;
  readonly agentId: AgentId | null;
  readonly agentName: string | null;
  readonly agentDefaultFolderName: string | null;
  readonly provider: PendingQuestion["provider"];
  readonly machineCode: PendingQuestion["machineCode"];
  readonly machineLabel: string | null;
  readonly projectId: PendingQuestion["projectId"];
  readonly projectName: string | null;
  readonly isWorkerRole: boolean;
  readonly runtimeIsWaiting: boolean;
  readonly runtimeStatusSince: string | null;
  readonly runtimeTurnSeq: number | null;
}

export function normalizeQuestionCaller(
  caller: QuestionCaller,
  doesRoleEscalate: RoleEscalationPredicate = createRoleEscalationPredicate(),
): AuthenticatedCredential {
  if ("identity" in caller) return caller;
  const origin =
    caller.kind === "owner" ? "owner_cli_file" : caller.kind === "role" ? "restricted_role" : "restricted_hook";
  return {
    identity: caller,
    origin,
    boundAgentId: caller.kind === "standalone_agent" ? caller.agentId : null,
    isWorkerRole: caller.kind === "role" && doesRoleEscalate(caller.role),
  };
}

function isSameRoleIdentity(a: RoleIdentity, b: RoleIdentity): boolean {
  return (
    a.projectId === b.projectId &&
    a.role === b.role &&
    a.machineCode === b.machineCode &&
    a.workGroupId === b.workGroupId &&
    a.issueNumber === b.issueNumber &&
    a.roleInstanceId === b.roleInstanceId
  );
}

export function canAuthAccessOwnedQuestion(
  caller: AuthenticatedCredential,
  owner: AuthenticatedCredential,
  questionAgentId: AgentId | null,
): boolean {
  if (caller.identity.kind === "standalone_agent") {
    return (
      owner.identity.kind === "standalone_agent" &&
      caller.identity.agentId === owner.identity.agentId &&
      caller.identity.machineCode === owner.identity.machineCode &&
      questionAgentId === caller.identity.agentId
    );
  }
  if (caller.identity.kind === "role") {
    if (owner.identity.kind !== "role") return false;
    if (!isSameRoleIdentity(caller.identity, owner.identity)) return false;
    if (caller.boundAgentId !== owner.boundAgentId) return false;
    const lacksInstanceScope =
      caller.identity.roleInstanceId === undefined && caller.boundAgentId === null;
    if (
      lacksInstanceScope &&
      caller.tokenHash !== undefined &&
      owner.tokenHash !== undefined &&
      caller.tokenHash !== owner.tokenHash
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function resolveStandaloneMetadata(
  auth: AuthenticatedCredential,
  identity: Extract<Identity, { readonly kind: "standalone_agent" }>,
  input: RegisterQuestionInput,
  boardService: BoardService,
  store: StoragePort,
  doesRoleEscalate: RoleEscalationPredicate,
): ResolvedCallerMetadata | QuestionServiceError {
  if (
    (auth.boundAgentId !== null && auth.boundAgentId !== identity.agentId) ||
    (input.agentId !== undefined && input.agentId !== identity.agentId)
  ) {
    return { ok: false, code: "FORBIDDEN", identity: identity.kind, procedure: "questions.register" };
  }
  const runtime = boardService.getAgentRuntime(identity.agentId);
  const persisted = runtime === null ? store.getAgentRecord(identity.agentId) : null;
  const persistedProject = resolveRemoteProjectAlias(
    persisted?.lastProjectId ?? null,
    persisted?.lastProjectName ?? null,
    boardService.getRemoteProjectAliases?.(),
  );
  const knownProjectId = runtime?.summary.projectId ?? persistedProject.projectId;
  if (
    knownProjectId !== null &&
    input.projectId !== undefined &&
    input.projectId !== knownProjectId
  ) {
    return { ok: false, code: "FORBIDDEN", identity: identity.kind, procedure: "questions.register" };
  }
  const terminalRoleLabel = runtime?.terminal?.labels["orca.role"];
  const terminalEscalates = terminalRoleLabel !== undefined && doesRoleEscalate(terminalRoleLabel);
  return {
    ok: true,
    agentId: identity.agentId,
    ...(questionAgentNameOf(runtime?.summary) ?? questionAgentNameOfRecord(persisted) ?? NO_AGENT_NAME),
    provider: runtime?.summary.provider ?? persisted?.provider ?? "claude_code",
    machineCode: identity.machineCode,
    machineLabel: runtime?.summary.machineLabel ?? boardService.getMachineLabel?.(identity.machineCode) ?? null,
    projectId: knownProjectId ?? input.projectId ?? null,
    projectName: runtime?.project.name ?? persistedProject.projectName,
    isWorkerRole: auth.isWorkerRole === true || terminalEscalates || input.isWorkerRole === true,
    runtimeIsWaiting: runtime?.summary.status === "waiting",
    runtimeStatusSince: runtime?.summary.statusSince ?? null,
    runtimeTurnSeq: runtime?.summary.turnSeq ?? null,
  };
}

function resolveRoleMetadata(
  auth: AuthenticatedCredential,
  identity: RoleIdentity,
  input: RegisterQuestionInput,
  boardService: BoardService,
  doesRoleEscalate: RoleEscalationPredicate,
): ResolvedCallerMetadata | QuestionServiceError {
  if (input.source !== "cli") {
    return { ok: false, code: "FORBIDDEN", identity: identity.kind, procedure: "questions.register" };
  }
  if (input.projectId !== undefined && input.projectId !== identity.projectId) {
    return { ok: false, code: "FORBIDDEN", identity: identity.kind, procedure: "questions.register" };
  }
  if (input.agentId !== undefined && (auth.boundAgentId === null || input.agentId !== auth.boundAgentId)) {
    return { ok: false, code: "FORBIDDEN", identity: identity.kind, procedure: "questions.register" };
  }
  const boundRuntime = auth.boundAgentId !== null ? boardService.getAgentRuntime(auth.boundAgentId) : null;
  if (boundRuntime !== null && boundRuntime.summary.projectId !== identity.projectId) {
    return { ok: false, code: "FORBIDDEN", identity: identity.kind, procedure: "questions.register" };
  }
  const ownProject = boardService.listAgents(identity).projects.find((p) => p.id === identity.projectId);
  return {
    ok: true,
    agentId: auth.boundAgentId,
    ...(questionAgentNameOf(boundRuntime?.summary) ?? { agentName: identity.role, agentDefaultFolderName: null }),
    provider: boundRuntime?.summary.provider ?? null,
    machineCode: identity.machineCode,
    machineLabel: boundRuntime?.summary.machineLabel ?? boardService.getMachineLabel?.(identity.machineCode) ?? null,
    projectId: identity.projectId,
    projectName: boundRuntime?.project.name ?? ownProject?.name ?? null,
    isWorkerRole: doesRoleEscalate(identity.role) || auth.isWorkerRole === true || input.isWorkerRole === true,
    runtimeIsWaiting: boundRuntime?.summary.status === "waiting",
    runtimeStatusSince: boundRuntime?.summary.statusSince ?? null,
    runtimeTurnSeq: boundRuntime?.summary.turnSeq ?? null,
  };
}

const CLOCK_SKEW_TOLERANCE_MS = 2_000;

export function shouldCancelHookOnNonWaiting(
  rec: {
    readonly registeredAtMs: number;
    readonly registeredTurnSeq: number | null;
    readonly sawWaiting: boolean;
    readonly sawWaitingFromLiveEvent: boolean;
    readonly sawWaitingSinceMs: number | null;
  },
  statusSinceMs: number,
  turnSeq: number,
): boolean {
  const advancedTurn = rec.registeredTurnSeq !== null && turnSeq > rec.registeredTurnSeq;
  if (rec.sawWaiting) {
    if (!Number.isFinite(statusSinceMs)) return true;
    if (rec.sawWaitingFromLiveEvent) {
      return rec.sawWaitingSinceMs === null || statusSinceMs >= rec.sawWaitingSinceMs;
    }
    return statusSinceMs >= rec.registeredAtMs || advancedTurn;
  }
  return (
    (Number.isFinite(statusSinceMs) && statusSinceMs > rec.registeredAtMs + CLOCK_SKEW_TOLERANCE_MS) ||
    advancedTurn
  );
}

export function resolveQuestionCallerMetadata(
  auth: AuthenticatedCredential,
  input: RegisterQuestionInput,
  boardService: BoardService,
  store: StoragePort,
  doesRoleEscalate: RoleEscalationPredicate = createRoleEscalationPredicate(),
): ResolvedCallerMetadata | QuestionServiceError {
  if (auth.identity.kind === "standalone_agent") {
    return resolveStandaloneMetadata(auth, auth.identity, input, boardService, store, doesRoleEscalate);
  }
  if (auth.identity.kind === "role") {
    return resolveRoleMetadata(auth, auth.identity, input, boardService, doesRoleEscalate);
  }
  return { ok: false, code: "FORBIDDEN", identity: auth.identity.kind, procedure: "questions.register" };
}
