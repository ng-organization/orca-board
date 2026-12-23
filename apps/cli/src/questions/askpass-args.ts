import type { AskpassCommand } from "@orca-board/host-runtime";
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

interface UsageOption {
  /** `true` takes any value, a string only that one; left out, the option takes no value. */
  readonly value?: true | string;
  readonly required?: true;
  readonly repeatable?: true;
}

interface ToolUsage {
  readonly options: Readonly<Record<string, UsageOption>>;
  readonly minFiles: number;
  readonly maxFiles: number;
}

/**
 * The only usages allowed through: all of them unlock an existing private key.
 * ssh-keygen and ssh-add read a refused prompt as an empty passphrase, so anything that
 * sets a passphrase (`-p`, generating a key, locking the agent) could store a key
 * unencrypted and still exit 0. Whatever is not listed is refused.
 */
const TOOL_USAGES: Readonly<Record<Exclude<AskpassCommand["program"], "sudo">, readonly ToolUsage[]>> = {
  "ssh-keygen": [
    {
      options: {
        "-Y": { value: "sign", required: true },
        "-f": { value: true, required: true },
        "-n": { value: true, required: true },
        "-O": { value: true, repeatable: true },
      },
      minFiles: 1,
      maxFiles: 1,
    },
    { options: { "-y": { required: true }, "-f": { value: true, required: true } }, minFiles: 0, maxFiles: 0 },
  ],
  "ssh-add": [
    { options: { "-t": { value: true }, "-c": {}, "-q": {}, "-v": {} }, minFiles: 0, maxFiles: Infinity },
  ],
};

function isPlainValue(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && !value.startsWith("-");
}

function acceptsValue(option: UsageOption, value: string | undefined): boolean {
  return isPlainValue(value) && (option.value === true || option.value === value);
}

function matchesUsage(usage: ToolUsage, args: readonly string[]): boolean {
  const seen = new Set<string>();
  let files = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (isPlainValue(arg)) {
      files += 1;
      continue;
    }
    // After the first file OpenSSH may stop reading options: `ssh-add key -t 1h` would add the key
    // without the limit shown on the approval card.
    if (files > 0) return false;
    const option = Object.hasOwn(usage.options, arg) ? usage.options[arg] : undefined;
    if (option === undefined || (seen.has(arg) && option.repeatable !== true)) return false;
    seen.add(arg);
    if (option.value === undefined) continue;
    index += 1;
    if (!acceptsValue(option, args[index])) return false;
  }
  const complete = Object.entries(usage.options).every(([name, option]) => option.required !== true || seen.has(name));
  return complete && files >= usage.minFiles && files <= usage.maxFiles;
}

export function assertUnlockOnlyUsage(program: keyof typeof TOOL_USAGES, args: readonly string[]): void {
  if (!TOOL_USAGES[program].some((usage) => matchesUsage(usage, args))) throw new AskpassError("unsupported_usage");
}
