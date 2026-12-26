import { extname } from "node:path";
import { scanLineForStopgaps } from "../check-stopgap.ts";
import { readLinePrefix } from "./comment-extract-shared.ts";
import { isGitHookFile } from "./comment-extract.ts";
import type {
  CommentMarkerContext,
  CommentMarkerRule,
  CommentSegment,
  ExtractedComment,
} from "./comment-types.ts";

const URL_PATTERN =
  /https?:\/\/(?:\[[0-9a-f:.]+\][^\s"'`)>\]｝」』】、，；。）：！？＞”’》（]*|[^\s"'`)>\]｝」』】、，；。）：！？＞”’》（]+)/giu;
const OWN_REPO_HOSTS = new Set([
  "github.com",
  "www.github.com",
  "raw.githubusercontent.com",
]);
const OWN_REPO_PATH_RE = /^\/ng-organization\/orca-board(?:\.git)?(?:$|[/?#])/iu;
const OWN_REPO_API_PATH_RE = /^\/repos\/ng-organization\/orca-board(?:\.git)?(?:$|[/?#])/iu;
const VALID_HOSTNAME_RE = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?)$/iu;
const EXCLUDED_DOMAIN_ROOTS = ["example.com", "example.org", "example.net"] as const;
const EXCLUDED_TLDS = [".example", ".test", ".invalid", ".localhost"] as const;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;
const JS_OR_TS_EXTS = new Set([".ts", ".tsx", ".js", ".mjs"]);
const JS_ONLY_EXTS = new Set([".js", ".mjs"]);
const PINNED_ACTION_PREFIX_RE = /^\s*(?:-\s*)?uses:\s*['"]?[^'"\s]+@[0-9a-f]{40}['"]?\s+$/iu;
const VERSION_COMMENT_RE = /^v\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\s|$)/u;
const SHELLCHECK_RE = /^shellcheck\s+(?:disable|enable|source|source-path|external-sources|shell)=/u;
const READS_REAL_DOCS_RE = /^\/\/[ \t]@reads-real-docs:[ \t]*\S/u;
const TEST_FILE_RE = /\.test\.(?:ts|tsx)$/iu;
const TEST_GUARD_REASON_RE = /^\/\/[ \t]*test-guard-reason:[ \t]*\S/u;
const JSDOC_PUBLIC_RE = /(?:^|\n|\*)\s*@public(?=$|\s)/u;
const JSDOC_TYPE_RE = /(?:^|\n|\*)\s*@type\s+\{[^}]+\}/u;
const TRANSITIONAL_KEYWORD_RE = new RegExp(`(?<![A-Za-z])${["STOP", "GAP"].join("")}(?![A-Za-z])`, "iu");

function stripCommentSyntax(text: string): string {
  if (text.startsWith("//")) {
    return text.replace(/^\/{2,}/u, "").trim();
  }
  if (text.startsWith("#")) {
    return text.slice(1).trim();
  }
  if (text.startsWith("/*")) {
    const inner = text.endsWith("*/") ? text.slice(2, -2) : text.slice(2);
    return inner.trim();
  }
  return text.trim();
}

function isJsDocComment(text: string): boolean {
  return text.startsWith("/**") && text.endsWith("*/");
}

function isJsOrTsFile(filePath: string): boolean {
  return !isGitHookFile(filePath) && JS_OR_TS_EXTS.has(extname(filePath).toLowerCase());
}

function isTestFile(filePath: string): boolean {
  return !isGitHookFile(filePath) && TEST_FILE_RE.test(filePath);
}

function isJsFile(filePath: string): boolean {
  return !isGitHookFile(filePath) && JS_ONLY_EXTS.has(extname(filePath).toLowerCase());
}

function isShellLikeFile(filePath: string): boolean {
  return isGitHookFile(filePath) || extname(filePath).toLowerCase() === ".sh";
}

function isYamlFile(filePath: string): boolean {
  return extname(filePath).toLowerCase() === ".yml";
}

function scanTransitionalComment(
  filePath: string,
  startLine: number,
  text: string,
): { readonly hasValid: boolean; readonly hasInvalid: boolean } {
  if (!TRANSITIONAL_KEYWORD_RE.test(text)) {
    return { hasValid: false, hasInvalid: false };
  }
  const lines = text.split(/\r?\n/u);
  let hasValid = false;
  let hasInvalid = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;
    const scanned = scanLineForStopgaps(filePath, startLine + i, line);
    if (scanned.violations.length > 0) {
      hasInvalid = true;
    }
    if (scanned.markers.length > 0) {
      hasValid = true;
    }
  }
  return { hasValid, hasInvalid };
}

function matchesTransitionalComment(context: CommentMarkerContext): boolean {
  const scanned = scanTransitionalComment(context.filePath, context.comment.startLine, context.comment.text);
  return scanned.hasValid && !scanned.hasInvalid;
}

export const TOOL_COMMENT_MARKERS: readonly CommentMarkerRule[] = [
  {
    id: "@vitest-environment",
    matches: (ctx) => isJsOrTsFile(ctx.filePath) && /^@vitest-environment\s+\S/u.test(ctx.trimmedBody),
  },
  {
    id: "stopgap",
    matches: matchesTransitionalComment,
  },
  {
    id: "triple-slash-reference",
    matches: (ctx) => isJsOrTsFile(ctx.filePath) && /^\/\/\/\s*<reference\b/u.test(ctx.comment.text),
  },
  {
    id: "shellcheck",
    matches: (ctx) => isShellLikeFile(ctx.filePath) && SHELLCHECK_RE.test(ctx.trimmedBody),
  },
  {
    id: "gitleaks-allow",
    matches: (ctx) => /(?:^|[\s:;,])gitleaks:allow(?=$|[\s:;,—–-])/iu.test(ctx.trimmedBody),
  },
  {
    id: "v8-ignore",
    matches: (ctx) => isJsOrTsFile(ctx.filePath) && /^v8\s+ignore\s+(?:next|start|stop|file)\b/u.test(ctx.trimmedBody),
  },
  {
    id: "vite-ignore",
    matches: (ctx) => isJsOrTsFile(ctx.filePath) && /^@vite-ignore\b/u.test(ctx.trimmedBody),
  },
  {
    id: "eslint-disable",
    matches: (ctx) => isJsOrTsFile(ctx.filePath) && /^eslint-(?:disable(?:-next-line|-line)?|enable)\b/u.test(ctx.trimmedBody),
  },
  {
    id: "ts-expect-error",
    matches: (ctx) => isJsOrTsFile(ctx.filePath) && /^@ts-expect-error\b/u.test(ctx.trimmedBody),
  },
  {
    id: "shebang",
    matches: (ctx) =>
      ctx.comment.startLine === 1 &&
      ctx.comment.startOffset === 0 &&
      ctx.comment.text.startsWith("#!"),
  },
  {
    id: "workflow-pinned-action-version",
    matches: (ctx) =>
      isYamlFile(ctx.filePath) &&
      PINNED_ACTION_PREFIX_RE.test(ctx.linePrefix) &&
      VERSION_COMMENT_RE.test(ctx.trimmedBody),
  },
  {
    id: "@reads-real-docs",
    matches: (ctx) =>
      isJsOrTsFile(ctx.filePath) &&
      ctx.linePrefix.trim().length === 0 &&
      READS_REAL_DOCS_RE.test(ctx.comment.text),
  },
  {
    id: "test-guard-reason",
    matches: (ctx) =>
      isTestFile(ctx.filePath) &&
      isFullLineComment(ctx.content, ctx.comment) &&
      TEST_GUARD_REASON_RE.test(ctx.comment.text),
  },
  {
    id: "jsdoc-public",
    matches: (ctx) =>
      isJsOrTsFile(ctx.filePath) &&
      isJsDocComment(ctx.comment.text) &&
      JSDOC_PUBLIC_RE.test(ctx.comment.text.slice(3, -2)),
  },
  {
    id: "jsdoc-type",
    matches: (ctx) =>
      isJsFile(ctx.filePath) &&
      isJsDocComment(ctx.comment.text) &&
      JSDOC_TYPE_RE.test(ctx.comment.text.slice(3, -2)),
  },
];

function buildMarkerContext(
  filePath: string,
  content: string,
  comment: ExtractedComment,
): CommentMarkerContext {
  return {
    filePath,
    content,
    comment,
    trimmedBody: stripCommentSyntax(comment.text),
    linePrefix: readLinePrefix(content, comment.startOffset),
  };
}

function isToolMarkerComment(
  filePath: string,
  content: string,
  comment: ExtractedComment,
): boolean {
  const ctx = buildMarkerContext(filePath, content, comment);
  return TOOL_COMMENT_MARKERS.some((rule) => rule.matches(ctx));
}

function parseCandidateUrl(rawUrl: string): URL | null {
  const cleaned = rawUrl.replace(/[.,;:!?]+$/u, "");
  if (!URL.canParse(cleaned)) {
    return null;
  }
  const parsed = new URL(cleaned);
  if (
    parsed.hostname.length === 0 ||
    parsed.hostname.includes("..") ||
    !VALID_HOSTNAME_RE.test(parsed.hostname)
  ) {
    return null;
  }
  return parsed;
}

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/u, "");
}

