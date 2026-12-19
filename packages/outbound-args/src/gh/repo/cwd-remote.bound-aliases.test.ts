import { expect, it } from "vitest";
import { verifyCwdGitRemotesAgainstBoundRepo } from "../../index.ts";

const NEW = "fake-new-org/fake-repo";
const OLD = "fake-old-org/fake-repo";
const OTHER = "other-org/other-repo";

it("verifyCwdGitRemotesAgainstBoundRepo supports boundRepoAliases equivalence sets and fails closed on invalid aliases", () => {
  const originNew = { name: "origin", urls: [`https://github.com/${NEW}.git`], pushUrls: [], ghResolved: [] };
  const upstreamOld = { name: "upstream", urls: [`git@github.com:${OLD}.git`], pushUrls: [], ghResolved: [] };
  const upstreamOther = { name: "upstream", urls: [`https://github.com/${OTHER}.git`], pushUrls: [], ghResolved: [] };

  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: OLD,
      remotes: [originNew, upstreamOld],
    }),
  ).toEqual({ ok: true });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: OLD,
      boundRepoAliases: `https://github.com/${NEW}.git`,
      remotes: [originNew, upstreamOld],
    }),
  ).toEqual({ ok: true });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: OLD,
      remotes: [
        { name: "origin", urls: [`https://github.com/${OTHER}.git`], pushUrls: [], ghResolved: [] },
        { ...upstreamOld, ghResolved: ["base"] },
      ],
    }),
  ).toEqual({ ok: true });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: OLD,
      remotes: [{ ...originNew, pushUrls: [`git@github.com:${OLD}.git`] }],
    }),
  ).toEqual({ ok: true });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: OLD,
      remotes: [originNew, upstreamOther],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: `${OLD},not-a-repo`,
      remotes: [originNew],
    }),
  ).toMatchObject({ ok: false, code: "invalid_target_repo" });
});

it("verifyCwdGitRemotesAgainstBoundRepo rejects cross-host aliases and resolves gh-resolved shorthand using the remote URL host", () => {
  const originBase = {
    name: "origin",
    urls: [`https://github.com/${NEW}.git`],
    pushUrls: [],
    ghResolved: ["base"],
  };
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: `ghe.example.com/${OLD}`,
      remotes: [originBase],
    }),
  ).toMatchObject({ ok: false, code: "invalid_target_repo" });

  // Shorthand gh-resolved on a remote whose URL is on another host must be paired with that remote host.
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: OLD,
      remotes: [
        originBase,
        { name: "ghe", urls: [`https://ghe.example.com/${OLD}.git`], pushUrls: [], ghResolved: [OLD] },
      ],
    }),
  ).toMatchObject({
    ok: false,
    code: "repo_mismatch",
    actual: `ghe.example.com/${OLD}`,
  });

  // Same-host non-github.com bound set allows shorthand gh-resolved matching that remote's host.
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: `ghe.example.com/${NEW}`,
      boundRepoAliases: `ghe.example.com/${OLD}`,
      remotes: [
        { name: "origin", urls: [`https://ghe.example.com/${NEW}.git`], pushUrls: [], ghResolved: ["base"] },
        { name: "ghe", urls: [`https://ghe.example.com/${OLD}.git`], pushUrls: [], ghResolved: [OLD] },
      ],
    }),
  ).toEqual({ ok: true });

  // Shorthand gh-resolved on a remote without any configured URL fails closed.
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: OLD,
      remotes: [
        originBase,
        { name: "ghost", urls: [], pushUrls: [], ghResolved: [NEW] },
      ],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
});

it("verifyCwdGitRemotesAgainstBoundRepo rejects explicit gh-resolved host mismatches against remote URLs", () => {
  const originBase = {
    name: "origin",
    urls: [`https://github.com/${NEW}.git`],
    pushUrls: [],
    ghResolved: ["base"],
  };
  const mismatchedRemotes = [
    {
      name: "ghe-bound",
      urls: ["https://ghe.example.com/foo/bar.git"],
      pushUrls: [],
      ghResolved: [`github.com/${NEW}`],
    },
    {
      name: "ghe-alias",
      urls: ["https://ghe.example.com/foo/bar.git"],
      pushUrls: [],
      ghResolved: [`https://github.com/${OLD}.git`],
    },
    {
      name: "upstream-wrong-host",
      urls: [`https://github.com/${NEW}.git`],
      pushUrls: [],
      ghResolved: [`ghe.example.com/${OLD}`],
    },
    {
      name: "mixed",
      urls: [`https://github.com/${NEW}.git`],
      pushUrls: [`https://ghe.example.com/${NEW}.git`],
      ghResolved: [`github.com/${NEW}`],
    },
  ];
  for (const remote of mismatchedRemotes) {
    expect(
      verifyCwdGitRemotesAgainstBoundRepo({
        boundRepo: NEW,
        boundRepoAliases: OLD,
        remotes: [originBase, remote],
      }),
      remote.name,
    ).toMatchObject({ ok: false, code: "repo_mismatch" });
  }
});

it("verifyCwdGitRemotesAgainstBoundRepo handles explicit gh-resolved edge cases and matching aliases", () => {
  const originBase = {
    name: "origin",
    urls: [`https://github.com/${NEW}.git`],
    pushUrls: [],
    ghResolved: ["base"],
  };
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: OLD,
      remotes: [
        originBase,
        { name: "ghost", urls: [], pushUrls: [], ghResolved: [`github.com/${NEW}`] },
      ],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });

  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: OLD,
      remotes: [
        originBase,
        { name: "upstream", urls: [`https://github.com/${OTHER}.git`], pushUrls: [], ghResolved: ["not-a-repo"] },
      ],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });

  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: OLD,
      remotes: [
        originBase,
        {
          name: "upstream",
          urls: [`https://github.com/${OTHER}.git`],
          pushUrls: [],
          ghResolved: [`https://github.com/${OLD}.git`],
        },
      ],
    }),
  ).toEqual({ ok: true });
});
