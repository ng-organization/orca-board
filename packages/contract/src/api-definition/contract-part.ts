import type { AnyContractRouter, AnySchema } from "@orpc/contract";

/** Not exported: only keeps the registry from being an empty interface. String-key lookups leave it out. */
declare const registryMarker: unique symbol;

/**
 * `<feature>/<name>` -> the type of that file's `part`. Every `*.part.ts` ends with its own line:
 *
 *   declare module "../api-definition/contract-part.ts" {
 *     interface ContractPartRegistry { "work-groups/demo": typeof part }
 *   }
 */
export interface ContractPartRegistry {
  readonly [registryMarker]?: never;
}

/** What one `packages/contract/src/<feature>/<name>.part.ts` may register. */
export interface ContractPart {
  readonly contract: Readonly<Record<string, AnyContractRouter>>;
  /** Named schemas for the generated API document, same shape as `CONTRACT_COMMON_SCHEMAS`. */
  readonly commonSchemas?: Readonly<Record<string, { readonly schema: AnySchema }>>;
  /** Procedure key path (`workGroups.start`) -> extra command paths. */
  readonly cliAliases?: Readonly<Record<string, readonly (readonly string[])[]>>;
  /** Procedure key path -> dictionary key of its help text. The contract package cannot see the dictionaries, so it is a plain string here. */
  readonly cliSummaryKeys?: Readonly<Record<string, string>>;
  /** Constants and schemas other packages read through `contractParts["<feature>/<name>"].values`. */
  readonly values?: Readonly<Record<string, unknown>>;
}

/** One file found by the `<feature>/<name>.part.ts` naming convention, before its content is checked. */
export interface ContractPartModule {
  readonly file: string;
  readonly module: unknown;
}

/** Returns its argument unchanged; it only checks the shape and keeps the exact type. */
export function defineContractPart<const Part extends ContractPart>(part: Part): Part {
  return part;
}
