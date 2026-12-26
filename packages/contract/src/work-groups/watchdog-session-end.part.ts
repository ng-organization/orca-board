import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";

const WatchdogSessionEndReasonSchema = z.enum([
  "prompt_input_exit",
  "logout",
  "clear",
  "resume",
  "other",
]);

const RecordWatchdogSessionEndInputSchema = z.strictObject({
  terminalId: z.string().min(1).max(200).optional(),
  reason: WatchdogSessionEndReasonSchema,
});

const RecordWatchdogSessionEndOutputSchema = z.strictObject({
  recorded: z.boolean(),
});

const recordWatchdogSessionEndProcedure = defineProcedure({
  method: "POST",
  path: "/watchdog/session-end",
  summary: "Record a terminal SessionEnd hook reason for unexpected-exit detection",
  description:
    "Endpoint called by the owner or AI SessionEnd hooks (self-only for agents) so patrol can distinguish owner-initiated exits or continuations (prompt_input_exit, logout, clear, resume) from unexpected crashes.",
  tags: ["watchdog"],
  access: { auth: "bearer", allowedIdentities: ["owner", "standalone_agent", "role"] },
  scope: { owner: "all", role: "self_only", standaloneAgent: "self_only" },
  cli: { exposeToAiCli: false, exposeToOwnerCli: false },
})
  .input(RecordWatchdogSessionEndInputSchema)
  .output(RecordWatchdogSessionEndOutputSchema);

export const part = defineContractPart({
  contract: { watchdog: { sessionEnd: recordWatchdogSessionEndProcedure } },
  values: {
    WatchdogSessionEndReasonSchema,
    RecordWatchdogSessionEndInputSchema,
    RecordWatchdogSessionEndOutputSchema,
  },
});

declare module "../api-definition/contract-part.ts" {
  interface ContractPartRegistry {
    readonly "work-groups/watchdog-session-end": typeof part;
  }
}
