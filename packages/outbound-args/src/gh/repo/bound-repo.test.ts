import { expect, it } from "vitest";
import {
  analyzeGhCommand,
  parseBoundRepoAliases,
  resolveBoundRepoSet,
  verifyGhApiBoundRepo,
  verifyGhTargetRepo,
} from "../../index.ts";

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

it("verifyGhTargetRepo resolves shorthand targets against GH_HOST and all --hostname flags", () => {
  const crossHostAliases = `ghe.example.com/${OLD}`;
  expect(
    verifyGhTargetRepo({
      rawRepos: [NEW],
      env: { GH_HOST: "ghe.example.com" },
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyGhTargetRepo({
      rawRepos: [],
      env: { GH_REPO: NEW, GH_HOST: "ghe.example.com" },
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyGhTargetRepo({
      rawRepos: [NEW],
      hostnames: ["ghe.example.com"],
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyGhTargetRepo({
      rawRepos: [NEW],
      hostnames: ["github.com", "ghe.example.com"],
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyGhTargetRepo({
      rawRepos: [NEW],
      hostnames: ["ghe.example.com"],
      env: { GH_HOST: "github.com" },
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
    }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });
  expect(
    verifyGhTargetRepo({
      rawRepos: [OLD],
      env: { GH_HOST: "ghe.example.com" },
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
    }),
  ).toMatchObject({ ok: true, targetRepo: { canonical: `ghe.example.com/${OLD}` } });
});

it("verifyGhTargetRepo and verifyGhApiBoundRepo reject boundRepoAliases when boundRepo is unset", () => {
  expect(
    verifyGhTargetRepo({ rawRepos: [NEW], boundRepoAliases: OLD }),
  ).toMatchObject({ ok: false, code: "invalid_target_repo" });
  expect(
    verifyGhTargetRepo({ rawRepos: [NEW], boundRepoAliases: "not-a-repo" }),
  ).toMatchObject({ ok: false, code: "invalid_target_repo" });
  expect(
    verifyGhApiBoundRepo({ endpoints: [`repos/${NEW}/pulls`], boundRepoAliases: OLD }),
  ).toMatchObject({ ok: false, code: "invalid_target_repo" });
  // Empty or whitespace-only aliases leave unbound behavior enabled.
  expect(verifyGhTargetRepo({ rawRepos: [NEW], boundRepoAliases: "   " })).toMatchObject({ ok: true });
  expect(verifyGhApiBoundRepo({ endpoints: [`repos/${NEW}/pulls`], boundRepoAliases: "" })).toMatchObject({ ok: true });
});

it("analyzeGhCommand rejects cross-host shorthand targets and multiple --hostname bypasses", () => {
  const crossHostAliases = `ghe.example.com/${OLD}`;
  expect(
    analyzeGhCommand(["issue", "comment", "1", "-R", NEW, "-b", "hello"], {
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
      env: { GH_HOST: "ghe.example.com" },
    }),
  ).toMatchObject({ kind: "deny", code: "repo_mismatch" });

  expect(
    analyzeGhCommand(["issue", "comment", "1", "-b", "hello"], {
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
      env: { GH_HOST: "ghe.example.com", GH_REPO: NEW },
    }),
  ).toMatchObject({ kind: "deny", code: "repo_mismatch" });

  expect(
    analyzeGhCommand(
      ["api", "--hostname", "ghe.example.com", "--hostname", "github.com", `repos/${NEW}/pulls`],
      { boundRepo: NEW, boundRepoAliases: crossHostAliases },
    ),
  ).toMatchObject({ kind: "deny", code: "repo_mismatch" });

  expect(
    analyzeGhCommand(["api", "--hostname", "ghe.example.com", `repos/${OLD}/pulls`], {
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
    }),
  ).toMatchObject({ kind: "passthrough" });

  expect(
    analyzeGhCommand(["-R", NEW, "api", "--hostname", "ghe.example.com", `repos/${OLD}/pulls`], {
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
    }),
  ).toMatchObject({ kind: "deny", code: "repo_mismatch" });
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

  // Cross-host repo must not match wrong host entry, including multiple --hostname flags.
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
      hostnames: ["ghe.example.com", "github.com"],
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
