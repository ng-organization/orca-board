import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { IsoTimestampSchema, TerminalIdSchema } from "../shared/identifiers.ts";
import { AgentWaitingOnSchema } from "../shared/vocabulary.ts";

const WatchdogEvidenceSchema = z.strictObject({
  screenTailLines: z.array(z.string()),
  /** Why the screen could not be read; null when it was. */
  screenError: z.string().nullable(),
  silentMinutes: z.number().int().nonnegative(),
  cpuActive: z.boolean(),
  cpuSummary: z.string().min(1),
  /** What the board knows, the AI's own descriptions of its running background tasks, or the name of a known waiting command. */
  waitingOn: z
    .union([
      AgentWaitingOnSchema,
      z.strictObject({ kind: z.literal("command"), command: z.string().min(1) }),
      z.strictObject({ kind: z.literal("background"), tasks: z.array(z.string().min(1)).min(1) }),
    ])
    .nullable(),
  /** Set for a Claude terminal parked on background commands whose processes could be counted: how many the screen says, how many are running. */
  backgroundShells: z.strictObject({ onScreen: z.number().int().nonnegative(), alive: z.number().int().nonnegative() }).nullable(),
});

const InspectedTerminalSchema = z.strictObject({
  terminalId: TerminalIdSchema,
  address: z.string().min(1),
  name: z.string(),
  role: z.string().nullable(),
  aiProgram: z.string().min(1),
  verdict: z.enum(["healthy", "stuck"]),
  reasonKind: z
    .enum(["quota_prompt", "trust_prompt", "approval_prompt", "terminal_error", "unexpected_exit", "silent_timeout", "lost_background_wait"])
    .nullable(),
  actionKind: z.enum(["none", "auto_quota_relaunch", "auto_trust_confirm", "escalate_parent", "wake_self", "push_owner"]),
  /** Reason, action and last output time; null when healthy. To act once per event, remember every key already acted on, not just the latest. */
  eventKey: z.string().min(1).nullable(),
  /** True when the finding should be acted on only if the next round still reports it. */
  confirmNextRound: z.boolean(),
  evidence: WatchdogEvidenceSchema,
});

const InspectWatchdogOutputSchema = z.strictObject({
  scannedAt: IsoTimestampSchema,
  stallMinutes: z.number().int().positive(),
  terminals: z.array(InspectedTerminalSchema),
  /** Machines and terminals that could not be judged; empty only when nothing was left out. */
  notInspected: z.array(z.strictObject({ kind: z.enum(["machine", "terminal"]), name: z.string().min(1), reason: z.string().min(1) })),
});

const inspectWatchdogProcedure = defineProcedure({
  method: "GET",
  path: "/watchdog/inspect",
  summary: "Judge whether each AI terminal is stuck, with evidence",
  description:
    "Owner-only endpoint judging every AI terminal herdr-core lists, finished ones included, whatever its group, role or project. Read-only: it never types into, presses keys in or stops a terminal. A screen or process tree that cannot be read is reported in the evidence, and machines or terminals that could not be judged are listed under notInspected; if the terminal list itself cannot be read, the call fails instead of returning an empty list.",
  tags: ["watchdog"],
  access: { auth: "bearer", allowedIdentities: ["owner"] },
  cli: { exposeToAiCli: false, exposeToOwnerCli: true },
}).output(InspectWatchdogOutputSchema);

export const part = defineContractPart({
  contract: { watchdog: { inspect: inspectWatchdogProcedure } },
  cliSummaryKeys: { "watchdog.inspect": "cli_watchdog.help.command.inspect" },
  values: { InspectWatchdogOutputSchema },
});

declare module "../api-definition/contract-part.ts" {
  interface ContractPartRegistry {
    readonly "work-groups/watchdog-inspect": typeof part;
  }
}
