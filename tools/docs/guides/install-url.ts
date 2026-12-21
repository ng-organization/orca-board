import { RELEASE_REPOSITORY } from "@orca-board/contract";
import type { DocsCheckSource, DocsViolation } from "./bilingual.ts";
import { splitMarkdownLines } from "./markdown-lines.ts";

const OFFICIAL_RELEASE_URL_PREFIX = `https://github.com/${RELEASE_REPOSITORY}/releases/`;
const OFFICIAL_INSTALL_SCRIPT_URL = `${OFFICIAL_RELEASE_URL_PREFIX}latest/download/install.sh`;

const ANGLE_URL_PLACEHOLDER_PATTERN = /<(?!https?:\/\/)[^<>\s]*url[^<>\s]*>/iu;
const HTTP_URL_PATTERN = /https?:\/\/[^\s`"'()[\]]+/giu;
const URL_ANGLE_PLACEHOLDER_PATTERN = /<[^<>\s]+>/u;
const URL_OWNER_REPO_PATTERN = /\bOWNER\/REPO\b/iu;
const EXAMPLE_HOST_URL_PATTERN =
  /^https?:\/\/(?:[\w-]+\.)*example\.(?:com|org|net|test|invalid)(?:[/:?#]|$)/iu;
const INSTALL_SCRIPT_URL_SUFFIX_PATTERN = /\/install\.sh(?:\.sig)?(?:[?#].*)?$/iu;
const PATH_TRAVERSAL_PATTERN = /(?:^|\/)\.\.(?:\/|[?#]|$)|%2e%2e/iu;

function isInstallUrlCheckedDoc(filePath: string): boolean {
  return (
    filePath === "README.md" ||
    filePath === "README.zh-CN.md" ||
    (filePath.startsWith("docs/guide/") && filePath.endsWith(".md"))
  );
}

function stripTrailingUrlWrappers(rawUrl: string): string {
  return rawUrl.replace(/[.,;:!?>*_~]+$/u, "");
}

function isDisallowedHttpUrl(rawUrl: string): boolean {
  if (URL_ANGLE_PLACEHOLDER_PATTERN.test(rawUrl)) {
    return true;
  }
  const url = stripTrailingUrlWrappers(rawUrl);
  if (
    URL_OWNER_REPO_PATTERN.test(url) ||
    EXAMPLE_HOST_URL_PATTERN.test(url) ||
    PATH_TRAVERSAL_PATTERN.test(url)
  ) {
    return true;
  }
  return (
    INSTALL_SCRIPT_URL_SUFFIX_PATTERN.test(url) &&
    !url.startsWith(OFFICIAL_RELEASE_URL_PREFIX)
  );
}

function findPlaceholderUrlMatch(line: string): string | null {
  const angleMatch = ANGLE_URL_PLACEHOLDER_PATTERN.exec(line);
  if (angleMatch !== null) return angleMatch[0];
  for (const urlMatch of line.matchAll(HTTP_URL_PATTERN)) {
    const candidate = urlMatch[0];
    if (isDisallowedHttpUrl(candidate)) {
      return stripTrailingUrlWrappers(candidate);
    }
  }
  return null;
}

export async function checkInstallUrlPlaceholders(
  sortedFiles: readonly string[],
  source: DocsCheckSource,
  violations: DocsViolation[],
): Promise<void> {
  const targets = sortedFiles.filter(isInstallUrlCheckedDoc);
  const contents = await Promise.all(targets.map((filePath) => source.readFileText(filePath)));
  for (let idx = 0; idx < targets.length; idx += 1) {
    const filePath = targets[idx];
    const content = contents[idx];
    if (filePath === undefined || content === null || content === undefined) continue;
    const lines = splitMarkdownLines(content);
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx];
      if (line === undefined) continue;
      const found = findPlaceholderUrlMatch(line);
      if (found !== null) {
        violations.push({
          file: filePath,
          line: lineIdx + 1,
          message: `发现占位或非官方下载地址 "${found}"；请改用正式下载地址 ${OFFICIAL_INSTALL_SCRIPT_URL}。`,
        });
      }
    }
  }
}
