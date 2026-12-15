import { z } from "zod";
import { defineProcedure } from "../api-definition/procedure.ts";
import {
  MACHINE_UNREACHABLE_ERROR,
  TERMINAL_NOT_FOUND_ERROR,
} from "../conversation/conversation-errors.ts";
import { IsoTimestampSchema, TerminalIdSchema } from "../shared/identifiers.ts";

export const PinTerminalInputSchema = z.strictObject({
  terminalId: TerminalIdSchema,
  pinned: z.boolean(),
});
export type PinTerminalInput = z.infer<typeof PinTerminalInputSchema>;

export const PinTerminalOutputSchema = z.strictObject({
  terminalId: TerminalIdSchema,
  pinnedAt: IsoTimestampSchema.nullable(),
});
export type PinTerminalOutput = z.infer<typeof PinTerminalOutputSchema>;

export const pinTerminalProcedure = defineProcedure({
  method: "POST",
  path: "/terminals/{terminalId}/pin",
  summary: "Pin or unpin an agent or plain terminal via its orca.pinned terminal label",
  description:
    "Owner-only endpoint that writes a decimal millisecond timestamp to (when pinned=true, preserving any existing valid timestamp) or clears (when pinned=false) the orca.pinned label on the underlying herdr-core terminal, reconciles board state immediately, and returns { terminalId, pinnedAt }.",
  tags: ["terminals"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .errors({
    ...TERMINAL_NOT_FOUND_ERROR,
    ...MACHINE_UNREACHABLE_ERROR,
  })
  .input(PinTerminalInputSchema)
  .output(PinTerminalOutputSchema);
