import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { MachineCodeSchema } from "../shared/identifiers.ts";
import {
  MACHINE_LOAD_REASONS,
  MachineLoadSnapshotSchema,
  type MachineOverviewEntry,
} from "./machine-load-verdict.ts";

const MachineOverviewEntrySchema = z.strictObject({
  machineCode: MachineCodeSchema,
  /** A real name, which is why this endpoint is never exposed to the AI CLI. */
  machineLabel: z.string().nullable(),
  isLocal: z.boolean(),
  load: MachineLoadSnapshotSchema,
  verdict: z.strictObject({
    state: z.enum(["busy", "idle", "unknown"]),
    reasons: z.array(z.enum(MACHINE_LOAD_REASONS)).readonly(),
  }),
}) satisfies z.ZodType<MachineOverviewEntry>;

const MachineOverviewSchema = z.strictObject({ machines: z.array(MachineOverviewEntrySchema) });

const machineOverviewProcedure = defineProcedure({
  method: "GET",
  path: "/machine-overview",
  summary: "Show how busy the local machine and every registered one are",
  description:
    "Owner-only endpoint listing the local machine first and then every registered one by machine code, connected or not, each with its load snapshot and a busy, idle or unknown verdict with reasons. Machines are probed only when this is called; a figure that could not be read is null.",
  tags: ["workGroups"],
  access: { auth: "bearer", allowedIdentities: ["owner"] },
  // The root help of `orca` also lists owner commands to AIs, so neither switch may be on.
  cli: { exposeToAiCli: false, exposeToOwnerCli: false },
}).output(MachineOverviewSchema);

export const part = defineContractPart({
  contract: { workGroups: { machineOverview: machineOverviewProcedure } },
  commonSchemas: { MachineOverview: { schema: MachineOverviewSchema } },
  values: { MachineOverviewSchema },
});

declare module "../api-definition/contract-part.ts" {
  interface ContractPartRegistry {
    readonly "work-groups/machine-overview": typeof part;
  }
}
