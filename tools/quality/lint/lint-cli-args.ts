export type LintCliPlan =
  | { readonly kind: "batched"; readonly extraFlags: readonly string[] }
  | { readonly kind: "utility"; readonly args: readonly string[] }
  | {
      readonly kind: "explicit-targets";
      readonly flags: readonly string[];
      readonly paths: readonly string[];
      readonly hasTerminator: boolean;
    }
  | { readonly kind: "error"; readonly exitCode: number; readonly message: string };

// 对齐当前仓库 ESLint 10.15 `eslint --help` 全部带独立值的选项（已移除 ESLint 10 废弃的 --env/--rulesdir/--resolve-plugins-relative-to）。
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-c",
  "--config",
  "--ext",
  "--global",
  "--parser",
  "--parser-options",
  "--plugin",
  "--rule",
  "--fix-type",
  "--ignore-pattern",
  "--stdin-filename",
  "--max-warnings",
  "-o",
  "--output-file",
  "-f",
  "--format",
  "--report-unused-disable-directives-severity",
  "--report-unused-inline-configs",
  "--cache-file",
  "--cache-location",
  "--cache-strategy",
  "--suppress-rule",
  "--suppressions-location",
  "--print-config",
  "--flag",
  "--concurrency",
]);

const UTILITY_FLAGS: ReadonlySet<string> = new Set([
  "--help",
  "-h",
  "--version",
  "-v",
  "--init",
  "--env-info",
  "--inspect-config",
  "--mcp",
  "--print-config",
]);

type ParsedCliTokens =
  | {
      readonly ok: true;
      readonly flags: string[];
      readonly paths: string[];
      readonly hasUtilityFlag: boolean;
      readonly hasTerminator: boolean;
    }
  | { readonly ok: false; readonly message: string };

function isUtilityFlag(arg: string): boolean {
  const eqIndex = arg.indexOf("=");
  const flagName = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
  return UTILITY_FLAGS.has(flagName);
}

function consumeFlagToken(
  argv: readonly string[],
  idx: number,
  flags: string[],
): { readonly ok: true; readonly nextIndex: number } | { readonly ok: false; readonly message: string } {
  const arg = argv[idx] ?? "";
  if (!VALUE_FLAGS.has(arg)) {
    flags.push(arg);
    return { ok: true, nextIndex: idx };
  }
  if (idx + 1 >= argv.length) {
    return { ok: false, message: `Lint 参数错误：开关 "${arg}" 缺少取值。` };
  }
  flags.push(arg, argv[idx + 1] ?? "");
  return { ok: true, nextIndex: idx + 1 };
}

function parseCliTokens(argv: readonly string[]): ParsedCliTokens {
  const flags: string[] = [];
  const paths: string[] = [];
  let hasTerminator = false;
  let hasUtilityFlag = false;
  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx] ?? "";
    if (hasTerminator || !arg.startsWith("-") || arg === "-") {
      paths.push(arg);
      continue;
    }
    if (arg === "--") {
      hasTerminator = true;
      continue;
    }
    if (isUtilityFlag(arg)) hasUtilityFlag = true;
    const consumed = consumeFlagToken(argv, idx, flags);
    if (!consumed.ok) return consumed;
    idx = consumed.nextIndex;
  }
  return { ok: true, flags, paths, hasUtilityFlag, hasTerminator };
}

export function classifyLintCliArgs(rawArgv: readonly string[]): LintCliPlan {
  // pnpm 12.22 会把 `pnpm run lint -- ...` 里的单个前导 `--` 原样传给脚本，须先剥离再做分类。
  const argv = rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv;
  const parsed = parseCliTokens(argv);
  if (!parsed.ok) {
    return { kind: "error", exitCode: 2, message: parsed.message };
  }
  if (parsed.hasUtilityFlag) {
    return { kind: "utility", args: argv };
  }
  if (parsed.paths.length > 0) {
    return {
      kind: "explicit-targets",
      flags: parsed.flags,
      paths: parsed.paths,
      hasTerminator: parsed.hasTerminator,
    };
  }
  return { kind: "batched", extraFlags: parsed.flags };
}
