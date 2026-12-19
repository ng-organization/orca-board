import { expect, it } from "vitest";
import {
  analyzeGhCommand,
  isApiEndpointRepoPlaceholder,
  parseGitRemoteVerboseAndGhResolved,
  verifyCwdGitRemotesAgainstBoundRepo,
} from "../../index.ts";

const BOUND = "fake-owner/fake-repo";
const OTHER = "other-org/other-repo";

it("parseGitRemoteVerboseAndGhResolved parses fetch/push lines, filter suffixes, empty URLs and merges gh-resolved", () => {
  const verbose = [
    `origin\thttps://github.com/${BOUND}.git (fetch) [blob:none]`,
    `origin\tgit@github.com:${OTHER}.git (push)`,
    `my.upstream\thttps://github.com/${OTHER}.git (fetch) [tree:0]`,
    "empty-raw\t",
    "empty-fetch\t (fetch)",
    "empty-push\t (push) [blob:limit=1k]",
    "",
  ].join("\n");
  const ghResolved = [
    "remote.origin.gh-resolved\nbase",
    "remote.my.upstream.gh-resolved\nother",
    "remote.ghost.gh-resolved\nbase",
    "remote.empty.gh-resolved\n   ",
    "ignored.key\nvalue",
    "malformed-no-newline",
    "",
  ].join("\0");

  expect(parseGitRemoteVerboseAndGhResolved(verbose, ghResolved)).toEqual({
    ok: true,
    remotes: [
      {
        name: "origin",
        urls: [`https://github.com/${BOUND}.git`],
        pushUrls: [`git@github.com:${OTHER}.git`],
        ghResolved: ["base"],
      },
      {
        name: "my.upstream",
        urls: [`https://github.com/${OTHER}.git`],
        pushUrls: [],
        ghResolved: ["other"],
      },
      {
        name: "ghost",
        urls: [],
        pushUrls: [],
        ghResolved: ["base"],
      },
    ],
  });
});

it("parseGitRemoteVerboseAndGhResolved fails closed on unrecognized non-empty git remote -v lines", () => {
  const badOutputs = [
    "malformed line",
    `origin\thttps://github.com/${BOUND}.git (unknown)`,
    `origin\thttps://github.com/${BOUND}.git`,
    `origin\thttps://github.com/${BOUND}.git (fetch) trailing`,
    `\thttps://github.com/${BOUND}.git (fetch)`,
  ];
  for (const verbose of badOutputs) {
    expect(parseGitRemoteVerboseAndGhResolved(verbose, ""), verbose).toMatchObject({
      ok: false,
    });
  }
});

it("verifyCwdGitRemotesAgainstBoundRepo handles zero remotes, matching forms, mismatches and invalid boundRepo", () => {
  expect(verifyCwdGitRemotesAgainstBoundRepo({ boundRepo: BOUND, remotes: [] })).toEqual({ ok: true });
  expect(verifyCwdGitRemotesAgainstBoundRepo({ boundRepo: "not-a-repo", remotes: [] })).toMatchObject({
    ok: false,
    code: "invalid_target_repo",
  });

  const matchingUrls = [
    `https://github.com/${BOUND}.git`,
    `https://github.com/${BOUND}`,
    `git@github.com:${BOUND}.git`,
    `ssh://git@github.com/${BOUND}.git`,
    "https://github.com/Fake-Owner/Fake-Repo.git",
    "git@github.com:FAKE-OWNER/FAKE-REPO",
  ];
  for (const url of matchingUrls) {
    expect(
      verifyCwdGitRemotesAgainstBoundRepo({
        boundRepo: BOUND,
        remotes: [{ name: "origin", urls: [url], pushUrls: [], ghResolved: [] }],
      }),
      url,
    ).toEqual({ ok: true });
  }

  const badUrls = [
    `https://github.com/${OTHER}.git`,
    `git@github.com:${OTHER}.git`,
    `ssh://git@github.com/${OTHER}`,
    `https://gitlab.com/${BOUND}.git`,
    `git@gitlab.com:${BOUND}.git`,
    "/tmp/local-remote.git",
    "file:///tmp/local-remote.git",
  ];
  for (const url of badUrls) {
    expect(
      verifyCwdGitRemotesAgainstBoundRepo({
        boundRepo: BOUND,
        remotes: [{ name: "origin", urls: [url], pushUrls: [], ghResolved: [] }],
      }),
      url,
    ).toMatchObject({ ok: false, code: "repo_mismatch" });
  }

  // pushurl pointing to another repo must be rejected
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [
        {
          name: "origin",
          urls: [`https://github.com/${BOUND}.git`],
          pushUrls: [`git@github.com:${OTHER}.git`],
          ghResolved: [],
        },
      ],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
});

it("verifyCwdGitRemotesAgainstBoundRepo enforces multi-remote rules without gh-resolved", () => {
  const originBound = { name: "origin", urls: [`https://github.com/${BOUND}.git`], pushUrls: [], ghResolved: [] };
  const upstreamOther = { name: "upstream", urls: [`https://github.com/${OTHER}.git`], pushUrls: [], ghResolved: [] };

  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [originBound, { ...upstreamOther, urls: [`git@github.com:${BOUND}.git`] }],
    }),
  ).toEqual({ ok: true });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({ boundRepo: BOUND, remotes: [originBound, upstreamOther] }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [originBound, { name: "local", urls: ["/tmp/local.git"], pushUrls: [], ghResolved: [] }],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [{ name: "origin", urls: [], pushUrls: [], ghResolved: [] }],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
});

