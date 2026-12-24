import { posix } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { FileSliceReaderPort } from "./local-file-slice-reader.ts";
import { scrubHomePaths } from "./path-scrubber.ts";

// What the whole record file of a Claude Code session says: the helpers it started and has not heard back from, and the
// directory its latest record was written in. A launch and its report can lie anywhere in the file, so it is walked line
// by line, and only lines that can matter are parsed. The answer decides whether the board may press keys, so anything
// unclear gives no count at all.

const CHUNK_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const SCAN_LIMIT_MS = 2_000;

const HELPER_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task", "Skill", "Workflow"]);
const WATCHED_TOOLS: ReadonlySet<string> = new Set([...HELPER_TOOLS, "SendMessage", "TaskStop"]);
const FINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "killed", "stopped"]);
const RELEVANT_MARKS: readonly string[] = [
  ...[...WATCHED_TOOLS].map((name) => `"name":"${name}"`),
  "async_launched", '"isAsync":true', "task-notification", "forked-skill-launch",
];
/** Claude Code does not always put `toolUseResult` on the row; the words of the result then say what happened. */
const LAUNCHED_TEXT_RE = /^\s*(?:Async agent launched|Spawned successfully|Fork started)/u;
const RESUMED_TEXT_RE = /^\s*(?:Resumed|Resuming) agent/iu;
/** A skill that runs in a helper of its own says so; any other skill is over once it returns. */
const SKILL_FORKED_TEXT_RE = /running in the background/iu;
/** A forked skill the owner typed leaves no tool call, only this mark in what the command printed. */
const TYPED_SKILL_LAUNCH_RE = /<forked-skill-launch>(\{.*?\})<\/forked-skill-launch>/u;
const TypedLaunchSchema = z.object({ agentId: z.string().min(1) });
const RECORD_CWD_RE = /"cwd":"((?:[^"\\]|\\.)*)"/gu;
const CwdRowSchema = z.object({ cwd: z.string().optional(), isSidechain: z.boolean().optional().catch(undefined) });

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
  subtype: z.string().optional().catch(undefined),
  content: z.unknown().optional(),
  isSidechain: z.boolean().optional().catch(undefined),
  origin: z.object({ kind: z.string() }).nullish(),
  attachment: z.object({ commandMode: z.string().optional(), prompt: z.unknown().optional() }).optional(),
  message: z.object({ content: z.unknown().optional() }).optional(),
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
  background: z.boolean().optional().catch(undefined),
});

type LooseRecord = z.infer<typeof RecordSchema>;
type Block = z.infer<typeof BlockSchema>;
type ToolResult = z.infer<typeof ResultSchema>;

interface Helpers {
  /** The directory of the latest record that names one; null when none does or it cannot be read. */
  cwd: string | null;
  /** `cwd` as it stands in the file, to spot the next change without parsing every line. */
  cwdAsWritten: string | null;
  /** Calls of the watched tools that have no result yet, by call id. */
  readonly awaited: Map<string, string>;
  /** Helpers still at work: the call that started (or resumed) each, and the helper's own id when it is known. */
  readonly running: Map<string, string | null>;
}

/** Null when the content holds a part that cannot be read: it may be the launch of a helper. */
function blocksOf(content: unknown): readonly Block[] | null {
  if (content === undefined || content === null || typeof content === "string") return [];
  const parsed = z.array(BlockSchema).safeParse(content);
  return parsed.success ? parsed.data : null;
}

function textOf(content: unknown): string | null {
  if (typeof content === "string") return content;
  return blocksOf(content)?.map((block) => block.text ?? "").join("\n") ?? null;
}

function deleteHelper(helpers: Helpers, agentId: string): void {
  for (const [call, helper] of helpers.running) {
    if (helper === agentId) helpers.running.delete(call);
  }
}

function launchedInBackground(tool: string | undefined, result: ToolResult, text: string): boolean {
  if (result.isAsync === true || result.status === "async_launched") return true;
  if (tool === "Skill") return result.background === true || SKILL_FORKED_TEXT_RE.test(text);
  if (tool === undefined || !HELPER_TOOLS.has(tool)) return false;
  return (result.status !== undefined && result.status !== "completed") || LAUNCHED_TEXT_RE.test(text);
}

/** A finished helper that gets another message goes back to work and reports again. */
function applyMessageResult(helpers: Helpers, call: string, result: ToolResult, text: string): void {
  const resumed = result.resumedAgentId ?? result.revivedAgentId;
  if (resumed !== undefined || RESUMED_TEXT_RE.test(result.message ?? text)) helpers.running.set(call, resumed ?? null);
}

