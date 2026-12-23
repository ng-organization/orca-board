import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ICruiseOptions } from "dependency-cruiser";
import { NUMBERED_TEST_LIST, isNumberedTestFile } from "../../quality/legacy-tests/test-file-scope.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
export const OPENED_BLOCKS_FILE = "tools/layout/opened-blocks.ts";
const LIST_ANCHOR = "packages/host-runtime";
const DEPCRUISE_CONFIG = join(REPO_ROOT, ".dependency-cruiser.mjs");
const CHECK_SCRIPTS = ["check:layout", "check:deps"] as const;

export const REAL_CHECK_FILES = [
  "package.json", "tsconfig.json", "tsconfig.base.json", ".dependency-cruiser.mjs",
  "tools/run-with-ci-env.ts", "tools/ci-guards/ci-env/ci-env.ts", "tools/quality/check-shared.ts",
  "tools/layout/block-layout-check.ts", "tools/layout/check-layout.ts", "tools/layout/depcruise-rules.ts",
  "tools/layout/layout-rules.ts", "tools/layout/naming-rules.ts", "tools/layout/opened-blocks.ts",
  "tools/layout/source-rules.ts", "tools/layout/structure-rules.ts", "tools/layout/test-placement-rules.ts", "tools/layout/vocabulary.ts",
  "tools/quality/legacy-tests/legacy-list-file.ts", "tools/quality/legacy-tests/legacy-test-lists.ts",
  "tools/quality/legacy-tests/merge-base-file.ts", "tools/quality/legacy-tests/test-file-scope.ts",
  "tools/eslint-rules/core/ast-nodes.ts", "tools/eslint-rules/core/rule-creator.ts",
  "tools/eslint-rules/test-rules/no-source-text-read-in-test.ts", "tools/eslint-rules/test-rules/path-shapes.ts",
  "tools/eslint-rules/test-rules/value-origin-syntax.ts", "tools/eslint-rules/test-rules/value-origins.ts",
] as const;

type CheckLayoutModule = typeof import("../../layout/check-layout.ts");

function isCheckLayoutModule(value: unknown): value is CheckLayoutModule {
  return typeof value === "object" && value !== null && "checkLayout" in value
    && typeof value.checkLayout === "function" && "formatViolationReport" in value
    && typeof value.formatViolationReport === "function";
}

let cachedBaseModules: Promise<{
  readonly contract: typeof import("@orca-board/contract");
  readonly zod: typeof import("zod");
  readonly shared: typeof import("../../quality/check-shared.ts");
  readonly layout: CheckLayoutModule;
}> | undefined;
let cachedDepcruiseModules: Promise<{
  readonly dc: typeof import("dependency-cruiser");
  readonly extract: typeof import("dependency-cruiser/config-utl/extract-depcruise-options");
}> | undefined;
let cachedBaseCruiseOptions: ICruiseOptions | undefined;
let cachedScriptsVerified = false;
let cachedHostRuntimeFiles: readonly string[] | undefined;

function loadBaseModules() {
  cachedBaseModules ??= Promise.all([
    import("@orca-board/contract"), import("zod"),
    import("../../quality/check-shared.ts"), import("../../layout/check-layout.ts"),
  ]).then(([contract, zod, shared, layout]) => ({ contract, zod, shared, layout }));
  return cachedBaseModules;
}

function loadDepcruiseModules() {
  cachedDepcruiseModules ??= Promise.all([
    import("dependency-cruiser"), import("dependency-cruiser/config-utl/extract-depcruise-options"),
  ]).then(([dc, extract]) => ({ dc, extract }));
  return cachedDepcruiseModules;
}

export interface ListLine {
  readonly file: string;
  readonly lines: readonly string[];
  readonly index: number;
  readonly prefix: string;
}

export interface LayoutCheckRun {
  readonly failed: boolean;
  readonly output: string;
}

export interface SmallLayoutRepo {
  readonly work: string;
  readonly repo: string;
  openedBlocksRevision: number;
}

function blockToken(block: string): RegExp {
  return new RegExp(`(?<![\\w./-])${block.replaceAll("/", "\\/")}(?![\\w/-])`, "u");
}

