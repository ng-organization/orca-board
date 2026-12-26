import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ESLint } from "eslint";
import { beforeAll, expect, it } from "vitest";
import { REPO_ROOT, createSyntaxOnlyRepoEslint } from "../../testing/fixtures/eslint-runner.ts";

const SNIPPET = 'export const value: unknown = JSON.parse("{}");\n';

function locateParseJson(): string {
  const hits = readdirSync(join(REPO_ROOT, "packages/contract/src"), { recursive: true, encoding: "utf8" })
    .filter((rel) => basename(rel) === "parse-json.ts" && !rel.includes("node_modules"));
  const [hit] = hits;
  if (hits.length !== 1 || hit === undefined) throw new Error(`packages/contract/src 里的 parse-json.ts 应恰好一份，实际 ${String(hits.length)} 份`);
  return `packages/contract/src/${hit}`;
}

async function ruleIdsAt(eslint: ESLint, path: string): Promise<string[]> {
  const results = await eslint.lintText(SNIPPET, { filePath: join(REPO_ROOT, path) });
  return results.flatMap((r) => r.messages.map((m) => m.ruleId ?? "fatal"));
}

let eslint: ESLint | undefined;

beforeAll(() => {
  eslint = createSyntaxOnlyRepoEslint();
});

it("第 5 条：eslint 对 parse-json.ts 的放行跟着它搬到现在的位置——它那里直接 JSON.parse 不拦，同文件夹别的文件照样拦", async () => {
  if (eslint === undefined) throw new Error("eslint 没建起来");
  const parseJsonPath = locateParseJson();
  const siblingPath = `${dirname(parseJsonPath)}/json-sample.ts`;
  const atParseJson = new Set(await ruleIdsAt(eslint, parseJsonPath));
  const atSibling = await ruleIdsAt(eslint, siblingPath);
  const onlyAtSibling = atSibling.filter((ruleId) => !atParseJson.has(ruleId));
  expect(onlyAtSibling, `${siblingPath} 直接 JSON.parse 应被拦，而 ${parseJsonPath} 应放行；两处报的规则一样：${atSibling.length > 0 ? atSibling.join("、") : "（都没报）"}`).not.toEqual([]);
});
