import { eventIterator, type InferContractRouterInputs, type InferContractRouterOutputs } from "@orpc/contract";
import {
  InterruptAgentInputSchema, InterruptAgentOutputSchema, SendAgentMessageInputSchema,
  SendAgentMessageOutputSchema, UploadAgentImageInputSchema, UploadAgentImageOutputSchema,
} from "../agents/agent-actions.ts";
import { ConversationBlockSchema, QueuedConversationMessageSchema } from "./conversation-blocks.ts";
import { ConversationEventSchema, SubscribeConversationInputSchema } from "./conversation-events.ts";
import {
  ConversationSessionSummarySchema, GetConversationInputSchema, GetConversationOutputInputSchema,
  GetConversationOutputOutputSchema, GetConversationOutputSchema,
  ListConversationSessionsInputSchema, ListConversationSessionsOutputSchema,
} from "./conversations.ts";
import { AGENT_NOT_FOUND_ERROR } from "../api-definition/errors.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import {
  AGENT_NOT_RUNNING_ERROR, AGENT_STATUS_NOT_SENDABLE_ERROR, CONVERSATION_OUTPUT_NOT_FOUND_ERROR,
  CONVERSATION_SESSION_NOT_FOUND_ERROR, IMAGE_ATTACHMENT_NOT_FOUND_ERROR, IMAGE_TOO_LARGE_ERROR,
  INVALID_CURSOR_ERROR, MACHINE_UNREACHABLE_ERROR, TERMINAL_NOT_FOUND_ERROR, TERMINAL_NOT_READY_ERROR,
  UNSUPPORTED_IMAGE_TYPE_ERROR,
} from "./conversation-errors.ts";
import { PlainTerminalSummarySchema, ReadTerminalScreenInputSchema, ReadTerminalScreenOutputSchema } from "../terminals/terminals.ts";
import { BOARD_DEVICE_CREDENTIAL_REQUIRED_ERROR } from "../questions/question-errors.ts";
import {
  ResizeTerminalScreenInputSchema, ResizeTerminalScreenOutputSchema,
  SendTerminalScreenInputSchema, SendTerminalScreenOutputSchema,
  TerminalScreenStreamEventSchema, WatchTerminalScreenInputSchema,
} from "../terminals/terminal-screen-stream.ts";
import { computeContractVersion } from "../api-definition/version.ts";
import { SENDABLE_AGENT_STATUSES } from "../shared/vocabulary.ts";

const CONVERSATION_READ_SCOPE = { owner: "all", role: "self_only", standaloneAgent: "self_only" } as const;
const OWNER_ONLY_ACCESS = { auth: "bearer", allowedIdentities: ["owner"] } as const;
const CONVERSATION_READ_ACCESS = { auth: "bearer", allowedIdentities: ["owner", "role", "standalone_agent"] } as const;
const SENDABLE_ACTION_ERRORS = {
  ...AGENT_NOT_FOUND_ERROR, ...AGENT_STATUS_NOT_SENDABLE_ERROR, ...TERMINAL_NOT_READY_ERROR, ...MACHINE_UNREACHABLE_ERROR,
} as const;
const TERMINAL_SCREEN_ERRORS = { ...TERMINAL_NOT_FOUND_ERROR, ...MACHINE_UNREACHABLE_ERROR } as const;

export const getConversationProcedure = defineProcedure({
  method: "GET",
  path: "/agents/{agentId}/conversation",
  summary: "Read normalized conversation blocks for an agent",
  description:
    "Returns whitelisted conversation blocks (owner_message, assistant_reply, thinking, paired tool_call with optional fileDiff, divider, unreadable) with backward cursor pagination (beforeCursor/limit). Newly started agents without a conversation file return mode=empty (never falling back to terminal screen). Persistent parse failures return mode=terminal_fallback pointing to terminals.readScreen. Passing sessionId opens a previous session registered to path agentId (cross-agent sessionId returns 404 CONVERSATION_SESSION_NOT_FOUND). Cursors are server-bound cur1 tokens tied to (agentId, sessionId) without host paths (tampered or cross-target reuse returns 400 INVALID_CURSOR). Access scope: owner: all; role: self_only; standalone_agent: self_only (never cross-agent by projectId because conversation text is unmasked).",
  tags: ["conversations"],
  access: CONVERSATION_READ_ACCESS,
  scope: CONVERSATION_READ_SCOPE,
  cli: { exposeToAiCli: true },
})
  .errors({ ...AGENT_NOT_FOUND_ERROR, ...CONVERSATION_SESSION_NOT_FOUND_ERROR, ...INVALID_CURSOR_ERROR, ...MACHINE_UNREACHABLE_ERROR })
  .input(GetConversationInputSchema)
  .output(GetConversationOutputSchema);

