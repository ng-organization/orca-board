// 什么算「真实文档」，全仓只在这里写一次（#1265）：docs/ 下的 .md，加仓库根目录的 .md。
// docs/reference/openapi.json 是接口产物，docs/design/ 下的 .html 是样子图，都不算；认不出的一律不算。
// #1256 要在装依赖之前用它，所以这里不引任何包。

const DOCS_DIR = "docs";
const DOC_EXTENSION = ".md";

/** 传仓库相对路径（用 / 分隔）；绝对路径、带 . 或 .. 的、空串都不算。 */
export function isRealDocPath(repoRelativePath: string): boolean {
  if (!repoRelativePath.endsWith(DOC_EXTENSION)) return false;
  const segments = repoRelativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
  return segments.length === 1 || segments[0] === DOCS_DIR;
}
