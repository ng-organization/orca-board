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
import { findExternalScriptPaths, type ExternalPathHit } from "./external-scripts/external-script-paths.ts";

/** 扫哪些 git 跟踪的文件：叫人或 AI 去做事的地方。 */
const SCANNED_FILES: readonly { readonly scope: string; readonly pattern: RegExp }[] = [
  // 测试文件不会发给 AI，里面写假路径很正常。
  { scope: "章程", pattern: /^packages\/charters\/(?!.*\.test\.ts$)/u },
  { scope: "默认编排表", pattern: /^packages\/host-runtime\/src\/config\/[^/]+\.toml$/u },
  { scope: "给 AI 的常读说明", pattern: /^(?:AGENTS|CLAUDE)\.md$/u },
  { scope: "文档", pattern: /^docs\//u },
  { scope: "工作流", pattern: /^\.github\/workflows\//u },
];

const HOW_TO_FIX =
  "别人的机器上没有它。请改用仓库里的命令或 `orca` 命令；真要过渡，在同一行写 `STOPGAP(#工单号)`，指向没关的单（见 docs/external-scripts.md）";

export interface ExternalScriptsCheckResult {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly violations: readonly StopgapViolation[];
}

interface FlaggedLine {
  readonly file: string;
  readonly line: number;
  readonly hits: readonly ExternalPathHit[];
  /** 这一行能拿来放行的记号；没有记号或有写错的，就是空的。 */
  readonly markers: readonly StopgapMarker[];
}

function scanFile(file: string, content: string): readonly FlaggedLine[] {
  return content.split(/\r?\n/u).flatMap((text, index) => {
    const hits = findExternalScriptPaths(text);
    if (hits.length === 0) return [];
    const line = index + 1;
    const marks = scanLineForStopgaps(file, line, text);
    return [{ file, line, hits, markers: marks.violations.length === 0 ? marks.markers : [] }];
  });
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

/** 查章程、默认编排表、说明、文档和工作流里有没有叫人去跑仓库外脚本的写法（ADR 0004）。 */
export async function checkExternalScripts(
  source: StopgapCheckSource,
): Promise<ExternalScriptsCheckResult> {
  const files = GitTrackedFilesSchema.parse(await source.listTrackedFiles()).filter((file) =>
    SCANNED_FILES.some(({ pattern }) => pattern.test(file)),
  );
  const flagged: FlaggedLine[] = [];
  for (const file of files) {
    const content = await source.readTrackedFileText(file);
    if (content !== null) flagged.push(...scanFile(file, content));
  }

  const markerProblems = await collectMarkerProblems(flagged, source);
  const violations = flagged.flatMap((entry) => {
    const problems = markerProblems.get(lineKey(entry)) ?? [];
    if (entry.markers.length > 0 && problems.length === 0) return [];
    const reason = [...new Set(problems), HOW_TO_FIX].join("；");
    return entry.hits.map((hit) => ({
      file: entry.file,
      line: entry.line,
      column: hit.column,
      message: `指向仓库外的路径 "${hit.path}"：${reason}`,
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
