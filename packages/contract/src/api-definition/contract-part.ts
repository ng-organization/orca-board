import type { AnyContractRouter, AnySchema } from "@orpc/contract";

declare const registryMarker: unique symbol;

export interface ContractPartRegistry {
  readonly [registryMarker]?: never;
}

export interface ContractPart {
  readonly contract: Readonly<Record<string, AnyContractRouter>>;
  readonly commonSchemas?: Readonly<Record<string, { readonly schema: AnySchema }>>;
  readonly cliAliases?: Readonly<Record<string, readonly (readonly string[])[]>>;
  readonly cliSummaryKeys?: Readonly<Record<string, string>>;
  readonly values?: Readonly<Record<string, unknown>>;
}

export interface ContractPartModule {
  readonly file: string;
  readonly module: unknown;
}

export function defineContractPart<const Part extends ContractPart>(part: Part): Part {
  return part;
}