export async function findListAnchor(repoRoot: string): Promise<ListLine> {
  const file = join(repoRoot, OPENED_BLOCKS_FILE);
  if (!existsSync(file)) throw new Error(`${OPENED_BLOCKS_FILE} 不存在：已打开块的清单还没做`);
  const lines = (await readFile(file, "utf8")).split("\n");
  const hits: ListLine[] = [];
  lines.forEach((line, index) => {
    const match = blockToken(LIST_ANCHOR).exec(line);
    if (match !== null && !/^\s*(?:\/\/|\/?\*|#)/u.test(line)) {
      hits.push({ file, lines, index, prefix: line.slice(0, match.index).trimStart() });
    }
  });
  const [hit] = hits;
  const where = hits.map((h) => `${relative(repoRoot, h.file)}:${String(h.index + 1)}`).join("、");
  if (hits.length !== 1 || hit === undefined) {
    throw new Error(`已打开块的清单应在 tools/layout/ 下、一块一行；含 "${LIST_ANCHOR}" 的非注释行应恰好 1 行，实际 ${String(hits.length)} 行 ${where}`);
  }
  if (/\b(?:const|let|var|export)\b/u.test(hit.lines[hit.index] ?? "")) {
    throw new Error(`已打开块的清单要一块单独一行（不和声明写在同一行），才能「加一行就打开」：${where}`);
  }
  return hit;
}

export function isListed(anchor: ListLine, block: string): boolean {
  return anchor.lines.some((line) => line.trimStart().startsWith(anchor.prefix + block) && blockToken(block).test(line));
}

export async function openBlocksInTempRepo(small: SmallLayoutRepo, blocks: readonly string[]): Promise<void> {
  const anchor = await findListAnchor(small.repo);
  const added = blocks.filter((block) => !isListed(anchor, block)).map((block) => {
    const line = (anchor.lines[anchor.index] ?? "").replace(blockToken(LIST_ANCHOR), block);
    return /^\s*["'`{[]/u.test(line) && !/,\s*$/u.test(line) ? `${line.trimEnd()},` : line;
  });
  if (added.length === 0) return;
  const nextLines = [...anchor.lines.slice(0, anchor.index), ...added, ...anchor.lines.slice(anchor.index)];
  await writeFile(anchor.file, nextLines.join("\n"));
  small.openedBlocksRevision += 1;
}

export async function workspaceDirs(groups: readonly ("apps" | "packages")[] = ["apps", "packages"]): Promise<string[]> {
  const all = await Promise.all(
    groups.map(async (group) => (await readdir(join(REPO_ROOT, group))).map((entry) => `${group}/${entry}`)),
  );
  return all.flat().filter((dir) => existsSync(join(REPO_ROOT, dir, "package.json"))).sort();
}

export async function writeFiles(repo: string, files: Readonly<Record<string, string>>): Promise<void> {
  await Promise.all(Object.entries(files).map(async ([rel, text]) => {
    const full = join(repo, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, text);
  }));
}

async function copyFilesBetween(fromRoot: string, toRoot: string, rels: readonly string[]): Promise<void> {
  await Promise.all(rels.map(async (rel) => {
    const full = join(toRoot, rel);
    await mkdir(dirname(full), { recursive: true });
    await copyFile(join(fromRoot, rel), full);
  }));
}

async function listHostRuntimeFiles(): Promise<readonly string[]> {
  if (cachedHostRuntimeFiles === undefined) {
    const { shared } = await loadBaseModules();
    const all = await shared.listGitWorkspaceFiles(REPO_ROOT);
    cachedHostRuntimeFiles = all.filter((rel) => rel.startsWith("packages/host-runtime/") && existsSync(join(REPO_ROOT, rel)));
  }
  return cachedHostRuntimeFiles;
}

async function linkWorkspaceNodeModules(repo: string, pkgDirs: readonly string[]): Promise<void> {
  const nm = join(repo, "node_modules");
  const scopeDir = join(nm, "@orca-board");
  await mkdir(scopeDir, { recursive: true });
  const rootEntries = await readdir(join(REPO_ROOT, "node_modules"));
  await Promise.all(rootEntries.filter((n) => n !== "@orca-board").map((n) => symlink(join(REPO_ROOT, "node_modules", n), join(nm, n))));
  await Promise.all(pkgDirs.map((dir) => {
    const target = dir === "packages/contract" ? join(REPO_ROOT, dir) : join(repo, dir);
    return symlink(target, join(scopeDir, dir.split("/")[1] ?? dir), "dir");
  }));
}

function collectPackageExportPaths(dir: string, exportsField: unknown): string[] {
  const targets = typeof exportsField === "string" ? [exportsField] : exportsField !== null && typeof exportsField === "object" ? Object.values(exportsField) : [];
  return targets
    .filter((t): t is string => typeof t === "string" && t.startsWith("./") && !t.includes("*") && !t.slice(2).split("/").some((s) => s.length === 0 || s === "." || s === ".."))
    .map((t) => `${dir}/${t.slice(2)}`);
}

async function collectExportStubEntries(pkgDirs: readonly string[]): Promise<Record<string, string>> {
  const { contract, zod } = await loadBaseModules();
  const pkgSchema = zod.z.object({ exports: zod.z.unknown().optional() });
  const stubs: Record<string, string> = {};
  const docs = await Promise.all(pkgDirs.map((dir) => readFile(join(REPO_ROOT, dir, "package.json"), "utf8")));
  pkgDirs.forEach((dir, idx) => {
    stubs[`${dir}/src/index.ts`] = "export {};\n";
    const parsed = contract.parseJson(docs[idx] ?? "{}", pkgSchema);
    for (const rel of collectPackageExportPaths(dir, parsed.exports)) stubs[rel] = "export {};\n";
  });
  return stubs;
}

export async function createSmallLayoutRepo(params: {
  readonly prefix: string;
  readonly includeHostRuntime?: boolean;
  readonly extraStubs?: Readonly<Record<string, string>>;
}): Promise<SmallLayoutRepo> {
  const work = await mkdtemp(params.prefix);
  const repo = join(work, "repo");
  const pkgDirs = await workspaceDirs();
  const hostFiles = params.includeHostRuntime === true ? await listHostRuntimeFiles() : [];
  const stubPkgDirs = pkgDirs.filter((dir) => !(params.includeHostRuntime === true && dir === "packages/host-runtime"));
  await copyFilesBetween(REPO_ROOT, repo, [...REAL_CHECK_FILES, ...hostFiles, ...stubPkgDirs.map((d) => `${d}/package.json`)]);
  // 拷进来的 host-runtime 里有带单号的存量测试：小仓库也要有自己的清单，检查照常拦清单以外的。
  const numberedList = `${JSON.stringify(hostFiles.filter(isNumberedTestFile), null, 2)}\n`;
  await writeFiles(repo, {
    ...(await collectExportStubEntries(stubPkgDirs)), [NUMBERED_TEST_LIST]: numberedList, ...(params.extraStubs ?? {}),
  });
  await linkWorkspaceNodeModules(repo, pkgDirs);
  return { work, repo, openedBlocksRevision: 0 };
}

async function assertPackageCheckScriptsConfigured(): Promise<void> {
  if (cachedScriptsVerified) return;
  const { contract, zod } = await loadBaseModules();
  const packageScriptsSchema = zod.z.object({ scripts: zod.z.record(zod.z.string(), zod.z.string()) });
  const { scripts } = contract.parseJson(await readFile(join(REPO_ROOT, "package.json"), "utf8"), packageScriptsSchema);
  for (const name of CHECK_SCRIPTS) {
    const script = scripts[name];
    if (script === undefined || /\bpnpm\b/u.test(script)) {
      throw new Error(`package.json 的 ${name} 必须存在且不再调用 pnpm：${String(script)}`);
    }
  }
  cachedScriptsVerified = true;
}

async function getBaseDepcruiseOptions(): Promise<ICruiseOptions> {
  if (cachedBaseCruiseOptions === undefined) {
    const { extract } = await loadDepcruiseModules();
    cachedBaseCruiseOptions = await extract.default(DEPCRUISE_CONFIG);
  }
  return cachedBaseCruiseOptions;
}

async function resolveSmallConfigDir(small: SmallLayoutRepo): Promise<string> {
  if (small.openedBlocksRevision <= 1) return small.repo;
  const cfgDir = join(small.work, `cfg-v${String(small.openedBlocksRevision)}`);
  if (!existsSync(cfgDir)) {
    await copyFilesBetween(small.repo, cfgDir, REAL_CHECK_FILES);
    await symlink(join(small.repo, "node_modules"), join(cfgDir, "node_modules"), "dir");
  }
  return cfgDir;
}

async function loadSmallCheckLayoutModule(small: SmallLayoutRepo): Promise<CheckLayoutModule> {
  if (small.openedBlocksRevision === 0) {
    const { layout } = await loadBaseModules();
    return layout;
  }
  const cfgDir = await resolveSmallConfigDir(small);
  const loaded: unknown = await import(pathToFileURL(join(cfgDir, "tools/layout/check-layout.ts")).href);
  if (!isCheckLayoutModule(loaded)) {
    throw new Error("小样本目录加载的 tools/layout/check-layout.ts 缺少 checkLayout 或 formatViolationReport 导出");
  }
  return loaded;
}

async function loadSmallDepcruiseOptions(small: SmallLayoutRepo): Promise<ICruiseOptions> {
  if (small.openedBlocksRevision === 0) return getBaseDepcruiseOptions();
  const cfgDir = await resolveSmallConfigDir(small);
  const { extract } = await loadDepcruiseModules();
  return extract.default(join(cfgDir, ".dependency-cruiser.mjs"));
}

async function collectFilesUnder(rootDir: string, relPrefix = ""): Promise<string[]> {
  const { shared } = await loadBaseModules();
  const dir = relPrefix.length === 0 ? rootDir : join(rootDir, relPrefix);
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries
      .filter((entry) => entry.name !== "node_modules" && entry.name !== ".git")
      .map(async (entry) => {
        const rel = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
        return entry.isDirectory() ? collectFilesUnder(rootDir, rel) : [rel];
      }),
  );
  return nested.flat().sort(shared.compareCodeUnitOrder);
}

async function runInProcessDepcruise(
  baseDir: string,
  base: ICruiseOptions,
): Promise<{ readonly exitCode: number; readonly output: string }> {
  const { dc } = await loadDepcruiseModules();
  const canonicalBaseDir = await realpath(baseDir);
  const targets = (["apps", "packages", "tools"] as const).filter((dir) => existsSync(join(canonicalBaseDir, dir)));
  const cruised = await dc.cruise([...targets], {
    ...base, baseDir: canonicalBaseDir, tsConfig: { fileName: join(canonicalBaseDir, "tsconfig.json") }, validate: true,
  });
  if (typeof cruised.output === "string") throw new Error("预期 cruise 返回结构化结果对象，实际返回了字符串");
  const formatted = await dc.format(cruised.output, { outputType: "err-long" });
  return { exitCode: formatted.exitCode, output: typeof formatted.output === "string" ? formatted.output : "" };
}

export async function runSmallChecksInProcess(
  small: SmallLayoutRepo,
  names: readonly ("check:layout" | "check:deps")[] = CHECK_SCRIPTS,
): Promise<LayoutCheckRun> {
  await assertPackageCheckScriptsConfigured();
  let failed = false;
  let output = "";
  if (names.includes("check:layout")) {
    const [layoutMod, files] = await Promise.all([loadSmallCheckLayoutModule(small), collectFilesUnder(small.repo)]);
    const result = await layoutMod.checkLayout({
      listTrackedFiles: () => Promise.resolve(files),
      readTrackedFileText: async (filePath) => {
        const full = join(small.repo, filePath);
        return existsSync(full) ? readFile(full, "utf8") : null;
      },
    });
    const code = result.ok ? 0 : 1;
    failed = code !== 0;
    output += `\n[check:layout exit ${String(code)}]\n${layoutMod.formatViolationReport(result.violations)}`;
  }
  if (names.includes("check:deps")) {
    const base = await loadSmallDepcruiseOptions(small);
    const deps = await runInProcessDepcruise(small.repo, base);
    failed = failed || deps.exitCode !== 0;
    output += `\n[check:deps exit ${String(deps.exitCode)}]\n${deps.output}`;
  }
  return { failed, output };
}

export async function runRepoFullChecksInProcess(): Promise<LayoutCheckRun> {
  await assertPackageCheckScriptsConfigured();
  const [{ layout }, base] = await Promise.all([loadBaseModules(), getBaseDepcruiseOptions()]);
  const result = await layout.checkLayout(layout.createDefaultSource(REPO_ROOT));
  const deps = await runInProcessDepcruise(REPO_ROOT, base);
  const layoutCode = result.ok ? 0 : 1;
  const output = `\n[check:layout exit ${String(layoutCode)}]\n${layout.formatViolationReport(result.violations)}\n[check:deps exit ${String(deps.exitCode)}]\n${deps.output}`;
  return { failed: layoutCode !== 0 || deps.exitCode !== 0, output };
}

export async function cleanupWorkDirs(workDirs: string[], prefix: string): Promise<void> {
  for (const dir of workDirs.splice(0)) {
    if (dir.startsWith(prefix)) await rm(dir, { recursive: true, force: true });
  }
}
