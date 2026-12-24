import { createHash } from "node:crypto";
import {
  MAX_OBSERVED_SCREEN_CHARS,
  type AgentId,
  type AgentSummary,
  type ApprovalQuestionDetail,
  type ConversationBlock,
  type QuestionId,
  type TerminalId,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../../adapters/herdr-types.ts";
import type { ExtractedObservedQuestion } from "../../adapters/observed-question-extractor.ts";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import type { BoardService } from "../board-service.ts";
import { makeObservedQuestionId } from "../question-helpers.ts";
import {
  readApprovalBox,
  type ApprovalBox,
  type ApprovalBoxRefusal,
  type ApprovalTerminal,
} from "./approval-box-screen.ts";
import { hasRecordedFileChangeHazard } from "./file-change-evidence.ts";
import { readObservedFallbackScreen } from "./observed-screen-read.ts";

type ScreenApprovalReadOnlyReason =
  | ApprovalBoxRefusal
  | "screen-unavailable"
  | "unreachable";

export interface ScreenApprovalCardSource {
  readonly baseId: QuestionId;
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
      readonly reason: ScreenApprovalReadOnlyReason;
      readonly detail: ApprovalQuestionDetail;
      readonly fallbackScreen: string | null;
    };

const CLAUDE_SCREEN_ONLY_APPROVAL_TOOLS = /^(?:bash|edit|update|write|multiedit|notebookedit)$/iu;
const STATUS_PREFIXES: readonly (readonly ["Bash" | "Update" | "Write", string])[] = [
  ["Bash", "approve Bash: "],
  ["Update", "approve Update: "],
  ["Write", "approve Write: "],
];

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
  return (
    recorded.kind === "approval" &&
    CLAUDE_SCREEN_ONLY_APPROVAL_TOOLS.test(recorded.approval.toolName.trim())
  );
}

export function toApprovalTerminal(
  terminal: HerdrTerminal | null | undefined,
  homeDir: string | undefined,
): ApprovalTerminal {
  return {
    state: terminal?.status?.state ?? "",
    kind: terminal?.status?.kind ?? null,
    message: terminal?.status?.msg ?? null,
    cwd: terminal?.cwd ?? "",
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

function scrubScreenOrNull(rawContent: string, homeDir: string | undefined): string | null {
  if (rawContent.trim().length === 0) return null;
  return scrubHomePaths(rawContent, homeDir).slice(0, MAX_OBSERVED_SCREEN_CHARS);
}

function buildReadOnlyOutcome(
  toolName: string,
  reason: ScreenApprovalReadOnlyReason,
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
  alreadyReadContent?: string,
): Promise<string | null> {
  if (alreadyReadContent !== undefined) {
    const direct = scrubScreenOrNull(alreadyReadContent, homeDir);
    if (direct !== null) return direct;
  }
  const fallback = await readObservedFallbackScreen(boardService, terminalId, homeDir);
  return fallback.ok ? fallback.value : null;
}

async function readFullScreenOnce(
  boardService: BoardService,
  terminalId: TerminalId,
): Promise<{ readonly content: string; readonly incomplete: boolean } | null> {
  try {
    const res = await boardService.readTerminalScreen(terminalId);
    if (!res.ok) return null;
    return { content: res.output.content, incomplete: res.output.incomplete };
  } catch (err: unknown) {
    return err instanceof Error ? null : null;
  }
}

async function buildVerifiedScreenApprovalOutcome(params: {
  readonly agent: AgentSummary;
  readonly boardService: BoardService;
  readonly homeDir: string | undefined;
  readonly blocks: readonly ConversationBlock[];
  readonly fullInputs: ReadonlyMap<string, string>;
  readonly terminal: HerdrTerminal;
  readonly statusMs: number;
  readonly targetFromStatus: string | null;
  readonly box: ApprovalBox;
  readonly screenContent: string;
}): Promise<ScreenApprovalBuildOutcome> {
  const { agent, boardService, homeDir, blocks, fullInputs, terminal, statusMs, box, screenContent } = params;
  const normalizedTool = box.tool === "Update" ? "Edit" : box.tool;
  const targetPath = box.tool === "Bash" ? null : params.targetFromStatus;
  if (
    targetPath !== null &&
    hasRecordedFileChangeHazard({ blocks, fullInputs, targetPath, cwd: terminal.cwd, homeDir })
  ) {
    const fallback = await resolveFallbackText(boardService, agent.terminalId, homeDir, screenContent);
    return buildReadOnlyOutcome(normalizedTool, "pending", fallback);
  }
  const id = makeApprovalBoxCardId(agent.id, statusMs, box.original);
  return {
    answerable: true,
    id,
    detail: { toolName: normalizedTool, summary: null, command: box.shown, inputPreview: null, suggestions: [] },
    source: { baseId: id, statusMs, box, targetPath },
  };
}

export async function readClaudeScreenApprovalCard(params: {
  readonly agent: AgentSummary;
  readonly boardService: BoardService;
  readonly homeDir: string | undefined;
  readonly canPressKeys: boolean;
  readonly blocks: readonly ConversationBlock[];
  readonly fullInputs: ReadonlyMap<string, string>;
}): Promise<ScreenApprovalBuildOutcome> {
  const { agent, boardService, homeDir, canPressKeys, blocks, fullInputs } = params;
  const terminal = boardService.getAgentRuntime(agent.id)?.terminal ?? null;
  const parsedStatus = parseThreeToolStatus(terminal?.status?.msg ?? agent.activity);
  const toolLabel = parsedStatus === null
    ? "permission"
    : (parsedStatus.tool === "Update" ? "Edit" : parsedStatus.tool);

  if (!canPressKeys) {
    return buildReadOnlyOutcome(toolLabel, "unreachable", await resolveFallbackText(boardService, agent.terminalId, homeDir));
  }
  if (terminal === null || typeof terminal.status_ms !== "number") {
    return buildReadOnlyOutcome(toolLabel, "status", await resolveFallbackText(boardService, agent.terminalId, homeDir));
  }
  const screenRes = await readFullScreenOnce(boardService, agent.terminalId);
  if (screenRes === null) {
    return buildReadOnlyOutcome(toolLabel, "screen-unavailable", await resolveFallbackText(boardService, agent.terminalId, homeDir));
  }
  if (screenRes.incomplete) {
    const fallback = await resolveFallbackText(boardService, agent.terminalId, homeDir, screenRes.content);
    return buildReadOnlyOutcome(toolLabel, "unreadable", fallback);
  }
  const reading = readApprovalBox(screenRes.content, toApprovalTerminal(terminal, homeDir));
  if (!reading.ok) {
    const fallback = await resolveFallbackText(boardService, agent.terminalId, homeDir, screenRes.content);
    return buildReadOnlyOutcome(toolLabel, reading.reason, fallback);
  }
  return buildVerifiedScreenApprovalOutcome({
    agent, boardService, homeDir, blocks, fullInputs, terminal, statusMs: terminal.status_ms,
    targetFromStatus: parsedStatus?.target ?? null, box: reading.box, screenContent: screenRes.content,
  });
}
