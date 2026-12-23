import {
  SLASH_COMMANDS_MAX_COUNT,
  SLASH_COMMAND_ARGUMENT_HINT_MAX_LENGTH,
  SLASH_COMMAND_DESCRIPTION_MAX_LENGTH,
  SLASH_COMMAND_MAX_ALIASES,
  SLASH_COMMAND_NAME_MAX_LENGTH,
  SlashCommandSchema,
  type SlashCommand,
} from "@orca-board/contract";
import { scrubHomePaths, truncateUtf16Safe } from "./path-scrubber.ts";

export interface RawAgySkillEntry {
  readonly fallbackName: string;
  readonly frontmatter: string;
}

interface ParsedAgySkillMeta {
  readonly name: string;
  readonly description: string;
  readonly argumentHint: string | null;
  readonly aliases: readonly string[];
  readonly disableSlashCommand: boolean;
}

const FRONTMATTER_BLOCK_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;
const EMPTY_FRONTMATTER_RE = /^---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)/u;
const TOP_LEVEL_KEY_RE = /^([A-Za-z0-9_-]+)[ \t]*:(?:[ \t]*(.*))?$/u;
const LIST_ITEM_RE = /^[ \t]*-[ \t]+(.+)$/u;
const BLOCK_SCALAR_RE = /^([|>])[-+]?[ \t]*$/u;
const WHITESPACE_RE = /\s/u;
const FILE_URI_ABS_PATH_RE = /file:\/\/\/+[A-Za-z0-9._+@~\\/-]+/giu;
const GENERIC_POSIX_HOME_PREFIX_RE =
  /(^|[^A-Za-z0-9._+@~\\/-])(?:[Ff][Ii][Ll][Ee]:\/\/)?\/+(?:(?:home|Users)\/+[A-Za-z0-9._+@~-]+|root)(?=[\\/]|[^A-Za-z0-9._+@~-]|$)/gu;
const GENERIC_WINDOWS_HOME_PREFIX_RE =
  /(^|[^A-Za-z0-9._+@~\\/-])(?:[Ff][Ii][Ll][Ee]:\/\/\/?)?[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9._+@~-]+(?=[\\/]|[^A-Za-z0-9._+@~-]|$)/giu;
const WINDOWS_ABS_PATH_RE =
  /(^|[^A-Za-z0-9._+@~\\/-])[A-Za-z]:[\\/]+(?:[A-Za-z0-9._+@~-]+(?:[\\/]+[A-Za-z0-9._+@~-]+)*[\\/]?)?/gu;
const POSIX_SYSTEM_ROOT_PATH_RE =
  /(^|[^A-Za-z0-9._+@~\\/-])(?:\/(?!\/)|(?<![A-Za-z][A-Za-z0-9+.-]*:)\/{2,})(?:tmp|private|var|opt|etc|usr|nix|srv|mnt|proc|sys|dev|run|Volumes|System|Library|Applications|Users|home|root)(?:(?:\/+[A-Za-z0-9._+@~-]+)+\/?|\/?(?=[^A-Za-z0-9._+@~/-]|$))/gu;
const POSIX_MULTI_SEG_ABS_PATH_RE =
  /(^|[^A-Za-z0-9._+@~\\/-])(?:\/(?!\/)|(?<![A-Za-z][A-Za-z0-9+.-]*:)\/{2,})[A-Za-z0-9._+@~-]+(?:\/+[A-Za-z0-9._+@~-]+)+\/?/gu;

const builtinCmd = (name: string, description: string, argumentHint: string | null = null): SlashCommand => ({
  name, description, argumentHint, aliases: [], builtin: true,
});

/**
 * Official conversational `agy` slash commands that execute in-turn when sent
 * as `/<name> ...`. Pure TUI modal commands (`config`, `theme`, `mcp`, `resume`,
 * `permissions`, `diff`, `rewind`, etc.) are intentionally excluded.
 */
