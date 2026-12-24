// help-tables 两份测试共用：解析 gh --help 里的选项表。纯字符串处理，不引用任何 Node 模块。

const GH_FLAG_REF_METAVAR_RE = /^--[a-z0-9][a-z0-9-]*$/u;

export function parseRealGhFlags(helpText: string): { readonly valLong: readonly string[]; readonly boolLong: readonly string[] } {
  const entries: Array<{ readonly flag: string; readonly rest: string }> = [];
  let inFlags = false;
  for (const line of helpText.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "FLAGS" || trimmed === "INHERITED FLAGS") { inFlags = true; continue; }
    if (inFlags && line.length > 0 && !line.startsWith(" ")) { inFlags = false; continue; }
    if (!inFlags || !trimmed.startsWith("-")) continue;
    const spec = trimmed.split(/\s{2,}/u)[0] ?? "";
    const m = /^(?:-[A-Za-z0-9],\s*)?(--[a-z0-9][a-z0-9-]*)(.*)$/u.exec(spec.trim());
    if (m?.[1] !== undefined) entries.push({ flag: m[1], rest: (m[2] ?? "").trim() });
  }
  const hasExplicitBool = entries.some((e) => e.rest.startsWith("[=true|false]"));
  const valLong: string[] = [];
  const boolLong: string[] = [];
  for (const { flag, rest } of entries) {
    const isBool = rest.length === 0 || rest.startsWith("[=true|false]") || (!hasExplicitBool && GH_FLAG_REF_METAVAR_RE.test(rest));
    (isBool ? boolLong : valLong).push(flag);
  }
  return { valLong, boolLong };
}