export const listConversationSessionsProcedure = defineProcedure({
  method: "GET",
  path: "/agents/{agentId}/conversation/sessions",
  summary: "List recorded conversation sessions for an agent",
  description:
    "Returns chronologically ordered conversation sessions recorded for the agent terminal (persisted across backend restarts and retained for 24h after crashes) so callers can open previous sessions separately via conversations.get(sessionId). Access scope: owner: all; role: self_only; standalone_agent: self_only (never cross-agent by projectId).",
  tags: ["conversations"],
  access: CONVERSATION_READ_ACCESS,
  scope: CONVERSATION_READ_SCOPE,
  cli: { exposeToAiCli: true },
})
  .errors(AGENT_NOT_FOUND_ERROR)
  .input(ListConversationSessionsInputSchema)
  .output(ListConversationSessionsOutputSchema);

export const getConversationOutputProcedure = defineProcedure({
  method: "GET",
  path: "/agents/{agentId}/conversation/outputs/{outputId}",
  summary: "Fetch full content of a truncated tool output, diff, or message block",
  description:
    "Loads on-demand chunks of a truncated long output, file diff, thinking block, or message referenced by an opaque outputId registered to path agentId (cross-agent outputId returns 404 CONVERSATION_OUTPUT_NOT_FOUND), with home paths scrubbed and server-bound cur1 cursor tied to (agentId, sessionId, outputId) (mismatch returns 400 INVALID_CURSOR). Access scope: owner: all; role: self_only; standalone_agent: self_only.",
  tags: ["conversations"],
  access: CONVERSATION_READ_ACCESS,
  scope: CONVERSATION_READ_SCOPE,
  cli: { exposeToAiCli: true },
})
  .errors({ ...AGENT_NOT_FOUND_ERROR, ...CONVERSATION_OUTPUT_NOT_FOUND_ERROR, ...INVALID_CURSOR_ERROR, ...MACHINE_UNREACHABLE_ERROR })
  .input(GetConversationOutputInputSchema)
  .output(GetConversationOutputOutputSchema);

