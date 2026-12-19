import {
  LaunchAgentOutputSchema,
  LaunchTerminalNameSchema,
  type AnyContractRouter,
  type BearerToken,
  type LaunchAgentInput,
  type LaunchAgentOutput,
  type LaunchableProvider,
} from "@orca-board/contract";
import {
  formatBuiltinCommandHelp,
  invalidOptionFailure,
} from "../api-definition/arg-router.ts";
import {
  callParsedContractProcedure,
  type CliFetchFn,
} from "../shared/client.ts";
import {
  CLI_DETAIL_I18N_KEYS,
  buildCliFailure,
  defaultCliTranslator,
  type CliFailure,
  type CliTranslator,
} from "../shared/messages.ts";

export type RunCommandArgsResult =
  | { readonly ok: true; readonly help: true }
  | {
      readonly ok: true;
      readonly help: false;
      readonly provider: LaunchableProvider;
      readonly providerArgs: readonly string[];
      readonly machine?: string;
      readonly cwd?: string;
      readonly name?: string;
      readonly hookBackendUrl?: string;
      readonly isWorkerRole: boolean;
      readonly urlOverride?: string;
      readonly orcaHomeOverride?: string;
    }
  | { readonly ok: false; readonly failure: CliFailure };

export interface ExecuteRunCommandOptions {
  readonly router: AnyContractRouter;
  readonly apiBaseUrl: string;
  readonly token: BearerToken;
  readonly contractVersion: string;
  readonly fetchImpl?: CliFetchFn;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly defaultCwd: string;
  readonly provider: LaunchableProvider;
  readonly providerArgs: readonly string[];
  readonly machine?: string;
  readonly cwd?: string;
  readonly name?: string;
  readonly hookBackendUrl?: string;
  readonly isWorkerRole: boolean;
  readonly translator?: CliTranslator;
}

interface ParsedRunOptions {
  machine?: string;
  cwd?: string;
  name?: string;
  hookBackendUrl?: string;
  isWorkerRole: boolean;
  urlOverride?: string;
  orcaHomeOverride?: string;
}

const VALUE_FLAG_SET = new Set([
  "--on",
  "--cwd",
  "--name",
  "--hook-url",
  "--url",
  "--orca-home",
]);

function mapProviderArg(raw: string): LaunchableProvider | null {
  if (raw === "claude" || raw === "claude_code") return "claude_code";
  if (raw === "agy") return "agy";
  return null;
}

function assignRunOptionValue(
  flag: string,
  value: string,
  opts: ParsedRunOptions,
  translator?: CliTranslator,
): CliFailure | null {
  if (flag === "--on") { opts.machine = value; return null; }
  if (flag === "--cwd") { opts.cwd = value; return null; }
  if (flag === "--hook-url") { opts.hookBackendUrl = value; return null; }
  if (flag === "--url") { opts.urlOverride = value; return null; }
  if (flag === "--orca-home") { opts.orcaHomeOverride = value; return null; }
  const parsedName = LaunchTerminalNameSchema.safeParse(value);
  if (!parsedName.success) {
    return invalidOptionFailure("name", "invalid_terminal_name", translator);
  }
  opts.name = parsedName.data;
  return null;
}

function consumeLeadingRunFlag(
  args: readonly string[],
  idx: number,
  opts: ParsedRunOptions,
  translator?: CliTranslator,
):
  | { readonly kind: "help" }
  | { readonly kind: "consumed"; readonly step: number }
  | { readonly kind: "error"; readonly failure: CliFailure } {
  const token = args[idx] ?? "";
  if (token === "-h" || token === "--help") return { kind: "help" };
  if (token === "--worker") {
    opts.isWorkerRole = true;
    return { kind: "consumed", step: 1 };
  }
  if (!VALUE_FLAG_SET.has(token)) {
    return { kind: "error", failure: invalidOptionFailure(token, "unknown_option", translator) };
  }
  const val = args[idx + 1];
  if (val === undefined || val.length === 0 || val.startsWith("-")) {
    return { kind: "error", failure: invalidOptionFailure(token.slice(2), "missing_value", translator) };
  }
  const err = assignRunOptionValue(token, val, opts, translator);
  return err !== null ? { kind: "error", failure: err } : { kind: "consumed", step: 2 };
}

