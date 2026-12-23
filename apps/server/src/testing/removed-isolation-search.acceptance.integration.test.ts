// #343 验收预写，第 6 条（12-09 改单后的版本）：
// 在 apps/、packages/contract/、packages/i18n/、packages/host-runtime/、tools/layout/、GLOSSARY.md 里搜不到下面这些词。
// 搜法：跟 grep -i 一样逐个文件逐行找子串，不分大小写（FRONT_GATE、AiAccount、Unisolated 这类大小写变体也算命中）。
// 范围：git 跟踪的文件，加上还没提交但没被 .gitignore 忽略的新文件（git ls-files --cached --others --exclude-standard），
// 工作区里已经删掉的跟踪文件不算；不看 node_modules、构建产物这些被忽略的东西。
// packages/leak-scan、packages/outbound-args、tools/guard/ 等不在范围里（第 7 条要求它们一个字不改）。
//
// 例外只有三类，按路径认：
// 1. 旧迁移和本单新迁移、新迁移的升级测试：路径以 apps/server/src/ 开头、文件名（不含目录）含 migration 或 upgrade（不分大小写）。
//    旧迁移的 SQL 常量如果现在还写在要删的文件里，原样挪进这样命名的文件。
// 2. 拒绝已删配置段的那一处定义：packages/contract/src/agents/shared-config-schema.ts（#342 放 [hub] 拒绝的那个文件）。
//    这个文件里只许出现段名本身：先把原样（区分大小写）的 front_gate 去掉再搜，剩下的照常算命中；
//    所以 [front_gate]、"front_gate"、front_gate: 这类写段名的地方不算，FRONT_GATE、FrontGate 这类拼进标识符的写法算。
// 3. 本单验收预写的测试文件和夹具：下面 PREWRITTEN_FILES 里逐个列出的路径（含本文件），不按名字模式放过别的文件。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const SELF = "apps/server/src/testing/removed-isolation-search.acceptance.integration.test.ts";
const PREWRITTEN_FILES: ReadonlySet<string> = new Set([
  SELF,
  "apps/cli/src/testing/hub-config-rejected.acceptance.test.ts",
  "apps/cli/src/testing/removed-isolation-commands.acceptance.e2e.test.ts",
  "apps/cli/src/testing/removed-isolation-config.acceptance.test.ts",
  "apps/server/src/adapters/sqlite/sqlite-removed-isolation-upgrade.acceptance-fixture.sql",
  "apps/server/src/adapters/sqlite/sqlite-removed-isolation-upgrade.acceptance.integration.test.ts",
  "apps/server/src/testing/hub-config-rejected.acceptance.test.ts",
  "apps/server/src/testing/removed-isolation-api.acceptance.integration.test.ts",
  "apps/server/src/testing/removed-isolation-config.acceptance.test.ts",
  "apps/server/src/testing/removed-isolation-launch.acceptance.e2e.test.ts",
  "apps/server/src/testing/removed-isolation-old-db-start.acceptance.integration.test.ts",
  "apps/server/src/testing/removed-isolation-startup.acceptance.integration.test.ts",
]);
const SECTION_REJECTION_FILE = "packages/contract/src/agents/shared-config-schema.ts";
const ALLOWED_SECTION_NAME = "front_gate";
const MIGRATION_DIR_PREFIX = "apps/server/src/";
const SEARCH_ROOTS = [
  "apps",
  "packages/contract",
  "packages/i18n",
  "packages/host-runtime",
  "tools/layout",
  "GLOSSARY.md",
] as const;
const FORBIDDEN_WORDS: readonly string[] = [
  "ai-account",
  "aiAccount",
  "ai_account",
  "AI 账号",
  "未隔离",
  "unisolated",
  "isolationMode",
  "isolation_mode",
  "isolation_status",
  "isolation_changed",
  "OWNER_MACHINE_FORBIDDEN_FOR_ROLE",
  "OWNER_ACCOUNT_DEGRADED_REQUIRED",
  "ISOLATION_CHECK_FAILED",
  "allowUnisolated",
  "front_gate",
  "front-gate",
  "frontGate",
  "FrontGate",
  "frontDesk",
  "front_desk",
  "前台",
];
const LOWERED_WORDS = [...new Set(FORBIDDEN_WORDS.map((word) => word.toLowerCase()))];

interface Hit {
  readonly path: string;
  readonly line: number;
  readonly word: string;
  readonly text: string;
}

function isWholeFileExempt(relPath: string): boolean {
  if (PREWRITTEN_FILES.has(relPath)) return true;
  if (!relPath.startsWith(MIGRATION_DIR_PREFIX)) return false;
  const name = basename(relPath).toLowerCase();
  return name.includes("migration") || name.includes("upgrade");
}

// 只有拒绝已删配置段的那个文件要先去掉段名再搜；别的文件原样搜。
function searchableLine(relPath: string, rawLine: string): string {
  return relPath === SECTION_REJECTION_FILE ? rawLine.split(ALLOWED_SECTION_NAME).join(" ") : rawLine;
}

