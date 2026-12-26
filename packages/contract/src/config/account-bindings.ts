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

export function resolveQuotaProviderForBindingAdapter(
  adapter: AccountSwapAdapter,
): QuotaProvider | null {
  if (adapter === "cswap") return "claude_code";
  if (adapter === "agy_swap") return "agy";
  return null;
}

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

const SWAP_TOOL_PROGRAMS = { cswap: "claude", agy_swap: "agy" } as const;

export interface AccountCommandProblem { readonly key: "command" | "model_check_command"; readonly message: string; readonly hint: string }

function describeDroppedWord(binding: AccountBindingEntry, first: string, setting: string): Omit<AccountCommandProblem, "key"> | null {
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

export function findAccountCommandProblems(
  program: Pick<AiProgramEntry, "id" | "mode" | "adapter" | "command" | "modelCheckCommand">,
  role: Pick<RoleEntry, "accountAlias" | "allowBorrowExpiring">, bindings: readonly AccountBindingEntry[],
): readonly AccountCommandProblem[] {
  const own = normalizeRoleAccountAliases(role.accountAlias);
  const borrows = own.length > 0 && role.allowBorrowExpiring === true;
  const inReach = bindings.filter((entry) => (own.includes(entry.accountAlias) || (borrows && entry.lendable === true)) && isAccountBindingCompatibleWithProgram(entry, program));
  return ([["model_check_command", program.modelCheckCommand], ["command", program.command]] as const).flatMap(([key, command]) => {
    const first = command?.[0];
    if (first === undefined) return [];
    const dropped = inReach.map((binding) => describeDroppedWord(binding, first, `[ai_programs.${program.id}] ${key}`)).find((found) => found !== null);
    return dropped === undefined ? [] : [{ key, ...dropped }];
  });
}
