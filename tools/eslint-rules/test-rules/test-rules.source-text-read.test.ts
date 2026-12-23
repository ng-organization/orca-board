// 验收预写：orca/no-source-text-read-in-test 的正反例（目标第 3、4 条）。
// 约定：规则在 tools/eslint-rules/index.ts 登记为 "no-source-text-read-in-test"，报错编号 "noSourceTextReadInTest"，每处读取报一次；
// 只靠语法树判断，不依赖类型信息。规则只管「读的是不是仓库里的 .ts/.tsx」，哪些目录要查、存量清单放行谁由 eslint.config.ts 定
// （见同目录 test-rules.source-text-and-length.integration.test.ts）。
// 从插件里按名字现取：规则还没登记时换成什么都不报的空规则，反例逐条变红。
import type { TSESLint } from "@typescript-eslint/utils";
import { createRuleTester } from "../../testing/fixtures/rule-tester.ts";
import { createOrcaRule } from "../core/rule-creator.ts";
import { orcaPlugin } from "../index.ts";

const RULE_NAME = "no-source-text-read-in-test";
type SourceTextRule = TSESLint.RuleModule<"noSourceTextReadInTest">;

function isRuleModule(value: unknown): value is SourceTextRule {
  return typeof value === "object" && value !== null && "create" in value && typeof value.create === "function";
}

function loadRule(): SourceTextRule {
  const plugin: object = orcaPlugin;
  const rules: unknown = "rules" in plugin ? plugin.rules : undefined;
  const found: unknown =
    typeof rules === "object" && rules !== null ? Object.entries(rules).find(([name]) => name === RULE_NAME)?.[1] : undefined;
  if (isRuleModule(found)) return found;
  return createOrcaRule<[], "noSourceTextReadInTest">({
    name: RULE_NAME,
    meta: {
      type: "problem",
      defaultOptions: [],
      docs: { description: "占位：规则还没登记" },
      schema: [],
      messages: { noSourceTextReadInTest: "占位" },
    },
    create: () => ({}),
  });
}

const TEST_FILE = "apps/server/src/service/work-groups/queue.wiring.test.ts";
const FIXTURE_FILE = "packages/contract/src/quota/quota-reader-test-fixture.ts";
const BOARD_TEST_FILE = "apps/board/src/questions/QuestionCard.wiring.test.tsx";

const SYNC = 'import { readFileSync } from "node:fs";';
const PATH = 'import { join, resolve } from "node:path";';

function code(...lines: readonly string[]): string {
  return `${lines.join("\n")}\n`;
}

function bad(name: string, filename: string, ...lines: readonly string[]) {
  return { name: `第 3 条拦：${name}`, filename, code: code(...lines), errors: [{ messageId: "noSourceTextReadInTest" as const }] };
}

function good(name: string, filename: string, ...lines: readonly string[]) {
  return { name: `第 3 条放过：${name}`, filename, code: code(...lines) };
}

