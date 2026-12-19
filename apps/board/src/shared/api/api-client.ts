import {
  AGENT_FILES_ERROR_CODES, API_PREFIX, AUTHORIZATION_HEADER, AgentFilesUnavailableErrorDataSchema,
  CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ERROR_MESSAGE_I18N_KEYS, ErrorCodeSchema,
  GithubUnavailableErrorDataSchema, ISSUES_ERROR_CODES, ObservedScreenMismatchErrorDataSchema,
  SEGMENT2_ERROR_CODES, SEGMENT2_ERROR_MESSAGE_I18N_KEYS, SEGMENT3_ERROR_CODES, SEGMENT5_ERROR_CODES,
  SLASH_COMMANDS_ERROR_CODES, SlashCommandsUnavailableErrorDataSchema, Segment5BoardEventSchema,
  SubscribeEventsInputSchema, agentFilesContract, boardSettingsContract, ciContract, contract, defineProcedure,
  issuesContract, pinTerminalProcedure, quotaContract, renameAgentProcedure, segment3Contract, segment5Contract,
  slashCommandsContract, type AgentFilesErrorCode, type AgentFilesUnavailableReason, type BoardSettingsOutput, type ErrorCode,
  type ErrorMessageI18nKey, type GithubUnavailableReason, type ObservedScreenMismatchReason, type Segment3ErrorCode,
  type Segment5ErrorCode, type SlashCommandsErrorCode,
} from "@orca-board/contract";
import { ORPCError, createORPCClient } from "@orpc/client";
import { eventIterator, type ContractRouterClient } from "@orpc/contract";
import { OpenAPILink } from "@orpc/openapi-client/fetch";
import { createTanstackQueryUtils, type RouterUtils } from "@orpc/tanstack-query";
import { z } from "zod";

const boardEventsSubscribeProcedure = defineProcedure({
  method: "GET",
  path: "/events",
  summary: "Board live SSE event stream",
  description: "Client contract procedure for board live SSE events.",
  tags: ["events"],
  access: { auth: "bearer", allowedIdentities: ["owner"] },
  cli: { exposeToAiCli: false },
})
  .input(SubscribeEventsInputSchema)
  .output(eventIterator(Segment5BoardEventSchema));

export const boardClientContract = {
  agents: {
    ...contract.agents,
    rename: renameAgentProcedure,
    uploadImage: segment3Contract.agents.uploadImage,
    interrupt: segment3Contract.agents.interrupt,
    listSlashCommands: slashCommandsContract.agents.listSlashCommands,
    listFiles: agentFilesContract.agents.listFiles,
  },
  board: boardSettingsContract.board,
  conversations: segment3Contract.conversations,
  terminals: { ...segment3Contract.terminals, pin: pinTerminalProcedure },
  questions: { list: segment5Contract.questions.list, answer: segment5Contract.questions.answer },
  ci: ciContract.ci,
  issues: issuesContract.issues,
  quota: quotaContract.quota,
  devices: contract.devices,
  events: { subscribe: boardEventsSubscribeProcedure },
  pairing: { create: contract.pairing.create, exchange: contract.pairing.exchange },
} as const;

export type BoardClientContract = typeof boardClientContract;

export interface BoardClientContext {
  readonly lastEventId?: string;
}

export type BoardContractClient = ContractRouterClient<BoardClientContract, BoardClientContext>;
export type BoardOrpcQueryUtils = RouterUtils<BoardContractClient>;

const Segment2ErrorCodeSchema = z.enum(SEGMENT2_ERROR_CODES);
const Segment3ErrorCodeSchema = z.enum(SEGMENT3_ERROR_CODES);
const Segment5ErrorCodeSchema = z.enum(SEGMENT5_ERROR_CODES);
const SlashCommandsErrorCodeSchema = z.enum(SLASH_COMMANDS_ERROR_CODES);
const AgentFilesErrorCodeSchema = z.enum(AGENT_FILES_ERROR_CODES);
const IssuesErrorCodeSchema = z.enum(ISSUES_ERROR_CODES);

type Segment2ErrorCode = z.infer<typeof Segment2ErrorCodeSchema>;
type Segment2ErrorMessageI18nKey = (typeof SEGMENT2_ERROR_MESSAGE_I18N_KEYS)[Segment2ErrorCode];
type IssuesErrorCode = z.infer<typeof IssuesErrorCodeSchema>;

const AlreadyResolvedParamsSchema = z.object({
  params: z.object({ status: z.enum(["answered", "cancelled"]) }),
});
const RateLimitedParamsSchema = z.object({
  params: z.object({ retryAfterMs: z.number().positive() }),
});

