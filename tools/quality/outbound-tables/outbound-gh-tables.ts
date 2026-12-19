import { spawnSync } from "node:child_process";
import { findRealBinary } from "../../guard-shared.ts";
import { GH_WRAPPER_MARKERS, GIT_WRAPPER_MARKERS } from "../../guard/git-push/shim-config.ts";
import {
  GH_NO_TEXT_WRITE_SUBCOMMANDS,
  GH_READ_SUBCOMMANDS,
  type ExtraSubcmdFlagOverride,
  type GhRepoPosMode,
} from "./outbound-tables-config.ts";

export function runRealHelpText(
  bin: string,
  args: readonly string[],
  requireSuccess: boolean,
): string {
  const res = spawnSync(bin, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
    env: { ...process.env, FILTER_BRANCH_SQUELCH_WARNING: "1" },
  });
  if (res.error !== undefined) {
    throw new Error(`执行 ${bin} ${args.join(" ")} 失败：${res.error.message}`);
  }
  const combined = `${res.stdout}\n${res.stderr}`;
  if (combined.includes("已拦下")) {
    throw new Error(`${bin} ${args.join(" ")} 返回了替身拦截提示，请改用真二进制而非替身`);
  }
  if (requireSuccess && res.status !== 0) {
    throw new Error(
      `${bin} ${args.join(" ")} 退出码 ${String(res.status)}：${combined.trim().slice(0, 200)}`,
    );
  }
  return combined;
}

export async function resolveRealBinOrThrow(
  binaryName: "git" | "gh",
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const isGh = binaryName === "gh";
  const found = await findRealBinary({
    binaryName,
    env,
    shimEnvVar: isGh ? "ORCA_BOARD_GH_SHIM" : "ORCA_BOARD_GIT_SHIM",
    realEnvVar: isGh ? "ORCA_BOARD_REAL_GH" : "ORCA_BOARD_REAL_GIT",
    selfPaths: [],
    wrapperMarkers: isGh
      ? [...GH_WRAPPER_MARKERS, "ORCA_BOARD_GH_SHIM", "tools/install-shims.ts"]
      : [...GIT_WRAPPER_MARKERS, "ORCA_BOARD_GIT_DEPTH", "tools/install-shims.ts"],
  });
  if (found === null) {
    const envVar = isGh ? "ORCA_BOARD_REAL_GH" : "ORCA_BOARD_REAL_GIT";
    throw new Error(`未找到真 ${binaryName} 可执行文件（已跳过替身；也可通过 ${envVar} 指定）`);
  }
  return found;
}

function addAll(target: Set<string>, items: Iterable<string>): void {
  for (const item of items) target.add(item);
}

// 旧版 gh（<= 2.103.x）沿用 pflag.UnquoteUsage，会把布尔标志描述里反引号括起的
// 另一个长选项名（如 `--hostname`、`--all`）误抽成值占位符印在选项后；
// 新版 gh（>= 2.105.0）布尔开关一律显式印成 `[=true|false]`，此时若出现 `--bar --foo`，
// 属于带值选项描述里反引号误抽（如 `--value --field`），必须按带值处理，避免误记为布尔。
const GH_FLAG_REF_METAVAR_RE = /^--[a-z0-9][a-z0-9-]*$/u;

interface ParsedGhFlagSpec {
  readonly shortName: string | undefined;
  readonly longName: string;
  readonly rest: string;
}

function isGhBoolFlagRest(rest: string, hasExplicitBoolSyntax: boolean): boolean {
  if (rest.length === 0 || rest.startsWith("[=true|false]")) return true;
  return !hasExplicitBoolSyntax && GH_FLAG_REF_METAVAR_RE.test(rest);
}

function parseGhFlagSpecLine(trimmed: string): ParsedGhFlagSpec | null {
  const spec = trimmed.split(/\s{2,}/u)[0] ?? "";
  const m = /^(?:-([A-Za-z0-9]),\s*)?(--[a-z0-9][a-z0-9-]*)(.*)$/u.exec(spec.trim());
  if (m?.[2] === undefined) return null;
  return { shortName: m[1], longName: m[2], rest: (m[3] ?? "").trim() };
}

function collectGhFlagSpecs(text: string): readonly ParsedGhFlagSpec[] {
  const specs: ParsedGhFlagSpec[] = [];
  let inFlags = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "FLAGS" || trimmed === "INHERITED FLAGS") { inFlags = true; continue; }
    if (inFlags && line.length > 0 && !line.startsWith(" ")) { inFlags = false; continue; }
    if (!inFlags || !trimmed.startsWith("-")) continue;
    const parsed = parseGhFlagSpecLine(trimmed);
    if (parsed !== null) specs.push(parsed);
  }
  return specs;
}

