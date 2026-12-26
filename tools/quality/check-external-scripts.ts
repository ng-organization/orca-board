import { GitTrackedFilesSchema, runCliIfMain } from "./check-shared.ts";
import {
  createDefaultSource,
  formatViolationReport,
  scanLineForStopgaps,
  verifyMarkersWithGitHub,
  type StopgapCheckSource,
  type StopgapMarker,
  type StopgapViolation,
} from "./check-stopgap.ts";
import {
  deduplicateHits,
  isAdrFile,
  isPathsModuleFile,
  isShellOrHookFile,
  isSourceCodeFile,
  isTestFile,
  isTestFixtureOrHelperFile,
  isTomlFile,
  scanLineForHardcodedLocations,
  type HardcodedLocationHit,
} from "./external-scripts/hardcoded-location-rules.ts";
import { scanSourceCodeForHardcodedLocations } from "./external-scripts/source-literal-scanner.ts";

/** 原五类按整行文本扫的文件：叫人或 AI 去做事的地方。 */
const TEXT_SCANNED_PATTERNS: readonly RegExp[] = [
  // 测试文件不会发给 AI，里面写假路径很正常。
  /^packages\/charters\/(?!.*\.test\.ts$)/u,
  /^packages\/host-runtime\/src\/config\/[^/]+\.toml$/u,
  /^(?:AGENTS|CLAUDE)\.md$/u,
  /^docs\//u,
  /^\.github\/workflows\//u,
];

/** 新增的文本扫描范围：脚本、配置、文档和 git 钩子。 */
const EXPANDED_TEXT_PATTERNS: readonly RegExp[] = [
  /\.sh$/u,
  /\.toml$/u,
  /\.md$/u,
  /^\.githooks\//u,
];

type ScanMode = "text" | "source" | "charter-source";

function classifyFileMode(file: string): ScanMode | null {
  if (TEXT_SCANNED_PATTERNS.some((pattern) => pattern.test(file))) {
    if (file.startsWith("packages/charters/") && isSourceCodeFile(file)) return "charter-source";
    return "text";
  }
  if (EXPANDED_TEXT_PATTERNS.some((pattern) => pattern.test(file))) return "text";
  if (isSourceCodeFile(file) && !isTestFile(file) && !isTestFixtureOrHelperFile(file)) return "source";
  return null;
}

export interface ExternalScriptsCheckResult {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly violations: readonly StopgapViolation[];
}

interface FlaggedLine {
  readonly file: string;
  readonly line: number;
  readonly hits: readonly HardcodedLocationHit[];
  /** 这一行能拿来放行的记号；没有记号或有写错的，就是空的。 */
  readonly markers: readonly StopgapMarker[];
}

function groupHitsByLine(
  file: string,
  lines: readonly string[],
  allHits: readonly HardcodedLocationHit[],
): readonly FlaggedLine[] {
  const byLine = new Map<number, HardcodedLocationHit[]>();
  for (const hit of allHits) {
    const bucket = byLine.get(hit.line);
    if (bucket === undefined) {
      byLine.set(hit.line, [hit]);
    } else {
      bucket.push(hit);
    }
  }
  return [...byLine.entries()]
    .sort(([a], [b]) => a - b)
    .map(([line, hits]) => {
      const text = lines[line - 1] ?? "";
      const marks = scanLineForStopgaps(file, line, text);
      return { file, line, hits, markers: marks.violations.length === 0 ? marks.markers : [] };
    });
}

function scanTextHits(file: string, lines: readonly string[]): readonly HardcodedLocationHit[] {
  const adrFile = isAdrFile(file);
  const allowDefaultDirs = isPathsModuleFile(file) || adrFile;
  const checkShellPython3 = isShellOrHookFile(file) || isTomlFile(file);
  const allHits: HardcodedLocationHit[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const text = lines[idx] ?? "";
    const hits = scanLineForHardcodedLocations(text, idx + 1, {
      allowDefaultDirs,
      allowLocalBin: adrFile,
      checkBarePython3: checkShellPython3,
      preserveShebang: idx === 0,
    });
    allHits.push(...hits);
  }
  return allHits;
}

function scanFile(file: string, content: string, mode: ScanMode): readonly FlaggedLine[] {
  const lines = content.split(/\r?\n/u);
  if (mode === "text") return groupHitsByLine(file, lines, scanTextHits(file, lines));
  const sourceHits = scanSourceCodeForHardcodedLocations(file, content);
  if (mode === "source") return sourceHits.length === 0 ? [] : groupHitsByLine(file, lines, sourceHits);
  const combined = deduplicateHits([...scanTextHits(file, lines), ...sourceHits]);
  return combined.length === 0 ? [] : groupHitsByLine(file, lines, combined);
}

function lineKey(place: { readonly file: string; readonly line: number }): string {
  return `${place.file}:${String(place.line)}`;
}

async function collectMarkerProblems(
  flagged: readonly FlaggedLine[],
  source: StopgapCheckSource,
): Promise<ReadonlyMap<string, readonly string[]>> {
  const markers = flagged.flatMap((entry) => entry.markers);
  const problems = new Map<string, string[]>();
  if (markers.length === 0) return problems;
  for (const violation of await verifyMarkersWithGitHub(markers, source)) {
    const key = lineKey(violation);
    problems.set(key, [...(problems.get(key) ?? []), violation.message]);
  }
  return problems;
}

/** 查仓库里有没有写死的外部脚本、个人主目录、默认目录或裸调 python3（ADR 0004）。 */
export async function checkExternalScripts(
  source: StopgapCheckSource,
): Promise<ExternalScriptsCheckResult> {
  const files = GitTrackedFilesSchema.parse(await source.listTrackedFiles()).flatMap((file) => {
    const mode = classifyFileMode(file);
    return mode === null ? [] : [{ file, mode }];
  });
  const flagged: FlaggedLine[] = [];
  for (const { file, mode } of files) {
    const content = await source.readTrackedFileText(file);
    if (content !== null) flagged.push(...scanFile(file, content, mode));
  }

  const markerProblems = await collectMarkerProblems(flagged, source);
  const violations = flagged.flatMap((entry) => {
    const problems = markerProblems.get(lineKey(entry)) ?? [];
    if (entry.markers.length > 0 && problems.length === 0) return [];
    return entry.hits.map((hit) => ({
      file: entry.file,
      line: entry.line,
      column: hit.column,
      message: [...new Set(problems), hit.message].join("；"),
    }));
  });
  return { ok: violations.length === 0, checkedFiles: files.length, violations };
}

async function runCli(): Promise<void> {
  const result = await checkExternalScripts(createDefaultSource(process.cwd()));
  if (!result.ok) {
    process.stderr.write(
      `仓库外脚本检查未通过，共 ${String(result.violations.length)} 处问题：\n${formatViolationReport(result.violations)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`仓库外脚本检查通过：已扫描 ${String(result.checkedFiles)} 个文件。\n`);
}

runCliIfMain(import.meta.url, "仓库外脚本检查", runCli);
