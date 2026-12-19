import { z } from "zod";
import { defineProcedure } from "../api-definition/procedure.ts";
import { IsoTimestampSchema } from "../shared/identifiers.ts";
import { GithubUnavailableReasonSchema } from "../shared/vocabulary.ts";

export const CI_MAX_COMPLETED_RUNS = 10;

export const CI_RUN_CONCLUSIONS = [
  "success",
  "failure",
  "cancelled",
  "other",
] as const;
export const CiRunConclusionSchema = z.enum(CI_RUN_CONCLUSIONS);
export type CiRunConclusion = z.infer<typeof CiRunConclusionSchema>;

export const CI_RUNNER_KINDS = [
  "self_hosted",
  "github_hosted",
  "unassigned",
  "unknown",
] as const;
export const CiRunnerKindSchema = z.enum(CI_RUNNER_KINDS);
export type CiRunnerKind = z.infer<typeof CiRunnerKindSchema>;

export const CiProjectIdSchema = z.string().min(1).max(128);
export type CiProjectId = z.infer<typeof CiProjectIdSchema>;

export const CiJobSchema = z.strictObject({
  id: z.number().int().nonnegative(),
  name: z.string().min(1).max(500),
  status: z.string().min(1).max(100),
  runnerKind: CiRunnerKindSchema,
  runnerName: z.string().min(1).max(256).nullable(),
  htmlUrl: z.url(),
});
export type CiJob = z.infer<typeof CiJobSchema>;

const CiRunBaseFields = {
  id: z.number().int().nonnegative(),
  workflowName: z.string().min(1).max(500).nullable(),
  branch: z.string().max(500),
  event: z.string().min(1).max(100),
  startedAt: IsoTimestampSchema,
  htmlUrl: z.url(),
} as const;

export const CiActiveRunSchema = z.strictObject({
  ...CiRunBaseFields,
  jobs: z.array(CiJobSchema),
  jobsError: GithubUnavailableReasonSchema.nullable(),
});
export type CiActiveRun = z.infer<typeof CiActiveRunSchema>;

export const CiCompletedRunSchema = z.strictObject({
  ...CiRunBaseFields,
  conclusion: CiRunConclusionSchema,
});
export type CiCompletedRun = z.infer<typeof CiCompletedRunSchema>;

export const CiRunnerSchema = z.strictObject({
  name: z.string().min(1).max(256),
  online: z.boolean(),
  busy: z.boolean(),
  labels: z.array(z.string().min(1).max(256)),
});
export type CiRunner = z.infer<typeof CiRunnerSchema>;

export const CiProjectRunnersSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("available"),
    items: z.array(CiRunnerSchema),
  }),
  z.strictObject({
    status: z.literal("unavailable"),
    reason: GithubUnavailableReasonSchema,
  }),
]);
export type CiProjectRunners = z.infer<typeof CiProjectRunnersSchema>;

export const CiProjectSchema = z.strictObject({
  projectId: CiProjectIdSchema,
  projectName: z.string().min(1).max(200),
  owner: z.string().min(1).max(200),
  repo: z.string().min(1).max(200),
  queued: z.array(CiActiveRunSchema),
  inProgress: z.array(CiActiveRunSchema),
  completed: z.array(CiCompletedRunSchema).max(CI_MAX_COMPLETED_RUNS),
  runners: CiProjectRunnersSchema,
  error: GithubUnavailableReasonSchema.nullable(),
});
export type CiProject = z.infer<typeof CiProjectSchema>;

export const ListCiInputSchema = z.strictObject({
  projectId: CiProjectIdSchema.optional(),
});
export type ListCiInput = z.infer<typeof ListCiInputSchema>;

export const ListCiOutputSchema = z.strictObject({
  projects: z.array(CiProjectSchema),
});
export type ListCiOutput = z.infer<typeof ListCiOutputSchema>;

export const listCiProcedure = defineProcedure({
  method: "GET",
  path: "/ci",
  summary: "List GitHub Actions runs and self-hosted runners by project",
  description:
    "Owner-only endpoint returning queued, in-progress, and up to 10 most recent completed GitHub Actions runs plus self-hosted runner status for GitHub repository projects on the board. Non-GitHub projects (local directories or non-GitHub remotes) are omitted from the result. Jobs are fetched only for queued and in-progress runs, never for completed runs. Errors while reading a single project's runs or runners are reported inline on that project without failing other projects. Returns 400 INVALID_INPUT (field=projectId) when an unknown projectId filter is requested, and 503 BACKEND_UNAVAILABLE when the CI service is not configured.",
  tags: ["ci"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .input(ListCiInputSchema)
  .output(ListCiOutputSchema);


