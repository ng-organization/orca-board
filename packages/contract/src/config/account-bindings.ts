import { z } from "zod";
import { TargetMachineSchema } from "./ai-programs.ts";
import { AccountAliasSchema } from "./roles.ts";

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

export const AccountBindingEntrySchema = z
  .strictObject({
    machineId: TargetMachineSchema,
    accountAlias: AccountAliasSchema,
    adapter: AccountSwapAdapterSchema,
    accountRef: AccountRefSchema.optional(),
    command: AdapterCommandSchema.optional(),
    extraArgs: z.array(z.string()).max(64).optional(),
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

export interface ResolveAccountBindingInput {
  readonly bindings: AccountBindingTable;
  readonly machineId: string;
  readonly accountAlias?: string | undefined;
  readonly machineDisplayName?: string | undefined;
}

/**
 * Resolves the account binding matching the stable `(machineId, accountAlias)` pair.
 * `machineDisplayName` is intentionally ignored so machine renames never break bindings.
 */
export function resolveAccountBinding(
  input: ResolveAccountBindingInput,
): AccountBindingEntry | null {
  if (input.accountAlias === undefined) {
    return null;
  }
  return (
    input.bindings.find(
      (entry) =>
        entry.machineId === input.machineId &&
        entry.accountAlias === input.accountAlias,
    ) ?? null
  );
}

export interface WrapCommandWithAccountBindingInput {
  readonly bindings: AccountBindingTable;
  readonly machineId: string;
  readonly accountAlias?: string | undefined;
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
  if (binding.accountRef === undefined) {
    return defaultAccountArgv(input.innerCommand, input.innerArgs);
  }
  const command =
    binding.command ?? (binding.adapter === "cswap" ? "cswap" : "agy-swap");
  return {
    argv: [command, "run", binding.accountRef, ...extraArgs, "--", ...input.innerArgs],
    usedDefaultAccount: false,
  };
}
