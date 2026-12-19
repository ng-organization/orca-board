import type {
  InferContractRouterInputs,
  InferContractRouterOutputs,
} from "@orpc/contract";
import { AGENT_NOT_FOUND_ERROR } from "../api-definition/errors.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { MACHINE_UNREACHABLE_ERROR } from "../conversation/conversation-errors.ts";
import {
  AGENT_LAUNCH_FAILED_ERROR,
  BOARD_DEVICE_CREDENTIAL_REQUIRED_ERROR,
  INVALID_QUESTION_ANSWER_ERROR,
  LAUNCH_PROVIDER_UNSUPPORTED_ERROR,
  MACHINE_NOT_FOUND_ERROR,
  OBSERVED_FREE_TEXT_NOT_ALLOWED_ERROR,
  OBSERVED_SCREEN_MISMATCH_ERROR,
  QUESTION_ALREADY_RESOLVED_ERROR,
  QUESTION_NOT_ANSWERABLE_ON_BOARD_ERROR,
  QUESTION_NOT_FOUND_ERROR,
} from "./question-errors.ts";
import { QuestionsChangedEventSchema } from "./question-events.ts";
import {
  ApprovalQuestionDetailSchema,
  AskUserQuestionDetailSchema,
  ClaudePermissionHookOutputSchema,
  LoginQuestionDetailSchema,
  PermissionSuggestionOptionSchema,
  ResolvedQuestionAnswerSchema,
  SubmitQuestionAnswerPayloadSchema,
} from "./question-types.ts";
import {
  AnswerQuestionInputSchema,
  AnswerQuestionOutputSchema,
  CancelQuestionInputSchema,
  CancelQuestionOutputSchema,
  LaunchAgentInputSchema,
  LaunchAgentOutputSchema,
  ListQuestionsOutputSchema,
  PendingQuestionSchema,
  ProjectQuestionGroupSchema,
  RegisterQuestionInputSchema,
  RegisterQuestionOutputSchema,
  WaitQuestionInputSchema,
  WaitQuestionOutputSchema,
} from "./questions.ts";
import { computeContractVersion } from "../api-definition/version.ts";

const HOOK_OR_ROLE_ACCESS = {
  auth: "bearer",
  allowedIdentities: ["role", "standalone_agent"],
} as const;

const HOOK_OR_ROLE_SCOPE = {
  role: "bound_project",
  standaloneAgent: "self_only",
} as const;

const OWNER_ONLY_ACCESS = {
  auth: "bearer",
  allowedIdentities: ["owner"],
} as const;

export const registerQuestionProcedure = defineProcedure({
  method: "POST",
  path: "/questions",
  summary: "Register a pending approval or user question in memory",
  description:
    "Called by Claude Code PermissionRequest hooks (standalone_agent short-lived credential) or by AI roles via orca CLI (ADR 0017 & ADR 0020). Stores the pending question strictly in backend memory (never persisted to SQLite), supports idempotent retries via clientRequestId, and binds the question strictly to the caller's terminal or role project.",
  tags: ["questions"],
  access: HOOK_OR_ROLE_ACCESS,
  scope: HOOK_OR_ROLE_SCOPE,
  cli: { exposeToAiCli: true },
})
  .errors(AGENT_NOT_FOUND_ERROR)
  .input(RegisterQuestionInputSchema)
  .output(RegisterQuestionOutputSchema);

export const waitQuestionProcedure = defineProcedure({
  method: "POST",
  path: "/questions/{questionId}/wait",
  summary: "Short-window long-poll for the owner's answer to a registered question",
  description:
    "Holds up to timeoutSeconds (default 25s, max 30s) waiting for an owner answer or cancellation to avoid Node/undici 300s idle timeouts. Returns status=pending on window expiry so the hook reconnects with the same questionId; returns 404 QUESTION_NOT_FOUND if the backend restarted and dropped in-memory questions, signaling the hook to re-register with its original payload.",
  tags: ["questions"],
  access: HOOK_OR_ROLE_ACCESS,
  scope: HOOK_OR_ROLE_SCOPE,
  cli: { exposeToAiCli: true },
})
  .errors(QUESTION_NOT_FOUND_ERROR)
  .input(WaitQuestionInputSchema)
  .output(WaitQuestionOutputSchema);

export const cancelQuestionProcedure = defineProcedure({
  method: "POST",
  path: "/questions/{questionId}/cancel",
  summary: "Withdraw a pending question when handled in terminal or aborted",
  description:
    "Called by a PermissionRequest hook upon receiving SIGTERM (terminal answered first or hook timed out) or by a role withdrawing its own question. Immediately cancels the in-memory question and broadcasts questions_changed.",
  tags: ["questions"],
  access: HOOK_OR_ROLE_ACCESS,
  scope: HOOK_OR_ROLE_SCOPE,
  cli: { exposeToAiCli: true },
})
  .errors(QUESTION_NOT_FOUND_ERROR)
  .input(CancelQuestionInputSchema)
  .output(CancelQuestionOutputSchema);

