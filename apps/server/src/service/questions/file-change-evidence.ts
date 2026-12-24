import { posix, win32 } from "node:path";
import { parseJson, type ConversationBlock } from "@orca-board/contract";
import { z } from "zod";
import { scrubHomePaths } from "../../adapters/path-scrubber.ts";
import {
  ASSIGNMENT,
  parseShellCommand,
  readArguments,
  type ShellNode,
  type ShellWord,
} from "../coordinator/guards/shell-command.ts";

export interface FileChangeVetoInput {
  readonly blocks: readonly ConversationBlock[];
  readonly fullInputs?: ReadonlyMap<string, string>;
  readonly targetPath: string;
  readonly cwd: string;
  readonly homeDir: string | undefined;
}

const FILE_CHANGE_TOOL_RE = /^(?:edit|multiedit|update|write|notebookedit)$/iu;
const COMMAND_TOOL_RE = /^(?:bash|powershell|monitor|shell|run_command)$/iu;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/u;
const WRAPPER_PROGRAMS: ReadonlySet<string> = new Set(["command", "env", "nohup", "nice", "stdbuf"]);
const FALLBACK_IN_PLACE_RE =
  /(?:^|[\s;|&()`])(?:[^\s;|&()`]*[\\/])?(?:(?:g?sed|perl|ruby)\b[^\n;|&`]*?\s(?:--in-place\b|-[A-Za-z]*i)|g?awk\b[^\n;|&`]*?\s(?:--include=inplace\b|-i\s+inplace\b))/iu;

const RawToolInputSchema = z.object({
  file_path: z.string().min(1).optional(),
  notebook_path: z.string().min(1).optional(),
  Path: z.string().min(1).optional(),
  TargetFile: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  command: z.string().min(1).optional(),
  CommandLine: z.string().min(1).optional(),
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
  block: Extract<ConversationBlock, { readonly kind: "tool_call" }>,
  fullInputs: ReadonlyMap<string, string> | undefined,
): string | null {
  if (block.inputTruncated && block.inputOutputId !== null) {
    return fullInputs?.get(block.inputOutputId) ?? block.inputPreview;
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

function stripLeadingWrappers(words: readonly ShellWord[]): readonly ShellWord[] {
  let idx = 0;
  while (idx < words.length) {
    const token = words[idx]?.text ?? "";
    const base = posix.basename(token.replaceAll("\\", "/")).toLowerCase();
    if (ASSIGNMENT.test(token)) {
      idx += 1;
      continue;
    }
    if (!WRAPPER_PROGRAMS.has(base)) break;
    idx += 1;
    while (idx < words.length && ((words[idx]?.text ?? "").startsWith("-") || ASSIGNMENT.test(words[idx]?.text ?? ""))) {
      const flag = words[idx]?.text ?? "";
      idx += flag === "-u" || flag === "-n" ? 2 : 1;
    }
  }
  return words.slice(idx);
}

function isSimpleCommandInPlaceEdit(words: readonly ShellWord[]): boolean {
  const unwrapped = stripLeadingWrappers(words);
  const first = unwrapped[0];
  if (first === undefined) return false;
  const program = posix.basename(first.text.replaceAll("\\", "/")).toLowerCase();
  const args = unwrapped.slice(1);
  if (program === "sed" || program === "gsed") {
    const { options } = readArguments(args, "e f i= expression file");
    return options.has("i") || options.has("in-place");
  }
  if (program === "perl") {
    return readArguments(args, "e E i= I= M= m= F=").options.has("i");
  }
  if (program === "ruby") {
    return readArguments(args, "e i= I= r=").options.has("i");
  }
  if (program === "awk" || program === "gawk") {
    const { options } = readArguments(args, "f F v i include");
    return options.get("i")?.text === "inplace" || options.get("include")?.text === "inplace";
  }
  return false;
}

function astHasInPlaceEdit(nodes: readonly ShellNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === "subshell") {
      if (astHasInPlaceEdit(node.nodes)) return true;
      continue;
    }
    if (isSimpleCommandInPlaceEdit(node.words)) return true;
  }
  return false;
}

function isInPlaceFileEditCommand(command: string): boolean {
  const ast = parseShellCommand(command);
  if (ast === null) return FALLBACK_IN_PLACE_RE.test(command);
  if (astHasInPlaceEdit(ast)) return true;
  return (command.includes("$(") || command.includes("`")) && FALLBACK_IN_PLACE_RE.test(command);
}

function extractRecordedFileChangePath(
  block: Extract<ConversationBlock, { readonly kind: "tool_call" }>,
  parsed: z.infer<typeof RawToolInputSchema> | null,
): string | null {
  const fromJson =
    parsed?.file_path ?? parsed?.notebook_path ?? parsed?.Path ?? parsed?.TargetFile ?? parsed?.path ?? null;
  if (fromJson !== null && fromJson.trim().length > 0) return fromJson;
  return block.fileDiff?.path ?? null;
}

function inspectRunningToolCall(
  block: Extract<ConversationBlock, { readonly kind: "tool_call" }>,
  input: FileChangeVetoInput,
): "hazard" | "same-target" | "safe" {
  const rawInput = resolveRawToolInput(block, input.fullInputs);
  const parsed = parseRawToolFields(rawInput);
  const toolName = block.toolName.trim();
  if (FILE_CHANGE_TOOL_RE.test(toolName)) {
    const candidatePath = extractRecordedFileChangePath(block, parsed);
    if (candidatePath === null) return "hazard";
    return matchesTargetFilePath(candidatePath, input.targetPath, input.cwd, input.homeDir)
      ? "same-target"
      : "safe";
  }
  if (COMMAND_TOOL_RE.test(toolName)) {
    const command = parsed?.command ?? parsed?.CommandLine ?? null;
    return command === null || isInPlaceFileEditCommand(command) ? "hazard" : "safe";
  }
  return "safe";
}

export function hasRecordedFileChangeHazard(input: FileChangeVetoInput): boolean {
  let pendingSamePath = 0;
  for (const block of input.blocks) {
    if (block.kind !== "tool_call" || block.status !== "running") continue;
    const verdict = inspectRunningToolCall(block, input);
    if (verdict === "hazard") return true;
    if (verdict === "same-target") {
      pendingSamePath += 1;
      if (pendingSamePath > 1) return true;
    }
  }
  return false;
}
