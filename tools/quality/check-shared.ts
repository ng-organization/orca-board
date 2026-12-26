import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const RepoRelativePathSchema = z
  .string()
  .min(1)
  .refine((filePath) => {
    if (filePath.startsWith("/") || filePath.includes("\\") || filePath.includes("\0")) return false;
    const segments = filePath.split("/");
    return !segments.some((seg) => seg.length === 0 || seg === "." || seg === "..");
  }, "git 跟踪文件路径越界或包含非法字符");

export const GitTrackedFilesSchema = z.array(RepoRelativePathSchema);

export interface CodeSpanRange {
  readonly start: number;
  readonly end: number;
  readonly tickCount: number;
  readonly content: string;
}

export function formatUnknownError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  if (err === undefined) return "未知错误";
  return JSON.stringify(err);
}

export function isEnoentError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

export function compareCodeUnitOrder(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function countNewlines(text: string, limit = text.length): number {
  let count = 0;
  for (let i = 0; i < limit; i += 1) {
    if (text[i] === "\n") count += 1;
  }
  return count;
}

function findMatchingBackticks(line: string, fromIndex: number, tickCount: number): number {
  let pos = fromIndex;
  while (pos < line.length) {
    if (line[pos] !== "`") {
      pos += 1;
      continue;
    }
    let runEnd = pos;
    while (runEnd < line.length && line[runEnd] === "`") runEnd += 1;
    if (runEnd - pos === tickCount) return pos;
    pos = runEnd;
  }
  return -1;
}

// https://spec.commonmark.org/0.31.2/#code-spans
export function findBacktickCodeSpans(line: string): readonly CodeSpanRange[] {
  const spans: CodeSpanRange[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    let openEnd = i;
    while (openEnd < line.length && line[openEnd] === "`") openEnd += 1;
    const tickCount = openEnd - i;
    const closeStart = findMatchingBackticks(line, openEnd, tickCount);
    if (closeStart === -1) {
      i = openEnd;
      continue;
    }
    const fullEnd = closeStart + tickCount;
    spans.push({ start: i, end: fullEnd, tickCount, content: line.slice(openEnd, closeStart) });
    i = fullEnd;
  }
  return spans;
}

const ALLOWED_TAILWIND_SPACING_STEPS: ReadonlySet<string> = new Set("0 px 0.5 1 1.5 2 3 4 6 8".split(" "));
const TAILWIND_SPACING_CLASS_RE =
  /^((?:scroll-)?(?:p|m)(?:bs|be|x|y|t|r|b|l|s|e)?|space-(?:x|y)|gap(?:-(?:x|y))?)-(.+)$/u;
const TAILWIND_NUMERIC_STEP_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/u;
const TAILWIND_ARBITRARY_PROP_RE = /^(?:--[A-Za-z0-9_-]+|-?[A-Za-z][A-Za-z0-9-]*)$/u;
const TAILWIND_VARIANT_HEAD_RE = /^[A-Za-z0-9*@![]/u;
const TAILWIND_UTILITY_PREFIX_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+(?:\.\d+)?)*$/u;
const TAILWIND_TYPED_CSS_VAR_RE = /^[a-z-]+:--/u;
const TEMPLATE_VARIANT_PLACEHOLDER = "\u0001";

export type TailwindTokenIssue =
  | { readonly kind: "arbitrary-prop"; readonly prop: string; readonly value: string }
  | { readonly kind: "arbitrary-value" }
  | { readonly kind: "disallowed-spacing" };

function deltaDepth(ch: string | undefined, open: string, close: string): number {
  if (ch === open) return 1;
  return ch === close ? -1 : 0;
}

function splitTopLevelColons(token: string): readonly string[] | null {
  const parts: string[] = [];
  let brackets = 0;
  let parens = 0;
  let segStart = 0;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i];
    brackets += deltaDepth(ch, "[", "]");
    parens += deltaDepth(ch, "(", ")");
    if (brackets < 0 || parens < 0) return null;
    if (ch === ":" && brackets === 0 && parens === 0) {
      parts.push(token.slice(segStart, i));
      segStart = i + 1;
    }
  }
  if (brackets !== 0 || parens !== 0) return null;
  parts.push(token.slice(segStart));
  return parts;
}

function stripTrailingBracketSlashModifier(raw: string): string {
  let brackets = 0;
  let parens = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    brackets += deltaDepth(ch, "[", "]");
    parens += deltaDepth(ch, "(", ")");
    if (ch === "]" && brackets === 0 && parens === 0 && raw[i + 1] === "/") return raw.slice(0, i + 1);
  }
  return raw;
}

function stripImportantAndNegative(raw: string): string {
  let core = raw.startsWith("!") ? raw.slice(1) : raw;
  if (core.endsWith("!")) core = core.slice(0, -1);
  core = stripTrailingBracketSlashModifier(core);
  return core.startsWith("-") && !core.startsWith("--") ? core.slice(1) : core;
}

function isValidVariantSegment(seg: string | undefined): boolean {
  if (seg === undefined || seg.length === 0 || seg.includes("//")) return false;
  return seg.startsWith(TEMPLATE_VARIANT_PLACEHOLDER) || TAILWIND_VARIANT_HEAD_RE.test(seg);
}

function extractTailwindBaseCore(token: string): string | null {
  const parts = splitTopLevelColons(token);
  if (parts === null || parts.length === 0) return null;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!isValidVariantSegment(parts[i])) return null;
  }
  const last = parts[parts.length - 1];
  if (last === undefined || last.length === 0 || last.startsWith("/")) return null;
  const core = stripImportantAndNegative(last);
  return core.length > 0 ? core : null;
}

