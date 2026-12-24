import { describe, expect, it } from "vitest";
import {
  buildPrChecksArgv,
  buildPrMergeStateGraphqlArgv,
  classifyInspectGhFailure,
  computeRetryBackoffMs,
  evaluateMergePollState,
  extractFailedChecks,
  isHeadMismatchError,
  normalizeRetryAttempts,
  parseGhPrChecksJson,
  parseGraphqlMergeState,
  planPrMergeCommand,
  resolvePrNumber,
  type PullRequestMergeStateSnapshot,
} from "./github-merge-rules.ts";

const HEAD_SHA = "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d";

function makeSnapshot(overrides: Partial<PullRequestMergeStateSnapshot> = {}): PullRequestMergeStateSnapshot {
  return {
    remote: "github.com/acme/widgets",
    repoSlug: "acme/widgets",
    prNumber: 42,
    url: "https://github.com/acme/widgets/pull/42",
    state: "OPEN",
    headRefOid: HEAD_SHA,
    baseRefName: "main",
    requiresMergeQueue: false,
    isInMergeQueue: false,
    mergeQueueEntry: null,
    autoMergeRequest: null,
    repoAllowedMethods: { allowRebaseMerge: true, allowSquashMerge: true, allowMergeCommit: true },
    autoMergeAllowed: true,
    rollupState: "SUCCESS",
    rollupMissing: false,
    failedChecks: [],
    mergeable: "MERGEABLE",
    checkResults: [],
    checksTruncated: false,
    queueMergeMethod: null,
    hasMergeCommit: false,
    ...overrides,
  };
}

