import { AskpassError } from "./askpass-failure.ts";

const MAX_REASON_CHARACTERS = 500;

export interface ReasonedCommand {
  readonly reason: string;
  /** Everything after the first `--`, untouched; never empty. */
  readonly argv: readonly [string, ...string[]];
}

/** Parses `--reason <text> -- <command> [args...]`; no other option is accepted. */
export function parseReasonedCommand(args: readonly string[]): ReasonedCommand {
  const separator = args.indexOf("--");
  const options = separator === -1 ? args : args.slice(0, separator);
  let reason = "";
  for (let index = 0; index < options.length; index += 2) {
    const option = options[index] ?? "";
    if (option !== "--reason") throw new AskpassError("unknown_option", { option });
    reason = options[index + 1] ?? "";
  }
  if (reason.trim().length === 0) throw new AskpassError("missing_reason");
  if (Array.from(reason).length > MAX_REASON_CHARACTERS) throw new AskpassError("reason_too_long");
  const [command, ...rest] = separator === -1 ? [] : args.slice(separator + 1);
  if (command === undefined || command.length === 0) throw new AskpassError("missing_command");
  return { reason, argv: [command, ...rest] };
}
