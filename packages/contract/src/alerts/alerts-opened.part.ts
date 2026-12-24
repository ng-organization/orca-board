import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { AgentIdSchema, IsoTimestampSchema } from "../shared/identifiers.ts";
import { ServiceWorkerVersionSchema } from "./alerts-contract.ts";

const ALERT_OPENED_ROUTES = ["url", "message", "pickup"] as const;
const AlertOpenedRouteSchema = z.enum(ALERT_OPENED_ROUTES);

const ReportAlertOpenedInputSchema = z.strictObject({
  agentId: AgentIdSchema,
  route: AlertOpenedRouteSchema,
  swVersion: ServiceWorkerVersionSchema,
});

const ReportAlertOpenedOutputSchema = z.strictObject({
  ok: z.boolean(),
  recorded: z.boolean(),
  serverTime: IsoTimestampSchema,
});

const reportAlertOpenedProcedure = defineProcedure({
  method: "POST",
  path: "/alerts/opened",
  summary: "Record which AI conversation was opened from a phone alert",
  description:
    "Owner-only endpoint recording the target AI identifier, navigation delivery route (url, message, or pickup), and active Service Worker version when an alert opens a conversation, without accepting or storing alert title or body.",
  tags: ["alerts"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .input(ReportAlertOpenedInputSchema)
  .output(ReportAlertOpenedOutputSchema);

export const part = defineContractPart({
  contract: {
    alerts: {
      reportOpened: reportAlertOpenedProcedure,
    },
  },
  commonSchemas: {
    ReportAlertOpenedInput: { schema: ReportAlertOpenedInputSchema },
    ReportAlertOpenedOutput: { schema: ReportAlertOpenedOutputSchema },
  },
  values: {
    ALERT_OPENED_ROUTES,
    AlertOpenedRouteSchema,
    ReportAlertOpenedInputSchema,
    ReportAlertOpenedOutputSchema,
  },
});

declare module "../api-definition/contract-part.ts" {
  interface ContractPartRegistry {
    readonly "alerts/alerts-opened": typeof part;
  }
}
