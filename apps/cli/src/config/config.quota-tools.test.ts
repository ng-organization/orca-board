// 验收测试：#1020（#1014 子单 2）的静态部分，只读仓库文件、不跑命令。
// AC3（埋错）：额度工具名与安装命令只许出现在仓库默认配置 defaults.toml 里；双语词典 packages/i18n/*/cli.ts 与 apps/cli/src/
// 的源码（测试与测试夹具除外）一律不许写死，全部经配置模板参数注入。
// AC5：本单的验收测试文件里没有邮箱、本机用户名或机器名（本机名字在运行时读取，不写进文件）。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULTS_TOML_PATH } from "@orca-board/host-runtime";
import { expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "../../../..");
const HARD_CODED = ["uv tool install claude-swap", "claude-swap"] as const;
const TEST_ONLY = /(?:^|\/)testing\/|\.test\.tsx?$|\.(?:integration|e2e)-helper\.tsx?$|-test-fixture\.tsx?$/u;
const ACCEPTANCE_FILES = [
  "apps/cli/src/config/config.quota-tools.test.ts",
  "apps/cli/src/config/config.quota-tools.integration.test.ts",
  "apps/server/src/quota-setup-auto-detect.e2e.test.ts",
] as const;

const read = (rel: string): string => readFileSync(join(REPO, rel), "utf8");
function cliSourceFiles(): readonly string[] {
  return readdirSync(join(REPO, "apps/cli/src"), { recursive: true, encoding: "utf8" })
    .map((rel) => `apps/cli/src/${rel.split("\\").join("/")}`)
    .filter((rel) => /\.tsx?$/u.test(rel) && !TEST_ONLY.test(rel));
}
function dictionaryFiles(): readonly string[] {
  return readdirSync(join(REPO, "packages/i18n"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `packages/i18n/${entry.name}/cli.ts`)
    .filter((rel) => existsSync(join(REPO, rel)));
}

it("AC3: 额度工具名与安装命令只在 defaults.toml 里，双语词典与 CLI 源码都不写死", () => {
  const defaults = readFileSync(DEFAULTS_TOML_PATH, "utf8");
  expect(HARD_CODED.filter((s) => !defaults.includes(s)), "仓库默认配置里应写着推荐工具").toEqual([]);
  const dictionaries = dictionaryFiles();
  expect(dictionaries).toEqual(expect.arrayContaining(["packages/i18n/en/cli.ts", "packages/i18n/zh-CN/cli.ts"]));
  const sources = cliSourceFiles();
  expect(sources.length).toBeGreaterThan(20);
  const hits = [...dictionaries, ...sources].flatMap((rel) => HARD_CODED.filter((s) => read(rel).includes(s)).map((s) => `${rel}: ${s}`));
  expect(hits).toEqual([]);
});

const GENERIC_NAMES = new Set(["root", "runner", "ubuntu", "admin", "user", "node", "localhost", "docker"]);
const localNames = (): readonly string[] => [userInfo().username, hostname().split(".")[0] ?? ""]
  .map((name) => name.toLowerCase())
  .filter((name) => name.length >= 5 && !GENERIC_NAMES.has(name));

it("AC5: 本单验收测试文件里没有邮箱、本机用户名或机器名", () => {
  const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/u;
  const hits = ACCEPTANCE_FILES.flatMap((rel) => {
    const text = read(rel);
    const lower = text.toLowerCase();
    return [...(email.test(text) ? [`${rel}: email ${email.exec(text)?.[0] ?? ""}`] : []), ...localNames().filter((name) => lower.includes(name)).map(() => `${rel}: local name`)];
  });
  expect(hits).toEqual([]);
});
