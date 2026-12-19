import { expect, it } from "vitest";
import {
  parseBoundRepoAliases,
  resolveBoundRepoSet,
  verifyCwdGitRemotesAgainstBoundRepo,
  verifyGhApiBoundRepo,
  verifyGhTargetRepo,
} from "../index.ts";

const NEW = "fake-new-org/fake-repo";
const OLD = "fake-old-org/fake-repo";
const OTHER = "other-org/other-repo";
const SAME_OWNER_NEW = "fake-new-org/other-repo";
const SAME_OWNER_OLD = "fake-old-org/other-repo";

it("parseBoundRepoAliases parses comma-separated strings and arrays, deduplicates, and fails closed on empty/invalid entries", () => {
  expect(parseBoundRepoAliases(undefined)).toEqual({ ok: true, aliases: [] });
  expect(parseBoundRepoAliases("")).toEqual({ ok: true, aliases: [] });
  expect(parseBoundRepoAliases("   ")).toEqual({ ok: true, aliases: [] });
  expect(parseBoundRepoAliases([])).toEqual({ ok: true, aliases: [] });

  expect(
    parseBoundRepoAliases(
      ` https://github.com/${OLD}.git , git@github.com:${OLD.toUpperCase()}.git , ssh://git@github.com/other-alias/fake-repo.git `,
    ),
  ).toEqual({
    ok: true,
    aliases: [
      { host: "github.com", owner: "fake-old-org", repo: "fake-repo", canonical: `github.com/${OLD}` },
      { host: "github.com", owner: "other-alias", repo: "fake-repo", canonical: "github.com/other-alias/fake-repo" },
    ],
  });

  expect(parseBoundRepoAliases([`https://github.com/${OLD}.git`, `git@github.com:${NEW}.git`])).toEqual({
    ok: true,
    aliases: [
      { host: "github.com", owner: "fake-old-org", repo: "fake-repo", canonical: `github.com/${OLD}` },
      { host: "github.com", owner: "fake-new-org", repo: "fake-repo", canonical: `github.com/${NEW}` },
    ],
  });

  const invalidStrings = [
    "not-a-repo",
    "foo bar",
    `${OLD},not-a-repo`,
    `${OLD},,other-alias/fake-repo`,
    `${OLD}, ,other-alias/fake-repo`,
    `,${OLD}`,
    `${OLD},`,
    ",",
  ];
  for (const raw of invalidStrings) {
    expect(parseBoundRepoAliases(raw), `expected fail-closed for "${raw}"`).toMatchObject({ ok: false });
  }
  expect(parseBoundRepoAliases([OLD, ""])).toMatchObject({ ok: false });
  expect(parseBoundRepoAliases([OLD, "   "])).toMatchObject({ ok: false });
});

it("resolveBoundRepoSet builds normalized forward/reverse equivalence sets and fails closed on invalid inputs", () => {
  const forward = resolveBoundRepoSet(NEW, OLD);
  expect(forward).toEqual({
    ok: true,
    set: {
      primary: { host: "github.com", owner: "fake-new-org", repo: "fake-repo", canonical: `github.com/${NEW}` },
      entries: [
        { host: "github.com", owner: "fake-new-org", repo: "fake-repo", canonical: `github.com/${NEW}` },
        { host: "github.com", owner: "fake-old-org", repo: "fake-repo", canonical: `github.com/${OLD}` },
      ],
      canonicals: new Set([`github.com/${NEW}`, `github.com/${OLD}`]),
      hosts: new Set(["github.com"]),
      expectedLabel: `github.com/${NEW} | github.com/${OLD}`,
    },
  });

  const reverse = resolveBoundRepoSet(OLD, `https://github.com/${NEW}.git`);
  expect(reverse).toMatchObject({
    ok: true,
    set: {
      canonicals: new Set([`github.com/${OLD}`, `github.com/${NEW}`]),
    },
  });

  const single = resolveBoundRepoSet(NEW, NEW);
  expect(single).toMatchObject({
    ok: true,
    set: {
      expectedLabel: `github.com/${NEW}`,
      entries: [{ canonical: `github.com/${NEW}` }],
    },
  });

  expect(resolveBoundRepoSet("invalid", OLD)).toMatchObject({ ok: false });
  expect(resolveBoundRepoSet(NEW, `${OLD},bad-entry`)).toMatchObject({ ok: false });
});