export const AGY_CHAT_BUILTIN_COMMANDS: readonly SlashCommand[] = [
  builtinCmd("compact", "Free up context with a summary", "[instructions]"),
  builtinCmd("clear", "Start over with an empty context"),
  builtinCmd("new", "Start a fresh conversation session"),
  builtinCmd("grill-me", "Grill the user about a plan, one question at a time", "[topic]"),
  builtinCmd("plan", "Think and plan before acting", "[task]"),
  builtinCmd("boost", "Increase reasoning depth for the next turn"),
  builtinCmd("goal", "Set or update the current session goal", "[goal]"),
  builtinCmd("btw", "Ask a side question without derailing the main task", "<question>"),
  builtinCmd("learn", "Save a reusable lesson or workflow from this session", "[topic]"),
  builtinCmd("skills", "List skills available in this session"),
  builtinCmd("effort", "Change how hard the model thinks", "[level]"),
];

const AGY_BUILTIN_NAME_SET: ReadonlySet<string> = new Set(
  AGY_CHAT_BUILTIN_COMMANDS.map((cmd) => cmd.name.toLowerCase()),
);

/** Extracts only YAML frontmatter between `---` fences, discarding skill Markdown body. */
export function extractSkillFrontmatterBlock(rawMarkdown: string): string | null {
  const cleaned = rawMarkdown.startsWith("\uFEFF") ? rawMarkdown.slice(1) : rawMarkdown;
  if (EMPTY_FRONTMATTER_RE.test(cleaned)) return "";
  return FRONTMATTER_BLOCK_RE.exec(cleaned)?.[1] ?? null;
}

function skipQuotedSpan(text: string, start: number, quote: '"' | "'"): number {
  for (let i = start + 1; i < text.length; i += 1) {
    if (quote === '"' && text[i] === "\\") i += 1;
    else if (text[i] === quote) return i;
  }
  return text.length;
}

function stripYamlInlineComment(raw: string): string {
  const trimmed = raw.trim();
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '"' || ch === "'") {
      i = skipQuotedSpan(trimmed, i, ch);
    } else if (ch === "#" && (i === 0 || trimmed[i - 1] === " " || trimmed[i - 1] === "\t")) {
      return trimmed.slice(0, i).trim();
    }
  }
  return trimmed;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = stripYamlInlineComment(raw);
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/gu, "\n")
      .replace(/\\t/gu, "\t")
      .replace(/\\"/gu, '"')
      .replace(/\\\\/gu, "\\");
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/gu, "'");
  }
  return trimmed;
}

function parseInlineArray(raw: string): readonly string[] | null {
  const trimmed = stripYamlInlineComment(raw);
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return [];
  return inner.split(",").map(unquoteYamlScalar).filter((item) => item.length > 0);
}

function collectIndentedLines(
  lines: readonly string[],
  startIndex: number,
): { readonly blockLines: readonly string[]; readonly nextIndex: number } {
  const blockLines: string[] = [];
  let idx = startIndex;
  while (idx < lines.length) {
    const line = lines[idx] ?? "";
    if (line.trim().length === 0) {
      blockLines.push("");
      idx += 1;
      continue;
    }
    if (!/^[ \t]/u.test(line)) break;
    blockLines.push(line);
    idx += 1;
  }
  return { blockLines, nextIndex: idx };
}

function joinBlockScalarLines(blockLines: readonly string[], style: "|" | ">"): string {
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of blockLines) {
    if (line.trim().length === 0) continue;
    const indent = /^[ \t]*/u.exec(line)?.[0].length ?? 0;
    if (indent < minIndent) minIndent = indent;
  }
  const strip = Number.isFinite(minIndent) ? minIndent : 0;
  const dedented = blockLines.map((line) => (line.length >= strip ? line.slice(strip) : line.trim()));
  return (style === "|" ? dedented.join("\n") : dedented.join(" ")).trim();
}

