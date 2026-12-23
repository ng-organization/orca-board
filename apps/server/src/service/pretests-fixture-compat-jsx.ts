// JSX drops line breaks and indentation around text, so re-indenting markup is not a change.
import { childNode, childNodes, isRecord, type AstNode } from "./pretests-fixture-compat-ast.ts";

/** Same trimming as the JSX transform: whitespace touching a line break disappears, the rest stays. */
function visibleText(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/u);
  return lines
    .map((line, index) => {
      const start = index === 0 ? line : line.replace(/^[\t ]+/u, "");
      return index === lines.length - 1 ? start : start.replace(/[\t ]+$/u, "");
    })
    .filter((line) => line.length > 0)
    .join(" ");
}

function rawText(node: AstNode): string {
  const extra = node["extra"];
  return String(isRecord(extra) ? extra["raw"] : node["value"]);
}

/** Children that render, with comments removed and text reduced to what the transform keeps. */
export function jsxChildren(element: AstNode): readonly AstNode[] {
  return childNodes(element, "children").flatMap((child): readonly AstNode[] => {
    if (child.type === "JSXExpressionContainer" && childNode(child, "expression")?.type === "JSXEmptyExpression") return [];
    if (child.type !== "JSXText") return [child];
    const text = visibleText(rawText(child));
    return text.length === 0 ? [] : [{ type: "JSXText", text }];
  });
}
