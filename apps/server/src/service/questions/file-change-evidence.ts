import { posix } from "node:path";
import { CONVERSATION_MAX_PAGE_LIMIT, parseJson, type AgentId, type ConversationBlock, type QuestionId } from "@orca-board/contract";
import { z } from "zod";
import type { BoardService } from "../board-service.ts";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import { getEffectiveCwd } from "../board-reconciler.ts";
import type { ConversationService } from "../conversation-service.ts";
import { readFullToolInput } from "../question-observed-builder.ts";
import { isCommandTool, isFileChangeTool, type FileChangeEvidence } from "../question-observed-command-match.ts";
import { makeRecordCardId } from "./question-occurrence.ts";

// A box that changes a file names only the file, so the board may answer it only while nothing else could have drawn it:
// the card's call is the one change of that file that waits, no command that edits files in place waits, no helper is
// still at work, and the records and the terminal agree on the directory. All are read anew at the click, and anything that cannot be read or told apart gives no evidence, which refuses the click (#1767).

/** The longest a click waits for the records; past it the board does not know enough to press. */
const EVIDENCE_LIMIT_MS = 2_000;

const InputSchema = z.object({
  file_path: z.string().min(1).optional(),
  notebook_path: z.string().min(1).optional(),
  command: z.string().optional(),
});
/** `sed -i` and its like. Which file they change cannot be told from the words for sure, so any of them counts. */
const IN_PLACE_EDITOR_RE = /(?<![\w-])(?:g?sed|perl|ruby|g?awk)(?![\w-])/u;
const IN_PLACE_FLAG_RE = /(?:^|\s)["']?(?:--in-place|-[a-zA-Z0-9]*i)/u;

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

async function inputOf(
  params: ReadFileChangeEvidenceParams,
  conversationService: ConversationService,
  sessionId: ToolCall["sessionId"],
  call: ToolCall,
): Promise<z.infer<typeof InputSchema> | null> {
  const raw = call.inputTruncated && call.inputOutputId !== null
    ? await readFullToolInput(conversationService, params.agentId, sessionId, call.inputOutputId)
    : call.inputPreview;
  if (raw === null) return null;
  try {
    return parseJson(raw, InputSchema);
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function changedPathOf(input: z.infer<typeof InputSchema> | null): string | null {
  const path = input?.file_path ?? input?.notebook_path;
  // Home paths arrive shortened to `~`.
  return path !== undefined && /^(?:\/|~\/)/u.test(path) ? posix.normalize(path) : null;
}

/** True unless the command is read whole and does not edit files in place. */
function mayEditInPlace(input: z.infer<typeof InputSchema> | null): boolean {
  const command = input?.command;
  return command === undefined || (IN_PLACE_EDITOR_RE.test(command) && IN_PLACE_FLAG_RE.test(command));
}

type ReadEvidence = Omit<FileChangeEvidence, "cwd"> & { readonly recordCwd: string };

async function readEvidence(params: ReadFileChangeEvidenceParams): Promise<ReadEvidence | null> {
  const { conversationService, agentId } = params;
  if (conversationService === undefined) return null;
  const res = await conversationService.getConversation(
    { kind: "owner" },
    { agentId, limit: CONVERSATION_MAX_PAGE_LIMIT, countUnreportedSubagents: true },
  );
  if (!res.ok || res.output.mode !== "conversation" || res.output.unreportedSubagents !== 0) return null;
  const { sessionId, blocks, hasMoreOlder, recordCwd } = res.output;
  const waiting = waitingCalls(blocks, hasMoreOlder);
  const card = waiting?.at(-1);
  if (recordCwd === undefined || waiting === null || card === undefined || !isFileChangeTool(card.toolName)) return null;
  if (makeRecordCardId(agentId, JSON.stringify([sessionId, card.toolCallId])) !== params.questionId) return null;
  const inputsOf = (calls: readonly ToolCall[]) => Promise.all(calls.map((call) => inputOf(params, conversationService, sessionId, call)));
  if ((await inputsOf(waiting.filter((call) => isCommandTool(call.toolName)))).some(mayEditInPlace)) return null;
  const paths = (await inputsOf(waiting.filter((call) => isFileChangeTool(call.toolName)))).map(changedPathOf);
  const filePath = paths.at(-1);
  if (filePath === undefined || filePath === null || paths.includes(null)) return null;
  return paths.filter((path) => path === filePath).length === 1
    ? { toolName: card.toolName, filePath, homeDir: params.homeDir, recordCwd }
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
    if (read === null || cwd === null) return null;
    const { recordCwd, ...evidence } = read;
    // The box's path starts from where Claude Code is; the records and the terminal must name the same place.
    return scrubHomePaths(posix.normalize(cwd), params.homeDir) === recordCwd ? { ...evidence, cwd } : null;
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
