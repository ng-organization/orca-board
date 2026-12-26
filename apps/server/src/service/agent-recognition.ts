import { basename } from "node:path";
import {
  AgentProviderSchema,
  type AgentProvider,
} from "@orca-board/contract";
import type { KnownCommandRule } from "../adapters/config-schema.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";

const SHELL_EXECUTABLES: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "fish", "dash", "ash", "ksh", "csh", "tcsh",
  "nu", "elvish", "pwsh", "powershell", "powershell.exe", "cmd", "cmd.exe",
]);

interface RunnerSpec {
  readonly valueFlags?: ReadonlySet<string>;
  readonly subcommands?: ReadonlySet<string>;
  readonly skipEnvAssignments?: boolean;
  readonly skipLeadingDuration?: boolean;
}

const NODE_LIKE_SPEC: RunnerSpec = {
  valueFlags: new Set(["-r", "--require", "--import", "-e", "--eval", "-p", "--print", "-C", "--conditions", "--loader", "--env-file", "--tsconfig"]),
};

const RUNNER_SPECS: Readonly<Record<string, RunnerSpec>> = {
  env: { valueFlags: new Set(["-u", "--unset", "-C", "--chdir", "-P", "-S", "--split-string"]), skipEnvAssignments: true },
  timeout: { valueFlags: new Set(["-k", "--kill-after", "-s", "--signal"]), skipLeadingDuration: true },
  nice: { valueFlags: new Set(["-n", "--adjustment"]) },
  nohup: {},
  pnpm: { valueFlags: new Set(["-F", "--filter", "--filter-prod", "-C", "--dir", "--reporter", "--loglevel", "--config", "--store-dir"]), subcommands: new Set(["exec", "dlx", "run"]) },
  pnpx: { valueFlags: new Set(["-p", "--package", "-C", "--dir"]) },
  npm: { valueFlags: new Set(["--prefix", "-C", "-w", "--workspace", "--loglevel", "--registry", "--cache", "--userconfig"]), subcommands: new Set(["exec", "run"]) },
  npx: { valueFlags: new Set(["-p", "--package", "-c", "--call", "--prefix", "--cache"]) },
  bun: { valueFlags: new Set(["--cwd", "-F", "--filter", "-c", "--config", "-e", "--eval", "--env-file", "-r", "--preload"]), subcommands: new Set(["x", "run", "exec"]) },
  bunx: { valueFlags: new Set(["--cwd", "-p", "--package"]) },
  node: NODE_LIKE_SPEC,
  nodejs: NODE_LIKE_SPEC,
  tsx: NODE_LIKE_SPEC,
  "ts-node": NODE_LIKE_SPEC,
  deno: { valueFlags: new Set(["-c", "--config", "--import-map", "--env-file", "-e", "--eval"]), subcommands: new Set(["run", "exec"]) },
  python: { valueFlags: new Set(["-c", "-W", "-X"]) },
  python3: { valueFlags: new Set(["-c", "-W", "-X"]) },
  uv: { valueFlags: new Set(["--directory", "--project", "--python", "--with", "--from", "--index", "--cache-dir"]), subcommands: new Set(["run"]) },
  uvx: { valueFlags: new Set(["--from", "--with", "--python", "--index"]) },
};

const DEFAULT_KNOWN_COMMANDS: readonly KnownCommandRule[] = [
  {
    provider: "claude_code",
    names: ["claude", "claude-code"],
    argv_patterns: ["@anthropic-ai/claude-code", "claude-code", "claude"],
  },
  {
    provider: "agy",
    names: ["agy", "antigravity", "agy-swap"],
    argv_patterns: ["antigravity", "antigravity-cli", "agy-swap", "agy"],
  },
  {
    provider: "codex",
    names: ["codex"],
    argv_patterns: ["@openai/codex", "codex"],
  },
];

const APP_TO_PROVIDER: Readonly<Record<string, AgentProvider>> = {
  "claude-code": "claude_code",
  claude: "claude_code",
  claude_code: "claude_code",
  antigravity: "agy",
  "antigravity-cli": "agy",
  agy: "agy",
  codex: "codex",
};

function normalizeExecutableName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const withoutLoginDash = trimmed.startsWith("-") ? trimmed.slice(1) : trimmed;
  return basename(withoutLoginDash.replaceAll("\\", "/")).toLowerCase();
}

