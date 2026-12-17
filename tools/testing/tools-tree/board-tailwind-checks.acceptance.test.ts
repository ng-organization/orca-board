// #635 验收预写（纯单元测试，不起子进程、不加载 ESLint）：
// 1. 样式检查（tools/quality/check-style-tokens.ts 导出的 checkStyleTokens）：
//    拦截类名方括号值（含变体、负号、颜色名、[属性:值]）、CSS @apply 中的方括号值、非允许档位间距倍数；
//    放行合法 Tailwind 类与看板允许的全部间距倍数（0、px、0.5、1、1.5、2、3、4、6、8）。
// 2. 清单校验：apps/board/tailwind-checked-dirs.json 存在且为合法 string[]，
//    每项为无重复、无路径穿越的相对目录名，且 apps/board/src/<项> 在仓库中是存在的目录（空数组 [] 也通过）。
// 3. shared/ 入口登记：apps/board/src/shared 允许入口含 tokens.css，存在子目录时不报 tokens.css 违规。
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { checkBlockStructureAndNaming } from "../../layout/structure-rules.ts";
import { getAllowedEntryFilesForDir } from "../../layout/vocabulary.ts";
import { isEnoentError } from "../../quality/check-shared.ts";
import { checkStyleTokens } from "../../quality/check-style-tokens.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BOARD_SRC_ROOT = join(REPO_ROOT, "apps", "board", "src");
const CHECKED_DIRS_PATH = join(REPO_ROOT, "apps", "board", "tailwind-checked-dirs.json");
const WORK_PREFIX = join(tmpdir(), "orca-acceptance-635-unit-");
const TOKENS_PATH = "apps/board/src/shared/tokens.css";
const BASE_TOKENS = [":root {", "  --color-text-primary: #0f172a;", "  --space-2: 8px;", "}"];

const CheckedDirsSchema = z.array(z.string());

interface ReportedViolation {
  readonly file: string;
  readonly line: number;
}

const runCheckStyleTokens: (root: string) => Promise<readonly ReportedViolation[]> = checkStyleTokens;

interface FixtureCase {
  readonly name: string;
  readonly path: string;
  readonly lines: readonly string[];
}

interface RedCase extends FixtureCase {
  readonly line: number;
}

function tsxClassCase(name: string, path: string, className: string): RedCase {
  return {
    name,
    path,
    line: 2,
    lines: ["export function Sample() {", `  return <div className="${className}" />;`, "}"],
  };
}

function greenTsxClassCase(name: string, path: string, className: string): FixtureCase {
  return {
    name,
    path,
    lines: ["export function Sample() {", `  return <div className="${className}" />;`, "}"],
  };
}

const RED_CASES: readonly RedCase[] = [
  tsxClassCase(".tsx className 里的 p-[13px]", "apps/board/src/agents/Sample.tsx", "p-[13px]"),
  tsxClassCase(".tsx className 里的 hover:p-[13px]", "apps/board/src/agents/HoverSample.tsx", "hover:p-[13px]"),
  tsxClassCase(".tsx className 里的 -m-[4px]", "apps/board/src/conversation/NegMargin.tsx", "-m-[4px]"),
  tsxClassCase(".tsx className 里的 text-[14px]", "apps/board/src/questions/TextSize.tsx", "text-[14px]"),
  tsxClassCase(".tsx className 里的 bg-[red]", "apps/board/src/terminals/BgColor.tsx", "bg-[red]"),
  tsxClassCase(".tsx className 里的 [padding:3px]", "apps/board/src/pairing/ArbitraryProp.tsx", "[padding:3px]"),
  {
    name: ".css 里的 @apply p-[3px];",
    path: "apps/board/src/gh/apply-sample.css",
    line: 2,
    lines: [".card {", "  @apply p-[3px];", "}"],
  },
  tsxClassCase(".tsx className 里的 p-2.5", "apps/board/src/agents/BadStepHalf.tsx", "p-2.5"),
  tsxClassCase(".tsx className 里的 p-5", "apps/board/src/agents/BadStepFive.tsx", "p-5"),
];

