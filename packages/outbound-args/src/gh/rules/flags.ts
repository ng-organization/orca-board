import { GENERATED_GH_NO_TEXT_WRITE_RULES } from "./generated-no-text-write-rules.ts";
import { GENERATED_GH_READ_RULES } from "./generated-read-rules.ts";

export const GH_API_READ_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
]);

/**
 * Safe read-only and local-auth subcommands allowed in `guard` mode (derived
 * from the mechanically generated table `GENERATED_GH_READ_RULES`; remote write
 * commands are excluded).
 */
export const GH_SAFE_READ_SUBCOMMANDS: ReadonlySet<string> = new Set(
  Object.keys(GENERATED_GH_READ_RULES),
);

/**
 * Remote write subcommands that carry no free-form outbound text (derived from
 * the mechanically generated table `GENERATED_GH_NO_TEXT_WRITE_RULES`).
 */
export const GH_NO_TEXT_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set(
  Object.keys(GENERATED_GH_NO_TEXT_WRITE_RULES),
);

export const GH_SAFE_ROOT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "help",
  "status",
  "browse",
  "completion",
]);

/**
 * gh 自带的命令组，别名和扩展盖不掉，`gh <组> --help` 一定只看说明。
 * 不在这里的名字可能是别名：`gh <别名> --help` 会真的执行它，连标准输入一起读走。
 * 新加的命令组没列进来也只是拒绝，说明可以用 `gh help <组>` 看。
 */
export const GH_BUILTIN_GROUPS: ReadonlySet<string> = new Set([
  "alias", "api", "attestation", "auth", "browse", "cache", "codespace", "completion", "config",
  "extension", "gist", "gpg-key", "issue", "label", "org", "pr", "project", "release", "repo",
  "ruleset", "run", "search", "secret", "ssh-key", "status", "variable", "workflow",
]);

/**
 * Top-level `gh` command groups that never depend on the current directory's
 * git remote.
 */
export const GH_NON_REPO_CONTEXT_GROUPS: ReadonlySet<string> = new Set([
  "auth",
  "config",
  "gist",
  "search",
  "project",
  "help",
  "completion",
  "status",
]);

/**
 * Specific `<group>:<action>` subcommands that do not depend on the current
 * directory's git remote.
 */
export const GH_NON_REPO_CONTEXT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "repo:list",
]);

export const GH_POSITIONAL_REPO_SLUG_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "repo:view",
  "repo:clone",
]);

function matchShortValueFlag(
  args: readonly string[],
  index: number,
  arg: string,
  shortChars: readonly string[],
): { readonly value: string; readonly nextIndex: number } | null {
  for (const sc of shortChars) {
    if (arg === `-${sc}`) return { value: args[index + 1] ?? "", nextIndex: index + 2 };
    if (arg.startsWith(`-${sc}=`)) return { value: arg.slice(3), nextIndex: index + 1 };
    if (arg.startsWith(`-${sc}`) && arg.length > 2) return { value: arg.slice(2), nextIndex: index + 1 };
  }
  return null;
}

export function matchValueFlag(
  args: readonly string[],
  index: number,
  longNames: readonly string[],
  shortChars: readonly string[],
): { readonly value: string; readonly nextIndex: number } | null {
  const arg = args[index];
  if (arg === undefined) return null;
  for (const name of longNames) {
    if (arg === name) return { value: args[index + 1] ?? "", nextIndex: index + 2 };
    if (arg.startsWith(`${name}=`)) return { value: arg.slice(name.length + 1), nextIndex: index + 1 };
  }
  if (arg.startsWith("-") && !arg.startsWith("--") && arg.length >= 2) {
    return matchShortValueFlag(args, index, arg, shortChars);
  }
  return null;
}

export function matchBooleanLongFlag(arg: string, names: ReadonlySet<string>): boolean {
  if (names.has(arg)) return true;
  const eqIdx = arg.indexOf("=");
  if (eqIdx <= 2) return false;
  const name = arg.slice(0, eqIdx);
  const val = arg.slice(eqIdx + 1);
  return names.has(name) && (val === "true" || val === "false");
}