export type BoardApiErrorCode =
  | ErrorCode
  | Segment2ErrorCode
  | Segment3ErrorCode
  | Segment5ErrorCode
  | SlashCommandsErrorCode
  | AgentFilesErrorCode
  | IssuesErrorCode
  | "NETWORK_ERROR"
  | "UNKNOWN_ERROR";

export interface CreateBoardApiClientOptions {
  readonly baseUrl: string;
  readonly getToken: () => string | null;
  readonly fetch?: typeof globalThis.fetch;
}

export interface BoardApiClientBundle {
  readonly client: BoardContractClient;
  readonly orpc: BoardOrpcQueryUtils;
  readonly getBoardSettings: () => Promise<BoardSettingsOutput>;
  readonly fetchHealth: () => Promise<Response>;
}

export function normalizeBoardApiUrl(baseUrl: string): string {
  const trimmed = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  return `${trimmed}${API_PREFIX}`;
}

function normalizeBoardHealthUrl(baseUrl: string): string {
  const trimmed = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  return `${trimmed}/health`;
}

export function buildBoardApiHeaders(
  getToken: () => string | null,
  lastEventId?: string,
): Record<string, string> {
  const headers: Record<string, string> = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION };
  const token = getToken();
  if (token !== null && token.length > 0) headers[AUTHORIZATION_HEADER] = `Bearer ${token}`;
  if (lastEventId !== undefined && lastEventId.length > 0) headers["last-event-id"] = lastEventId;
  return headers;
}

export function createBoardApiClient(options: CreateBoardApiClientOptions): BoardApiClientBundle {
  const link = new OpenAPILink<BoardClientContext>(boardClientContract, {
    url: normalizeBoardApiUrl(options.baseUrl),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    headers: ({ context }): Record<string, string> =>
      buildBoardApiHeaders(options.getToken, context.lastEventId),
  });
  const client: BoardContractClient = createORPCClient(link);
  const orpc: BoardOrpcQueryUtils = createTanstackQueryUtils(client);
  const healthUrl = normalizeBoardHealthUrl(options.baseUrl);
  return {
    client,
    orpc,
    getBoardSettings: () => client.board.getSettings(),
    fetchHealth: () => {
      const fetchImpl = options.fetch ?? globalThis.fetch;
      return fetchImpl(healthUrl, {
        cache: "no-store",
        headers: buildBoardApiHeaders(options.getToken),
      });
    },
  };
}

function classifyOrpcCodeAndStatus(code: unknown, status: unknown): BoardApiErrorCode {
  const parsedCore = ErrorCodeSchema.safeParse(code);
  if (parsedCore.success) return parsedCore.data;
  const parsedSeg2 = Segment2ErrorCodeSchema.safeParse(code);
  if (parsedSeg2.success) return parsedSeg2.data;
  const parsedSeg3 = Segment3ErrorCodeSchema.safeParse(code);
  if (parsedSeg3.success) return parsedSeg3.data;
  const parsedSeg5 = Segment5ErrorCodeSchema.safeParse(code);
  if (parsedSeg5.success) return parsedSeg5.data;
  const parsedSlash = SlashCommandsErrorCodeSchema.safeParse(code);
  if (parsedSlash.success) return parsedSlash.data;
  const parsedFiles = AgentFilesErrorCodeSchema.safeParse(code);
  if (parsedFiles.success) return parsedFiles.data;
  const parsedIssues = IssuesErrorCodeSchema.safeParse(code);
  if (parsedIssues.success) return parsedIssues.data;
  if (status === 401) return "UNAUTHORIZED";
  if (status === 413) return "IMAGE_TOO_LARGE";
  if (status === 415) return "UNSUPPORTED_IMAGE_TYPE";
  if (status === 426) return "CONTRACT_VERSION_MISMATCH";
  if (status === 429) return "RATE_LIMITED";
  if (status === 503) return "BACKEND_UNAVAILABLE";
  return "INTERNAL_ERROR";
}

function isNetworkFailureError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (typeof error === "object" && error !== null && "name" in error) {
    return error.name === "TypeError" || error.name === "NetworkError";
  }
  return false;
}

export function classifyApiError(error: unknown): BoardApiErrorCode {
  if (error instanceof ORPCError) return classifyOrpcCodeAndStatus(error.code, error.status);
  if (isNetworkFailureError(error)) return "NETWORK_ERROR";
  return "UNKNOWN_ERROR";
}

export function extractRateLimitRetrySeconds(error: unknown): number | null {
  if (!(error instanceof ORPCError) || classifyOrpcCodeAndStatus(error.code, error.status) !== "RATE_LIMITED") {
    return null;
  }
  const parsed = RateLimitedParamsSchema.safeParse(error.data);
  return parsed.success ? Math.max(1, Math.ceil(parsed.data.params.retryAfterMs / 1000)) : null;
}