describe("github-merge-rules argv and retry helpers", () => {
  it("resolves PR numbers and retry math safely", () => {
    expect(resolvePrNumber({ pr: 12 })).toBe(12);
    expect(resolvePrNumber({ prNumber: 34 })).toBe(34);
    expect(resolvePrNumber({ pr: 0 })).toBeNull();
    expect(resolvePrNumber({ pr: -5 })).toBeNull();
    expect(resolvePrNumber({})).toBeNull();

    expect(normalizeRetryAttempts(5)).toBe(5);
    expect(normalizeRetryAttempts(0)).toBe(1);
    expect(normalizeRetryAttempts(Number.NaN)).toBe(1);

    expect(computeRetryBackoffMs(1, 2)).toBe(2000);
    expect(computeRetryBackoffMs(3, 2)).toBe(6000);
    expect(computeRetryBackoffMs(2, 0)).toBe(0);
  });

  it("builds GraphQL with real GitHub fields and gh pr checks args without --jq or aliases", () => {
    const target = { owner: "acme", repo: "widgets", slug: "acme/widgets" };
    const gqlArgv = buildPrMergeStateGraphqlArgv(target, 42);
    expect(gqlArgv.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(gqlArgv).not.toContain("--jq");
    const queryArg = gqlArgv.find((arg) => arg.startsWith("query=")) ?? "";
    expect(queryArg).toContain("rebaseMergeAllowed");
    expect(queryArg).toContain("squashMergeAllowed");
    expect(queryArg).toContain("mergeCommitAllowed");
    expect(queryArg).toContain("isMergeQueueEnabled");
    expect(queryArg).not.toContain("allowRebaseMerge");
    expect(queryArg).not.toContain("allowSquashMerge");
    expect(queryArg).not.toContain("allowMergeCommit");
    expect(queryArg).not.toContain("requiresMergeQueue");
    expect(gqlArgv.some((arg) => arg.includes("owner=acme"))).toBe(true);
    expect(gqlArgv.some((arg) => arg.includes("name=widgets"))).toBe(true);
    expect(gqlArgv.some((arg) => arg.includes("number=42"))).toBe(true);

    expect(buildPrChecksArgv(target, 42)).toEqual(["pr", "checks", "42", "-R", "acme/widgets", "--json", "name,state,bucket,link"]);
  });
});

describe("github-merge-rules check extraction", () => {
  it("extracts failures and keeps CANCELLED only when no other failure exists", () => {
    const mixed = [
      { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/lint" },
      { __typename: "CheckRun", name: "e2e", status: "COMPLETED", conclusion: "CANCELLED", detailsUrl: "https://ci/e2e" },
      { __typename: "StatusContext", context: "ci/ext", state: "ERROR", targetUrl: "https://ci/ext" },
      { __typename: "StatusContext", context: "ci/ok", state: "SUCCESS", targetUrl: "https://ci/ok" },
    ];
    expect(extractFailedChecks(mixed)).toEqual([
      { name: "lint", conclusion: "FAILURE", url: "https://ci/lint" },
      { name: "ci/ext", conclusion: "ERROR", url: "https://ci/ext" },
    ]);

    const cancelledOnly = [
      { __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: null },
      { __typename: "CheckRun", name: "e2e", status: "COMPLETED", conclusion: "CANCELLED", detailsUrl: "https://ci/e2e" },
    ];
    expect(extractFailedChecks(cancelledOnly)).toEqual([{ name: "e2e", conclusion: "CANCELLED", url: "https://ci/e2e" }]);
  });

  it("parses gh pr checks JSON rows and respects cancelled fallback rule", () => {
    const rows = JSON.stringify([
      { name: "build", state: "SUCCESS", bucket: "pass", link: "https://ci/build" },
      { name: "unit", state: "FAILURE", bucket: "fail", link: "https://ci/unit" },
      { name: "flaky", state: "CANCELLED", bucket: "cancel", link: "https://ci/flaky" },
    ]);
    expect(parseGhPrChecksJson(rows)).toEqual([{ name: "unit", conclusion: "FAILURE", url: "https://ci/unit" }]);
    expect(parseGhPrChecksJson("<html>502</html>")).toBeNull();
    expect(parseGhPrChecksJson("{not json")).toBeNull();
  });
});

describe("github-merge-rules error classification", () => {
  it("classifies 401/403/404 as deterministic and 5xx/timeout/rate-limit as transient", () => {
    expect(classifyInspectGhFailure({ exitCode: 4, stdout: "", stderr: "HTTP 401: Bad credentials", timedOut: false })).toMatchObject({ transient: false, kind: "not_logged_in" });
    expect(classifyInspectGhFailure({ exitCode: 1, stdout: "", stderr: "HTTP 403: Resource not accessible by integration", timedOut: false })).toMatchObject({ transient: false, kind: "no_access" });
    expect(classifyInspectGhFailure({ exitCode: 1, stdout: "", stderr: "GraphQL: Could not resolve to a Repository with the name 'acme/missing'.", timedOut: false })).toMatchObject({ transient: false, kind: "not_found" });
    expect(classifyInspectGhFailure({ exitCode: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded", timedOut: false })).toMatchObject({ transient: true, kind: "transient_unavailable" });
    expect(classifyInspectGhFailure({ exitCode: 1, stdout: "", stderr: "HTTP 503 Service Unavailable", timedOut: false })).toMatchObject({ transient: true, kind: "transient_unavailable" });
    expect(classifyInspectGhFailure({ exitCode: null, stdout: "", stderr: "", timedOut: true })).toMatchObject({ transient: true, kind: "transient_unavailable" });
    expect(isHeadMismatchError("GraphQL: Head branch was modified. Review and try again.")).toBe(true);
    expect(isHeadMismatchError("expected head oid did not match")).toBe(true);
    expect(isHeadMismatchError("unknown flag: --match-head-commit")).toBe(false);
    expect(isHeadMismatchError("flag needs an argument: --match-head-commit")).toBe(false);
    expect(isHeadMismatchError("unrelated error")).toBe(false);
  });

  it("ignores non-HTML stdout during deterministic/transient error classification", () => {
    expect(
      classifyInspectGhFailure({
        exitCode: 1,
        stdout: JSON.stringify({ data: { repository: { pullRequest: { name: "e2e-timeout" } } } }),
        stderr: "HTTP 403: Resource not accessible by integration",
        timedOut: false,
      }),
    ).toMatchObject({ transient: false, kind: "no_access" });
    expect(
      classifyInspectGhFailure({
        exitCode: 1,
        stdout: JSON.stringify({ name: "rate limit check" }),
        stderr: "HTTP 404: Not Found",
        timedOut: false,
      }),
    ).toMatchObject({ transient: false, kind: "not_found" });
    expect(
      classifyInspectGhFailure({
        exitCode: 0,
        stdout: "<html>502 Bad Gateway</html>",
        stderr: "",
        timedOut: false,
      }),
    ).toMatchObject({ transient: true, kind: "transient_unavailable" });
  });
});

describe("github-merge-rules GraphQL payload parsing", () => {
  it("ignores repository.mergeQueue and requires PR-level merge queue flag", () => {
    const parsed = parseGraphqlMergeState({
      remote: "github.com/acme/widgets",
      repoSlug: "acme/widgets",
      stdout: JSON.stringify({
        data: {
          repository: {
            rebaseMergeAllowed: true,
            squashMergeAllowed: true,
            mergeCommitAllowed: true,
            autoMergeAllowed: true,
            mergeQueue: { id: "MQ_DEFAULT_BRANCH" },
            pullRequest: {
              number: 42,
              url: "https://github.com/acme/widgets/pull/42",
              state: "OPEN",
              headRefOid: HEAD_SHA,
              baseRefName: "release",
              baseRef: { name: "release" },
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
              mergeQueueEntry: null,
              autoMergeRequest: null,
              mergeQueue: null,
              statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } },
            },
          },
        },
      }),
    });
    expect(parsed).toMatchObject({ ok: true, snapshot: { requiresMergeQueue: false, baseRefName: "release" } });
  });

  it("classifies GraphQL errors payloads accurately even with exitCode 0", () => {
    const forbidden = parseGraphqlMergeState({
      remote: "github.com/acme/widgets",
      repoSlug: "acme/widgets",
      stdout: JSON.stringify({ data: { repository: null }, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] }),
    });
    expect(forbidden).toMatchObject({ ok: false, transient: false, kind: "no_access" });

    const notFound = parseGraphqlMergeState({
      remote: "github.com/acme/widgets",
      repoSlug: "acme/widgets",
      stdout: JSON.stringify({ data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }] }),
    });
    expect(notFound).toMatchObject({ ok: false, transient: false, kind: "not_found" });
  });
});