createRuleTester().run(RULE_NAME, loadRule(), {
  invalid: [
    bad("路径先存进常量", TEST_FILE, SYNC, 'const QUEUE = "apps/server/src/service/work-groups/queue.ts";', 'export const text = readFileSync(QUEUE, "utf8");'),
    bad("join 拼本目录", TEST_FILE, SYNC, PATH, 'export const text = readFileSync(join(import.meta.dirname, "queue.ts"), "utf8");'),
    bad("resolve、join 层层常量拼出 .tsx", TEST_FILE, SYNC, PATH,
      'const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");',
      'const BOARD_SRC = resolve(REPO_ROOT, "apps/board/src");',
      'const CARD = join(BOARD_SRC, "questions", "QuestionCard.tsx");',
      'it("wires", () => { expect(readFileSync(CARD, "utf8")).toContain("onClick"); });'),
    bad("path.join 加 process.cwd()", TEST_FILE, SYNC, 'import path from "node:path";', 'export const text = readFileSync(path.join(process.cwd(), "apps/cli/src/runner.ts"), "utf8");'),
    bad("new URL", TEST_FILE, SYNC, 'export const text = readFileSync(new URL("./queue.ts", import.meta.url), "utf8");'),
    bad("fileURLToPath 套 new URL 再存常量", TEST_FILE, SYNC, 'import { fileURLToPath } from "node:url";', 'const FILE = fileURLToPath(new URL("../queue.ts", import.meta.url));', 'export const text = readFileSync(FILE, "utf8");'),
    bad("模板字符串拼路径", TEST_FILE, SYNC, "const HERE = import.meta.dirname;", 'export const text = readFileSync(`${HERE}/../work-groups/queue.ts`, "utf8");'),
    bad("根目录常量从别的文件导入", TEST_FILE, SYNC, PATH, 'import { REPO_ROOT } from "../../testing/repo-paths.ts";', 'export const text = readFileSync(join(REPO_ROOT, "apps/cli/src/runner.ts"), "utf8");'),
    bad("readFileSync 改名导入", TEST_FILE, 'import { readFileSync as slurp } from "node:fs";', PATH, 'export const text = slurp(join(import.meta.dirname, "queue.ts"), "utf8");'),
    bad("readFile 改名导入", TEST_FILE, 'import { readFile as load } from "node:fs/promises";', PATH, 'export const text = await load(resolve(import.meta.dirname, "queue.ts"), "utf8");'),
    bad("fs.readFileSync", TEST_FILE, 'import fs from "node:fs";', PATH, 'export const text = fs.readFileSync(join(import.meta.dirname, "queue.ts"), "utf8");'),
    bad("fs.promises.readFile", TEST_FILE, 'import * as fs from "fs";', PATH, 'export const text = await fs.promises.readFile(join(import.meta.dirname, "queue.ts"), "utf8");'),
    bad("promises 改名导入", TEST_FILE, 'import { promises as disk } from "node:fs";', 'export const text = await disk.readFile(new URL("./queue.ts", import.meta.url), "utf8");'),
    bad("测试夹具里读源码", FIXTURE_FILE, 'import { readFile } from "node:fs/promises";', PATH, 'export const load = () => readFile(join(import.meta.dirname, "quota.ts"), "utf8");'),
    bad(".test.tsx 里读源码", BOARD_TEST_FILE, SYNC, PATH, 'export const text = readFileSync(join(import.meta.dirname, "QuestionCard.tsx"), "utf8");'),
  ],
  valid: [
    good("读 .json、.css、.md", TEST_FILE, SYNC, PATH,
      'const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");',
      'const TOKENS = join(REPO_ROOT, "apps/board/src/shared/tokens.css");',
      'export const texts = [readFileSync(join(REPO_ROOT, "package.json"), "utf8"), readFileSync(TOKENS, "utf8"), readFileSync(new URL("../GLOSSARY.md", import.meta.url), "utf8")];'),
    good("扩展名只是以 ts 开头或中间带 .ts", TEST_FILE, SYNC, PATH, 'export const texts = [readFileSync(join(import.meta.dirname, "report.tsv"), "utf8"), readFileSync(join(import.meta.dirname, "queue.ts.snap"), "utf8")];'),
    good("读测试自己写进临时目录的 .ts", TEST_FILE, 'import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";', 'import { tmpdir } from "node:os";', PATH,
      'const dir = mkdtempSync(join(tmpdir(), "sample-"));',
      'const made = join(dir, "src", "made.ts");',
      'writeFileSync(made, "export {};");',
      'export const text = readFileSync(made, "utf8");'),
    good("模板字符串指向临时目录里的 .ts", TEST_FILE, 'import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";', 'import { tmpdir } from "node:os";',
      'const dir = mkdtempSync(`${tmpdir()}/sample-`);',
      'writeFileSync(`${dir}/made.ts`, "export {};");',
      'export const text = readFileSync(`${dir}/made.ts`, "utf8");'),
    good("临时目录在 beforeEach 里建", TEST_FILE, 'import { mkdtemp, readFile } from "node:fs/promises";', 'import { tmpdir } from "node:os";', PATH,
      'let dir = "";',
      'beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "sample-")); });',
      'it("writes", async () => { expect(await readFile(join(dir, "made.ts"), "utf8")).toBe("export {};"); });'),
    good("只写不读、只导入模块", TEST_FILE, 'import { existsSync, writeFileSync } from "node:fs";', PATH,
      'const FILE = join(import.meta.dirname, "queue.ts");',
      'export const seen = existsSync(FILE);',
      'export const loaded = await import("./queue.ts");',
      'export const write = () => { writeFileSync(FILE, ""); };'),
    good("同名但不是 fs 的函数", TEST_FILE, 'import { readFile } from "./fake-disk.ts";', 'export const text = readFile("apps/cli/src/runner.ts");'),
  ],
});