function consumeIndentedFieldBlock(params: {
  readonly key: string;
  readonly rest: string;
  readonly blockStyle: "|" | ">";
  readonly lines: readonly string[];
  readonly startIndex: number;
  readonly scalars: Map<string, string>;
  readonly lists: Map<string, readonly string[]>;
}): number {
  const { blockLines, nextIndex } = collectIndentedLines(params.lines, params.startIndex);
  const listItems = blockLines
    .map((line) => LIST_ITEM_RE.exec(line)?.[1])
    .filter((item): item is string => item !== undefined)
    .map(unquoteYamlScalar)
    .filter((item) => item.length > 0);
  if (params.rest.length === 0 && listItems.length > 0) {
    params.lists.set(params.key, listItems);
  } else {
    params.scalars.set(params.key, joinBlockScalarLines(blockLines, params.blockStyle));
  }
  return nextIndex;
}

function parseFrontmatterFields(frontmatter: string): {
  readonly scalars: ReadonlyMap<string, string>;
  readonly lists: ReadonlyMap<string, readonly string[]>;
} {
  const scalars = new Map<string, string>();
  const lists = new Map<string, readonly string[]>();
  const lines = frontmatter.split(/\r?\n/u);
  let idx = 0;
  while (idx < lines.length) {
    const match = TOP_LEVEL_KEY_RE.exec(lines[idx] ?? "");
    if (match === null) {
      idx += 1;
      continue;
    }
    const key = (match[1] ?? "").toLowerCase();
    const rest = stripYamlInlineComment(match[2] ?? "");
    const inlineList = parseInlineArray(rest);
    if (inlineList !== null) {
      lists.set(key, inlineList);
      idx += 1;
      continue;
    }
    const blockMatch = BLOCK_SCALAR_RE.exec(rest);
    if (blockMatch !== null || rest.length === 0) {
      idx = consumeIndentedFieldBlock({
        key, rest, blockStyle: blockMatch?.[1] === "|" ? "|" : ">",
        lines, startIndex: idx + 1, scalars, lists,
      });
      continue;
    }
    scalars.set(key, unquoteYamlScalar(rest));
    idx += 1;
  }
  return { scalars, lists };
}

function parseAgySkillFrontmatter(entry: RawAgySkillEntry): ParsedAgySkillMeta {
  const { scalars, lists } = parseFrontmatterFields(entry.frontmatter);
  const rawName = scalars.get("name") ?? "";
  const rawHint = scalars.get("argument-hint") ?? scalars.get("argumenthint") ?? scalars.get("argument_hint") ?? "";
  const disableRaw = scalars.get("disable-slash-command") ?? scalars.get("disableslashcommand") ?? scalars.get("disable_slash_command");
  return {
    name: (rawName.length > 0 ? rawName : entry.fallbackName).trim().replace(/^\/+/u, ""),
    description: scalars.get("description") ?? "",
    argumentHint: rawHint.length > 0 ? rawHint : null,
    aliases: lists.get("aliases") ?? [],
    disableSlashCommand: disableRaw?.trim().toLowerCase() === "true",
  };
}

function replaceDirPrefix(text: string, dirPath: string | undefined, replacement: string): string {
  const normalized = dirPath?.trim().replace(/[\\/]+$/u, "") ?? "";
  if (normalized.length <= 1) return text;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const re = new RegExp(
    `(^|[^A-Za-z0-9._+@~\\\\/-])(?:file:\\/\\/)?${escaped}(?=[\\\\/]|[^A-Za-z0-9._+@~-]|$)`,
    "gu",
  );
  return text.replace(re, `$1${replacement}`);
}

