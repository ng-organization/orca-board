import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { FileSliceReaderPort } from "./local-file-slice-reader.ts";

// Counts the background helpers a Claude Code session started and has not heard back from. A launch and its report can
// lie anywhere in the record file, so the whole file is walked, line by line, and only lines that can matter are parsed.
// The answer decides whether the board may press keys, so anything unclear gives no count at all.

const CHUNK_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const SCAN_LIMIT_MS = 2_000;

const HELPER_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);
const WATCHED_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task", "SendMessage", "TaskStop"]);
const FINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "killed", "stopped"]);
const RELEVANT_MARKS: readonly string[] = [
  ...[...WATCHED_TOOLS].map((name) => `"name":"${name}"`),
  "async_launched", '"isAsync":true', "task-notification",
];
/** Claude Code does not always put `toolUseResult` on the row; the words of the result then say what happened. */
const LAUNCHED_TEXT_RE = /^\s*(?:Async agent launched|Spawned successfully|Fork started)/u;
const RESUMED_TEXT_RE = /^\s*(?:Resumed|Resuming) agent/iu;

const BlockSchema = z.object({
  type: z.string(),
  id: z.string().optional(),
  name: z.string().optional(),
  text: z.string().optional(),
  tool_use_id: z.string().optional(),
  is_error: z.boolean().optional(),
  content: z.unknown().optional(),
});

const RecordSchema = z.object({
  type: z.string(),
  isSidechain: z.boolean().optional().catch(undefined),
  origin: z.object({ kind: z.string() }).optional().catch(undefined),
  attachment: z.object({ commandMode: z.string().optional(), prompt: z.unknown().optional() }).optional().catch(undefined),
  message: z.object({ content: z.unknown().optional() }).optional().catch(undefined),
  toolUseResult: z.unknown().optional(),
});

const ResultSchema = z.object({
  status: z.string().optional().catch(undefined),
  isAsync: z.boolean().optional().catch(undefined),
  agentId: z.string().optional().catch(undefined),
  taskId: z.string().optional().catch(undefined),
  resumedAgentId: z.string().optional().catch(undefined),
  revivedAgentId: z.string().optional().catch(undefined),
  message: z.string().optional().catch(undefined),
  task_id: z.string().optional().catch(undefined),
  task_type: z.string().optional().catch(undefined),
});

type LooseRecord = z.infer<typeof RecordSchema>;
type Block = z.infer<typeof BlockSchema>;
type ToolResult = z.infer<typeof ResultSchema>;

interface Helpers {
  /** Calls of the watched tools that have no result yet, by call id. */
  readonly awaited: Map<string, string>;
  /** Helpers still at work: the call that started (or resumed) each, and the helper's own id when it is known. */
  readonly running: Map<string, string | null>;
}

function blocksOf(content: unknown): readonly Block[] {
  const parsed = z.array(BlockSchema).safeParse(content);
  return parsed.success ? parsed.data : [];
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return blocksOf(content).map((block) => block.text ?? "").join("\n");
}

function deleteHelper(helpers: Helpers, agentId: string): void {
  for (const [call, helper] of helpers.running) {
    if (helper === agentId) helpers.running.delete(call);
  }
}

function launchedInBackground(tool: string | undefined, result: ToolResult, text: string): boolean {
  if (result.isAsync === true || result.status === "async_launched") return true;
  if (tool === undefined || !HELPER_TOOLS.has(tool)) return false;
  return (result.status !== undefined && result.status !== "completed") || LAUNCHED_TEXT_RE.test(text);
}

/** A finished helper that gets another message goes back to work and reports again. */
function applyMessageResult(helpers: Helpers, call: string, result: ToolResult, text: string): void {
  const resumed = result.resumedAgentId ?? result.revivedAgentId;
  if (resumed !== undefined || RESUMED_TEXT_RE.test(result.message ?? text)) helpers.running.set(call, resumed ?? null);
}