export const subscribeConversationProcedure = defineProcedure({
  method: "GET",
  path: "/agents/{agentId}/conversation/events",
  summary: "Subscribe to live incremental updates for an open conversation",
  description:
    "Owner-only SSE stream that tails the agent conversation only while subscribed (minimum 300ms throttle). Emits conversation_blocks_appended, conversation_block_updated, conversation_delivery_updated (queued/delivered/read), conversation_session_switched, and conversation_reset (on file rotation, inode change, out-of-window resync, or fallback_to_terminal).",
  tags: ["conversations"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
})
  .errors({ ...AGENT_NOT_FOUND_ERROR, ...MACHINE_UNREACHABLE_ERROR })
  .input(SubscribeConversationInputSchema)
  .output(eventIterator(ConversationEventSchema));

export const uploadAgentImageProcedure = defineProcedure({
  method: "POST",
  path: "/agents/{agentId}/images",
  summary: "Upload an image attachment for an agent message",
  description:
    "Owner-only multipart/form-data endpoint (max 8 MiB; PNG/JPEG/WebP/GIF) allowed ONLY when the target agent is in a sendable status (working, new_reply, idle; blocked with 409 AGENT_STATUS_NOT_SENDABLE when waiting, error, or unreported; retryable 503 TERMINAL_NOT_READY if still starting). Stages the image via herdr-core terminal.put into a temporary directory on the agent's machine and returns an opaque imageId strictly bound to path agentId (never exposing host paths; cross-agent reuse returns 404 IMAGE_ATTACHMENT_NOT_FOUND). Unused or expired staged images are periodically cleaned by the backend.",
  tags: ["agents"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
  allowedAgentStatuses: SENDABLE_AGENT_STATUSES,
})
  .errors({ ...SENDABLE_ACTION_ERRORS, ...IMAGE_TOO_LARGE_ERROR, ...UNSUPPORTED_IMAGE_TYPE_ERROR })
  .input(UploadAgentImageInputSchema)
  .output(UploadAgentImageOutputSchema);

export const sendAgentMessageProcedure = defineProcedure({
  method: "POST",
  path: "/agents/{agentId}/messages",
  summary: "Send a message (with optional staged images) to an agent",
  description:
    "Owner-only endpoint that sends text and optional staged imageIds via herdr-core terminal.send without --force. Allowed ONLY when the agent status is working, new_reply, or idle AND matches expectedStatus; blocked when status is waiting (approval/answer/login), error (including crashed back to shell), or unreported (409 AGENT_STATUS_NOT_SENDABLE). Every imageId must belong to path agentId's staged set (cross-agent reuse returns 404 IMAGE_ATTACHMENT_NOT_FOUND). Returns retryable 503 TERMINAL_NOT_READY if a newly started terminal has not settled yet. Initial deliveryState is delivered or queued (unfinished draft in terminal); transition to read arrives via conversation_delivery_updated once observed in newly appended conversation blocks.",
  tags: ["agents"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
  allowedAgentStatuses: SENDABLE_AGENT_STATUSES,
})
  .errors({ ...SENDABLE_ACTION_ERRORS, ...IMAGE_ATTACHMENT_NOT_FOUND_ERROR })
  .input(SendAgentMessageInputSchema)
  .output(SendAgentMessageOutputSchema);

export const interruptAgentProcedure = defineProcedure({
  method: "POST",
  path: "/agents/{agentId}/interrupt",
  summary: "Interrupt an agent's current turn without killing its process",
  description:
    "Owner-only endpoint requiring explicit confirmation (confirmed=true) that triggers herdr-core terminal.interrupt (the agent's stop key, without killing the process) and returns the observed outcome and resulting status. If the agent has already crashed/exited and is retained in error status for 24h (ADR 0013), returns 409 AGENT_NOT_RUNNING instead of 404 AGENT_NOT_FOUND.",
  tags: ["agents"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
})
  .errors({ ...AGENT_NOT_FOUND_ERROR, ...AGENT_NOT_RUNNING_ERROR, ...MACHINE_UNREACHABLE_ERROR })
  .input(InterruptAgentInputSchema)
  .output(InterruptAgentOutputSchema);

export const readTerminalScreenProcedure = defineProcedure({
  method: "GET",
  path: "/terminals/{terminalId}/screen",
  summary: "Read a read-only terminal screen snapshot",
  description:
    "Owner-only read-only endpoint backed by herdr-core terminal.read for non-AI plain terminals and agent conversation fallback views. Because terminal screen output cannot be filtered by a field whitelist, access is restricted to the owner. When lines > 0 and the terminal is working, blocked, or error, returns the visible screen with incomplete=true.",
  tags: ["terminals"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
})
  .errors(TERMINAL_SCREEN_ERRORS)
  .input(ReadTerminalScreenInputSchema)
  .output(ReadTerminalScreenOutputSchema);

export const watchTerminalScreenProcedure = defineProcedure({
  method: "GET",
  path: "/terminals/{terminalId}/screen/stream",
  summary: "Stream live terminal screen output over SSE",
  description:
    "Owner-only SSE stream backed by herdr-core terminal.attach. When cols and rows are provided together, attaches interactively with those dimensions, returns an opaque streamId in the init event for live resize updates via terminals.resizeScreen and raw terminal input via terminals.sendScreenInput, and detaches on disconnect so herdr-core restores prior dimensions; when omitted, attaches in observe mode without changing terminal dimensions. Emits init first, followed by base64 raw output bytes, resize updates, and end when the terminal exits or the stream closes.",
  tags: ["terminals"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
})
  .errors(TERMINAL_SCREEN_ERRORS)
  .input(WatchTerminalScreenInputSchema)
  .output(eventIterator(TerminalScreenStreamEventSchema));

export const resizeTerminalScreenProcedure = defineProcedure({
  method: "POST",
  path: "/terminals/{terminalId}/screen/resize",
  summary: "Resize an active terminal screen stream",
  description:
    "Owner-only endpoint that resizes an active non-observe terminal screen stream identified by streamId on path terminalId to cols by rows without writing input to the terminal. Returns 404 TERMINAL_NOT_FOUND if the terminal or streamId is unknown, already closed, or bound to another terminal.",
  tags: ["terminals"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
})
  .errors(TERMINAL_SCREEN_ERRORS)
  .input(ResizeTerminalScreenInputSchema)
  .output(ResizeTerminalScreenOutputSchema);

export const sendTerminalScreenInputProcedure = defineProcedure({
  method: "POST",
  path: "/terminals/{terminalId}/screen/input",
  summary: "Write raw terminal input bytes to an active interactive screen stream",
  description:
    "Owner-only paired-board-device endpoint that writes UTF-8 / VT100 bytes directly as a HERDR_FRAME_DATA frame on the active interactive terminal.attach stream identified by streamId on path terminalId (never calling terminal.send or terminal.keys RPCs and never sending AUTOMATIC_INPUT frames). Strictly requires an owner credential issued to a paired board device (rejects owner CLI disk/env credentials with 403 BOARD_DEVICE_CREDENTIAL_REQUIRED), and returns 404 TERMINAL_NOT_FOUND if the terminal or streamId is unknown, already closed, or bound to another terminal or device.",
  tags: ["terminals"],
  access: OWNER_ONLY_ACCESS,
  cli: { exposeToAiCli: false },
})
  .errors({ ...BOARD_DEVICE_CREDENTIAL_REQUIRED_ERROR, ...TERMINAL_SCREEN_ERRORS })
  .input(SendTerminalScreenInputSchema)
  .output(SendTerminalScreenOutputSchema);

/**
 * Segment 3 conversation, messaging, interrupt, and plain-terminal sub-contract
 * (ADR 0015 & decisions #47/#51). Merged into `contract` when #81 implements
 * the Segment 3 backend procedures.
 */
export const segment3Contract = {
  conversations: {
    get: getConversationProcedure,
    listSessions: listConversationSessionsProcedure,
    getOutput: getConversationOutputProcedure,
    subscribe: subscribeConversationProcedure,
  },
  agents: {
    uploadImage: uploadAgentImageProcedure,
    sendMessage: sendAgentMessageProcedure,
    interrupt: interruptAgentProcedure,
  },
  terminals: {
    readScreen: readTerminalScreenProcedure,
    resizeScreen: resizeTerminalScreenProcedure,
    sendScreenInput: sendTerminalScreenInputProcedure,
    watchScreen: watchTerminalScreenProcedure,
  },
} as const;

export type Segment3Contract = typeof segment3Contract;
export type Segment3ContractInputs = InferContractRouterInputs<Segment3Contract>;
export type Segment3ContractOutputs = InferContractRouterOutputs<Segment3Contract>;

export const SEGMENT3_CONTRACT_VERSION = computeContractVersion(segment3Contract);

export const SEGMENT3_COMMON_SCHEMAS = {
  PlainTerminalSummary: { schema: PlainTerminalSummarySchema },
  ConversationBlock: { schema: ConversationBlockSchema },
  QueuedConversationMessage: { schema: QueuedConversationMessageSchema },
  ConversationSessionSummary: { schema: ConversationSessionSummarySchema },
  GetConversationInput: { schema: GetConversationInputSchema },
  GetConversationOutput: { schema: GetConversationOutputSchema },
  ListConversationSessionsInput: { schema: ListConversationSessionsInputSchema },
  ListConversationSessionsOutput: { schema: ListConversationSessionsOutputSchema },
  GetConversationOutputInput: { schema: GetConversationOutputInputSchema },
  GetConversationOutputOutput: { schema: GetConversationOutputOutputSchema },
  SubscribeConversationInput: { schema: SubscribeConversationInputSchema },
  ConversationEvent: { schema: ConversationEventSchema },
  UploadAgentImageInput: { schema: UploadAgentImageInputSchema },
  UploadAgentImageOutput: { schema: UploadAgentImageOutputSchema },
  SendAgentMessageInput: { schema: SendAgentMessageInputSchema },
  SendAgentMessageOutput: { schema: SendAgentMessageOutputSchema },
  InterruptAgentInput: { schema: InterruptAgentInputSchema },
  InterruptAgentOutput: { schema: InterruptAgentOutputSchema },
  ReadTerminalScreenInput: { schema: ReadTerminalScreenInputSchema },
  ReadTerminalScreenOutput: { schema: ReadTerminalScreenOutputSchema },
  ResizeTerminalScreenInput: { schema: ResizeTerminalScreenInputSchema },
  ResizeTerminalScreenOutput: { schema: ResizeTerminalScreenOutputSchema },
  SendTerminalScreenInput: { schema: SendTerminalScreenInputSchema },
  SendTerminalScreenOutput: { schema: SendTerminalScreenOutputSchema },
  WatchTerminalScreenInput: { schema: WatchTerminalScreenInputSchema },
  TerminalScreenStreamEvent: { schema: TerminalScreenStreamEventSchema },
} as const;