/** Scrubs home dirs, cwd, and residual absolute paths while preserving `~/...`, URLs, and `/cmd`. */
export function scrubAgyCommandText(
  text: string,
  homeDirs: readonly (string | undefined)[],
  cwd?: string,
): string {
  let out = text;
  for (const homeDir of homeDirs) out = replaceDirPrefix(out, homeDir, "~");
  out = out.replace(GENERIC_POSIX_HOME_PREFIX_RE, "$1~");
  out = out.replace(GENERIC_WINDOWS_HOME_PREFIX_RE, "$1~");
  if (homeDirs.length === 0) out = scrubHomePaths(out);
  for (const homeDir of homeDirs) out = scrubHomePaths(out, homeDir);
  out = replaceDirPrefix(out, cwd, ".");
  out = out.replace(FILE_URI_ABS_PATH_RE, "<path>");
  out = out.replace(WINDOWS_ABS_PATH_RE, "$1<path>");
  out = out.replace(POSIX_SYSTEM_ROOT_PATH_RE, "$1<path>");
  out = out.replace(POSIX_MULTI_SEG_ABS_PATH_RE, "$1<path>");
  return out.replace(/\s+/gu, " ").trim();
}

function clipWithEllipsis(value: string, maxUnits: number): string {
  return value.length <= maxUnits ? value : `${truncateUtf16Safe(value, maxUnits - 1)}…`;
}

function normalizeAliases(
  aliases: readonly string[],
  homeDirs: readonly (string | undefined)[],
  cwd: string,
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of aliases) {
    const rawTrimmed = raw.trim().replace(/^\/+/u, "");
    const cleaned = truncateUtf16Safe(scrubAgyCommandText(rawTrimmed, homeDirs, cwd).replace(/^\/+/u, ""), SLASH_COMMAND_NAME_MAX_LENGTH);
    if (cleaned.length === 0 || WHITESPACE_RE.test(cleaned) || seen.has(cleaned) || AGY_BUILTIN_NAME_SET.has(cleaned.toLowerCase())) {
      continue;
    }
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= SLASH_COMMAND_MAX_ALIASES) break;
  }
  return out;
}

/** Deduplicates custom skills in priority order and merges `AGY_CHAT_BUILTIN_COMMANDS` (built-ins win on collisions). */
export function assembleAgySlashCommands(params: {
  readonly rawSkills: readonly RawAgySkillEntry[];
  readonly homeDirs: readonly (string | undefined)[];
  readonly cwd: string;
}): readonly SlashCommand[] {
  const maxCustomCount = Math.max(0, SLASH_COMMANDS_MAX_COUNT - AGY_CHAT_BUILTIN_COMMANDS.length);
  const seenNames = new Set<string>(AGY_BUILTIN_NAME_SET);
  const customCommands: SlashCommand[] = [];

  for (const rawEntry of params.rawSkills) {
    if (customCommands.length >= maxCustomCount) break;
    const meta = parseAgySkillFrontmatter(rawEntry);
    const cleanName = truncateUtf16Safe(scrubAgyCommandText(meta.name, params.homeDirs, params.cwd).replace(/^\/+/u, ""), SLASH_COMMAND_NAME_MAX_LENGTH);
    const key = cleanName.toLowerCase();
    if (cleanName.length === 0 || WHITESPACE_RE.test(cleanName) || seenNames.has(key)) continue;
    seenNames.add(key);
    if (meta.disableSlashCommand) continue;

    const description = clipWithEllipsis(scrubAgyCommandText(meta.description, params.homeDirs, params.cwd), SLASH_COMMAND_DESCRIPTION_MAX_LENGTH);
    const argumentHint = meta.argumentHint === null
      ? null
      : truncateUtf16Safe(scrubAgyCommandText(meta.argumentHint, params.homeDirs, params.cwd), SLASH_COMMAND_ARGUMENT_HINT_MAX_LENGTH);
    const parsed = SlashCommandSchema.safeParse({
      name: cleanName, description, argumentHint, aliases: normalizeAliases(meta.aliases, params.homeDirs, params.cwd), builtin: false,
    });
    if (parsed.success) customCommands.push(parsed.data);
  }
  return [...customCommands, ...AGY_CHAT_BUILTIN_COMMANDS];
}
