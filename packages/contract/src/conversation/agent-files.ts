import type { ErrorMap } from "@orpc/contract";
import { z } from "zod";
import {
  AGENT_FILES_ERROR_CODES,
  AGENT_NOT_FOUND_ERROR,
} from "../api-definition/errors.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { MACHINE_UNREACHABLE_ERROR } from "./conversation-errors.ts";
import { AgentIdSchema, IsoTimestampSchema } from "../shared/identifiers.ts";

export const AGENT_FILES_DEFAULT_LIMIT = 50;
export const AGENT_FILES_MAX_LIMIT = 200;
export const AGENT_FILES_QUERY_MAX_LENGTH = 500;
export const AGENT_FILES_PATH_MAX_LENGTH = 4096;
export const AGENT_FILES_MAX_INDEX_FILES = 50_000;

export const AgentFileEntrySchema = z.strictObject({
  path: z.string().min(1).max(AGENT_FILES_PATH_MAX_LENGTH),
});
export type AgentFileEntry = z.infer<typeof AgentFileEntrySchema>;

export const ListAgentFilesInputSchema = z.strictObject({
  agentId: AgentIdSchema,
  query: z.string().max(AGENT_FILES_QUERY_MAX_LENGTH).optional(),
  limit: z.number().int().min(1).max(AGENT_FILES_MAX_LIMIT).optional(),
  refresh: z.boolean().optional(),
});
export type ListAgentFilesInput = z.infer<typeof ListAgentFilesInputSchema>;

export const ListAgentFilesOutputSchema = z.strictObject({
  root: z.string().min(1).max(AGENT_FILES_PATH_MAX_LENGTH),
  files: z.array(AgentFileEntrySchema).max(AGENT_FILES_MAX_LIMIT),
  truncated: z.boolean(),
  indexTruncated: z.boolean(),
  fetchedAt: IsoTimestampSchema,
});
export type ListAgentFilesOutput = z.infer<typeof ListAgentFilesOutputSchema>;

export type AgentFilesErrorCode = (typeof AGENT_FILES_ERROR_CODES)[number];

export const AGENT_FILES_UNAVAILABLE_REASONS = [
  "not_in_git_repo",
  "git_not_found",
  "git_timed_out",
  "unreadable_git_output",
  "terminal_cwd_unavailable",
  "git_command_failed",
] as const;
export const AgentFilesUnavailableReasonSchema = z.enum(AGENT_FILES_UNAVAILABLE_REASONS);
export type AgentFilesUnavailableReason = z.infer<typeof AgentFilesUnavailableReasonSchema>;

export const AgentFilesUnavailableErrorDataSchema = z.strictObject({
  params: z.strictObject({
    reason: AgentFilesUnavailableReasonSchema,
  }),
  retryable: z.boolean(),
  aiHint: z.literal("retry_with_backoff"),
});

export const AGENT_FILES_UNAVAILABLE_ERROR = {
  AGENT_FILES_UNAVAILABLE: {
    status: 502,
    message: "AGENT_FILES_UNAVAILABLE",
    data: AgentFilesUnavailableErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const listAgentFilesProcedure = defineProcedure({
  method: "GET",
  path: "/agents/{agentId}/files",
  summary: "List repository files for an agent",
  description:
    "Owner-only endpoint that resolves the git repository root for the agent's working directory on its machine, lists tracked and untracked non-ignored files via git ls-files, caches the repository index per machine and repository root for 30 seconds unless refresh=true, and returns fuzzy-matched relative paths (with root kept as the full absolute path on that machine for insertion). indexTruncated is true when the repository index hits server safety bounds.",
  tags: ["agents"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .errors({
    ...AGENT_NOT_FOUND_ERROR,
    ...MACHINE_UNREACHABLE_ERROR,
    ...AGENT_FILES_UNAVAILABLE_ERROR,
  })
  .input(ListAgentFilesInputSchema)
  .output(ListAgentFilesOutputSchema);