export function assertValidGhHelpOutput(key: string, text: string): void {
  if (text.includes("已拦下")) {
    throw new Error(`gh ${key} 帮助输出包含替身拦截提示，请确认调用的是真 gh`);
  }
  if (!/^USAGE$/mu.test(text) || (!/^FLAGS$/mu.test(text) && !/^INHERITED FLAGS$/mu.test(text))) {
    throw new Error(`gh ${key} 未返回有效的帮助文本（缺少 USAGE 或 FLAGS/INHERITED FLAGS 段落）`);
  }
}

export function parseGhHelpFlags(
  key: string,
  text: string,
  extraFlagsMap: Readonly<Record<string, ExtraSubcmdFlagOverride>>,
): {
  readonly boolLong: readonly string[];
  readonly valLong: readonly string[];
  readonly boolShort: string;
  readonly valShort: string;
} {
  assertValidGhHelpOutput(key, text);
  const sets = {
    bl: new Set<string>(["--help"]), vl: new Set<string>(), bs: new Set<string>(["h"]), vs: new Set<string>(),
  };
  const specs = collectGhFlagSpecs(text);
  const hasExplicitBoolSyntax = specs.some((s) => s.rest.startsWith("[=true|false]"));
  for (const spec of specs) {
    if (isGhBoolFlagRest(spec.rest, hasExplicitBoolSyntax)) {
      sets.bl.add(spec.longName);
      if (spec.shortName !== undefined) sets.bs.add(spec.shortName);
    } else {
      sets.vl.add(spec.longName);
      if (spec.shortName !== undefined) sets.vs.add(spec.shortName);
    }
  }
  const extra = extraFlagsMap[key];
  if (extra !== undefined) {
    addAll(sets.bl, extra.bl ?? []);
    addAll(sets.vl, extra.vl ?? []);
    addAll(sets.bs, extra.bs ?? []);
    addAll(sets.vs, extra.vs ?? []);
  }
  if (sets.vs.has("h")) sets.bs.delete("h");
  return {
    boolLong: [...sets.bl].sort(),
    valLong: [...sets.vl].sort(),
    boolShort: [...sets.bs].sort().join(""),
    valShort: [...sets.vs].sort().join(""),
  };
}

export function assertDisjointGhSubcommands(): void {
  const readKeys = new Set(GH_READ_SUBCOMMANDS.map(([g, a]) => `${g}:${a}`));
  for (const [g, a] of GH_NO_TEXT_WRITE_SUBCOMMANDS) {
    const key = `${g}:${a}`;
    if (readKeys.has(key)) {
      throw new Error(`gh 子命令 ${key} 同时出现在只读表与无文字写表中`);
    }
  }
}

function extractGhUsageLine(helpText: string): string {
  const m = /^USAGE\n\s+([^\n]+)/mu.exec(helpText);
  return m?.[1]?.trim() ?? "";
}

function assertRepoPosModeMatchesUsage(key: string, repoPosMode: GhRepoPosMode, helpText: string): void {
  const usage = extractGhUsageLine(helpText);
  const usageHasUrl = /<urls?>/u.test(usage);
  if (repoPosMode === 2 && !usageHasUrl) {
    throw new Error(`gh ${key} 标为 repoPosMode=2，但真 gh USAGE 不含 <url>：${usage}`);
  }
  if (repoPosMode === 0 && usageHasUrl && key !== "gist:view") {
    throw new Error(`gh ${key} 标为 repoPosMode=0，但真 gh USAGE 含 <url>：${usage}`);
  }
}

export function generateGhRulesTableSource(params: {
  readonly ghBin: string;
  readonly subcommands: ReadonlyArray<readonly [string, string, GhRepoPosMode]>;
  readonly extraFlagsMap: Readonly<Record<string, ExtraSubcmdFlagOverride>>;
  readonly headerLines: readonly string[];
  readonly exportName: string;
}): string {
  const lines: string[] = [
    "// GENERATED BY tools/check-outbound-tables.ts --write — DO NOT EDIT BY HAND.",
    ...params.headerLines,
    "",
    `export const ${params.exportName}: Readonly<Record<string, CompactGhReadRuleTuple>> = {`,
  ];
  for (const [group, action, repoPosMode] of params.subcommands) {
    const key = `${group}:${action}`;
    const helpText = runRealHelpText(params.ghBin, [group, action, "--help"], true);
    const parsed = parseGhHelpFlags(key, helpText, params.extraFlagsMap);
    assertRepoPosModeMatchesUsage(key, repoPosMode, helpText);
    const tuple = [
      parsed.boolLong.join(" "), parsed.valLong.join(" "), parsed.boolShort, parsed.valShort, repoPosMode,
    ] as const;
    lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(tuple)},`);
  }
  lines.push("};", "");
  return lines.join("\n");
}
