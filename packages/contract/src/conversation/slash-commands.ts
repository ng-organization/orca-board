import type { ErrorMap } from "@orpc/contract";
import { z } from "zod";
import {
  AGENT_NOT_FOUND_ERROR,
  SLASH_COMMANDS_ERROR_CODES,
} from "../api-definition/errors.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { MACHINE_UNREACHABLE_ERROR } from "./conversation-errors.ts";
import { AgentIdSchema, IsoTimestampSchema } from "../shared/identifiers.ts";

export const SLASH_COMMAND_NAME_MAX_LENGTH = 160;
export const SLASH_COMMAND_DESCRIPTION_MAX_LENGTH = 500;
export const SLASH_COMMAND_ARGUMENT_HINT_MAX_LENGTH = 200;
export const SLASH_COMMAND_MAX_ALIASES = 20;
export const SLASH_COMMANDS_MAX_COUNT = 500;

export const SlashCommandSchema = z.strictObject({
  name: z.string().min(1).max(SLASH_COMMAND_NAME_MAX_LENGTH),
  description: z.string().max(SLASH_COMMAND_DESCRIPTION_MAX_LENGTH),
  argumentHint: z.string().max(SLASH_COMMAND_ARGUMENT_HINT_MAX_LENGTH).nullable(),
  aliases: z
    .array(z.string().min(1).max(SLASH_COMMAND_NAME_MAX_LENGTH))
    .max(SLASH_COMMAND_MAX_ALIASES),
  builtin: z.boolean(),
});
export type SlashCommand = z.infer<typeof SlashCommandSchema>;

export const ListAgentSlashCommandsInputSchema = z.strictObject({
  agentId: AgentIdSchema,
  refresh: z.boolean().optional(),
});
export type ListAgentSlashCommandsInput = z.infer<
  typeof ListAgentSlashCommandsInputSchema
>;

export const ListAgentSlashCommandsOutputSchema = z.strictObject({
  supported: z.boolean(),
  commands: z.array(SlashCommandSchema).max(SLASH_COMMANDS_MAX_COUNT),
  fetchedAt: IsoTimestampSchema.nullable(),
});
export type ListAgentSlashCommandsOutput = z.infer<
  typeof ListAgentSlashCommandsOutputSchema
>;

export type SlashCommandsErrorCode = (typeof SLASH_COMMANDS_ERROR_CODES)[number];

export const SlashCommandsUnavailableErrorDataSchema = z.strictObject({
  params: z.strictObject({
    reason: z.string().min(1),
  }),
  retryable: z.literal(true),
  aiHint: z.literal("retry_with_backoff"),
});

export const SLASH_COMMANDS_UNAVAILABLE_ERROR = {
  SLASH_COMMANDS_UNAVAILABLE: {
    status: 502,
    message: "SLASH_COMMANDS_UNAVAILABLE",
    data: SlashCommandsUnavailableErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const listAgentSlashCommandsProcedure = defineProcedure({
  method: "GET",
  path: "/agents/{agentId}/slash-commands",
  summary: "List slash commands available to an agent",
  description:
    "Owner-only endpoint that lists slash commands available to a Claude Code or agy agent (cached for 10 minutes per provider, machine, and working directory unless refresh=true) and returns available skills, custom commands, plugin commands, and conversational built-in commands with home and absolute paths scrubbed. Unsupported providers (such as codex and other) return supported=false with an empty list without spawning any process.",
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
    ...SLASH_COMMANDS_UNAVAILABLE_ERROR,
  })
  .input(ListAgentSlashCommandsInputSchema)
  .output(ListAgentSlashCommandsOutputSchema);