export const listQuestionsProcedure = defineProcedure({
  method: "GET",
  path: "/questions",
  summary: "List all pending questions ordered oldest-first and grouped by project",
  description:
    "Owner-only endpoint returning all pending in-memory hook/CLI questions (answerableOnBoard=true), observed questions extracted from conversation files for manually launched sessions (answerableOnBoard=true when structured options/approval are recognized on a reachable terminal, or answerableOnBoard=false when falling back to raw terminal screen), and login reminders (always answerableOnBoard=false) without forwarding login links or terminal screens.",
  tags: ["questions"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
}).output(ListQuestionsOutputSchema);

export const answerQuestionProcedure = defineProcedure({
  method: "POST",
  path: "/questions/{questionId}/answer",
  summary: "Submit an owner answer for one pending question from a paired board device",
  description:
    "Answers a single pending question by id (never batch approve-all). Strictly requires an owner credential issued to a paired board device (rejects owner CLI disk credentials with 403 BOARD_DEVICE_CREDENTIAL_REQUIRED so local AI processes cannot self-approve). Rejects login or unanswerable fallback items with 409 QUESTION_NOT_ANSWERABLE_ON_BOARD. For answerable observed questions, rejects free text with 400 OBSERVED_FREE_TEXT_NOT_ALLOWED, verifies the live terminal screen before sending allowlisted navigation/selection keys (409 OBSERVED_SCREEN_MISMATCH with 0 key presses on mismatch), and re-reads the screen to confirm the prompt passed. For worker roles, forces updatedPermissions[].destination='session'.",
  tags: ["questions"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
})
  .errors({
    ...BOARD_DEVICE_CREDENTIAL_REQUIRED_ERROR,
    ...QUESTION_NOT_FOUND_ERROR,
    ...QUESTION_ALREADY_RESOLVED_ERROR,
    ...QUESTION_NOT_ANSWERABLE_ON_BOARD_ERROR,
    ...INVALID_QUESTION_ANSWER_ERROR,
    ...OBSERVED_SCREEN_MISMATCH_ERROR,
    ...OBSERVED_FREE_TEXT_NOT_ALLOWED_ERROR,
  })
  .input(AnswerQuestionInputSchema)
  .output(AnswerQuestionOutputSchema);

export const launchAgentProcedure = defineProcedure({
  method: "POST",
  path: "/agents/launch",
  summary: "Launch claude or agy inside herdr-core with single-run hook and short-lived credential",
  description:
    "Owner-only endpoint invoked by `orca run claude` and `orca run agy`. Starts the provider inside herdr-core (locally or on a remote machine) forwarding extra args verbatim. For claude_code, stages a temporary single-run PermissionRequest hook script, --settings file (timeout=604800), and a 0600 short-lived terminal-bound credential file without exposing tokens in argv, and revokes the credential when the terminal exits.",
  tags: ["agents"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
})
  .errors({
    ...LAUNCH_PROVIDER_UNSUPPORTED_ERROR,
    ...MACHINE_NOT_FOUND_ERROR,
    ...MACHINE_UNREACHABLE_ERROR,
    ...AGENT_LAUNCH_FAILED_ERROR,
  })
  .input(LaunchAgentInputSchema)
  .output(LaunchAgentOutputSchema);

/**
 * Segment 5 centralized question answering and `orca run` sub-contract
 * (ADR 0017, ADR 0020 & decisions #49). Mounted by `apps/server` alongside
 * Segments 1 and 3 and consumed by `apps/cli` for `orca run` and AI CLI ask.
 */
export const segment5Contract = {
  questions: {
    register: registerQuestionProcedure,
    wait: waitQuestionProcedure,
    cancel: cancelQuestionProcedure,
    list: listQuestionsProcedure,
    answer: answerQuestionProcedure,
  },
  agents: {
    launch: launchAgentProcedure,
  },
} as const;

export type Segment5Contract = typeof segment5Contract;
export type Segment5ContractInputs =
  InferContractRouterInputs<Segment5Contract>;
export type Segment5ContractOutputs =
  InferContractRouterOutputs<Segment5Contract>;

export const SEGMENT5_CONTRACT_VERSION =
  computeContractVersion(segment5Contract);

export const SEGMENT5_COMMON_SCHEMAS = {
  PermissionSuggestionOption: { schema: PermissionSuggestionOptionSchema },
  ApprovalQuestionDetail: { schema: ApprovalQuestionDetailSchema },
  AskUserQuestionDetail: { schema: AskUserQuestionDetailSchema },
  LoginQuestionDetail: { schema: LoginQuestionDetailSchema },
  PendingQuestion: { schema: PendingQuestionSchema },
  ProjectQuestionGroup: { schema: ProjectQuestionGroupSchema },
  ListQuestionsOutput: { schema: ListQuestionsOutputSchema },
  RegisterQuestionInput: { schema: RegisterQuestionInputSchema },
  RegisterQuestionOutput: { schema: RegisterQuestionOutputSchema },
  WaitQuestionInput: { schema: WaitQuestionInputSchema },
  WaitQuestionOutput: { schema: WaitQuestionOutputSchema },
  CancelQuestionInput: { schema: CancelQuestionInputSchema },
  CancelQuestionOutput: { schema: CancelQuestionOutputSchema },
  SubmitQuestionAnswerPayload: { schema: SubmitQuestionAnswerPayloadSchema },
  ResolvedQuestionAnswer: { schema: ResolvedQuestionAnswerSchema },
  ClaudePermissionHookOutput: { schema: ClaudePermissionHookOutputSchema },
  AnswerQuestionInput: { schema: AnswerQuestionInputSchema },
  AnswerQuestionOutput: { schema: AnswerQuestionOutputSchema },
  LaunchAgentInput: { schema: LaunchAgentInputSchema },
  LaunchAgentOutput: { schema: LaunchAgentOutputSchema },
  QuestionsChangedEvent: { schema: QuestionsChangedEventSchema },
} as const;