export function extractAlreadyResolvedStatus(error: unknown): "answered" | "cancelled" | null {
  if (!(error instanceof ORPCError) || error.code !== "QUESTION_ALREADY_RESOLVED") return null;
  const parsed = AlreadyResolvedParamsSchema.safeParse(error.data);
  return parsed.success ? parsed.data.params.status : null;
}

export function extractObservedScreenMismatchReason(error: unknown): ObservedScreenMismatchReason | null {
  if (!(error instanceof ORPCError) || error.code !== "OBSERVED_SCREEN_MISMATCH") return null;
  const parsed = ObservedScreenMismatchErrorDataSchema.safeParse(error.data);
  return parsed.success ? parsed.data.params.reason : null;
}

export function extractSlashCommandsUnavailableReason(error: unknown): string | null {
  if (!(error instanceof ORPCError) || error.code !== "SLASH_COMMANDS_UNAVAILABLE") return null;
  const parsed = SlashCommandsUnavailableErrorDataSchema.safeParse(error.data);
  return parsed.success ? parsed.data.params.reason : null;
}

export function extractAgentFilesUnavailableReason(error: unknown): AgentFilesUnavailableReason | null {
  if (!(error instanceof ORPCError) || error.code !== "AGENT_FILES_UNAVAILABLE") return null;
  const parsed = AgentFilesUnavailableErrorDataSchema.safeParse(error.data);
  return parsed.success ? parsed.data.params.reason : null;
}

export function extractGithubUnavailableReason(error: unknown): GithubUnavailableReason | null {
  if (!(error instanceof ORPCError) || error.code !== "GITHUB_UNAVAILABLE") return null;
  const parsed = GithubUnavailableErrorDataSchema.safeParse(error.data);
  return parsed.success ? parsed.data.params.reason : null;
}

export function getErrorMessageKey(
  code: BoardApiErrorCode,
): ErrorMessageI18nKey | Segment2ErrorMessageI18nKey | "board.issues_not_found" {
  switch (code) {
    case "NETWORK_ERROR":
    case "TERMINAL_NOT_READY":
    case "MACHINE_UNREACHABLE":
    case "AGENT_LAUNCH_FAILED":
    case "SLASH_COMMANDS_UNAVAILABLE":
    case "AGENT_FILES_UNAVAILABLE":
    case "GITHUB_UNAVAILABLE":
      return ERROR_MESSAGE_I18N_KEYS.BACKEND_UNAVAILABLE;
    case "UNKNOWN_ERROR":
      return ERROR_MESSAGE_I18N_KEYS.INTERNAL_ERROR;
    case "ISSUE_NOT_FOUND":
      return "board.issues_not_found";
    case "TERMINAL_NOT_FOUND":
    case "CONVERSATION_SESSION_NOT_FOUND":
    case "CONVERSATION_OUTPUT_NOT_FOUND":
    case "IMAGE_ATTACHMENT_NOT_FOUND":
    case "QUESTION_NOT_FOUND":
    case "MACHINE_NOT_FOUND":
      return ERROR_MESSAGE_I18N_KEYS.AGENT_NOT_FOUND;
    case "INVALID_CURSOR":
    case "IMAGE_TOO_LARGE":
    case "UNSUPPORTED_IMAGE_TYPE":
    case "INVALID_QUESTION_ANSWER":
    case "OBSERVED_FREE_TEXT_NOT_ALLOWED":
    case "LAUNCH_PROVIDER_UNSUPPORTED":
      return ERROR_MESSAGE_I18N_KEYS.INVALID_INPUT;
    case "AGENT_STATUS_NOT_SENDABLE":
    case "AGENT_NOT_RUNNING":
    case "QUESTION_ALREADY_RESOLVED":
    case "QUESTION_NOT_ANSWERABLE_ON_BOARD":
    case "OBSERVED_SCREEN_MISMATCH":
    case "BOARD_DEVICE_CREDENTIAL_REQUIRED":
      return ERROR_MESSAGE_I18N_KEYS.FORBIDDEN;
    case "DEVICE_NOT_FOUND":
    case "RATE_LIMITED":
      return SEGMENT2_ERROR_MESSAGE_I18N_KEYS[code];
    case "UNAUTHORIZED":
    case "FORBIDDEN":
    case "CONTRACT_VERSION_MISMATCH":
    case "INVALID_INPUT":
    case "AGENT_NOT_FOUND":
    case "INVALID_ONE_TIME_CODE":
    case "BACKEND_UNAVAILABLE":
    case "INTERNAL_ERROR":
      return ERROR_MESSAGE_I18N_KEYS[code];
  }
}
