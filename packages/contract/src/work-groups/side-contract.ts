import { defineProcedure } from "../api-definition/procedure.ts";
import { StartSideTaskInputSchema, StartSideTaskOutputSchema } from "./side-schemas.ts";

export const startSideTaskProcedure = defineProcedure({
  method: "POST",
  path: "/side/start",
  summary: "Start a one-off layer-1 side task terminal without creating a work group",
  description:
    "Starts a layer-1 non-spawning side task role (such as researcher, side_reviewer, or prototyper) after enforcing vendor-difference rules, binding configured account wrappers, defaulting the conclusion file under the server state directory, and tagging the terminal with group=side.",
  tags: ["side"],
  access: { auth: "bearer", allowedIdentities: ["owner", "role"] },
  cli: { exposeToAiCli: false },
})
  .input(StartSideTaskInputSchema)
  .output(StartSideTaskOutputSchema);

export const SIDE_COMMON_SCHEMAS = {
  StartSideTaskInput: { schema: StartSideTaskInputSchema },
  StartSideTaskOutput: { schema: StartSideTaskOutputSchema },
} as const;
