// #670 验收预写：守护 5 秒集成测试档不再对真实仓库整仓执行 dependency-cruiser cruise，
// 同时确保 board-vite-config 原有全部校验覆盖（含真实仓库受限包与 check:deps 零错误核对）未被删弱，
// 且未通过自定义超时参数或修改 vitest.config.ts 分档限时来绕过。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BOUNDARY_RULES_DIR = import.meta.dirname;
const SELF_FILE = "board-vite-config-tier.acceptance.test.ts";
const WHOLE_REPO_DIRS = ["apps", "packages", "tools"] as const;
const RESTRICTED_PACKAGES = ["@vitejs/plugin-react", "@tailwindcss/vite"] as const;
const BOARD_VITE_CONFIG_REL = "apps/board/vite.config.ts";
const TIMEOUT_KEY_RE = /\b(?:timeout|testTimeout|hookTimeout)\s*:/u;
const HOOK_CALL_RE = /\b(?:beforeAll|beforeEach|afterAll|afterEach)\s*\(/gu;
const TEST_BLOCK_CALL_RE = /\b(?:it|test|describe)(?:\.(?:only|concurrent|sequential|fails))?\s*\(/gu;
const TEST_EACH_CALL_RE = /\b(?:it|test|describe)(?:\.(?:concurrent|sequential))?\.each\s*\(/gu;
const DISABLED_TEST_RE = /\b(?:(?:it|test|describe)\.(?:skip|todo)|(?:xit|xtest|xdescribe))\b/u;
const REAL_REPO_ROOT_RE = /\b(?:REPO_ROOT|repoRoot)\b|import\.meta\.dirname|process\.cwd\s*\(/u;
const TEMP_DIR_RE = /\b(?:tempDir|tmpDir|canonicalBaseDir)\b/u;

interface SiblingImport {
  readonly fileName: string;
  readonly importedNames: readonly string[] | null;
}

function stripComments(source: string): string {
  return source.replace(
    /("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu,
    (matched, literal: string | undefined) => (literal !== undefined ? matched : " "),
  );
}

function advanceQuoted(text: string, start: number): number {
  const quote = text[start];
  for (let idx = start + 1; idx < text.length; idx += 1) {
    if (text[idx] === "\\") idx += 1;
    else if (text[idx] === quote) return idx + 1;
  }
  return text.length;
}

function findMatchingParen(text: string, openIdx: number): number {
  let depth = 1;
  let idx = openIdx + 1;
  while (idx < text.length && depth > 0) {
    const ch = text[idx];
    if (ch === '"' || ch === "'" || ch === "`") {
      idx = advanceQuoted(text, idx);
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    idx += 1;
  }
  return depth === 0 ? idx - 1 : -1;
}

function splitTopLevelArgs(argsText: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let segmentStart = 0;
  let idx = 0;
  while (idx < argsText.length) {
    const ch = argsText[idx];
    if (ch === '"' || ch === "'" || ch === "`") {
      idx = advanceQuoted(argsText, idx);
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      result.push(argsText.slice(segmentStart, idx).trim());
      segmentStart = idx + 1;
    }
    idx += 1;
  }
  const tail = argsText.slice(segmentStart).trim();
  if (tail.length > 0) result.push(tail);
  return result;
}

function findCallArgLists(code: string, callStartRe: RegExp): string[][] {
  const calls: string[][] = [];
  for (const match of code.matchAll(new RegExp(callStartRe.source, callStartRe.flags))) {
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingParen(code, openIdx);
    if (closeIdx !== -1) calls.push(splitTopLevelArgs(code.slice(openIdx + 1, closeIdx)));
  }
  return calls;
}

function findEachSecondCallArgLists(code: string): string[][] {
  const calls: string[][] = [];
  for (const match of code.matchAll(new RegExp(TEST_EACH_CALL_RE.source, TEST_EACH_CALL_RE.flags))) {
    const firstClose = findMatchingParen(code, match.index + match[0].length - 1);
    if (firstClose === -1) continue;
    const nextOpenMatch = /^\s*\(/u.exec(code.slice(firstClose + 1));
    if (nextOpenMatch === null) continue;
    const secondOpen = firstClose + nextOpenMatch[0].length;
    const secondClose = findMatchingParen(code, secondOpen);
    if (secondClose !== -1) calls.push(splitTopLevelArgs(code.slice(secondOpen + 1, secondClose)));
  }
  return calls;
}

function extractStringLiterals(expr: string): string[] {
  const values: string[] = [];
  for (const match of expr.matchAll(/(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/gu)) {
    const val = match[1] ?? match[2];
    if (val !== undefined) values.push(val);
  }
  return values;
}

function collectStringArrayConstants(code: string): Map<string, readonly string[]> {
  const constants = new Map<string, readonly string[]>();
  for (const match of code.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)(?:\s*:[^=]+)?\s*=\s*\[([\s\S]*?)\]/gu)) {
    if (match[1] !== undefined && match[2] !== undefined) constants.set(match[1], extractStringLiterals(match[2]));
  }
  return constants;
}

function targetsWholeRepo(argExpr: string, arrayConsts: ReadonlyMap<string, readonly string[]>): boolean {
  const items = new Set<string>(extractStringLiterals(argExpr));
  for (const identMatch of argExpr.matchAll(/\b([A-Za-z_$][\w$]*)\b/gu)) {
    const bound = identMatch[1] !== undefined ? arrayConsts.get(identMatch[1]) : undefined;
    if (bound !== undefined) {
      for (const value of bound) items.add(value);
    }
  }
  return WHOLE_REPO_DIRS.every((dir) => items.has(dir) || items.has(`${dir}/`));
}

function findDirectWholeRepoDepChecks(code: string, extraConsts?: ReadonlyMap<string, readonly string[]>): string[] {
  const arrayConsts = new Map<string, readonly string[]>([
    ...(extraConsts ?? []),
    ...collectStringArrayConstants(code),
  ]);
  const hits: string[] = [];
  for (const args of findCallArgLists(code, /\bcruise\s*\(/gu)) {
    if (args[0] !== undefined && targetsWholeRepo(args[0], arrayConsts)) hits.push(`cruise(${args[0]}, ...)`);
  }
  for (const args of findCallArgLists(code, /\brunDepCruiseCli\s*\(/gu)) {
    if (args[1] !== undefined && targetsWholeRepo(args[1], arrayConsts)) hits.push(`runDepCruiseCli(..., ${args[1]})`);
  }
  for (const args of findCallArgLists(code, /\b(?:execFile|execFileSync|spawn|spawnSync)\s*\(/gu)) {
    const joined = args.join(", ");
    if (joined.includes("check:deps") || (joined.includes("depcruise") && targetsWholeRepo(joined, arrayConsts))) {
      hits.push(`shell depcruise/check:deps(${joined.slice(0, 80)})`);
    }
  }
  return hits;
}

function resolveSiblingImports(code: string): SiblingImport[] {
  const results: SiblingImport[] = [];
  const importRe = /\bimport\s+([\s\S]*?)\s+from\s*["'](\.\/[^"']+\.ts)["']/gu;
  for (const match of code.matchAll(importRe)) {
    const clause = match[1] ?? "";
    const rel = match[2];
    if (rel === undefined || !existsSync(join(BOUNDARY_RULES_DIR, rel))) continue;
    const namedMatch = /\{([\s\S]*?)\}/u.exec(clause);
    const importedNames =
      namedMatch?.[1] === undefined
        ? null
        : namedMatch[1]
            .split(",")
            .map((part) => part.replace(/^\s*type\s+/u, "").trim().split(/\s+as\s+/u)[0]?.trim() ?? "")
            .filter((name) => name.length > 0);
    results.push({ fileName: rel.slice(2), importedNames });
  }
  return results;
}

function readLocalTsStripped(fileName: string): string {
  return stripComments(readFileSync(join(BOUNDARY_RULES_DIR, fileName), "utf8"));
}

function findWholeRepoHitsInImportedHelper(entry: SiblingImport): string[] {
  const helperCode = readLocalTsStripped(entry.fileName);
  if (entry.importedNames === null) return findDirectWholeRepoDepChecks(helperCode);
  const helperConsts = collectStringArrayConstants(helperCode);
  const hits: string[] = [];
  for (const symbol of entry.importedNames) {
    const defRe = new RegExp(`export\\s+(?:async\\s+)?(?:function|const)\\s+${symbol}\\b[\\s\\S]*?(?=\\nexport\\s|$)`, "u");
    const defMatch = defRe.exec(helperCode);
    const snippet = defMatch?.[0] ?? "";
    if (snippet.length > 0) hits.push(...findDirectWholeRepoDepChecks(snippet, helperConsts));
  }
  return hits;
}

function hasRealRepoDepCheck(code: string): boolean {
  const hasRealCruise = findCallArgLists(code, /\bcruise\s*\(/gu).some((args) => {
    const opts = args[1] ?? "";
    return /\bbaseDir\b/u.test(opts) && REAL_REPO_ROOT_RE.test(opts) && !TEMP_DIR_RE.test(opts);
  });
  if (hasRealCruise) return true;
  return findCallArgLists(code, /\brunDepCruiseCli\s*\(/gu).some((args) => {
    const cwd = args[0] ?? "";
    return REAL_REPO_ROOT_RE.test(cwd) && !TEMP_DIR_RE.test(cwd);
  });
}

function findTestBlockTimeoutOverrides(argLists: readonly (readonly string[])[]): string[] {
  const hits: string[] = [];
  for (const args of argLists) {
    for (const arg of args) {
      if (arg.startsWith("{") && TIMEOUT_KEY_RE.test(arg)) hits.push(`options timeout override: ${arg.slice(0, 60)}`);
    }
    const thirdArg = args[2];
    const isFn = thirdArg !== undefined && /^(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>|function\b)/u.test(thirdArg);
    if (thirdArg !== undefined && !isFn && !thirdArg.startsWith("{")) hits.push(`3rd-arg timeout override: ${thirdArg}`);
  }
  return hits;
}

function findTimeoutOverrides(code: string): string[] {
  const hits: string[] = [];
  for (const args of findCallArgLists(code, HOOK_CALL_RE)) {
    if (args.length > 1) hits.push(`hook timeout override: ${args[1] ?? ""}`);
  }
  for (const args of findCallArgLists(code, /\bvi\.setConfig\s*\(/gu)) {
    if (args.some((arg) => TIMEOUT_KEY_RE.test(arg))) hits.push("vi.setConfig timeout override");
  }
  return [
    ...hits,
    ...findTestBlockTimeoutOverrides(findCallArgLists(code, TEST_BLOCK_CALL_RE)),
    ...findTestBlockTimeoutOverrides(findEachSecondCallArgLists(code)),
  ];
}

function listBoundaryRuleFiles(): string[] {
  return readdirSync(BOUNDARY_RULES_DIR).sort();
}

function listBoardViteConfigTestFiles(): string[] {
  return listBoundaryRuleFiles().filter(
    (name) => name.startsWith("board-vite-config") && name.endsWith(".test.ts") && name !== SELF_FILE,
  );
}

const VitestProjectsSchema = z.object({
  test: z.object({
    projects: z.array(z.object({
      test: z.object({
        name: z.string(),
        testTimeout: z.number(),
      }),
    })),
  }),
});

function collectBoardViteConfigCoverage(testFiles: readonly string[]) {
  const disabledFiles: string[] = [];
  const bundles = testFiles.map((fileName) => {
    const testCode = readLocalTsStripped(fileName);
    if (DISABLED_TEST_RE.test(testCode)) disabledFiles.push(fileName);
    const helperCodes = resolveSiblingImports(testCode).map((imp) => readLocalTsStripped(imp.fileName));
    return { fileName, code: [testCode, ...helperCodes].join("\n") };
  });
  const combinedCode = bundles.map((b) => b.code).join("\n");
  const combinedStrings = new Set(extractStringLiterals(combinedCode));
  const realRepoCombined = bundles.filter((b) => hasRealRepoDepCheck(b.code)).map((b) => b.code).join("\n");
  const realRepoStrings = new Set(extractStringLiterals(realRepoCombined));
  return {
    disabledFiles,
    summary: {
      hasResolveConfig: /\bresolveConfig\s*\(/u.test(combinedCode),
      checksBuildAndServe: combinedStrings.has("build") && combinedStrings.has("serve"),
      checksReactPluginCount: combinedStrings.has("vite:react-babel"),
      checksRuleInTempWorkspace: /\bcruiseTempWorkspace\s*\(/u.test(combinedCode),
      checksBothRestrictedPackages: RESTRICTED_PACKAGES.every((pkg) => combinedStrings.has(pkg)),
      hasRealRepoDepCheckFile: realRepoCombined.length > 0,
      realRepoCoversBoardViteConfig: realRepoStrings.has(BOARD_VITE_CONFIG_REL),
      realRepoCoversRestrictedPackages: RESTRICTED_PACKAGES.every((pkg) => realRepoStrings.has(pkg)),
      realRepoCoversAllThreeDirs: WHOLE_REPO_DIRS.every((dir) => realRepoStrings.has(dir) || realRepoStrings.has(`${dir}/`)),
      realRepoAssertsZeroErrors:
        /\bexpect\s*\(/u.test(realRepoCombined) && /\b(?:violations|errorViolations|exitCode)\b/u.test(realRepoCombined),
    },
  };
}

describe("boundary-rules integration test tier guard (#670)", () => {
  it("no 5s *.integration.test.ts in tools/testing/boundary-rules/ runs whole-repo dependency-cruiser cruise", () => {
    const integrationFiles = listBoundaryRuleFiles().filter((name) => name.endsWith(".integration.test.ts"));
    expect(integrationFiles.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const fileName of integrationFiles) {
      const code = readLocalTsStripped(fileName);
      for (const hit of findDirectWholeRepoDepChecks(code)) offenders.push(`${fileName}: ${hit}`);
      for (const imp of resolveSiblingImports(code)) {
        for (const hit of findWholeRepoHitsInImportedHelper(imp)) offenders.push(`${fileName} -> ${imp.fileName}: ${hit}`);
      }
    }

    expect(
      offenders,
      "5 秒限时的 *.integration.test.ts 不能对真实仓库整仓（apps/packages/tools）跑全仓 cruise，应拆到 *.e2e.test.ts（20 秒档）或改为定向轻量检查",
    ).toEqual([]);
  });
});

describe("board-vite-config acceptance coverage and timeout guard (#670)", () => {
  it("preserves Vite resolveConfig, dependency-cruiser rule, and real-repo plugin/check:deps verification", () => {
    const testFiles = listBoardViteConfigTestFiles();
    expect(testFiles.length, "至少应保留一个 board-vite-config 验收测试文件").toBeGreaterThan(0);

    const { disabledFiles, summary } = collectBoardViteConfigCoverage(testFiles);
    expect(disabledFiles, "board-vite-config 验收测试不能通过 skip / todo 禁用").toEqual([]);
    const missingChecks = Object.entries(summary)
      .filter(([, passed]) => !passed)
      .map(([name]) => name);
    expect(missingChecks, "board-vite-config 原有验收校验覆盖不可删弱").toEqual([]);
  });

  it("does not override per-test timeouts or relax vitest.config.ts tier limits", async () => {
    const testFiles = listBoardViteConfigTestFiles();
    expect(testFiles.length).toBeGreaterThan(0);

    const overrides = testFiles.flatMap((fileName) =>
      findTimeoutOverrides(readLocalTsStripped(fileName)).map((hit) => `${fileName}: ${hit}`),
    );
    expect(overrides, "禁止在测试内自定义超时绕过 vitest.config.ts 分档限时").toEqual([]);

    const loaded: unknown = await import(pathToFileURL(join(REPO_ROOT, "vitest.config.ts")).href);
    const config = VitestProjectsSchema.parse(Reflect.get(loaded ?? {}, "default"));
    const timeouts = Object.fromEntries(
      config.test.projects.map((project) => [project.test.name, project.test.testTimeout]),
    );
    expect(timeouts).toEqual({ unit: 3_000, integration: 5_000, e2e: 20_000 });
  });
});