function listSearchedFiles(): readonly string[] {
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...SEARCH_ROOTS],
    { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return [...new Set(out.split("\0").filter((p) => p.length > 0))].sort();
}

function searchText(relPath: string, content: string): Hit[] {
  const hits: Hit[] = [];
  content.split("\n").forEach((rawLine, idx) => {
    const lowered = searchableLine(relPath, rawLine).toLowerCase();
    for (const word of LOWERED_WORDS) {
      if (lowered.includes(word)) {
        hits.push({ path: relPath, line: idx + 1, word, text: rawLine.trim().slice(0, 160) });
      }
    }
  });
  return hits;
}

function searchFile(relPath: string): Hit[] {
  const full = join(REPO_ROOT, relPath);
  if (!existsSync(full) || !statSync(full).isFile()) return [];
  const buf = readFileSync(full);
  if (buf.includes(0)) return [];
  return searchText(relPath, buf.toString("utf8"));
}

it("criterion 6（自检，守护用）：搜索范围对、例外规则只放过迁移和升级测试、段名、本单预写的测试和夹具", () => {
  const files = listSearchedFiles();
  expect(files).toContain("GLOSSARY.md");
  expect(files).toContain(SELF);
  expect(files).toContain(SECTION_REJECTION_FILE);
  for (const root of ["apps/cli/", "apps/server/", "packages/contract/", "packages/i18n/", "packages/host-runtime/", "tools/layout/"]) {
    expect(files.some((p) => p.startsWith(root)), root).toBe(true);
  }
  for (const outside of ["packages/leak-scan/", "packages/outbound-args/", "tools/guard/", "tools/ci-guards/", "docs/"]) {
    expect(files.some((p) => p.startsWith(outside)), outside).toBe(false);
  }
  for (const prewritten of PREWRITTEN_FILES) {
    expect(existsSync(join(REPO_ROOT, prewritten)), prewritten).toBe(true);
    expect(isWholeFileExempt(prewritten), prewritten).toBe(true);
  }
  expect(isWholeFileExempt("apps/server/src/adapters/sqlite-migrations.ts")).toBe(true);
  expect(isWholeFileExempt("apps/server/src/adapters/sqlite/sqlite-legacy-migrations.ts")).toBe(true);
  expect(isWholeFileExempt("apps/server/src/adapters/sqlite/sqlite-drop-front-desk-Upgrade.test.ts")).toBe(true);
  expect(isWholeFileExempt("apps/server/src/adapters/config-schema.ts")).toBe(false);
  expect(isWholeFileExempt("apps/cli/src/upgrade-notes.ts")).toBe(false);
  expect(isWholeFileExempt("apps/board/src/migration-notes.ts")).toBe(false);
  expect(isWholeFileExempt("apps/server/src/testing/removed-isolation-other.acceptance.test.ts")).toBe(false);
  expect(isWholeFileExempt(SECTION_REJECTION_FILE)).toBe(false);
  expect(isWholeFileExempt("apps/cli/src/agents/run-command.ts")).toBe(false);
  expect(isWholeFileExempt("tools/layout/vocabulary.ts")).toBe(false);
  expect(isWholeFileExempt("packages/contract/src/shared/vocabulary.ts")).toBe(false);
  // 段名例外只认原样的段名，拼进标识符或换了大小写的照算命中；别的文件里段名也照算命中。
  expect(searchText(SECTION_REJECTION_FILE, 'front_gate: RemovedSectionSchema("[front_gate]"),')).toEqual([]);
  expect(searchText(SECTION_REJECTION_FILE, "const REMOVED_FRONT_GATE_MESSAGE = 1;").map((h) => h.word)).toEqual(["front_gate"]);
  expect(searchText(SECTION_REJECTION_FILE, "export const RemovedFrontGateSectionSchema = 1;").map((h) => h.word)).toEqual(["frontgate"]);
  expect(searchText(SECTION_REJECTION_FILE, "isolationMode: z.undefined(),").map((h) => h.word)).toEqual(["isolationmode"]);
  expect(searchText("packages/contract/src/agents/other.ts", "front_gate: x,").map((h) => h.word)).toEqual(["front_gate"]);
  expect(searchText("apps/cli/src/x.ts", "经前台转发").map((h) => h.word)).toEqual(["前台"]);
});

it("criterion 6：apps/、packages/contract/、packages/i18n/、packages/host-runtime/、tools/layout/、GLOSSARY.md 里除例外外搜不到这些词（不分大小写）", () => {
  const hits = listSearchedFiles()
    .filter((relPath) => !isWholeFileExempt(relPath))
    .flatMap((relPath) => searchFile(relPath));
  const files = [...new Set(hits.map((h) => h.path))];
  const detail = hits
    .slice(0, 200)
    .map((h) => `${h.path}:${String(h.line)} [${h.word}] ${h.text}`)
    .join("\n");
  expect(files, `${String(hits.length)} 处命中，${String(files.length)} 个文件；前 200 处：\n${detail}`).toEqual([]);
});
