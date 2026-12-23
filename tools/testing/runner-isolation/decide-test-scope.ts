// 判这次改动是不是纯文档（#1654）：全是真实文档就往 $GITHUB_OUTPUT 写 scope=docs，别的情况一律写 scope=full，跑全套。用法：
//   node tools/testing/runner-isolation/decide-test-scope.ts --base <提交> --head <提交>
// ci.yml 的测试任务在装依赖之前跑它，所以只用 Node 自带模块和相对引用。算不出来时把原因打到 stderr，按跑全套算。
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isRealDocPath } from "./real-docs-paths.ts";

type TestScope = "docs" | "full";

/** git 的文件模式：普通文件，和「这一边没有这个文件」（新增、删除）。软链接、可执行文件、子模块都不在内。 */
const DOC_MODES: ReadonlySet<string> = new Set(["100644", "000000"]);
const RAW_ENTRY = /^:(\d{6}) (\d{6}) \S+ \S+ [A-Z]$/u;

function git(args: readonly string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

/** 改动里不是真实文档的路径。--no-renames 把改名拆成一删一加，新旧两个路径都判；-z 让中文名不被转义。 */
function nonDocPaths(base: string, head: string): { readonly changed: number; readonly nonDocs: readonly string[] } {
  const fields = git(["diff", "--raw", "-z", "--no-renames", "--no-abbrev", base, head, "--"]).split("\0").slice(0, -1);
  if (fields.length % 2 !== 0) throw new Error("git diff --raw 的输出不成对");
  const nonDocs: string[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [entry = "", path = ""] = [fields[i], fields[i + 1]];
    const modes = RAW_ENTRY.exec(entry);
    if (modes === null) throw new Error(`认不出 git diff --raw 的这一行：${entry}`);
    if (!modes.slice(1).every((mode) => DOC_MODES.has(mode)) || !isRealDocPath(path)) nonDocs.push(path);
  }
  return { changed: fields.length / 2, nonDocs };
}

function decide(base: string | undefined, head: string | undefined): { readonly scope: TestScope; readonly reason: string } {
  if (base === undefined || base === "" || head === undefined || head === "") return { scope: "full", reason: "没给 --base 或 --head" };
  git(["merge-base", "--is-ancestor", base, head]);
  const { changed, nonDocs } = nonDocPaths(base, head);
  if (changed === 0) return { scope: "full", reason: "没有改动" };
  if (nonDocs.length > 0) return { scope: "full", reason: `改到了真实文档以外的 ${String(nonDocs.length)} 个文件，例如 ${nonDocs[0] ?? ""}` };
  return { scope: "docs", reason: `改动的 ${String(changed)} 个文件全是真实文档` };
}

function decideOrFull(): { readonly scope: TestScope; readonly reason: string } {
  try {
    const { values } = parseArgs({ options: { base: { type: "string" }, head: { type: "string" } } });
    return decide(values.base, values.head);
  } catch (err: unknown) {
    return { scope: "full", reason: `算不出改动范围（基准可能不是头的祖先）：${err instanceof Error ? err.message : String(err)}` };
  }
}

const outputPath = process.env["GITHUB_OUTPUT"];
if (outputPath === undefined || outputPath === "") throw new Error("没有 GITHUB_OUTPUT，判出来的范围没处写");
const { scope, reason } = decideOrFull();
process.stderr.write(`scope=${scope}：${reason}\n`);
appendFileSync(outputPath, `scope=${scope}\n`);
