import type {
  InferContractRouterInputs,
  InferContractRouterOutputs,
} from "@orpc/contract";
import { RATE_LIMITED_ERROR } from "../api-definition/errors.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { computeContractVersion } from "../api-definition/version.ts";
import {
  ListQuotaInputSchema,
  ListQuotaOutputSchema,
} from "./quota-schemas.ts";

export const listQuotaProcedure = defineProcedure({
  method: "GET",
  path: "/quota",
  summary: "List AI provider account quota usage windows",
  description:
    "Owner-only endpoint returning 5-hour and 7-day quota usage windows grouped by AI provider. Accounts are identified strictly by account number or owner-configured short name (never email addresses). Supports optional refresh=true subject to the minimum manual refresh interval; individual provider or account lookup errors are reported inline without failing other providers.",
  tags: ["quota"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .errors({
    ...RATE_LIMITED_ERROR,
  })
  .input(ListQuotaInputSchema)
  .output(ListQuotaOutputSchema);

/**
 * AI provider account quota sub-contract (#769 / #738).
 * Mounted by `apps/server` under the shared API prefix.
 */
export const quotaContract = {
  quota: {
    list: listQuotaProcedure,
  },
} as const;

export type QuotaContract = typeof quotaContract;
export type QuotaContractInputs = InferContractRouterInputs<QuotaContract>;
export type QuotaContractOutputs = InferContractRouterOutputs<QuotaContract>;

export const QUOTA_CONTRACT_VERSION = computeContractVersion(quotaContract);