function applyResult(helpers: Helpers, block: Block, rawResult: unknown): void {
  const id = block.tool_use_id;
  if (id === undefined) return;
  const tool = helpers.awaited.get(id);
  helpers.awaited.delete(id);
  const parsed = ResultSchema.safeParse(rawResult);
  const result: ToolResult = parsed.success ? parsed.data : {};
  const text = textOf(block.content);
  if (block.is_error === true) {
    helpers.running.delete(id);
  } else if (launchedInBackground(tool, result, text)) {
    helpers.running.set(id, result.agentId ?? result.taskId ?? /agentId: ([\w-]+)/u.exec(text)?.[1] ?? null);
  } else if (tool === "SendMessage") {
    applyMessageResult(helpers, id, result, text);
  } else if (tool === "TaskStop") {
    if (result.task_id !== undefined && result.task_type !== "local_bash") deleteHelper(helpers, result.task_id);
  } else if (tool !== undefined) {
    helpers.running.delete(id);
  }
}

function applyReport(helpers: Helpers, report: string): void {
  if (!report.trimStart().startsWith("<task-notification>")) return;
  const tag = (name: string): string | undefined => new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(report)?.[1];
  if (!FINAL_STATUSES.has(tag("status") ?? "")) return;
  const call = tag("tool-use-id");
  if (call !== undefined) helpers.running.delete(call);
  const agentId = tag("task-id");
  if (agentId !== undefined) deleteHelper(helpers, agentId);
}

function applyCalls(helpers: Helpers, content: unknown): void {
  for (const block of blocksOf(content)) {
    if (block.type !== "tool_use" || block.id === undefined || !WATCHED_TOOLS.has(block.name ?? "")) continue;
    helpers.awaited.set(block.id, block.name ?? "");
    // A helper the AI waits for is at work until its call returns.
    if (HELPER_TOOLS.has(block.name ?? "")) helpers.running.set(block.id, null);
  }
}

function applyRecord(helpers: Helpers, record: LooseRecord): void {
  if (record.isSidechain === true) return;
  if (record.type === "assistant") {
    applyCalls(helpers, record.message?.content);
  } else if (record.type === "user" && record.origin?.kind === "task-notification") {
    applyReport(helpers, textOf(record.message?.content));
  } else if (record.type === "user") {
    for (const block of blocksOf(record.message?.content)) {
      if (block.type === "tool_result") applyResult(helpers, block, record.toolUseResult);
    }
  } else if (record.type === "attachment" && record.attachment?.commandMode === "task-notification") {
    applyReport(helpers, textOf(record.attachment.prompt));
  }
}

/** False when a line that can matter cannot be read. */
function applyLine(helpers: Helpers, line: string): boolean {
  const relevant = RELEVANT_MARKS.some((mark) => line.includes(mark))
    || [...helpers.awaited.keys()].some((id) => line.includes(id));
  if (!relevant) return true;
  try {
    applyRecord(helpers, parseJson(line, RecordSchema));
    return true;
  } catch (err: unknown) {
    if (err instanceof Error) return false;
    throw err;
  }
}

/** Applies the complete lines of `bytes` and returns the unfinished rest, or null when a line cannot be read. */
function applyCompleteLines(helpers: Helpers, bytes: Buffer): Buffer | null {
  let start = 0;
  for (let end = bytes.indexOf(0x0a); end >= 0; end = bytes.indexOf(0x0a, start)) {
    if (!applyLine(helpers, bytes.toString("utf8", start, end))) return null;
    start = end + 1;
  }
  return bytes.length - start > MAX_LINE_BYTES ? null : Buffer.from(bytes.subarray(start));
}

/**
 * The number of helpers still at work, from the whole record file as it was when the walk began. Null when the file
 * could not be read to that end in time: a missing or replaced file, a short read, an unreadable or half-written line.
 */
export async function countUnreportedClaudeSubagents(reader: FileSliceReaderPort, filePath: string): Promise<number | null> {
  const deadline = Date.now() + SCAN_LIMIT_MS;
  const start = await reader.statFile(filePath);
  if (!start.exists) return null;
  const helpers: Helpers = { awaited: new Map(), running: new Map() };
  let rest: Buffer = Buffer.alloc(0);
  for (let offset = 0; offset < start.sizeBytes;) {
    if (Date.now() > deadline) return null;
    const range = await reader.readRange(filePath, offset, Math.min(CHUNK_BYTES, start.sizeBytes - offset));
    if (!range.exists || range.inode !== start.inode || range.bytes.length === 0) return null;
    offset += range.bytes.length;
    const left = applyCompleteLines(helpers, rest.length === 0 ? range.bytes : Buffer.concat([rest, range.bytes]));
    if (left === null) return null;
    rest = left;
  }
  return rest.length === 0 ? helpers.running.size : null;
}