function isShellCommandFlag(arg: string): boolean {
  return /^-[A-Za-z]*c[A-Za-z]*$/u.test(arg) || arg === "/c" || arg === "/C";
}

export function isInteractiveBareShell(
  processName: string,
  argv: readonly string[],
): boolean {
  if (!SHELL_EXECUTABLES.has(normalizeExecutableName(processName))) {
    return false;
  }
  const rest = argv.slice(1);
  if (rest.length === 0) return true;
  for (const arg of rest) {
    if (isShellCommandFlag(arg)) return false;
    // A positional non-flag argument to a shell is a script file, not a bare interactive shell
    if (!arg.startsWith("-")) return false;
  }
  return true;
}

function mapStatusAppToProvider(app: string | undefined): AgentProvider | null {
  if (app === undefined) return null;
  const key = app.trim().toLowerCase();
  return key.length > 0 ? (APP_TO_PROVIDER[key] ?? null) : null;
}

function matchExactCommandToken(
  token: string,
  rules: readonly KnownCommandRule[],
): AgentProvider | null {
  const cleaned = token.trim().replace(/^['"]|['"]$/gu, "");
  if (cleaned.length === 0) return null;
  const lower = cleaned.toLowerCase();
  const base = normalizeExecutableName(cleaned);
  for (const rule of rules) {
    if (rule.names.some((name) => name.toLowerCase() === base)) {
      return rule.provider;
    }
    const patterns = rule.argv_patterns ?? rule.names;
    for (const pattern of patterns) {
      const lp = pattern.toLowerCase();
      if (base === lp || lower === lp || lower.endsWith(`/${lp}`)) {
        return rule.provider;
      }
    }
  }
  return null;
}

function tokenizeShellLine(commandLine: string): string[] {
  const rawTokens = commandLine.trim().split(/\s+/u).map((tok) => tok.replace(/^['"]|['"]$/gu, ""));
  let start = 0;
  while (start < rawTokens.length) {
    const tok = rawTokens[start] ?? "";
    if (tok.length === 0 || tok === "exec" || /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tok)) {
      start += 1;
      continue;
    }
    break;
  }
  return rawTokens.slice(start).filter((tok) => tok.length > 0);
}

function isSkippableRunnerPositional(
  arg: string,
  spec: RunnerSpec,
  state: { skippedDuration: boolean; skippedSubcommand: boolean },
): boolean {
  if (spec.skipEnvAssignments === true && /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(arg)) return true;
  if (spec.skipLeadingDuration === true && !state.skippedDuration && /^\d+(?:\.\d+)?[smhd]?$/iu.test(arg)) {
    state.skippedDuration = true;
    return true;
  }
  if (!state.skippedSubcommand && spec.subcommands?.has(arg) === true) {
    state.skippedSubcommand = true;
    return true;
  }
  return false;
}

function findNextCommandIndex(
  argv: readonly string[],
  headIdx: number,
  spec: RunnerSpec,
): number | null {
  let flagsEnded = false;
  const state = { skippedDuration: false, skippedSubcommand: false };
  for (let i = headIdx + 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined || arg.length === 0) continue;
    if (!flagsEnded && arg === "--") { flagsEnded = true; continue; }
    if (!flagsEnded && arg.startsWith("-")) {
      if (!arg.includes("=") && spec.valueFlags?.has(arg) === true) i += 1;
      continue;
    }
    if (isSkippableRunnerPositional(arg, spec, state)) continue;
    return i;
  }
  return null;
}

function matchShellWrapperArgv(
  argv: readonly string[],
  headIdx: number,
  rules: readonly KnownCommandRule[],
  allowNestedLine: boolean,
): AgentProvider | null {
  for (let i = headIdx + 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (isShellCommandFlag(arg)) {
      const cmdLine = argv[i + 1];
      if (cmdLine === undefined || !allowNestedLine) return null;
      return matchArgvChain(tokenizeShellLine(cmdLine), rules, false);
    }
    if (!arg.startsWith("-")) {
      return matchExactCommandToken(arg, rules);
    }
  }
  return null;
}

function matchArgvChain(
  argv: readonly string[],
  rules: readonly KnownCommandRule[],
  allowNestedLine: boolean,
): AgentProvider | null {
  let idx = 0;
  for (let depth = 0; depth < 8 && idx < argv.length; depth += 1) {
    const token = argv[idx];
    if (token === undefined) return null;
    const direct = matchExactCommandToken(token, rules);
    if (direct !== null) return direct;
    const name = normalizeExecutableName(token);
    if (SHELL_EXECUTABLES.has(name)) {
      return matchShellWrapperArgv(argv, idx, rules, allowNestedLine);
    }
    const spec = RUNNER_SPECS[name];
    if (spec === undefined) return null;
    const nextIdx = findNextCommandIndex(argv, idx, spec);
    if (nextIdx === null) return null;
    idx = nextIdx;
  }
  return null;
}

function matchCommandRules(
  processName: string | null,
  argv: readonly string[],
  rules: readonly KnownCommandRule[],
): AgentProvider | null {
  if (processName !== null) {
    const directName = matchExactCommandToken(processName, rules);
    if (directName !== null) return directName;
  }
  return matchArgvChain(argv, rules, true);
}

function recognizeFromLabels(
  labels: Readonly<Record<string, string>>,
): AgentProvider | null {
  const explicitProvider = labels["orca.provider"];
  if (explicitProvider !== undefined) {
    const parsed = AgentProviderSchema.safeParse(explicitProvider);
    return parsed.success ? parsed.data : "other";
  }
  const role = labels["orca.role"];
  if ((role !== undefined && role !== "base") || labels["orca.agent"] !== undefined) {
    return "other";
  }
  return null;
}

export interface RecognizeAgentInput {
  readonly terminal: HerdrTerminal;
  readonly persistedProvider: AgentProvider | null;
  readonly extraCommands?: readonly KnownCommandRule[];
}

function recognizeFinishedProvider(
  terminal: HerdrTerminal,
  persistedProvider: AgentProvider | null,
  rules: readonly KnownCommandRule[],
): AgentProvider | null {
  if (persistedProvider !== null) return persistedProvider;
  return (
    recognizeFromLabels(terminal.labels) ??
    matchCommandRules(terminal.template ?? null, terminal.argv, rules)
  );
}

function recognizeLiveProvider(
  terminal: HerdrTerminal,
  persistedProvider: AgentProvider | null,
  rules: readonly KnownCommandRule[],
): AgentProvider | null {
  const fromStatusApp = mapStatusAppToProvider(terminal.status?.app);
  if (fromStatusApp !== null) return fromStatusApp;

  if (
    terminal.foreground !== null &&
    terminal.foreground !== undefined &&
    isInteractiveBareShell(terminal.foreground.name, terminal.foreground.argv)
  ) {
    if (terminal.labels["orca.managed"] === "1" && terminal.reported) {
      return recognizeFromLabels(terminal.labels) ?? persistedProvider ?? "claude_code";
    }
    return null;
  }

  const fromLabels = recognizeFromLabels(terminal.labels);
  if (fromLabels !== null) return fromLabels;

  if (terminal.foreground !== null && terminal.foreground !== undefined) {
    const fromForeground = matchCommandRules(
      terminal.foreground.name,
      terminal.foreground.argv,
      rules,
    );
    if (fromForeground !== null) return fromForeground;
  }

  const fromLaunch = matchCommandRules(
    terminal.template ?? null,
    terminal.argv,
    rules,
  );
  return fromLaunch ?? persistedProvider;
}

export function isRecognizedAgentForeground(
  foreground: NonNullable<HerdrTerminal["foreground"]>,
  extraCommands?: readonly KnownCommandRule[],
): boolean {
  const rules =
    extraCommands !== undefined && extraCommands.length > 0
      ? [...extraCommands, ...DEFAULT_KNOWN_COMMANDS]
      : DEFAULT_KNOWN_COMMANDS;
  return matchCommandRules(foreground.name, foreground.argv, rules) !== null;
}

export function recognizeAgentProvider(
  input: RecognizeAgentInput,
): AgentProvider | null {
  const rules =
    input.extraCommands !== undefined && input.extraCommands.length > 0
      ? [...input.extraCommands, ...DEFAULT_KNOWN_COMMANDS]
      : DEFAULT_KNOWN_COMMANDS;
  return input.terminal.state === "finished"
    ? recognizeFinishedProvider(input.terminal, input.persistedProvider, rules)
    : recognizeLiveProvider(input.terminal, input.persistedProvider, rules);
}
