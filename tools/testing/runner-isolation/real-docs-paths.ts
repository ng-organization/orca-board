
const DOCS_DIR = "docs";
const DOC_EXTENSION = ".md";

export function isRealDocPath(repoRelativePath: string): boolean {
  if (!repoRelativePath.endsWith(DOC_EXTENSION)) return false;
  const segments = repoRelativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  return segments.length === 1 || segments[0] === DOCS_DIR;
}
