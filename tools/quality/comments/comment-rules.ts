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

const URL_PATTERN = /https?:\/\/[^\s"'`)>\]｝」』】、，；。）：！？＞”’》（]+/giu;
const OWN_REPO_HOSTS = new Set([
  "github.com",
  "www.github.com",
  "raw.githubusercontent.com",
]);
const OWN_REPO_PATH_RE = /^\/ng-organization\/orca-board(?:\.git)?(?:$|[/?#])/iu;
const OWN_REPO_API_PATH_RE = /^\/repos\/ng-organization\/orca-board(?:\.git)?(?:$|[/?#])/iu;
const VALID_HOSTNAME_RE = /^(?:\[[0-9a-f:]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)$/iu;
const JS_OR_TS_EXTS = new Set([".ts", ".tsx", ".js", ".mjs"]);
const JS_ONLY_EXTS = new Set([".js", ".mjs"]);
const PINNED_ACTION_PREFIX_RE = /^\s*(?:-\s*)?uses:\s*['"]?[^'"\s]+@[0-9a-f]{40}['"]?\s+$/iu;
const VERSION_COMMENT_RE = /^v\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\s|$)/u;
const SHELLCHECK_RE = /^shellcheck\s+(?:disable|enable|source|source-path|external-sources|shell)=/u;
const READS_REAL_DOCS_RE = /^\/\/[ \t]@reads-real-docs:[ \t]*\S/u;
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

function isOwnRepoUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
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
    if (!isOwnRepoUrl(parsed)) {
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
