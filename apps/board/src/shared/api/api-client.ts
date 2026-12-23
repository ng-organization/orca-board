import {
  API_PREFIX, AUTHORIZATION_HEADER, AgentFilesUnavailableErrorDataSchema, AllErrorCodeSchema,
  CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ERROR_MESSAGE_I18N_KEYS,
  GithubUnavailableErrorDataSchema, ObservedScreenMismatchErrorDataSchema,
  RECENT_ERROR_STEP_MAX_LENGTH, RECENT_ERROR_SUMMARY_MAX_LENGTH, RecentErrorIdSchema,
  SEGMENT2_ERROR_MESSAGE_I18N_KEYS, SlashCommandsUnavailableErrorDataSchema,
  contract, type AgentFilesUnavailableReason, type AllErrorCode, type BoardSettingsOutput,
  type Contract, type ErrorMessageI18nKey, type GithubUnavailableReason,
  type ObservedScreenMismatchReason, type RecentErrorId,
} from "@orca-board/contract";
import { ORPCError, createORPCClient } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";
import { OpenAPILink } from "@orpc/openapi-client/fetch";
import { createTanstackQueryUtils, type RouterUtils } from "@orpc/tanstack-query";
import { z } from "zod";
import { HEALTH_PROBE_PATH, isFetchNetworkError } from "../shell/host-reachability.ts";

export interface BoardClientContext {
  readonly lastEventId?: string;
  readonly keepalive?: boolean;
}

export type BoardContractClient = ContractRouterClient<Contract, BoardClientContext>;
export type BoardOrpcQueryUtils = RouterUtils<BoardContractClient>;

type Segment2ErrorMessageI18nKey =
  (typeof SEGMENT2_ERROR_MESSAGE_I18N_KEYS)[keyof typeof SEGMENT2_ERROR_MESSAGE_I18N_KEYS];

const AlreadyResolvedParamsSchema = z.object({
  params: z.object({ status: z.enum(["answered", "cancelled"]) }),
});
const RateLimitedParamsSchema = z.object({
  params: z.object({ retryAfterMs: z.number().positive() }),
});
const TrackedInternalErrorDataSchema = z.object({
  params: z.object({
    errorId: RecentErrorIdSchema,
    step: z.string().min(1).max(RECENT_ERROR_STEP_MAX_LENGTH).optional(),
    summary: z.string().min(1).max(RECENT_ERROR_SUMMARY_MAX_LENGTH).optional(),
  }),
  retryable: z.boolean().optional(),
});

export interface InternalErrorDetail {
  readonly errorId: RecentErrorId;
  readonly step: string | null;
  readonly summary: string | null;
  readonly retryable: boolean;
}

export type BoardApiErrorCode =
  | AllErrorCode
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
  readonly fetchHealth: (options?: { readonly signal?: AbortSignal | null | undefined }) => Promise<Response>;
}

function normalizeBoardApiUrl(baseUrl: string): string {
  const trimmed = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  return `${trimmed}${API_PREFIX}`;
}

function normalizeBoardHealthUrl(baseUrl: string): string {
  const trimmed = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  return `${trimmed}${HEALTH_PROBE_PATH}`;
}

function buildBoardApiHeaders(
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
  const fetchWithKeepalive = (
    request: Request,
    init: RequestInit | undefined,
    extra: { readonly context: BoardClientContext },
  ): Promise<Response> => {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (extra.context.keepalive === true) {
      return fetchImpl(request, { ...init, keepalive: true });
    }
    return fetchImpl(request, init);
  };
  const link = new OpenAPILink<BoardClientContext>(contract, {
    url: normalizeBoardApiUrl(options.baseUrl),
    fetch: fetchWithKeepalive,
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
    fetchHealth: (init) => {
      const fetchImpl = options.fetch ?? globalThis.fetch;
      return fetchImpl(healthUrl, {
        cache: "no-store",
        headers: buildBoardApiHeaders(options.getToken),
        ...(init?.signal !== undefined ? { signal: init.signal } : {}),
      });
    },
  };
}

function classifyOrpcCodeAndStatus(code: unknown, status: unknown): BoardApiErrorCode {
  const parsed = AllErrorCodeSchema.safeParse(code);
  if (parsed.success) return parsed.data;
  if (status === 401) return "UNAUTHORIZED";
  if (status === 413) return "IMAGE_TOO_LARGE";
  if (status === 415) return "UNSUPPORTED_IMAGE_TYPE";
  if (status === 426) return "CONTRACT_VERSION_MISMATCH";
  if (status === 429) return "RATE_LIMITED";
  if (status === 503) return "BACKEND_UNAVAILABLE";
  return "INTERNAL_ERROR";
}

export function classifyApiError(error: unknown): BoardApiErrorCode {
  if (error instanceof ORPCError) return classifyOrpcCodeAndStatus(error.code, error.status);
  if (isFetchNetworkError(error)) return "NETWORK_ERROR";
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

export function extractInternalErrorDetail(error: unknown): InternalErrorDetail | null {
  if (!(error instanceof ORPCError) || classifyOrpcCodeAndStatus(error.code, error.status) !== "INTERNAL_ERROR") {
    return null;
  }
  const parsed = TrackedInternalErrorDataSchema.safeParse(error.data);
  if (!parsed.success) return null;
  return {
    errorId: parsed.data.params.errorId,
    step: parsed.data.params.step ?? null,
    summary: parsed.data.params.summary ?? null,
    retryable: parsed.data.retryable === true,
  };
}

export function getErrorMessageKey(
  code: BoardApiErrorCode,
):
  | ErrorMessageI18nKey
  | Segment2ErrorMessageI18nKey
  | "board.issues_not_found"
  | "board.push_subscription_not_found" {
  switch (code) {
    case "NETWORK_ERROR":
    case "TERMINAL_NOT_READY":
    case "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE":
    case "MACHINE_UNREACHABLE":
    case "MACHINE_BUSY_TIMEOUT":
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
    case "QUESTION_CHANGED":
    case "QUESTION_NOT_ANSWERABLE_ON_BOARD":
    case "OBSERVED_SCREEN_MISMATCH":
    case "BOARD_DEVICE_CREDENTIAL_REQUIRED":
      return ERROR_MESSAGE_I18N_KEYS.FORBIDDEN;
    case "DEVICE_NOT_FOUND":
    case "RATE_LIMITED":
      return SEGMENT2_ERROR_MESSAGE_I18N_KEYS[code];
    case "PUSH_SUBSCRIPTION_NOT_FOUND":
      return "board.push_subscription_not_found";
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