const GREEN_CASES: readonly FixtureCase[] = [
  greenTsxClassCase("p-2", "apps/board/src/agents/AllowedStep.tsx", "p-2"),
  greenTsxClassCase("gap-1.5", "apps/board/src/conversation/AllowedGap.tsx", "gap-1.5"),
  greenTsxClassCase("w-(--size-reading-col)", "apps/board/src/conversation/AllowedVarWidth.tsx", "w-(--size-reading-col)"),
  greenTsxClassCase(
    "放行的全部间距倍数（0、px、0.5、1、1.5、2、3、4、6、8 与 auto）",
    "apps/board/src/shared/AllowedSpacingScale.tsx",
    "p-0 p-px p-0.5 p-1 p-1.5 p-2 p-3 p-4 p-6 p-8 m-auto",
  ),
];

async function withFixture<T>(files: readonly FixtureCase[], run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(WORK_PREFIX);
  try {
    const all: readonly FixtureCase[] = [
      { name: "取值表", path: TOKENS_PATH, lines: BASE_TOKENS },
      ...files,
    ];
    for (const file of all) {
      await mkdir(dirname(join(root, file.path)), { recursive: true });
      await writeFile(join(root, file.path), `${file.lines.join("\n")}\n`, "utf8");
    }
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function reportedLocations(file: FixtureCase): Promise<string[]> {
  const violations = await withFixture([file], runCheckStyleTokens);
  return [...new Set(violations.map((v) => `${v.file}:${String(v.line)}`))];
}

function isValidRelativeDirEntry(entry: string): boolean {
  if (entry.length === 0 || entry !== entry.trim()) return false;
  if (isAbsolute(entry) || entry.includes("\\")) return false;
  const segments = entry.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return false;
  }
  const target = resolve(BOARD_SRC_ROOT, entry);
  const rel = relative(BOARD_SRC_ROOT, target);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch (err: unknown) {
    if (isEnoentError(err)) return false;
    throw err;
  }
}

describe("#635 样式检查：新增 Tailwind 方括号值、@apply 与间距档位必报红", () => {
  it.each(RED_CASES)("#635 必报红：$name", async (c) => {
    expect(await reportedLocations(c)).toEqual([`${c.path}:${String(c.line)}`]);
  });
});

describe("#635 样式检查：合法 Tailwind 类与放行间距倍数不误报", () => {
  it.each(GREEN_CASES)("#635 不误报：$name", async (c) => {
    expect(await reportedLocations(c)).toEqual([]);
  });
});

describe("#635 apps/board/tailwind-checked-dirs.json 清单校验", () => {
  it("#635 清单存在、为无重复且无路径穿越的 string[]，每项对应 apps/board/src/ 下真实目录", async () => {
    const raw = await readFile(CHECKED_DIRS_PATH, "utf8");
    const dirs = parseJson(raw, CheckedDirsSchema);
    expect(new Set(dirs).size).toBe(dirs.length);
    const invalidEntries = dirs.filter((entry) => !isValidRelativeDirEntry(entry));
    expect(invalidEntries).toEqual([]);
    const missingDirs: string[] = [];
    for (const entry of dirs) {
      if (!(await isExistingDirectory(resolve(BOARD_SRC_ROOT, entry)))) {
        missingDirs.push(entry);
      }
    }
    expect(missingDirs).toEqual([]);
  });
});

describe("#635 apps/board/src/shared 入口登记校验", () => {
  it("#635 vocabulary.ts 允许 apps/board/src/shared 保留入口 tokens.css", () => {
    const allowed = getAllowedEntryFilesForDir("apps/board", "apps/board/src/shared");
    expect([...allowed]).toContain("tokens.css");
  });

  it("#635 apps/board/src/shared 下存在子目录时，不对 tokens.css 报任何布局违规", () => {
    const violations = checkBlockStructureAndNaming("apps/board", [
      TOKENS_PATH,
      "apps/board/src/shared/shell/board-shell.css",
    ]);
    const tokenViolations = violations.filter((v) => v.path === TOKENS_PATH);
    expect(tokenViolations).toEqual([]);
  });
});
