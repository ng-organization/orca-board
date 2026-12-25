import { createHash } from "node:crypto";
import {
  MAX_OBSERVED_SCREEN_CHARS,
  type AgentId,
  type AgentSummary,
  type ApprovalQuestionDetail,
  type ConversationBlock,
  type ObservedApprovalReadOnlyReason,
  type PendingQuestion,
  type QuestionId,
  type TerminalId,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../../adapters/herdr-types.ts";
import type { ExtractedObservedQuestion } from "../../adapters/observed-question-extractor.ts";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import { resolveAgentWorkingDir } from "../agent-working-dir.ts";
import type { BoardService } from "../board-service.ts";
import { makeObservedQuestionId } from "../question-helpers.ts";
import {
  readApprovalBox,
  type ApprovalBox,
  type ApprovalTerminal,
} from "./approval-box-screen.ts";
import { hasRecordedFileChangeHazard } from "./file-change-evidence.ts";
import {
  readObservedFallbackScreen,
  readTerminalScreenForObserved,
  type ObservedScreenReadContext,
} from "./observed-screen-read.ts";

export interface ScreenApprovalCardSource {
  readonly baseId: QuestionId;
  readonly cardId: QuestionId;
  readonly statusMs: number;
  readonly box: ApprovalBox;
  readonly targetPath: string | null;
}

export type ScreenApprovalBuildOutcome =
  | {
      readonly answerable: true;
      readonly id: QuestionId;
      readonly detail: ApprovalQuestionDetail;
      readonly source: ScreenApprovalCardSource;
    }
  | {
      readonly answerable: false;
      readonly reason: ObservedApprovalReadOnlyReason;
      readonly detail: ApprovalQuestionDetail;
      readonly fallbackScreen: string | null;
    };

type ScreenReadAttempt =
  | { readonly ok: true; readonly content: string; readonly incomplete: boolean }
  | { readonly ok: false; readonly reason: "screen-unavailable" };

const CLAUDE_SCREEN_ONLY_APPROVAL_TOOLS = /^(?:bash|edit|update|write|multiedit|notebookedit)$/iu;
const STATUS_PREFIXES: readonly (readonly ["Bash" | "Update" | "Write", string])[] = [
  ["Bash", "approve Bash: "],
  ["Update", "approve Update: "],
  ["Write", "approve Write: "],
];

export function isClaudeScreenOnlyApprovalTool(toolName: string | null | undefined): boolean {
  return toolName !== null && toolName !== undefined && CLAUDE_SCREEN_ONLY_APPROVAL_TOOLS.test(toolName.trim());
}

export function isBlockedClaudeRecordedApproval(
  question: Pick<PendingQuestion, "kind" | "provider" | "approval">,
  approvalCard: ScreenApprovalCardSource | undefined,
): boolean {
  return (
    approvalCard === undefined &&
    question.kind === "approval" &&
    question.provider === "claude_code" &&
    isClaudeScreenOnlyApprovalTool(question.approval?.toolName)
  );
}

function parseThreeToolStatus(
  message: string | null | undefined,
): { readonly tool: "Bash" | "Update" | "Write"; readonly target: string } | null {
  if (message === null || message === undefined) return null;
  for (const [tool, prefix] of STATUS_PREFIXES) {
    if (message.startsWith(prefix)) {
      const target = message.slice(prefix.length);
      return target.trim().length > 0 ? { tool, target } : null;
    }
  }
  return null;
}

export function shouldUseClaudeScreenApproval(
  agent: AgentSummary,
  terminal: HerdrTerminal | null,
  recorded: ExtractedObservedQuestion | null,
): boolean {
  if (agent.provider !== "claude_code" || agent.waitingKind !== "approval") {
    return false;
  }
  const statusMsg = terminal?.status?.msg ?? agent.activity;
  if (parseThreeToolStatus(statusMsg) !== null) return true;
  if (recorded === null) return true;
  return recorded.kind === "approval" && isClaudeScreenOnlyApprovalTool(recorded.approval.toolName);
}

export function toApprovalTerminal(
  terminal: HerdrTerminal | null | undefined,
  homeDir: string | undefined,
): ApprovalTerminal {
  return {
    state: terminal?.status?.state ?? "",
    kind: terminal?.status?.kind ?? null,
    message: terminal?.status?.msg ?? null,
    cwd: resolveAgentWorkingDir(terminal ?? null) ?? "",
    homeDir,
  };
}

export function makeApprovalBoxCardId(
  agentId: AgentId,
  statusMs: number,
  boxOriginal: string,
): QuestionId {
  const digest = createHash("sha256")
    .update(JSON.stringify([agentId, statusMs, boxOriginal]))
    .digest("hex")
    .slice(0, 16);
  return makeObservedQuestionId("obs", agentId, digest);
}

export function makeScreenApprovalStopToken(
  agent: Pick<AgentSummary, "statusSince" | "activity">,
  terminal: HerdrTerminal | null,
): string {
  const statusMs = typeof terminal?.status_ms === "number" ? String(terminal.status_ms) : "";
  const statusMsg = terminal?.status?.msg ?? agent.activity ?? "";
  return `${agent.statusSince}\0${statusMs}\0${statusMsg}`;
}

function scrubScreenOrNull(rawContent: string, homeDir: string | undefined): string | null {
  if (rawContent.trim().length === 0) return null;
  const scrubbed = scrubHomePaths(rawContent, homeDir);
  const tail = scrubbed.slice(-MAX_OBSERVED_SCREEN_CHARS);
  const firstCode = tail.charCodeAt(0);
  const cleanTail = firstCode >= 0xdc00 && firstCode <= 0xdfff ? tail.slice(1) : tail;
  return cleanTail.trim().length === 0 ? null : cleanTail;
}

function buildReadOnlyOutcome(
  toolName: string,
  reason: ObservedApprovalReadOnlyReason,
  fallbackScreen: string | null,
): ScreenApprovalBuildOutcome {
  return {
    answerable: false,
    reason,
    detail: {
      toolName,
      summary: reason,
      command: null,
      inputPreview: null,
      suggestions: [],
    },
    fallbackScreen,
  };
}

async function resolveFallbackText(
  boardService: BoardService,
  terminalId: TerminalId,
  homeDir: string | undefined,
  readContext: ObservedScreenReadContext | undefined,
  alreadyReadContent?: string,
): Promise<string | null> {
  if (alreadyReadContent !== undefined) {
    const direct = scrubScreenOrNull(alreadyReadContent, homeDir);
    if (direct !== null) return direct;
  }
  const fallback = await readObservedFallbackScreen(boardService, terminalId, homeDir, readContext);
  return fallback.ok ? fallback.value : null;
}

async function readFullScreenOnce(
  boardService: BoardService,
  terminalId: TerminalId,
  readContext: ObservedScreenReadContext | undefined,
): Promise<ScreenReadAttempt> {
  try {
    const res = await readTerminalScreenForObserved(boardService, terminalId, undefined, readContext);
    if (res === null || !res.ok) return { ok: false, reason: "screen-unavailable" };
    return { ok: true, content: res.output.content, incomplete: res.output.incomplete };
  } catch (err: unknown) {
    if (err instanceof Error) return { ok: false, reason: "screen-unavailable" };
    throw err;
  }
}

async function buildVerifiedScreenApprovalOutcome(params: {
  readonly agent: AgentSummary;
  readonly boardService: BoardService;
  readonly homeDir: string | undefined;
  readonly recordAvailable: boolean;
  readonly blocks: readonly ConversationBlock[];
  readonly hasMoreOlder: boolean;
  readonly fullInputs: ReadonlyMap<string, string>;
  readonly terminal: HerdrTerminal;
  readonly statusMs: number;
  readonly targetFromStatus: string | null;
  readonly box: ApprovalBox;
  readonly screenContent: string;
  readonly readContext: ObservedScreenReadContext | undefined;
}): Promise<ScreenApprovalBuildOutcome> {
  const { agent, boardService, homeDir, blocks, hasMoreOlder, fullInputs, terminal, statusMs, box, screenContent, readContext } = params;
  const normalizedTool = box.tool === "Update" ? "Edit" : box.tool;
  const targetPath = box.tool === "Bash" ? null : params.targetFromStatus;
  if (targetPath !== null && !params.recordAvailable) {
    const fallback = await resolveFallbackText(boardService, agent.terminalId, homeDir, readContext, screenContent);
    return buildReadOnlyOutcome(normalizedTool, "record-unavailable", fallback);
  }
  if (
    targetPath !== null &&
    hasRecordedFileChangeHazard({
      blocks,
      hasMoreOlder,
      fullInputs,
      targetPath,
      cwd: resolveAgentWorkingDir(terminal) ?? "",
      homeDir,
    })
  ) {
    const fallback = await resolveFallbackText(boardService, agent.terminalId, homeDir, readContext, screenContent);
    return buildReadOnlyOutcome(normalizedTool, "pending", fallback);
  }
  const id = makeApprovalBoxCardId(agent.id, statusMs, box.original);
  return {
    answerable: true,
    id,
    detail: { toolName: normalizedTool, summary: null, command: box.shown, inputPreview: null, suggestions: [] },
    source: { baseId: id, cardId: id, statusMs, box, targetPath },
  };
}

export async function readClaudeScreenApprovalCard(params: {
  readonly agent: AgentSummary;
  readonly boardService: BoardService;
  readonly homeDir: string | undefined;
  readonly canPressKeys: boolean;
  readonly recordAvailable: boolean;
  readonly blocks: readonly ConversationBlock[];
  readonly hasMoreOlder: boolean;
  readonly fullInputs: ReadonlyMap<string, string>;
  readonly readContext?: ObservedScreenReadContext;
}): Promise<ScreenApprovalBuildOutcome> {
  const { agent, boardService, homeDir, canPressKeys, recordAvailable, blocks, hasMoreOlder, fullInputs, readContext } = params;
  const terminal = boardService.getAgentRuntime(agent.id)?.terminal ?? null;
  const parsedStatus = parseThreeToolStatus(terminal?.status?.msg ?? agent.activity);
  const toolLabel = parsedStatus === null
    ? "permission"
    : (parsedStatus.tool === "Update" ? "Edit" : parsedStatus.tool);

  if (!canPressKeys) {
    return buildReadOnlyOutcome(toolLabel, "unreachable", await resolveFallbackText(boardService, agent.terminalId, homeDir, readContext));
  }
  if (terminal === null || typeof terminal.status_ms !== "number") {
    return buildReadOnlyOutcome(toolLabel, "status", await resolveFallbackText(boardService, agent.terminalId, homeDir, readContext));
  }
  const screenRes = await readFullScreenOnce(boardService, agent.terminalId, readContext);
  if (!screenRes.ok) {
    return buildReadOnlyOutcome(toolLabel, screenRes.reason, null);
  }
  if (screenRes.incomplete) {
    const fallback = await resolveFallbackText(boardService, agent.terminalId, homeDir, readContext, screenRes.content);
    return buildReadOnlyOutcome(toolLabel, "unreadable", fallback);
  }
  const reading = readApprovalBox(screenRes.content, toApprovalTerminal(terminal, homeDir));
  if (!reading.ok) {
    const fallback = await resolveFallbackText(boardService, agent.terminalId, homeDir, readContext, screenRes.content);
    return buildReadOnlyOutcome(toolLabel, reading.reason, fallback);
  }
  return buildVerifiedScreenApprovalOutcome({
    agent, boardService, homeDir, recordAvailable, blocks, hasMoreOlder, fullInputs, terminal,
    statusMs: terminal.status_ms, targetFromStatus: parsedStatus?.target ?? null, box: reading.box,
    screenContent: screenRes.content, readContext,
  });
}