/**
 * 取连写短参数里 `pos` 处那个开关的值。跟 gh 一样，开关不管排第几位，值前面的一个 `=` 都不算值；
 * 只有一个 `=`、后面没东西时，`=` 本身就是值。
 */
export function extractShortClusterTail(
  args: readonly string[],
  index: number,
  arg: string,
  pos: number,
): { readonly value: string; readonly nextIdx: number } {
  if (pos < arg.length - 1) {
    const tail = arg.slice(pos + 1);
    const value = tail.length > 1 && tail.startsWith("=") ? tail.slice(1) : tail;
    return { value, nextIdx: index + 1 };
  }
  return { value: args[index + 1] ?? "", nextIdx: index + 2 };
}

const HELP_WITH_VALUE_RE = /^(?:--help=|-[^-=]*h=)/u;

/**
 * 写了带值的 help 开关（`--help=0`、`-h=0`、`-eh=false`），前面的 `--help` 就可能不算数，不能当成只看说明。
 * 不管值是什么、也不管是不是别的参数的值：认错了也只是多查。
 */
export function mayTurnHelpOff(args: readonly string[]): boolean {
  return args.some((arg) => HELP_WITH_VALUE_RE.test(arg));
}

/**
 * `gh help …` 从不执行后面的命令。`--help`、`-h`、`--version` 只有单独写才算：
 * 后面跟着别名时，gh 会真的执行那个别名。
 */
export function isRootHelpOrVersion(args: readonly string[]): boolean {
  if (args[0] === "help") return true;
  return args.length === 1 && (args[0] === "--help" || args[0] === "-h" || args[0] === "--version");
}

export function scanArgsWithDoubleDash(
  args: readonly string[],
  onPositional: (arg: string) => void,
  onArg: (index: number, arg: string) => number,
): void {
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; ) {
    const arg = args[i];
    if (arg === undefined) break;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      i += 1;
    } else if (afterDoubleDash) {
      onPositional(arg);
      i += 1;
    } else {
      i = onArg(i, arg);
    }
  }
}

export type PositionalUrlRepoMode = "none" | "single" | "all";

const HTTP_URL_RE = /^https?:\/\//iu;

export function partitionPositionalUrlRepos(
  positionals: readonly string[],
  mode: PositionalUrlRepoMode,
): { readonly overrideRepos: readonly string[]; readonly auxiliaryRepos: readonly string[] } {
  const urls = positionals.filter((pos) => HTTP_URL_RE.test(pos.trim()));
  if (urls.length === 0) return { overrideRepos: [], auxiliaryRepos: [] };
  if (mode === "single" && positionals.length === 1 && urls.length === 1) {
    return { overrideRepos: urls, auxiliaryRepos: [] };
  }
  if (mode === "all" && positionals.length > 0 && urls.length === positionals.length) {
    return { overrideRepos: urls, auxiliaryRepos: [] };
  }
  return { overrideRepos: [], auxiliaryRepos: urls };
}

export function scanLeadingGhFlags(
  args: readonly string[],
  start: number,
  rawRepos: string[],
):
  | { readonly ok: true; readonly index: number; readonly sawHelp: boolean }
  | { readonly ok: false; readonly badFlag: string } {
  let i = start;
  let sawHelp = false;
  while (i < args.length) {
    const arg = args[i];
    if (arg === undefined) return { ok: true, index: args.length, sawHelp };
    // gh 找子命令时，前面的 `-h` 会把下一个词当成它的值吞掉：`gh -h pr list` 执行的可能是叫 list 的别名。
    if (arg === "-h" && i < args.length - 1) return { ok: false, badFlag: arg };
    if (arg === "-h" || arg === "--help") {
      sawHelp = true;
      i += 1;
      continue;
    }
    const repo = matchValueFlag(args, i, ["--repo"], ["R"]);
    if (repo !== null) {
      rawRepos.push(repo.value);
      i = repo.nextIndex;
      continue;
    }
    if (arg.startsWith("-")) return { ok: false, badFlag: arg };
    return { ok: true, index: i, sawHelp };
  }
  return { ok: true, index: args.length, sawHelp };
}