it("verifyGhTargetRepo allows equivalent targets together and rejects outside targets", () => {
  expect(
    verifyGhTargetRepo({
      rawRepos: [OLD, `https://github.com/${NEW}/issues/1`],
      auxiliaryRepos: [`https://github.com/${OLD}/pull/2`],
      boundRepo: NEW,
      boundRepoAliases: OLD,
    }),
  ).toMatchObject({ ok: true, targetRepo: { canonical: `github.com/${NEW}` } });

  expect(
    verifyGhTargetRepo({
      rawRepos: [`git@github.com:${NEW}.git`],
      boundRepo: OLD,
      boundRepoAliases: [NEW],
    }),
  ).toMatchObject({ ok: true, targetRepo: { canonical: `github.com/${NEW}` } });

  for (const outside of [OTHER, SAME_OWNER_NEW, SAME_OWNER_OLD]) {
    expect(
      verifyGhTargetRepo({ rawRepos: [NEW, outside], boundRepo: NEW, boundRepoAliases: OLD }),
    ).toMatchObject({ ok: false, code: "conflicting_target_repo" });
    expect(
      verifyGhTargetRepo({
        rawRepos: [],
        env: { GH_REPO: outside },
        boundRepo: NEW,
        boundRepoAliases: OLD,
      }),
    ).toMatchObject({ ok: false, code: "repo_mismatch" });
    expect(
      verifyGhTargetRepo({
        rawRepos: [NEW],
        auxiliaryRepos: [`https://github.com/${outside}/issues/1`],
        boundRepo: NEW,
        boundRepoAliases: OLD,
      }),
    ).toMatchObject({ ok: false, code: "repo_mismatch" });
  }
});

it("verifyGhTargetRepo validates hosts, invalid aliases, and preserves unbound conflict check", () => {
  expect(
    verifyGhTargetRepo({ rawRepos: [], boundRepo: NEW, boundRepoAliases: `${OLD},not-a-repo` }),
  ).toMatchObject({ ok: false, code: "invalid_target_repo" });

  expect(
    verifyGhTargetRepo({
      rawRepos: [],
      env: { GH_HOST: "ghe.example.com" },
      boundRepo: NEW,
      boundRepoAliases: `ghe.example.com/${OLD}`,
    }),
  ).toMatchObject({ ok: true });
  expect(
    verifyGhTargetRepo({
      rawRepos: [],
      env: { GH_HOST: "evil.example.com" },
      boundRepo: NEW,
      boundRepoAliases: OLD,
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });

  expect(verifyGhTargetRepo({ rawRepos: [NEW, OLD] })).toMatchObject({
    ok: false,
    code: "conflicting_target_repo",
  });
});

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

it("verifyGhApiBoundRepo matches endpoints within equivalence set and blocks outside/cross-host/invalid aliases", () => {
  expect(
    verifyGhApiBoundRepo({
      endpoints: [`repos/${OLD}/actions/runs/1/rerun-failed-jobs`, `https://api.github.com/repos/${NEW}/pulls`],
      boundRepo: NEW,
      boundRepoAliases: OLD,
    }),
  ).toMatchObject({ ok: true, targetRepo: { canonical: `github.com/${NEW}` } });

  expect(
    verifyGhApiBoundRepo({
      endpoints: ["repos/:owner/:repo/pulls"],
      boundRepo: NEW,
      boundRepoAliases: OLD,
    }),
  ).toMatchObject({ ok: true });

  for (const outside of [OTHER, SAME_OWNER_NEW, SAME_OWNER_OLD]) {
    expect(
      verifyGhApiBoundRepo({
        endpoints: [`repos/${outside}/pulls`],
        boundRepo: NEW,
        boundRepoAliases: OLD,
      }),
    ).toMatchObject({ ok: false, code: "repo_mismatch" });
  }

  // Cross-host repo must not match wrong host entry.
  expect(
    verifyGhApiBoundRepo({
      endpoints: [`repos/${NEW}/pulls`],
      hostname: "ghe.example.com",
      boundRepo: NEW,
      boundRepoAliases: `ghe.example.com/${OLD}`,
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });

  expect(
    verifyGhApiBoundRepo({
      endpoints: [`repos/${NEW}/pulls`],
      boundRepo: NEW,
      boundRepoAliases: "foo bar",
    }),
  ).toMatchObject({ ok: false, code: "invalid_target_repo" });
});
