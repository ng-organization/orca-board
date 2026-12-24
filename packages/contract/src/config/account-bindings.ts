import { z } from "zod";
import type { QuotaProvider } from "../quota/quota-schemas.ts";
import { LOCAL_MACHINE_CODE } from "../shared/identifiers.ts";
import { TargetMachineSchema, type AiProgramEntry } from "./ai-programs.ts";
import { AccountAliasSchema, normalizeRoleAccountAliases, type RoleEntry } from "./roles.ts";

export const ACCOUNT_SWAP_ADAPTERS = [
  "cswap",
  "agy_swap",
  "custom",
  "default",
] as const;
export const AccountSwapAdapterSchema = z.enum(ACCOUNT_SWAP_ADAPTERS);
export type AccountSwapAdapter = z.infer<typeof AccountSwapAdapterSchema>;

const NO_WHITESPACE_OR_CONTROL = (value: string): boolean =>
  !/[\s\p{Cc}]/u.test(value);

const AGY_NO_FAILOVER_FLAG = "--no-failover";

const AccountRefSchema = z
  .string()
  .min(1, "accountRef must not be empty")
  .max(128)
  .refine(
    NO_WHITESPACE_OR_CONTROL,
    "accountRef must not contain whitespace or control characters",
  );

const AdapterCommandSchema = z
  .string()
  .min(1, "command must not be empty")
  .max(200)
  .refine(
    NO_WHITESPACE_OR_CONTROL,
    "command must not contain whitespace or control characters",
  );

function isAgyStrategyFlag(arg: string): boolean {
  const eqIdx = arg.indexOf("=");
  const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
  return flag.length >= 4 && "--strategy".startsWith(flag);
}

function validateBindingExtraArgs(
  adapter: AccountSwapAdapter,
  extraArgs: readonly string[] | undefined,
  ctx: z.RefinementCtx,
): void {
  if (extraArgs === undefined) {
    return;
  }
  for (const arg of extraArgs) {
    if (arg === "--") {
      ctx.addIssue({
        code: "custom",
        path: ["extraArgs"],
        message: 'extraArgs must not contain "--" (reserved as wrapper argument separator)',
      });
      return;
    }
    if (adapter === "agy_swap" && isAgyStrategyFlag(arg)) {
      ctx.addIssue({
        code: "custom",
        path: ["extraArgs"],
        message: 'adapter "agy_swap" forbids "--strategy" (or its prefix abbreviations) in extraArgs (failover is disabled by orca-board)',
      });
      return;
    }
  }
}

export const AccountBindingEntrySchema = z
  .strictObject({
    machineId: TargetMachineSchema,
    accountAlias: AccountAliasSchema,
    adapter: AccountSwapAdapterSchema,
    accountRef: AccountRefSchema.optional(),
    command: AdapterCommandSchema.optional(),
    extraArgs: z.array(z.string()).max(64).optional(),
    lendable: z.boolean().optional(),
  })
  .superRefine((entry, ctx) => {
    if (
      (entry.adapter === "cswap" || entry.adapter === "agy_swap") &&
      entry.accountRef === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["accountRef"],
        message: `adapter "${entry.adapter}" requires a non-empty accountRef`,
      });
    }
    if (entry.adapter === "custom" && entry.command === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["command"],
        message: 'adapter "custom" requires a non-empty command',
      });
    }
    if (entry.adapter === "default" && entry.accountRef !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["accountRef"],
        message: 'adapter "default" must not specify accountRef',
      });
    }
    validateBindingExtraArgs(entry.adapter, entry.extraArgs, ctx);
  });
export type AccountBindingEntry = z.infer<typeof AccountBindingEntrySchema>;