it("verifyCwdGitRemotesAgainstBoundRepo enforces gh-resolved base, other and explicit values", () => {
  const originBound = { name: "origin", urls: [`https://github.com/${BOUND}.git`], pushUrls: [], ghResolved: [] };
  const upstreamOther = { name: "upstream", urls: [`https://github.com/${OTHER}.git`], pushUrls: [], ghResolved: [] };

  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [{ ...originBound, ghResolved: ["base"] }, upstreamOther],
    }),
  ).toEqual({ ok: true });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [
        { ...originBound, ghResolved: ["base"] },
        { ...upstreamOther, ghResolved: ["other"] },
      ],
    }),
  ).toEqual({ ok: true });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [originBound, { ...upstreamOther, ghResolved: ["base"] }],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [
        { ...originBound, pushUrls: [`https://github.com/${OTHER}.git`], ghResolved: ["base"] },
      ],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [{ name: "origin", urls: [], pushUrls: [], ghResolved: ["base"] }],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [{ ...originBound, ghResolved: ["other"] }],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [
        { ...originBound, ghResolved: ["base"] },
        { ...upstreamOther, ghResolved: [OTHER] },
      ],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: BOUND,
      remotes: [{ ...originBound, ghResolved: [BOUND] }],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
});

it("isApiEndpointRepoPlaceholder detects :owner/:repo and {owner}/{repo} endpoints only", () => {
  expect(isApiEndpointRepoPlaceholder("repos/:owner/:repo/actions/runs/1/rerun-failed-jobs")).toBe(true);
  expect(isApiEndpointRepoPlaceholder("/repos/{owner}/{repo}/pulls?state=open")).toBe(true);
  expect(isApiEndpointRepoPlaceholder("https://api.github.com/repos/:owner/:repo/issues")).toBe(true);
  expect(isApiEndpointRepoPlaceholder(`repos/${BOUND}/pulls`)).toBe(false);
  expect(isApiEndpointRepoPlaceholder("repos/:owner/fake-repo/pulls")).toBe(false);
  expect(isApiEndpointRepoPlaceholder("repos/:owner/../:repo/pulls")).toBe(false);
  expect(isApiEndpointRepoPlaceholder("graphql")).toBe(false);
});

it("analyzeGhCommand sets usesCwdRepo only when command relies on current directory repository", () => {
  const cwdCommands: readonly (readonly string[])[] = [
    ["run", "rerun", "1"],
    ["run", "cancel", "1"],
    ["issue", "comment", "1", "--body", "hello"],
    ["issue", "comment", "1", "--body", "hello", "-h"],
    ["issue", "view", "1"],
    ["pr", "list"],
    ["repo", "view"],
    ["release", "create", "v1.0.0", "--notes", "hi"],
    ["api", "-X", "POST", "repos/:owner/:repo/actions/runs/1/rerun-failed-jobs"],
    ["api", "-X", "POST", "repos/{owner}/{repo}/actions/runs/1/rerun-failed-jobs"],
    ["api", "repos/{owner}/{repo}/pulls"],
  ];
  for (const args of cwdCommands) {
    const decision = analyzeGhCommand(args, { boundRepo: BOUND });
    expect(decision, `expected usesCwdRepo: gh ${args.join(" ")}`).toMatchObject({ usesCwdRepo: true });
  }

  const nonCwdCommands: ReadonlyArray<{ readonly args: readonly string[]; readonly env?: Readonly<Record<string, string>> }> = [
    { args: ["--version"] },
    { args: ["--help"] },
    { args: ["-h"] },
    { args: ["help"] },
    { args: ["completion", "bash"] },
    { args: ["status"] },
    { args: ["auth", "status"] },
    { args: ["config", "get", "editor"] },
    { args: ["gist", "create", "a.txt"] },
    { args: ["search", "repos", "orca"] },
    { args: ["repo", "list"] },
    { args: ["project", "list"] },
    { args: ["run", "rerun", "--help"] },
    { args: ["run", "rerun", "-h"] },
    { args: ["run", "--help", "rerun"] },
    { args: ["issue", "comment", "--help"] },
    { args: ["issue", "view", "-h"] },
    { args: ["api", "-h", "repos/:owner/:repo/pulls"] },
    { args: ["run", "rerun", "1", "-R", BOUND] },
    { args: ["issue", "view", `https://github.com/${BOUND}/issues/1`] },
    { args: ["repo", "view", BOUND] },
    { args: ["api", "-X", "POST", `repos/${BOUND}/actions/runs/1/rerun-failed-jobs`] },
    { args: ["run", "rerun", "1"], env: { GH_REPO: BOUND } },
    { args: ["api", "repos/{owner}/{repo}/pulls"], env: { GH_REPO: BOUND } },
  ];
  for (const tc of nonCwdCommands) {
    const decision = analyzeGhCommand(tc.args, {
      boundRepo: BOUND,
      ...(tc.env !== undefined ? { env: tc.env } : {}),
    });
    expect(decision.kind === "deny" ? false : decision.usesCwdRepo, `expected no usesCwdRepo: gh ${tc.args.join(" ")}`).toBeFalsy();
  }
});
