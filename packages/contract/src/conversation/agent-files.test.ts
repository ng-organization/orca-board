import { expect, it } from "vitest";
import {
  AGENT_FILES_DEFAULT_LIMIT,
  AGENT_FILES_MAX_LIMIT,
  AGENT_FILES_PATH_MAX_LENGTH,
  AGENT_FILES_QUERY_MAX_LENGTH,
  AgentFileEntrySchema,
  AgentFilesUnavailableReasonSchema,
  ListAgentFilesInputSchema,
  ListAgentFilesOutputSchema,
  contract,
  listAgentFilesProcedure,
} from "../index.ts";

it("registers owner-only access and exposeToAiCli=false on contract.agents.listFiles with expected errors", () => {
  expect(contract.agents.listFiles).toBe(listAgentFilesProcedure);
  expect(listAgentFilesProcedure["~orpc"].meta).toEqual({
    access: { auth: "bearer", allowedIdentities: ["owner"] },
    cli: { exposeToAiCli: false },
  });
  expect(listAgentFilesProcedure["~orpc"].route).toMatchObject({
    method: "GET",
    path: "/agents/{agentId}/files",
  });
  const errorKeys = Object.keys(listAgentFilesProcedure["~orpc"].errorMap);
  expect(errorKeys).toEqual(
    expect.arrayContaining([
      "AGENT_NOT_FOUND",
      "MACHINE_UNREACHABLE",
      "AGENT_FILES_UNAVAILABLE",
    ]),
  );
  expect(AGENT_FILES_DEFAULT_LIMIT).toBeGreaterThanOrEqual(1);
  expect(AGENT_FILES_DEFAULT_LIMIT).toBeLessThanOrEqual(AGENT_FILES_MAX_LIMIT);
  expect(AGENT_FILES_MAX_LIMIT).toBeLessThanOrEqual(200);
});

it("validates ListAgentFilesInputSchema bounds and strict fields", () => {
  expect(ListAgentFilesInputSchema.safeParse({ agentId: "m1:t1" }).success).toBe(true);
  expect(
    ListAgentFilesInputSchema.safeParse({
      agentId: "m1:t1",
      query: "composer",
      limit: AGENT_FILES_MAX_LIMIT,
      refresh: true,
    }).success,
  ).toBe(true);
  expect(
    ListAgentFilesInputSchema.safeParse({ agentId: "m1:t1", query: "" }).success,
  ).toBe(true);
  expect(
    ListAgentFilesInputSchema.safeParse({ agentId: "m1:t1", limit: 0 }).success,
  ).toBe(false);
  expect(
    ListAgentFilesInputSchema.safeParse({
      agentId: "m1:t1",
      limit: AGENT_FILES_MAX_LIMIT + 1,
    }).success,
  ).toBe(false);
  expect(
    ListAgentFilesInputSchema.safeParse({
      agentId: "m1:t1",
      query: "q".repeat(AGENT_FILES_QUERY_MAX_LENGTH + 1),
    }).success,
  ).toBe(false);
  expect(
    ListAgentFilesInputSchema.safeParse({ agentId: "m1:t1", extra: 1 }).success,
  ).toBe(false);
});

it("validates ListAgentFilesOutputSchema bounds and unavailable reasons", () => {
  expect(
    ListAgentFilesOutputSchema.safeParse({
      root: "/repo/app",
      files: [{ path: "src/index.ts" }],
      truncated: false,
      indexTruncated: false,
      fetchedAt: "2026-12-11T10:00:00.000Z",
    }).success,
  ).toBe(true);
  expect(
    AgentFileEntrySchema.safeParse({ path: "a".repeat(AGENT_FILES_PATH_MAX_LENGTH + 1) }).success,
  ).toBe(false);
  const tooMany = [...Array(AGENT_FILES_MAX_LIMIT + 1).keys()].map((i) => ({
    path: `file-${String(i)}.ts`,
  }));
  expect(
    ListAgentFilesOutputSchema.safeParse({
      root: "/repo/app",
      files: tooMany,
      truncated: true,
      indexTruncated: false,
      fetchedAt: "2026-12-11T10:00:00.000Z",
    }).success,
  ).toBe(false);
  expect(AgentFilesUnavailableReasonSchema.safeParse("not_in_git_repo").success).toBe(true);
  expect(AgentFilesUnavailableReasonSchema.safeParse("git_not_found").success).toBe(true);
  expect(AgentFilesUnavailableReasonSchema.safeParse("git_timed_out").success).toBe(true);
  expect(AgentFilesUnavailableReasonSchema.safeParse("unreadable_git_output").success).toBe(true);
});
