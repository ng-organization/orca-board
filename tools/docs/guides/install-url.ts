import { RELEASE_REPOSITORY } from "@orca-board/contract";
import type { DocsCheckSource, DocsViolation } from "./bilingual.ts";
import { splitMarkdownLines } from "./markdown-lines.ts";

const OFFICIAL_INSTALL_SCRIPT_URL = `https://github.com/${RELEASE_REPOSITORY}/releases/latest/download/install.sh`;

const PLACEHOLDER_INSTALL_URL_PATTERNS: readonly RegExp[] = [
  /<(?!https?:\/\/)[^<>\s]*url[^<>\s]*>/iu,
  /https?:\/\/(?:[\w-]+\.)*example\.(?:com|org|net|invalid)\/\S*install\.sh\b/iu,
  /https?:\/\/github\.com\/<[^<>\s]+>\/<[^<>\s]+>\S*install\.sh\b/iu,
];

function isInstallUrlCheckedDoc(filePath: string): boolean {
  return (
    filePath === "README.md" ||
    filePath === "README.zh-CN.md" ||
    (filePath.startsWith("docs/guide/") && filePath.endsWith(".md"))
  );
}

function findPlaceholderUrlMatch(line: string): string | null {
  for (const pattern of PLACEHOLDER_INSTALL_URL_PATTERNS) {
    const match = pattern.exec(line);
    if (match !== null) return match[0];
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
          message: `发现占位下载地址 "${found}"；请改用正式下载地址 ${OFFICIAL_INSTALL_SCRIPT_URL}。`,
        });
      }
    }
  }
}