describe("github-merge-rules poll verdict and command planning", () => {
  it("evaluates merged, closed, waiting, and unknown poll states", () => {
    expect(evaluateMergePollState({ ok: true, ...makeSnapshot({ state: "MERGED" }) })).toMatchObject({ verdict: "merged" });
    expect(evaluateMergePollState({ ok: true, ...makeSnapshot({ state: "CLOSED" }) })).toMatchObject({ verdict: "closed" });
    expect(evaluateMergePollState({ ok: true, ...makeSnapshot({ isInMergeQueue: true }) })).toMatchObject({ verdict: "waiting", isInMergeQueue: true });
    expect(evaluateMergePollState({ ok: true, ...makeSnapshot({ autoMergeRequest: { enabledAt: "2026-12-20T08:00:00Z", mergeMethod: "SQUASH" } }) })).toMatchObject({ verdict: "waiting", autoMergeEnabled: true });
    expect(evaluateMergePollState({ ok: false, kind: "transient_unavailable", attempts: 5, message: "502" })).toMatchObject({ verdict: "unknown", reason: "transient_unavailable" });
  });

  it("infers preferred merge method and rejects disallowed override", () => {
    const inferred = planPrMergeCommand({
      snapshot: makeSnapshot({ repoAllowedMethods: { allowRebaseMerge: false, allowSquashMerge: true, allowMergeCommit: true } }),
    });
    expect(inferred).toMatchObject({ ok: true, mergeMethod: "squash", autoMerge: false });

    const rejected = planPrMergeCommand({
      snapshot: makeSnapshot({ repoAllowedMethods: { allowRebaseMerge: false, allowSquashMerge: true, allowMergeCommit: false } }),
      mergeMethod: "rebase",
    });
    expect(rejected).toMatchObject({ ok: false, outcome: "method_not_allowed" });

    const pendingNoAuto = planPrMergeCommand({
      snapshot: makeSnapshot({ rollupState: "PENDING", autoMergeAllowed: false }),
      mergeMethod: "rebase",
    });
    expect(pendingNoAuto).toMatchObject({ ok: true, autoMerge: false, mergeMethod: "rebase" });
    expect(pendingNoAuto.ok ? pendingNoAuto.argv : []).not.toContain("--auto");
  });
});