function parseIpv4Octets(raw: string): readonly [number, number, number, number] | null {
  const match = IPV4_RE.exec(raw);
  if (match === null) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const;
  return octets.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)
    ? octets
    : null;
}

function isExcludedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c, d] = octets;
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return a === 0 && b === 0 && c === 0 && d === 0;
}

function parseHexGroups(segment: string): readonly number[] | null {
  if (segment.length === 0) return [];
  const parts = segment.split(":");
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/iu.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function parseIpv6Groups(raw: string): readonly number[] | null {
  let text = raw;
  let trailing: readonly number[] = [];
  const lastColon = text.lastIndexOf(":");
  if (lastColon >= 0 && text.includes(".")) {
    const octets = parseIpv4Octets(text.slice(lastColon + 1));
    if (octets === null) return null;
    trailing = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    text = text.slice(0, lastColon + 1);
    if (!text.endsWith("::")) {
      text = text.slice(0, -1);
    }
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = parseHexGroups(halves[0] ?? "");
  if (left === null) return null;
  if (halves.length === 1) {
    const all = [...left, ...trailing];
    return all.length === 8 ? all : null;
  }
  const right = parseHexGroups(halves[1] ?? "");
  if (right === null) return null;
  const missing = 8 - left.length - right.length - trailing.length;
  if (missing < 0) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right, ...trailing];
}

function isExcludedIpv6(raw: string): boolean {
  const groups = parseIpv6Groups(raw);
  if (groups === null) return false;
  const first = groups[0] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;
  const headZeros = groups.slice(0, 5).every((g) => g === 0);
  if (headZeros && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
    return true;
  }
  if (headZeros && g5 === 0xffff) {
    return isExcludedIpv4([g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff]);
  }
  if ((first & 0xffc0) === 0xfe80) return true;
  return (first & 0xfe00) === 0xfc00;
}

function isExcludedHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (host.startsWith("[") && host.endsWith("]")) {
    return isExcludedIpv6(host.slice(1, -1));
  }
  if (host === "localhost") return true;
  if (EXCLUDED_DOMAIN_ROOTS.some((root) => host === root || host.endsWith(`.${root}`))) {
    return true;
  }
  if (EXCLUDED_TLDS.some((tld) => host.endsWith(tld))) return true;
  const ipv4 = parseIpv4Octets(host);
  return ipv4 !== null && isExcludedIpv4(ipv4);
}

