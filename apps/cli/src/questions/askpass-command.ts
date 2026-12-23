import { formatBuiltinCommandHelp } from "../api-definition/arg-router.ts";
import { defaultCliTranslator, type CliTranslator } from "../shared/messages.ts";
import { ASKPASS_I18N_KEYS } from "./askpass-i18n-keys.ts";
import { AskpassError, type AskpassCommandResult } from "./askpass-failure.ts";
import { runWithAskpass, type AskpassRunOptions } from "./askpass-run.ts";
import { assertUnlockOnlyUsage } from "./askpass-usage.ts";

interface ExecuteAskpassCommandOptions extends AskpassRunOptions {
  /** Code-level seams only: never read from the environment, options or PATH. */
  readonly sshAddPath?: string;
  readonly sshKeygenPath?: string;
}

/** `orca askpass --reason <text> -- ssh-add|ssh-keygen [args...]`: unlocks local private keys only. */
export function executeAskpassCommand(options: ExecuteAskpassCommandOptions): Promise<AskpassCommandResult> {
  const toolPaths = {
    "ssh-add": options.sshAddPath ?? "/usr/bin/ssh-add",
    "ssh-keygen": options.sshKeygenPath ?? "/usr/bin/ssh-keygen",
  } as const;
  return runWithAskpass(options, ({ argv: [program, ...args] }, env) => {
    if (program !== "ssh-add" && program !== "ssh-keygen") {
      throw new AskpassError("unsupported_program", { program });
    }
    assertUnlockOnlyUsage(program, args);
    // The tool sets SSH_ASKPASS_PROMPT itself; an inherited value would turn every prompt into a confirmation.
    const toolEnv = { ...env, SSH_ASKPASS_PROMPT: undefined };
    return {
      program,
      file: toolPaths[program],
      args,
      env: (scriptPath) => ({ ...toolEnv, SSH_ASKPASS: scriptPath, SSH_ASKPASS_REQUIRE: "force" }),
    };
  });
}

export function formatAskpassHelp(contractVersion: string, translator: CliTranslator = defaultCliTranslator): string {
  return formatBuiltinCommandHelp(
    "askpass --reason <text> -- <ssh-add|ssh-keygen> [args...]",
    ASKPASS_I18N_KEYS.COMMAND_ASKPASS_SUMMARY,
    [`  --reason <text>    ${translator(ASKPASS_I18N_KEYS.OPTION_ASKPASS_REASON)}`],
    contractVersion,
    translator,
  );
}