function buildParsedProviderResult(
  token: string,
  tail: readonly string[],
  opts: ParsedRunOptions,
  translator?: CliTranslator,
): RunCommandArgsResult {
  const provider = mapProviderArg(token);
  if (provider === null) {
    return {
      ok: false,
      failure: buildCliFailure({
        code: "LAUNCH_PROVIDER_UNSUPPORTED",
        params: { provider: token },
        retryable: false,
        aiHint: "fix_input",
        ...(translator !== undefined ? { translator } : {}),
      }),
    };
  }
  return {
    ok: true,
    help: false,
    provider,
    providerArgs: tail[0] === "--" ? tail.slice(1) : tail,
    ...opts,
  };
}

export function parseRunCommandArgs(
  args: readonly string[],
  translator?: CliTranslator,
): RunCommandArgsResult {
  const opts: ParsedRunOptions = { isWorkerRole: false };
  let idx = 0;
  while (idx < args.length) {
    const token = args[idx];
    if (token === undefined) break;
    if (!token.startsWith("-")) {
      return buildParsedProviderResult(token, args.slice(idx + 1), opts, translator);
    }
    const flagRes = consumeLeadingRunFlag(args, idx, opts, translator);
    if (flagRes.kind === "help") return { ok: true, help: true };
    if (flagRes.kind === "error") return { ok: false, failure: flagRes.failure };
    idx += flagRes.step;
  }
  return { ok: false, failure: invalidOptionFailure("provider", "missing_provider", translator) };
}

export async function executeRunCommand(
  options: ExecuteRunCommandOptions,
): Promise<
  | { readonly ok: true; readonly output: LaunchAgentOutput }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const effectiveCwd =
    options.cwd ??
    (options.machine === undefined || options.machine === "m1"
      ? options.defaultCwd
      : undefined);
  const input: LaunchAgentInput = {
    provider: options.provider,
    args: [...options.providerArgs],
    isWorkerRole: options.isWorkerRole,
    ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
    ...(options.machine !== undefined ? { machine: options.machine } : {}),
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.hookBackendUrl !== undefined
      ? { hookBackendUrl: options.hookBackendUrl }
      : {}),
  };
  const res = await callParsedContractProcedure(
    {
      router: options.router,
      apiBaseUrl: options.apiBaseUrl,
      token: options.token,
      contractVersion: options.contractVersion,
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.translator !== undefined ? { translator: options.translator } : {}),
    },
    ["agents", "launch"],
    input,
    LaunchAgentOutputSchema,
  );
  return res.ok ? { ok: true, output: res.data } : res;
}

export function formatRunHelp(
  contractVersion: string,
  translator: CliTranslator = defaultCliTranslator,
): string {
  return formatBuiltinCommandHelp(
    "run [options] <claude|agy> [--] [args...]",
    CLI_DETAIL_I18N_KEYS.COMMAND_RUN_SUMMARY,
    [
      `  --on <machine>     ${translator(CLI_DETAIL_I18N_KEYS.OPTION_RUN_ON)}`,
      `  --cwd <dir>        ${translator(CLI_DETAIL_I18N_KEYS.OPTION_RUN_CWD)}`,
      `  --name <name>      ${translator(CLI_DETAIL_I18N_KEYS.OPTION_RUN_NAME)}`,
      `  --hook-url <url>   ${translator(CLI_DETAIL_I18N_KEYS.OPTION_RUN_HOOK_URL)}`,
      `  --worker           ${translator(CLI_DETAIL_I18N_KEYS.OPTION_RUN_WORKER)}`,
      `  --url <url>        ${translator(CLI_DETAIL_I18N_KEYS.OPTION_URL)}`,
      `  --orca-home <dir>  ${translator(CLI_DETAIL_I18N_KEYS.OPTION_ORCA_HOME)}`,
    ],
    contractVersion,
    translator,
  );
}
