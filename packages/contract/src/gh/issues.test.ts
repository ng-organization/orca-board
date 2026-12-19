import { expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  GetIssueInputSchema,
  GetIssueOutputSchema,
  ISSUE_GROUP_KEYS,
  ListIssuesInputSchema,
  ListIssuesOutputSchema,
  contract,
  getIssueProcedure,
  listIssuesProcedure,
} from "../index.ts";

const REPO_PROJECT_ID = "repo:0123456789abcdef0123456789abcdef";

function makeIssue(number: number) {
  return {
    number,
    title: `Issue ${String(number)}`,
    url: `https://github.com/acme/widgets/issues/${String(number)}`,
    labels: ["bug"],
    updatedAt: "2026-12-10T08:00:00Z",
    closedAt: null,
    pullRequests: [
      {
        number: 100 + number,
        url: `https://github.com/acme/widgets/pull/${String(100 + number)}`,
        isDraft: false,
      },
    ],
    workGroups: [
      {
        name: `wk-${String(number)}`,
        agents: [{ id: "m1:t1", status: "waiting" as const }],
      },
    ],
  };
}

it("exports valid owner-only issues.list and issues.get procedures", () => {
  expect(contract.issues.get).toBe(getIssueProcedure);
  expect(contract.issues.list).toBe(listIssuesProcedure);
  expect(CONTRACT_VERSION).toMatch(/^v1-[0-9a-f]{16}$/u);
  expect(listIssuesProcedure["~orpc"].route.method).toBe("GET");
  expect(listIssuesProcedure["~orpc"].route.path).toBe("/projects/{projectId}/issues");
  expect(getIssueProcedure["~orpc"].route.method).toBe("GET");
  expect(getIssueProcedure["~orpc"].route.path).toBe("/projects/{projectId}/issues/{number}");
  expect(listIssuesProcedure["~orpc"].meta).toEqual({
    access: { auth: "bearer", allowedIdentities: ["owner"] },
    cli: { exposeToAiCli: false },
  });
  expect(getIssueProcedure["~orpc"].meta).toEqual({
    access: { auth: "bearer", allowedIdentities: ["owner"] },
    cli: { exposeToAiCli: false },
  });
});

it("validates ListIssuesInputSchema and GetIssueInputSchema", () => {
  expect(ListIssuesInputSchema.safeParse({ projectId: REPO_PROJECT_ID }).success).toBe(true);
  expect(ListIssuesInputSchema.safeParse({ projectId: "other" }).success).toBe(true);
  expect(ListIssuesInputSchema.safeParse({ projectId: "not-a-project" }).success).toBe(false);

  expect(GetIssueInputSchema.safeParse({ projectId: REPO_PROJECT_ID, number: 426 }).success).toBe(
    true,
  );
  expect(GetIssueInputSchema.safeParse({ projectId: REPO_PROJECT_ID, number: 0 }).success).toBe(
    false,
  );
  expect(GetIssueInputSchema.safeParse({ projectId: REPO_PROJECT_ID, number: 1.5 }).success).toBe(
    false,
  );
});

it("enforces fixed five-group order and uniqueness in ListIssuesOutputSchema", () => {
  const validGroups = ISSUE_GROUP_KEYS.map((key, idx) => ({
    key,
    issues: idx === 0 ? [makeIssue(1)] : [],
  }));
  expect(
    ListIssuesOutputSchema.safeParse({
      projectId: REPO_PROJECT_ID,
      groups: validGroups,
      truncated: false,
    }).success,
  ).toBe(true);
  expect(
    ListIssuesOutputSchema.safeParse({
      projectId: REPO_PROJECT_ID,
      groups: validGroups,
      truncated: true,
    }).success,
  ).toBe(true);
  expect(
    ListIssuesOutputSchema.safeParse({
      projectId: REPO_PROJECT_ID,
      groups: validGroups,
    }).success,
  ).toBe(false);

  const swappedGroups = [validGroups[1], validGroups[0], validGroups[2], validGroups[3], validGroups[4]];
  expect(
    ListIssuesOutputSchema.safeParse({
      projectId: REPO_PROJECT_ID,
      groups: swappedGroups,
      truncated: false,
    }).success,
  ).toBe(false);

  const duplicatedIssueGroups = ISSUE_GROUP_KEYS.map((key, idx) => ({
    key,
    issues: idx <= 1 ? [makeIssue(1)] : [],
  }));
  expect(
    ListIssuesOutputSchema.safeParse({
      projectId: REPO_PROJECT_ID,
      groups: duplicatedIssueGroups,
      truncated: false,
    }).success,
  ).toBe(false);
});

it("validates GetIssueOutputSchema with body and comments", () => {
  const detail = {
    ...makeIssue(4),
    body: "## Summary\n\nRaw markdown.",
    comments: [
      {
        author: "reviewer",
        createdAt: "2026-12-10T09:00:00Z",
        body: "Looks good.",
      },
    ],
  };
  expect(GetIssueOutputSchema.safeParse(detail).success).toBe(true);
});