export const AccountBindingTableSchema = z
  .array(AccountBindingEntrySchema)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      const key = `${entry.machineId}\0${entry.accountAlias}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: `duplicate account binding for (machineId="${entry.machineId}", accountAlias="${entry.accountAlias}")`,
        });
      }
      seen.add(key);
    }
  });
export type AccountBindingTable = z.infer<typeof AccountBindingTableSchema>;

/**
 * Returns whether `machineId` refers to the local master machine (`"m1"` or `localCoreId`).
 */
export function isLocalMachineBindingKey(
  machineId: string,
  localCoreId: string | null | undefined,
): boolean {
  return (
    machineId === LOCAL_MACHINE_CODE ||
    (localCoreId !== undefined &&
      localCoreId !== null &&
      localCoreId.length > 0 &&
      machineId === localCoreId)
  );
}

/**
 * Returns whether a binding's `machineId` matches `targetMachineCoreId`, treating
 * `"m1"` and `localCoreId` as equivalent keys when targeting the local master machine.
 */
export function bindingMatchesTargetMachine(
  bindingMachineId: string,
  targetMachineCoreId: string,
  localCoreId: string | null | undefined,
): boolean {
  if (isLocalMachineBindingKey(targetMachineCoreId, localCoreId)) {
    return isLocalMachineBindingKey(bindingMachineId, localCoreId);
  }
  return bindingMachineId === targetMachineCoreId;
}

/**
 * Unified lookup for an account binding on `targetMachineCoreId`, treating `"m1"`
 * and `localCoreId` as equivalent machine keys on the local master host.
 */
export function resolveAccountBindingForMachine(
  bindings: readonly AccountBindingEntry[],
  targetMachineCoreId: string,
  localCoreId: string | null | undefined,
  accountAlias: string | undefined,
): AccountBindingEntry | null {
  if (accountAlias === undefined) {
    return null;
  }
  return (
    bindings.find(
      (entry) =>
        entry.accountAlias === accountAlias &&
        bindingMatchesTargetMachine(
          entry.machineId,
          targetMachineCoreId,
          localCoreId,
        ),
    ) ?? null
  );
}

/**
 * Maps an account binding swap adapter to its quota provider domain.
 * Only `cswap` and `agy_swap` participate in numeric account ID alignment.
 */
export function resolveQuotaProviderForBindingAdapter(
  adapter: AccountSwapAdapter,
): QuotaProvider | null {
  if (adapter === "cswap") return "claude_code";
  if (adapter === "agy_swap") return "agy";
  return null;
}

/**
 * Checks whether an account binding adapter is compatible with an AI program.
 */
export function isAccountBindingCompatibleWithProgram(
  binding: Pick<AccountBindingEntry, "adapter">,
  program: Pick<AiProgramEntry, "mode" | "adapter">,
): boolean {
  if (binding.adapter === "cswap") {
    return program.adapter === "builtin:claude_code";
  }
  if (binding.adapter === "agy_swap") {
    return program.adapter === "builtin:agy";
  }
  if (program.mode === "gemini_app") {
    return binding.adapter === "default";
  }
  return true;
}

export interface ResolveAccountBindingInput {
  readonly bindings: AccountBindingTable;
  readonly machineId: string;
  readonly accountAlias?: string | undefined;
  readonly localCoreId?: string | null | undefined;
  readonly machineDisplayName?: string | undefined;
}

/**
 * Resolves the account binding matching the stable `(machineId, accountAlias)` pair.
 * `machineDisplayName` is intentionally ignored so machine renames never break bindings.
 */
export function resolveAccountBinding(
  input: ResolveAccountBindingInput,
): AccountBindingEntry | null {
  return resolveAccountBindingForMachine(
    input.bindings,
    input.machineId,
    input.localCoreId,
    input.accountAlias,
  );
}

export interface WrapCommandWithAccountBindingInput {
  readonly bindings: AccountBindingTable;
  readonly machineId: string;
  readonly accountAlias?: string | undefined;
  readonly localCoreId?: string | null | undefined;
  readonly machineDisplayName?: string | undefined;
  readonly innerCommand: string;
  readonly innerArgs: readonly string[];
  readonly swapToolAvailable?: boolean | undefined;
}

export interface WrappedAccountCommand {
  readonly argv: readonly string[];
  readonly usedDefaultAccount: boolean;
}

function defaultAccountArgv(
  innerCommand: string,
  innerArgs: readonly string[],
): WrappedAccountCommand {
  return {
    argv: [innerCommand, ...innerArgs],
    usedDefaultAccount: true,
  };
}

/**
 * Wraps an AI command invocation as pure argv using the matched account swap adapter,
 * or falls back to the raw `[innerCommand, ...innerArgs]` with `usedDefaultAccount: true`.
 * Throws rather than let a swap tool drop an `innerCommand` it does not start itself.
 */
export function wrapCommandWithAccountBinding(
  input: WrapCommandWithAccountBindingInput,
): WrappedAccountCommand {
  if (input.swapToolAvailable === false) {
    return defaultAccountArgv(input.innerCommand, input.innerArgs);
  }
  const binding = resolveAccountBinding(input);
  if (binding === null || binding.adapter === "default") {
    return defaultAccountArgv(input.innerCommand, input.innerArgs);
  }
  const extraArgs = binding.extraArgs ?? [];
  if (binding.adapter === "custom") {
    if (binding.command === undefined) {
      return defaultAccountArgv(input.innerCommand, input.innerArgs);
    }
    return {
      argv: [binding.command, ...extraArgs, "--", input.innerCommand, ...input.innerArgs],
      usedDefaultAccount: false,
    };
  }
  const dropped = describeDroppedWord(binding, input.innerCommand, "The command");
  if (dropped !== null) throw new Error(`${dropped.message} ${dropped.hint}`);
  if (binding.accountRef === undefined) {
    return defaultAccountArgv(input.innerCommand, input.innerArgs);
  }
  const command =
    binding.command ?? (binding.adapter === "cswap" ? "cswap" : "agy-swap");
  if (binding.adapter === "agy_swap") {
    const filteredExtraArgs = extraArgs.filter((arg) => arg !== AGY_NO_FAILOVER_FLAG);
    return {
      argv: [
        command,
        "run",
        binding.accountRef,
        AGY_NO_FAILOVER_FLAG,
        ...filteredExtraArgs,
        "--",
        ...input.innerArgs,
      ],
      usedDefaultAccount: false,
    };
  }
  return {
    argv: [command, "run", binding.accountRef, ...extraArgs, "--", ...input.innerArgs],
    usedDefaultAccount: false,
  };
}

/** These two tools take only the arguments after "--" and start their own program. */
const SWAP_TOOL_PROGRAMS = { cswap: "claude", agy_swap: "agy" } as const;

export interface AccountCommandProblem {
  readonly key: "command" | "model_check_command";
  readonly message: string;
  readonly hint: string;
}

/** Why the swap tool of `binding` would silently drop the first word of a command, or `null` when nothing is lost. */
function describeDroppedWord(
  binding: Pick<AccountBindingEntry, "adapter" | "accountAlias">, first: string, setting: string,
): Pick<AccountCommandProblem, "message" | "hint"> | null {
  const { adapter, accountAlias: alias } = binding;
  if (adapter !== "cswap" && adapter !== "agy_swap") return null;
  const runs = SWAP_TOOL_PROGRAMS[adapter];
  const word = first.split("/").at(-1) ?? first;
  if (word === runs) return null;
  return {
    message: `${setting} starts with "${word}", but account "${alias}" is switched by ${adapter}, which starts "${runs}" itself and drops that word.`,
    hint: `Start ${setting} with "${runs}", or bind account "${alias}" with adapter = "custom".`,
  };
}

/**
 * The AI program commands whose first word a swap tool of the role's accounts would drop, borrowable accounts
 * included. The one judgement for loading the config, checking models, starting roles and relaunching; the caller
 * picks which bindings count.
 */
export function findAccountCommandProblems(
  program: Pick<AiProgramEntry, "id" | "mode" | "adapter" | "command" | "modelCheckCommand">,
  role: Pick<RoleEntry, "accountAlias" | "allowBorrowExpiring">,
  bindings: readonly AccountBindingEntry[],
): readonly AccountCommandProblem[] {
  const own = normalizeRoleAccountAliases(role.accountAlias);
  // A role without an account of its own never picks one, so it never borrows either.
  const borrows = own.length > 0 && role.allowBorrowExpiring === true;
  const inReach = bindings.filter((entry) =>
    (own.includes(entry.accountAlias) || (borrows && entry.lendable === true)) && isAccountBindingCompatibleWithProgram(entry, program));
  const commands = [["model_check_command", program.modelCheckCommand], ["command", program.command]] as const;
  return commands.flatMap(([key, command]) => {
    const first = command?.[0];
    if (first === undefined) return [];
    for (const binding of inReach) {
      const dropped = describeDroppedWord(binding, first, `[ai_programs.${program.id}] ${key}`);
      if (dropped !== null) return [{ key, ...dropped }];
    }
    return [];
  });
}