function applyResult(helpers: Helpers, block: Block, rawResult: unknown): boolean {
  const id = block.tool_use_id;
  if (id === undefined) return true;
  const tool = helpers.awaited.get(id);
  helpers.awaited.delete(id);
  const parsed = ResultSchema.safeParse(rawResult);
  const result: ToolResult = parsed.success ? parsed.data : {};
  const text = textOf(block.content);
  if (text === null) return false;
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
  return true;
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

function applyCalls(helpers: Helpers, content: unknown): boolean {
  const blocks = blocksOf(content);
  for (const block of blocks ?? []) {
    if (block.type !== "tool_use" || block.id === undefined || !WATCHED_TOOLS.has(block.name ?? "")) continue;
    helpers.awaited.set(block.id, block.name ?? "");
    // A helper the AI waits for is at work until its call returns.
    if (HELPER_TOOLS.has(block.name ?? "")) helpers.running.set(block.id, null);
  }
  return blocks !== null;
}

function applyReportContent(helpers: Helpers, content: unknown): boolean {
  const report = textOf(content);
  if (report !== null) applyReport(helpers, report);
  return report !== null;
}

function applyResults(helpers: Helpers, record: LooseRecord): boolean {
  const blocks = blocksOf(record.message?.content);
  const read = (blocks ?? []).map((block) => block.type !== "tool_result" || applyResult(helpers, block, record.toolUseResult));
  return blocks !== null && !read.includes(false);
}

function applyTypedLaunch(helpers: Helpers, content: unknown): boolean {
  const launch = typeof content === "string" ? TYPED_SKILL_LAUNCH_RE.exec(content)?.[1] : undefined;
  if (launch === undefined) return true;
  const { agentId } = parseJson(launch, TypedLaunchSchema);
  helpers.running.set(agentId, agentId);
  return true;
}

/** False when a part of the record that can matter cannot be read. */
function applyRecord(helpers: Helpers, record: LooseRecord): boolean {
  if (record.isSidechain === true) return true;
  if (record.type === "assistant") return applyCalls(helpers, record.message?.content);
  if (record.type === "user") {
    return record.origin?.kind === "task-notification"
      ? applyReportContent(helpers, record.message?.content)
      : applyResults(helpers, record);
  }
  if (record.type === "system" && record.subtype === "local_command") return applyTypedLaunch(helpers, record.content);
  return record.type !== "attachment" || record.attachment?.commandMode !== "task-notification"
    || applyReportContent(helpers, record.attachment.prompt);
}

function noteCwd(helpers: Helpers, line: string): void {
  if (!line.includes('"cwd":"')) return;
  // Most lines repeat the directory; only a line that writes another one is parsed.
  if ([...line.matchAll(RECORD_CWD_RE)].every((match) => match[1] === helpers.cwdAsWritten)) return;
  try {
    const row = parseJson(line, CwdRowSchema);
    if (row.cwd === undefined || row.isSidechain === true) return;
    helpers.cwd = row.cwd.length > 0 ? row.cwd : null;
    helpers.cwdAsWritten = JSON.stringify(row.cwd).slice(1, -1);
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
    helpers.cwd = null;
    helpers.cwdAsWritten = null;
  }
}

/** False when a line that can matter cannot be read. */
function applyLine(helpers: Helpers, line: string): boolean {
  noteCwd(helpers, line);
  const relevant = RELEVANT_MARKS.some((mark) => line.includes(mark))
    || [...helpers.awaited.keys()].some((id) => line.includes(id));
  if (!relevant) return true;
  try {
    return applyRecord(helpers, parseJson(line, RecordSchema));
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

export interface ClaudeRecordFacts {
  readonly unreportedSubagents: number;
  readonly cwd: string | null;
}

/** The fields the facts add to a conversation page; the directory leaves with home shortened to `~`. */
export function recordFactFields(facts: ClaudeRecordFacts | null, homeDir: string | undefined): { unreportedSubagents?: number; recordCwd?: string } {
  if (facts === null) return {};
  return {
    unreportedSubagents: facts.unreportedSubagents,
    ...(facts.cwd !== null ? { recordCwd: scrubHomePaths(posix.normalize(facts.cwd), homeDir) } : {}),
  };
}

/**
 * From the whole record file as it was when the walk began. Null when the file could not be read to that end in time: a
 * missing or replaced file, a short read, an unreadable or half-written line.
 */
export async function readClaudeRecordFacts(reader: FileSliceReaderPort, filePath: string): Promise<ClaudeRecordFacts | null> {
  const deadline = Date.now() + SCAN_LIMIT_MS;
  const start = await reader.statFile(filePath);
  if (!start.exists) return null;
  const helpers: Helpers = { cwd: null, cwdAsWritten: null, awaited: new Map(), running: new Map() };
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
  return rest.length === 0 ? { unreportedSubagents: helpers.running.size, cwd: helpers.cwd } : null;
}
