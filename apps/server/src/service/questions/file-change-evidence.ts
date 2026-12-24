import { posix } from "node:path";
import { CONVERSATION_MAX_PAGE_LIMIT, parseJson, type AgentId, type ConversationBlock, type QuestionId } from "@orca-board/contract";
import { z } from "zod";
import type { BoardService } from "../board-service.ts";
import { getEffectiveCwd } from "../board-reconciler.ts";
import type { ConversationService } from "../conversation-service.ts";
import { readFullToolInput } from "../question-observed-builder.ts";
import { isFileChangeTool, type FileChangeEvidence } from "../question-observed-command-match.ts";
import { makeRecordCardId } from "./question-occurrence.ts";

// A box that changes a file names only the file, so the board may answer it only while nothing else could have drawn it:
// the card's call is the one change of that file that waits, and no helper is still at work. Both are read anew at the
// click, and anything that cannot be read or told apart gives no evidence, which refuses the click (#1767).

/** The longest a click waits for the records; past it the board does not know enough to press. */
const EVIDENCE_LIMIT_MS = 2_000;

const InputPathSchema = z.object({ file_path: z.string().min(1).optional(), notebook_path: z.string().min(1).optional() });

type ToolCall = Extract<ConversationBlock, { readonly kind: "tool_call" }>;

export interface ReadFileChangeEvidenceParams {
  readonly conversationService: ConversationService | undefined;
  readonly boardService: BoardService;
  readonly agentId: AgentId;
  /** The id of the card that was clicked, made from the call it showed. */
  readonly questionId: QuestionId;
  readonly homeDir: string | undefined;
}

/** The running calls of the latest page, or null when earlier calls than it holds may be waiting too. */
function waitingCalls(blocks: readonly ConversationBlock[], hasMoreOlder: boolean): readonly ToolCall[] | null {
  const calls = blocks.filter((block) => block.kind === "tool_call");
  const waiting = calls.filter((block) => block.status === "running");
  const [first] = waiting;
  if (first === undefined || (hasMoreOlder && calls[0] === first)) return null;
  // A line that could not be read after the first waiting call may hold another one.
  return blocks.slice(blocks.indexOf(first)).some((block) => block.kind === "unreadable") ? null : waiting;
}

async function changedPathOf(
  params: ReadFileChangeEvidenceParams,
  conversationService: ConversationService,
  sessionId: ToolCall["sessionId"],
  call: ToolCall,
): Promise<string | null> {
  const raw = call.inputTruncated && call.inputOutputId !== null
    ? await readFullToolInput(conversationService, params.agentId, sessionId, call.inputOutputId)
    : call.inputPreview;
  if (raw === null) return null;
  try {
    const input = parseJson(raw, InputPathSchema);
    const path = input.file_path ?? input.notebook_path;
    // Home paths arrive shortened to `~`.
    return path !== undefined && /^(?:\/|~\/)/u.test(path) ? posix.normalize(path) : null;
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

async function readEvidence(params: ReadFileChangeEvidenceParams): Promise<Omit<FileChangeEvidence, "cwd"> | null> {
  const { conversationService, agentId } = params;
  if (conversationService === undefined) return null;
  const res = await conversationService.getConversation(
    { kind: "owner" },
    { agentId, limit: CONVERSATION_MAX_PAGE_LIMIT, countUnreportedSubagents: true },
  );
  if (!res.ok || res.output.mode !== "conversation" || res.output.unreportedSubagents !== 0) return null;
  const { sessionId, blocks, hasMoreOlder } = res.output;
  const waiting = waitingCalls(blocks, hasMoreOlder);
  const card = waiting?.at(-1);
  if (waiting === null || card === undefined || !isFileChangeTool(card.toolName)) return null;
  if (makeRecordCardId(agentId, JSON.stringify([sessionId, card.toolCallId])) !== params.questionId) return null;
  const changes = waiting.filter((call) => isFileChangeTool(call.toolName));
  const paths = await Promise.all(changes.map((call) => changedPathOf(params, conversationService, sessionId, call)));
  const filePath = paths.at(-1);
  if (filePath === undefined || filePath === null || paths.includes(null)) return null;
  return paths.filter((path) => path === filePath).length === 1
    ? { toolName: card.toolName, filePath, homeDir: params.homeDir }
    : null;
}

/** Where a relative path in the box starts from; null when herdr-core does not say. */
function terminalCwd(params: ReadFileChangeEvidenceParams): string | null {
  const terminal = params.boardService.getAgentRuntime(params.agentId)?.terminal;
  if (terminal === undefined || terminal === null) return null;
  const cwd = getEffectiveCwd(terminal);
  return posix.isAbsolute(cwd) ? cwd : null;
}

export async function readFileChangeEvidence(params: ReadFileChangeEvidenceParams): Promise<FileChangeEvidence | null> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<null>((resolve) => { timer = setTimeout(() => { resolve(null); }, EVIDENCE_LIMIT_MS); });
  try {
    const read = await Promise.race([readEvidence(params), limit]);
    const cwd = terminalCwd(params);
    return read === null || cwd === null ? null : { ...read, cwd };
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