function isOwnRepoUrl(parsed: URL): boolean {
  const host = normalizeHostname(parsed.hostname);
  if (host === "api.github.com") {
    return OWN_REPO_API_PATH_RE.test(parsed.pathname);
  }
  if (!OWN_REPO_HOSTS.has(host)) {
    return false;
  }
  return OWN_REPO_PATH_RE.test(parsed.pathname);
}

function containsExternalUrl(text: string): boolean {
  for (const match of text.matchAll(URL_PATTERN)) {
    const parsed = parseCandidateUrl(match[0]);
    if (parsed === null) {
      continue;
    }
    if (!isOwnRepoUrl(parsed) && !isExcludedHostname(parsed.hostname)) {
      return true;
    }
  }
  return false;
}

function isSingleLineComment(comment: ExtractedComment): boolean {
  return (
    comment.startLine === comment.endLine &&
    (comment.text.startsWith("//") || comment.text.startsWith("#"))
  );
}

function isFullLineComment(content: string, comment: ExtractedComment): boolean {
  return isSingleLineComment(comment) && readLinePrefix(content, comment.startOffset).trim().length === 0;
}

function makeSegment(comments: readonly ExtractedComment[]): CommentSegment {
  const first = comments[0];
  const last = comments[comments.length - 1];
  if (first === undefined || last === undefined) {
    throw new Error("注释段不能为空");
  }
  return {
    comments,
    text: comments.map((item) => item.text).join("\n"),
    startLine: first.startLine,
    endLine: last.endLine,
    startOffset: first.startOffset,
    endOffset: last.endOffset,
  };
}

export function groupCommentSegments(
  filePath: string,
  content: string,
  comments: readonly ExtractedComment[],
): readonly CommentSegment[] {
  const segments: CommentSegment[] = [];
  let pending: ExtractedComment[] = [];

  const flush = (): void => {
    if (pending.length > 0) {
      segments.push(makeSegment(pending));
      pending = [];
    }
  };

  for (const comment of comments) {
    const fullLine = isFullLineComment(content, comment);
    const marker = isToolMarkerComment(filePath, content, comment);
    if (!fullLine || marker) {
      flush();
      segments.push(makeSegment([comment]));
      continue;
    }
    const prev = pending[pending.length - 1];
    if (prev !== undefined && prev.endLine + 1 === comment.startLine) {
      pending.push(comment);
      continue;
    }
    flush();
    pending.push(comment);
  }
  flush();
  return segments;
}

export function isAllowedCommentSegment(
  filePath: string,
  content: string,
  segment: CommentSegment,
): boolean {
  if (scanTransitionalComment(filePath, segment.startLine, segment.text).hasInvalid) {
    return false;
  }
  if (containsExternalUrl(segment.text)) {
    return true;
  }
  return segment.comments.every((comment) => isToolMarkerComment(filePath, content, comment));
}
