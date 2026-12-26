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

const URL_PATTERN = /https?:\/\/[^\s"'`)>\]｝」』】、，；。]+/giu;
const OWN_REPO_HOSTS = new Set(["github.com", "raw.githubusercontent.com"]);
const OWN_REPO_PATH_RE = /^\/ng-organization\/orca-board(?:$|[/?#])/iu;
const PINNED_ACTION_PREFIX_RE = /^\s*(?:-\s*)?uses:\s*['"]?[^'"\s]+@[0-9a-f]{40}['"]?\s+$/iu;
const VERSION_COMMENT_RE = /^v\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\s|$)/u;
const SHELLCHECK_RE = /^shellcheck\s+(?:disable|enable|source|source-path|external-sources|shell)=/u;
const READS_REAL_DOCS_RE = /^\/\/[ \t]@reads-real-docs:[ \t]*\S/u;
const JSDOC_PUBLIC_RE = /(?:^|\n|\*)\s*@public(?=$|\s)/u;
const JSDOC_TYPE_RE = /(?:^|\n|\*)\s*@type\s+\{[^}]+\}/u;
const STOPGAP_WORD_RE = new RegExp(`(?<![A-Za-z])${["STOP", "GAP"].join("")}(?![A-Za-z])`, "iu");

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

function isShellLikeFile(filePath: string): boolean {
  return isGitHookFile(filePath) || extname(filePath).toLowerCase() === ".sh";
}

function isYamlFile(filePath: string): boolean {
  return extname(filePath).toLowerCase() === ".yml";
}

function matchesStopgapComment(context: CommentMarkerContext): boolean {
  const lines = context.comment.text.split(/\r?\n/u);
  let hasValidMarker = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;
    const scanned = scanLineForStopgaps(context.filePath, context.comment.startLine + i, line);
    if (scanned.violations.length > 0) {
      return false;
    }
    if (scanned.markers.length > 0) {
      hasValidMarker = true;
    }
  }
  return hasValidMarker;
}

function hasInvalidStopgap(text: string, filePath: string, startLine: number): boolean {
  if (!STOPGAP_WORD_RE.test(text)) {
    return false;
  }
  const lines = text.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;
    const scanned = scanLineForStopgaps(filePath, startLine + i, line);
    if (scanned.violations.length > 0) {
      return true;
    }
  }
  return false;
}

export const TOOL_COMMENT_MARKERS: readonly CommentMarkerRule[] = [
  {
    id: "@vitest-environment",
    matches: (ctx) => /^@vitest-environment\s+\S/u.test(ctx.trimmedBody),
  },
  {
    id: "stopgap",
    matches: matchesStopgapComment,
  },
  {
    id: "triple-slash-reference",
    matches: (ctx) => /^\/\/\/\s*<reference\b/u.test(ctx.comment.text),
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
    matches: (ctx) => /^v8\s+ignore\s+(?:next|start|stop|file)\b/u.test(ctx.trimmedBody),
  },
  {
    id: "vite-ignore",
    matches: (ctx) => /^@vite-ignore\b/u.test(ctx.trimmedBody),
  },
  {
    id: "eslint-disable",
    matches: (ctx) => /^eslint-(?:disable(?:-next-line|-line)?|enable)\b/u.test(ctx.trimmedBody),
  },
  {
    id: "ts-expect-error",
    matches: (ctx) => /^@ts-expect-error\b/u.test(ctx.trimmedBody),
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
      ctx.linePrefix.trim().length === 0 && READS_REAL_DOCS_RE.test(ctx.comment.text),
  },
  {
    id: "jsdoc-public",
    matches: (ctx) =>
      isJsDocComment(ctx.comment.text) && JSDOC_PUBLIC_RE.test(ctx.comment.text.slice(3, -2)),
  },
  {
    id: "jsdoc-type",
    matches: (ctx) =>
      isJsDocComment(ctx.comment.text) && JSDOC_TYPE_RE.test(ctx.comment.text.slice(3, -2)),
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

function isOwnRepoUrl(rawUrl: string): boolean {
  const cleaned = rawUrl.replace(/[.,;:!?]+$/u, "");
  if (!URL.canParse(cleaned)) {
    return false;
  }
  const parsed = new URL(cleaned);
  const host = parsed.hostname.toLowerCase();
  if (!OWN_REPO_HOSTS.has(host)) {
    return false;
  }
  return OWN_REPO_PATH_RE.test(parsed.pathname);
}

function containsExternalUrl(text: string): boolean {
  for (const match of text.matchAll(URL_PATTERN)) {
    const rawUrl = match[0];
    if (!isOwnRepoUrl(rawUrl)) {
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
  if (containsExternalUrl(segment.text)) {
    return true;
  }
  if (hasInvalidStopgap(segment.text, filePath, segment.startLine)) {
    return false;
  }
  return segment.comments.every((comment) => isToolMarkerComment(filePath, content, comment));
}
