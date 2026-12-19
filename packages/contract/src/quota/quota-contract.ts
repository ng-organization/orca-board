import { defineProcedure } from "../api-definition/procedure.ts";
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
  .input(ListQuotaInputSchema)
  .output(ListQuotaOutputSchema);
