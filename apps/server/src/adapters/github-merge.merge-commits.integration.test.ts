// 合并提交检查和必过检查超过一页时的退路（真适配器 + 假 gh）。
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  adapterFor, createFakeGithub, prState, runMergeCleanups,
} from "../testing/work-group-merge-fake-github-test-fixture.ts";
import {
  BASE_SHA, HEAD_SHA, MERGE_PR, MERGE_REMOTE, checkRun, cleanupScriptedGh, writeScriptedGh, type PrStateFixture, type ScriptedReply,
} from "./github-merge-fake-gh-test-fixture.ts";
import { createGithubMergeAdapter } from "./github-merge.ts";

afterEach(async () => {
  await runMergeCleanups();
  cleanupScriptedGh();
});

const PARAMS = { remote: MERGE_REMOTE, pr: MERGE_PR, retryAttempts: 1, retryBackoffSeconds: 1 };
const MERGE_COMMITS = [{ oid: HEAD_SHA, parents: [BASE_SHA, "e".repeat(40)] }];
const LINEAR = [{ oid: HEAD_SHA, parents: [BASE_SHA] }];

const ObjectSchema = z.record(z.string(), z.unknown());
const ReplySchema = z.object({ data: z.object({ repository: z.looseObject({ pullRequest: ObjectSchema }) }) });

/** 回包里说「这一页后面还有」。 */
function morePages(fixture: PrStateFixture, what: "commits" | "checks"): ScriptedReply {
  const reply = prState(fixture);
  const payload = parseJson(reply.stdout ?? "", ReplySchema);
  const pr = payload.data.repository.pullRequest;
  const holder = what === "commits"
    ? ObjectSchema.parse(pr["commits"])
    : ObjectSchema.parse(ObjectSchema.parse(pr["statusCheckRollup"])["contexts"]);
  const paged = { ...holder, pageInfo: { hasNextPage: true } };
  const patched = what === "commits"
    ? { ...pr, commits: paged }
    : { ...pr, statusCheckRollup: { ...ObjectSchema.parse(pr["statusCheckRollup"]), contexts: paged } };
  return { ...reply, stdout: JSON.stringify({ data: { repository: { ...payload.data.repository, pullRequest: patched } } }) };
}

describe("merge commits on a rebasing merge", () => {
  it("refuses a direct rebase merge of a branch with merge commits, not a squash", async () => {
    const github = createFakeGithub({ beforeMerge: [prState({ rollupState: "SUCCESS", commits: MERGE_COMMITS })] });
    const adapter = adapterFor(github);
    const refused = await adapter.executePullRequestMerge({ ...PARAMS, mergeMethod: "rebase" });
    expect(refused).toMatchObject({ ok: false, outcome: "merge_commits" });
    expect(refused.message).toContain("git push --force-with-lease --force-if-includes");
    expect(github.mergeCalls()).toEqual([]);
    expect(await adapter.executePullRequestMerge({ ...PARAMS, mergeMethod: "squash" })).toMatchObject({ ok: true });
  });

  it("checks the branch again when auto-merge is already enabled", async () => {
    const armed = (commits: typeof LINEAR): ScriptedReply =>
      prState({ requiresMergeQueue: true, queueMergeMethod: "REBASE", autoMergeEnabled: true, rollupState: "PENDING", commits });
    const github = createFakeGithub({ beforeMerge: [armed(MERGE_COMMITS)] });
    const adapter = adapterFor(github);
    expect(await adapter.executePullRequestMerge(PARAMS)).toMatchObject({ ok: false, outcome: "merge_commits" });
    github.replan({ beforeMerge: [armed(LINEAR)] });
    expect(await adapter.executePullRequestMerge(PARAMS)).toMatchObject({ ok: true, outcome: "auto_merge_enabled" });
    expect(github.mergeCalls()).toEqual([]);
  });

  it.each([
    { commits: MERGE_COMMITS, outcome: "merge_commits", sent: 0 },
    { commits: LINEAR, outcome: "queued", sent: 1 },
  ])("reads the rest of a long commit list before deciding: $outcome", async ({ commits, outcome, sent }) => {
    const fixture: PrStateFixture = { requiresMergeQueue: true, queueMergeMethod: "REBASE", rollupState: "SUCCESS", commits };
    // 第一页看不出合并提交：查询回包只给一个普通提交，全量走 compare。
    const paged = morePages(fixture, "commits");
    const firstPage = (paged.stdout ?? "").replace('"totalCount":2,"nodes"', '"totalCount":1,"nodes"');
    const github = createFakeGithub({ beforeMerge: [{ ...paged, stdout: firstPage }] });
    expect(await adapterFor(github).executePullRequestMerge(PARAMS)).toMatchObject({ outcome });
    expect(github.mergeCalls()).toHaveLength(sent);
  });

  it("does not send when the rest of the commits cannot be read", async () => {
    const gh = writeScriptedGh({
      graphql: [morePages({ requiresMergeQueue: true, queueMergeMethod: "REBASE", rollupState: "SUCCESS" }, "commits")],
    });
    const adapter = createGithubMergeAdapter({ ghCommand: gh.command, timeoutMs: 4_000, sleep: () => Promise.resolve() });
    expect(await adapter.executePullRequestMerge(PARAMS)).toMatchObject({ ok: false });
    expect(gh.mergeCalls()).toEqual([]);
  });
});

it("asks gh for the required checks when they do not fit in one page", async () => {
  const fixture: PrStateFixture = {
    rollupState: "FAILURE", checks: [checkRun("unit", "FAILURE"), { ...checkRun("lint", "FAILURE"), isRequired: false }],
  };
  const github = createFakeGithub({ beforeMerge: [morePages(fixture, "checks")] });
  const inspected = await adapterFor(github).inspectPullRequestMergeState(PARAMS);
  expect(inspected.ok ? inspected.checkResults.map((check) => [check.name, check.outcome]) : inspected.message).toEqual([["unit", "red"]]);
});