function closesAtEnd(text: string, openIdx: number, open = "[", close = "]"): boolean {
  if (text[openIdx] !== open || !text.endsWith(close)) return false;
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    depth += deltaDepth(text[i], open, close);
    if (depth === 0 && i < text.length - 1) return false;
  }
  return depth === 0 && text.length - openIdx > 2;
}

function parseArbitraryPropertyCore(core: string): { readonly prop: string; readonly value: string } | null {
  if (!closesAtEnd(core, 0)) return null;
  const inner = core.slice(1, -1);
  const colonIdx = inner.indexOf(":");
  if (colonIdx <= 0) return null;
  const prop = inner.slice(0, colonIdx);
  const rawVal = inner.slice(colonIdx + 1);
  if (!TAILWIND_ARBITRARY_PROP_RE.test(prop) || rawVal.trim().length === 0) return null;
  return { prop, value: rawVal.replace(/(?<!\\)_/gu, " ").replace(/\\_/gu, "_") };
}

function isCssVarUtilityTarget(prefix: string): boolean {
  const openParen = prefix.indexOf("(");
  if (openParen < 2 || prefix[openParen - 1] !== "-" || !closesAtEnd(prefix, openParen, "(", ")")) return false;
  if (!TAILWIND_UTILITY_PREFIX_RE.test(prefix.slice(0, openParen - 1))) return false;
  const inner = prefix.slice(openParen + 1, -1);
  return inner.startsWith("--") || TAILWIND_TYPED_CSS_VAR_RE.test(inner);
}

function hasArbitraryUtilityBracket(core: string): boolean {
  const firstBracket = core.indexOf("[");
  if (firstBracket < 2 || !closesAtEnd(core, firstBracket)) return false;
  const sep = core[firstBracket - 1];
  const prefix = core.slice(0, firstBracket - 1);
  if (sep === "-") return TAILWIND_UTILITY_PREFIX_RE.test(prefix);
  if (sep === "/") return TAILWIND_UTILITY_PREFIX_RE.test(prefix) || isCssVarUtilityTarget(prefix);
  return false;
}

function isDisallowedTailwindSpacingStep(core: string): boolean {
  const step = TAILWIND_SPACING_CLASS_RE.exec(core)?.[2];
  if (step === undefined || (step !== "px" && !TAILWIND_NUMERIC_STEP_RE.test(step))) return false;
  return !ALLOWED_TAILWIND_SPACING_STEPS.has(step);
}

export function classifyTailwindClassToken(rawToken: string): TailwindTokenIssue | null {
  const core = extractTailwindBaseCore(rawToken);
  if (core === null) return null;
  const arbitraryProp = parseArbitraryPropertyCore(core);
  if (arbitraryProp !== null) return { kind: "arbitrary-prop", prop: arbitraryProp.prop, value: arbitraryProp.value };
  if (hasArbitraryUtilityBracket(core)) return { kind: "arbitrary-value" };
  if (isDisallowedTailwindSpacingStep(core)) return { kind: "disallowed-spacing" };
  return null;
}

const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });
const UTF8_DECODER_LENIENT = new TextDecoder("utf-8", { fatal: false });

export function runCommandBuffer(command: string, args: readonly string[], cwd: string): Promise<Buffer> {
  return new Promise<Buffer>((resolvePromise, rejectPromise) => {
    execFile(command, args, { cwd, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error !== null) {
        const stderrText = UTF8_DECODER_LENIENT.decode(stderr).trim();
        rejectPromise(new Error(stderrText.length > 0 ? stderrText : error.message, { cause: error }));
        return;
      }
      resolvePromise(stdout);
    });
  });
}

export async function listGitTrackedFiles(cwd: string): Promise<readonly string[]> {
  const stdout = await runCommandBuffer("git", ["ls-files", "-z"], cwd);
  const rawPaths = UTF8_DECODER_FATAL.decode(stdout).split("\0").filter((entry) => entry.length > 0);
  return GitTrackedFilesSchema.parse(rawPaths);
}

export async function listGitWorkspaceFiles(cwd: string): Promise<readonly string[]> {
  const stdout = await runCommandBuffer("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], cwd);
  const rawPaths = [...new Set(UTF8_DECODER_FATAL.decode(stdout).split("\0").filter((entry) => entry.length > 0))].sort(compareCodeUnitOrder);
  return GitTrackedFilesSchema.parse(rawPaths);
}

export async function readRepoTrackedFileText(
  cwd: string, filePath: string, options?: { readonly fatalUtf8?: boolean },
): Promise<string | null> {
  const fullPath = join(cwd, RepoRelativePathSchema.parse(filePath));
  let stats;
  try {
    stats = await lstat(fullPath);
  } catch (err: unknown) {
    if (isEnoentError(err)) return null;
    throw err;
  }
  if (!stats.isFile()) return null;
  const buffer = await readFile(fullPath);
  if (buffer.includes(0)) return null;
  const decoder = options?.fatalUtf8 === true ? UTF8_DECODER_FATAL : UTF8_DECODER_LENIENT;
  return decoder.decode(buffer);
}

export function runCliIfMain(metaUrl: string, label: string, runCli: () => Promise<void>): void {
  const entryArg = process.argv[1];
  if (entryArg !== undefined && realpathSync(fileURLToPath(metaUrl)) === realpathSync(entryArg)) {
    runCli().catch((err: unknown) => {
      process.stderr.write(`${label}执行失败：${formatUnknownError(err)}\n`);
      process.exitCode = 1;
    });
  }
}
