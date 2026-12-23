import { formatBuiltinCommandHelp } from "../api-definition/arg-router.ts";
import { ASKPASS_I18N_KEYS } from "../shared/askpass-i18n-keys.ts";
import { defaultCliTranslator, type CliTranslator } from "../shared/messages.ts";
import type { AskpassCommandResult } from "./askpass-failure.ts";
import { runWithAskpass, type AskpassRunOptions } from "./askpass-run.ts";

const DEFAULT_SUDO_PATH = "/usr/bin/sudo";

export interface ExecuteSudoCommandOptions extends AskpassRunOptions {
  /** Code-level seam only: never read from the environment, options or PATH. */
  readonly sudoPath?: string;
}

/** `orca sudo --reason <text> -- <command> [args...]`: one approval per password prompt, no cached ticket. */
export function executeSudoCommand(options: ExecuteSudoCommandOptions): Promise<AskpassCommandResult> {
  return runWithAskpass(options, ({ argv }, env) => ({
    program: "sudo",
    file: options.sudoPath ?? DEFAULT_SUDO_PATH,
    args: ["-A", "-k", "--", ...argv],
    env: (scriptPath) => ({ ...env, SUDO_ASKPASS: scriptPath }),
  }));
}

export function formatSudoHelp(contractVersion: string, translator: CliTranslator = defaultCliTranslator): string {
  return formatBuiltinCommandHelp(
    "sudo --reason <text> -- <command> [args...]",
    ASKPASS_I18N_KEYS.COMMAND_SUDO_SUMMARY,
    [`  --reason <text>    ${translator(ASKPASS_I18N_KEYS.OPTION_ASKPASS_REASON)}`],
    contractVersion,
    translator,
  );
}
