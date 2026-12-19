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

it("verifyCwdGitRemotesAgainstBoundRepo resolves gh-resolved shorthand using the remote URL host", () => {
  const originBase = {
    name: "origin",
    urls: [`https://github.com/${NEW}.git`],
    pushUrls: [],
    ghResolved: ["base"],
  };
  const gheOldWrongResolved = {
    name: "ghe",
    urls: [`https://ghe.example.com/${OLD}.git`],
    pushUrls: [],
    ghResolved: [NEW],
  };
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: `ghe.example.com/${OLD}`,
      remotes: [originBase, gheOldWrongResolved],
    }),
  ).toMatchObject({
    ok: false,
    code: "repo_mismatch",
    actual: `ghe.example.com/${NEW}`,
  });

  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: `ghe.example.com/${OLD}`,
      remotes: [
        originBase,
        { name: "ghe", urls: [`https://ghe.example.com/${OLD}.git`], pushUrls: [], ghResolved: [OLD] },
      ],
    }),
  ).toEqual({ ok: true });

  // Shorthand gh-resolved on a remote without any configured URL fails closed.
  expect(
    verifyCwdGitRemotesAgainstBoundRepo({
      boundRepo: NEW,
      boundRepoAliases: `ghe.example.com/${OLD}`,
      remotes: [
        originBase,
        { name: "ghost", urls: [], pushUrls: [], ghResolved: [NEW] },
      ],
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
});
