import { AGENT_NOT_FOUND_ERROR } from "../api-definition/errors.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import {
  GetAgentQuotaInputSchema,
  GetAgentQuotaOutputSchema,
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

export const getAgentQuotaProcedure = defineProcedure({
  method: "GET",
  path: "/quota/agents/{agentId}",
  summary: "Resolve account quota windows for a specific agent",
  description:
    "Owner-only endpoint sharing QuotaService's cache and single-flight execution to attribute an agent terminal to its provider account (via orca.account mapping or local process tree PID match, never guessing global active). Selects third-party model pools when applicable and sets hasHighUsage when either selected measured window is >= 80%. Never returns email addresses or aliases.",
  tags: ["quota"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .errors(AGENT_NOT_FOUND_ERROR)
  .input(GetAgentQuotaInputSchema)
  .output(GetAgentQuotaOutputSchema);
