import { expect, it } from "vitest";
import {
  CI_MAX_COMPLETED_RUNS,
  CI_RUNNER_KINDS,
  CI_RUN_CONCLUSIONS,
  CONTRACT_VERSION,
  GITHUB_UNAVAILABLE_REASONS,
  ListCiInputSchema,
  ListCiOutputSchema,
  contract,
  listCiProcedure,
} from "../index.ts";

function makeCompletedRun(id: number) {
  return {
    id,
    workflowName: "ci",
    branch: "main",
    event: "push",
    startedAt: "2026-12-10T08:00:00Z",
    htmlUrl: `https://github.com/example-org/demo-repo/actions/runs/${String(id)}`,
    conclusion: "success" as const,
  };
}

function makeSampleProject() {
  return {
    projectId: "p-demo",
    projectName: "Demo",
    owner: "example-org",
    repo: "demo-repo",
    queued: [],
    inProgress: [
      {
        id: 1,
        workflowName: "test",
        branch: "main",
        event: "pull_request",
        startedAt: "2026-12-10T09:00:00Z",
        htmlUrl: "https://github.com/example-org/demo-repo/actions/runs/1",
        jobs: [
          {
            id: 11,
            name: "unit",
            status: "in_progress",
            runnerKind: "self_hosted" as const,
            runnerName: "box-01",
            htmlUrl: "https://github.com/example-org/demo-repo/actions/runs/1/job/11",
          },
        ],
        jobsError: null,
      },
    ],
    completed: [...Array(CI_MAX_COMPLETED_RUNS).keys()].map((i) =>
      makeCompletedRun(i + 10),
    ),
    runners: {
      status: "available" as const,
      items: [{ name: "box-01", online: true, busy: true, labels: ["self-hosted", "linux"] }],
    },
    error: null,
  };
}

it("exports valid owner-only ci.list procedure metadata and deterministic version", () => {
  expect(contract.ci.list).toBe(listCiProcedure);
  expect(CONTRACT_VERSION).toMatch(/^v1-[0-9a-f]{16}$/u);
  expect(listCiProcedure["~orpc"].route.method).toBe("GET");
  expect(listCiProcedure["~orpc"].route.path).toBe("/ci");
  expect(listCiProcedure["~orpc"].meta).toEqual({
    access: { auth: "bearer", allowedIdentities: ["owner"] },
    cli: { exposeToAiCli: false },
  });
  expect(GITHUB_UNAVAILABLE_REASONS).toEqual([
    "gh_not_found",
    "not_logged_in",
    "no_access",
    "not_on_github",
    "timeout",
    "failed",
  ]);
  expect(CI_RUN_CONCLUSIONS).toEqual(["success", "failure", "cancelled", "other"]);
  expect(CI_RUNNER_KINDS).toEqual(["self_hosted", "github_hosted", "unassigned", "unknown"]);
});

it("validates ListCiInputSchema and rejects empty or unknown fields", () => {
  expect(ListCiInputSchema.safeParse({}).success).toBe(true);
  expect(ListCiInputSchema.safeParse({ projectId: "p-alpha" }).success).toBe(true);
  expect(ListCiInputSchema.safeParse({ projectId: "" }).success).toBe(false);
  expect(ListCiInputSchema.safeParse({ extra: true }).success).toBe(false);
});

it("validates ListCiOutputSchema and enforces completed run cap", () => {
  const sample = makeSampleProject();
  const errored = {
    projectId: "p-err",
    projectName: "Err",
    owner: "example-org",
    repo: "err-repo",
    queued: [
      {
        id: 2,
        workflowName: null,
        branch: "main",
        event: "push",
        startedAt: "2026-12-10T09:00:00Z",
        htmlUrl: "https://github.com/example-org/err-repo/actions/runs/2",
        jobs: [
          {
            id: 21,
            name: "mystery",
            status: "in_progress",
            runnerKind: "unknown" as const,
            runnerName: "mystery-box",
            htmlUrl: "https://github.com/example-org/err-repo/actions/runs/2/job/21",
          },
        ],
        jobsError: null,
      },
    ],
    inProgress: [],
    completed: [],
    runners: { status: "unavailable" as const, reason: "no_access" as const },
    error: "timeout" as const,
  };
  expect(ListCiOutputSchema.safeParse({ projects: [sample, errored] }).success).toBe(true);

  const tooManyCompleted = {
    projects: [
      {
        ...sample,
        completed: [...Array(CI_MAX_COMPLETED_RUNS + 1).keys()].map((i) =>
          makeCompletedRun(i + 100),
        ),
      },
    ],
  };
  expect(ListCiOutputSchema.safeParse(tooManyCompleted).success).toBe(false);
});
