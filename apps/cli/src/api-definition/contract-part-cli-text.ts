import type { AnyContractRouter } from "@orca-board/contract";
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import type { PlainTextKey } from "../shared/messages.ts";

type CommandAliases = Readonly<Record<string, readonly (readonly string[])[]>>;

/** The CLI side of a contract part, as found in `contractParts`. */
interface PartWithCliText {
  readonly contract: AnyContractRouter;
  readonly cliAliases?: CommandAliases;
  readonly cliSummaryKeys?: Readonly<Record<string, string>>;
}

type PartsWithCliText = Readonly<Record<string, PartWithCliText>>;

export function isPlainTextKey(key: string): key is PlainTextKey {
  return [zhCnMessages, enMessages].every((messages) => Object.hasOwn(messages, key) && typeof Reflect.get(messages, key) === "string");
}

/** A part may only name its own procedures (the contract package checks that), so entries never override each other. */
export function collectPartAliases(parts: PartsWithCliText): CommandAliases {
  return Object.fromEntries(Object.values(parts).flatMap((part) => Object.entries(part.cliAliases ?? {})));
}

/**
 * Procedure key path -> dictionary key. A key missing from either dictionary is left out, so help shows the
 * procedure's own summary instead of breaking; a test keeps such keys from being merged.
 */
export function collectPartSummaryKeys(parts: PartsWithCliText): Readonly<Record<string, PlainTextKey>> {
  const collected: Record<string, PlainTextKey> = {};
  for (const part of Object.values(parts)) {
    for (const [keyPath, key] of Object.entries(part.cliSummaryKeys ?? {})) {
      if (isPlainTextKey(key)) collected[keyPath] = key;
    }
  }
  return collected;
}
