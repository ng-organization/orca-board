import { posix, win32 } from "node:path";
import { parseJson, type ConversationBlock } from "@orca-board/contract";
import { z } from "zod";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";

export interface FileChangeVetoInput {
  readonly blocks: readonly ConversationBlock[];
  readonly hasMoreOlder?: boolean;
  readonly fullInputs?: ReadonlyMap<string, string>;
  readonly targetPath: string;
  readonly cwd: string;
  readonly homeDir: string | undefined;
}

type ToolCall = Extract<ConversationBlock, { readonly kind: "tool_call" }>;

const FILE_CHANGE_TOOL_RE = /^(?:edit|multiedit|update|write|notebookedit)$/iu;
const COMMAND_TOOL_RE = /^(?:bash|powershell|monitor|shell|run_command)$/iu;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/u;
/** `sed -i` and its like. Which file they change cannot be told from the words for sure, so any of them counts. */
const IN_PLACE_EDITOR_RE = /(?<![\w-])(?:g?sed|perl|ruby|g?awk)(?![\w-])/u;
const IN_PLACE_FLAG_RE = /(?:^|\s)["']?(?:--in-place|-[a-zA-Z0-9]*i)/u;

const RawToolInputSchema = z.object({
  file_path: z.string().min(1).optional(),
  notebook_path: z.string().min(1).optional(),
  Path: z.string().min(1).optional(),
  TargetFile: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  command: z.string().optional(),
  CommandLine: z.string().optional(),
});

function resolveAgainstCwd(cwd: string, rawPath: string): string | null {
  if (rawPath.length === 0) return null;
  if (cwd.startsWith("/")) return posix.resolve(cwd, rawPath);
  if (WINDOWS_DRIVE_RE.test(cwd)) return win32.resolve(cwd, rawPath);
  return null;
}

function expandHomePrefix(rawPath: string, homeDir: string | undefined): string {
  const cleanHome = homeDir?.trim().replace(/[\\/]+$/u, "");
  if (cleanHome === undefined || cleanHome.length <= 1) return rawPath;
  if (rawPath === "~") return cleanHome;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return `${cleanHome}${rawPath.slice(1)}`;
  }
  return rawPath;
}

function matchesTargetFilePath(
  rawPath: string,
  targetPath: string,
  cwd: string,
  homeDir: string | undefined,
): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return true;
  const expanded = expandHomePrefix(trimmed, homeDir);
  const resolved = resolveAgainstCwd(cwd, expanded);
  if (resolved !== null && resolved === targetPath) return true;
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return scrubHomePaths(trimmed, homeDir) === scrubHomePaths(targetPath, homeDir);
  }
  return resolved === null && scrubHomePaths(trimmed, homeDir) === scrubHomePaths(targetPath, homeDir);
}

function resolveRawToolInput(
  block: ToolCall,
  fullInputs: ReadonlyMap<string, string> | undefined,
): string | null {
  if (block.inputTruncated) {
    return block.inputOutputId === null ? null : (fullInputs?.get(block.inputOutputId) ?? null);
  }
  return block.inputPreview;
}

function parseRawToolFields(rawInput: string | null): z.infer<typeof RawToolInputSchema> | null {
  if (rawInput === null || rawInput.trim().length === 0) return null;
  try {
    return parseJson(rawInput, RawToolInputSchema);
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

/** The running calls of the latest page, or null when earlier or unreadable lines may hold another one. */
function waitingCalls(blocks: readonly ConversationBlock[], hasMoreOlder: boolean): readonly ToolCall[] | null {
  const calls = blocks.filter((block): block is ToolCall => block.kind === "tool_call");
  const waiting = calls.filter((call) => call.status === "running");
  const [first] = waiting;
  if (first === undefined) return [];
  if (hasMoreOlder && calls[0] === first) return null;
  return blocks.slice(blocks.indexOf(first)).some((block) => block.kind === "unreadable") ? null : waiting;
}

/** True unless the command is read whole and does not edit files in place. */
function mayEditInPlace(parsed: z.infer<typeof RawToolInputSchema> | null): boolean {
  const command = parsed?.command ?? parsed?.CommandLine;
  return command === undefined || (IN_PLACE_EDITOR_RE.test(command) && IN_PLACE_FLAG_RE.test(command));
}

function extractRecordedFileChangePath(
  parsed: z.infer<typeof RawToolInputSchema> | null,
): string | null {
  const fromJson =
    parsed?.file_path ?? parsed?.notebook_path ?? parsed?.Path ?? parsed?.TargetFile ?? parsed?.path ?? null;
  return fromJson !== null && fromJson.trim().length > 0 ? fromJson : null;
}

function inspectRunningToolCall(
  block: ToolCall,
  input: FileChangeVetoInput,
): "hazard" | "same-target" | "safe" {
  const rawInput = resolveRawToolInput(block, input.fullInputs);
  const parsed = parseRawToolFields(rawInput);
  const toolName = block.toolName.trim();
  if (FILE_CHANGE_TOOL_RE.test(toolName)) {
    const candidatePath = extractRecordedFileChangePath(parsed);
    if (candidatePath === null) return "hazard";
    return matchesTargetFilePath(candidatePath, input.targetPath, input.cwd, input.homeDir)
      ? "same-target"
      : "safe";
  }
  if (COMMAND_TOOL_RE.test(toolName)) {
    return mayEditInPlace(parsed) ? "hazard" : "safe";
  }
  return "safe";
}

export function hasRecordedFileChangeHazard(input: FileChangeVetoInput): boolean {
  const waiting = waitingCalls(input.blocks, input.hasMoreOlder === true);
  if (waiting === null) return true;
  let pendingSamePath = 0;
  for (const call of waiting) {
    const verdict = inspectRunningToolCall(call, input);
    if (verdict === "hazard") return true;
    if (verdict === "same-target") {
      pendingSamePath += 1;
      if (pendingSamePath > 1) return true;
    }
  }
  return false;
}
