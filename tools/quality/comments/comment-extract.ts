import { extname } from "node:path";
import { extractCssComments } from "./comment-extract-css.ts";
import { extractPythonComments } from "./comment-extract-python.ts";
import { extractShellComments } from "./comment-extract-shell.ts";
import { extractTsComments } from "./comment-extract-ts.ts";
import { extractYamlComments } from "./comment-extract-yaml.ts";
import type { ExtractedComment } from "./comment-types.ts";

const CHECKED_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".css",
  ".sh",
  ".py",
  ".yml",
]);

const GENERATED_COMMENT_FILES = new Set([
  "packages/outbound-args/src/gh/rules/generated-no-text-write-rules.ts",
  "packages/outbound-args/src/gh/rules/generated-read-rules.ts",
  "packages/outbound-args/src/git/generated-options.ts",
]);

function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "");
}

export function isGitHookFile(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  return normalized.startsWith(".githooks/") || normalized.includes("/.githooks/");
}

export function isCheckedCommentFile(filePath: string): boolean {
  if (GENERATED_COMMENT_FILES.has(normalizeRepoPath(filePath))) {
    return false;
  }
  if (isGitHookFile(filePath)) {
    return true;
  }
  return CHECKED_EXTENSIONS.has(extname(filePath).toLowerCase());
}

export function extractComments(
  filePath: string,
  content: string,
): readonly ExtractedComment[] {
  if (isGitHookFile(filePath)) {
    return extractShellComments(content);
  }
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case ".ts":
    case ".tsx":
    case ".js":
    case ".mjs":
      return extractTsComments(filePath, content);
    case ".css":
      return extractCssComments(content);
    case ".sh":
      return extractShellComments(content);
    case ".py":
      return extractPythonComments(content);
    case ".yml":
      return extractYamlComments(content);
    default:
      return [];
  }
}
