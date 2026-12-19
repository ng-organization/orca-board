import { expect, it } from "vitest";
import {
  analyzeGhCommand,
  resolveBoundRepoSet,
  verifyGhApiBoundRepo,
  verifyGhTargetRepo,
} from "../../index.ts";

const NEW = "fake-new-org/fake-repo";
const OLD = "fake-old-org/fake-repo";

it("verifyGhTargetRepo resolves shorthand targets against GH_HOST and all --hostname flags", () => {
  const gheBound = `ghe.example.com/${NEW}`;
  const gheAliases = `ghe.example.com/${OLD},git@ghe.example.com:third-org/fake-repo.git`;
  const rejectedCases: ReadonlyArray<{
    readonly rawRepos: readonly string[];
    readonly hostnames?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  }> = [
    { rawRepos: [NEW], env: { GH_HOST: "github.com" } },
    { rawRepos: [], env: { GH_REPO: NEW, GH_HOST: "github.com" } },
    { rawRepos: [NEW], hostnames: ["github.com"] },
    { rawRepos: [NEW], hostnames: ["github.com", "ghe.example.com"] },
    { rawRepos: [NEW], hostnames: ["github.com"], env: { GH_HOST: "ghe.example.com" } },
  ];
  for (const tc of rejectedCases) {
    expect(
      verifyGhTargetRepo({ ...tc, boundRepo: gheBound, boundRepoAliases: gheAliases }),
    ).toMatchObject({ ok: false, code: "repo_mismatch" });
  }
  expect(
    verifyGhTargetRepo({
      rawRepos: [OLD],
      env: { GH_HOST: "ghe.example.com" },
      boundRepo: gheBound,
      boundRepoAliases: gheAliases,
    }),
  ).toMatchObject({ ok: true, targetRepo: { canonical: `ghe.example.com/${OLD}` } });
  expect(
    verifyGhTargetRepo({
      rawRepos: ["third-org/fake-repo"],
      hostnames: ["ghe.example.com"],
      boundRepo: gheBound,
      boundRepoAliases: gheAliases,
    }),
  ).toMatchObject({ ok: true, targetRepo: { canonical: "ghe.example.com/third-org/fake-repo" } });
});

it("analyzeGhCommand rejects cross-host aliases, cross-host shorthand targets, and multiple --hostname bypasses", () => {
  const crossHostAliases = `ghe.example.com/${OLD}`;
  const crossHostCommands: readonly (readonly string[])[] = [
    ["issue", "comment", "1", "-R", NEW, "-b", "hello"],
    ["issue", "comment", "1", "-b", "hello"],
    ["api", "--hostname", "ghe.example.com", "--hostname", "github.com", `repos/${NEW}/pulls`],
    ["api", "--hostname", "ghe.example.com", `repos/${OLD}/pulls`],
    ["-R", NEW, "api", "--hostname", "ghe.example.com", `repos/${OLD}/pulls`],
  ];
  for (const args of crossHostCommands) {
    expect(
      analyzeGhCommand(args, {
        boundRepo: NEW,
        boundRepoAliases: crossHostAliases,
        env: { GH_HOST: "ghe.example.com", GH_REPO: NEW },
      }),
      args.join(" "),
    ).toMatchObject({ kind: "deny", code: "invalid_target_repo" });
  }

  const sameHostAliases = `${OLD},third-org/fake-repo`;
  expect(
    analyzeGhCommand(
      ["api", "--hostname", "ghe.example.com", "--hostname", "github.com", `repos/${NEW}/pulls`],
      { boundRepo: NEW, boundRepoAliases: sameHostAliases },
    ),
  ).toMatchObject({ kind: "deny", code: "repo_mismatch" });
  expect(
    analyzeGhCommand(["issue", "comment", "1", "-R", OLD, "-b", "hello"], {
      boundRepo: NEW,
      boundRepoAliases: sameHostAliases,
      env: { GH_HOST: "ghe.example.com" },
    }),
  ).toMatchObject({ kind: "deny", code: "repo_mismatch" });
  expect(
    analyzeGhCommand(["api", "--hostname", "ghe.example.com", `repos/${OLD}/pulls`], {
      boundRepo: `ghe.example.com/${NEW}`,
      boundRepoAliases: `ghe.example.com/${OLD}`,
    }),
  ).toMatchObject({ kind: "passthrough" });
});

it("rejects cross-host boundRepoAliases as invalid_target_repo (including gh api placeholder + GH_HOST)", () => {
  const crossHostAliases = `ghe.example.com/${OLD}`;
  expect(resolveBoundRepoSet(NEW, crossHostAliases)).toMatchObject({ ok: false });
  expect(resolveBoundRepoSet(NEW, `https://ghe.example.com/${OLD}.git`)).toMatchObject({ ok: false });
  expect(resolveBoundRepoSet(NEW, `git@ghe.example.com:${OLD}.git`)).toMatchObject({ ok: false });
  expect(resolveBoundRepoSet(`ghe.example.com/${NEW}`, OLD)).toMatchObject({ ok: false });

  expect(
    verifyGhTargetRepo({
      rawRepos: [],
      env: { GH_HOST: "ghe.example.com" },
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
    }),
  ).toMatchObject({ ok: false, code: "invalid_target_repo" });
  expect(
    verifyGhApiBoundRepo({
      endpoints: ["repos/:owner/:repo/pulls"],
      env: { GH_HOST: "ghe.example.com" },
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
    }),
  ).toMatchObject({ ok: false, code: "invalid_target_repo" });
  expect(
    analyzeGhCommand(["api", "repos/:owner/:repo/pulls"], {
      boundRepo: NEW,
      boundRepoAliases: crossHostAliases,
      env: { GH_HOST: "ghe.example.com" },
    }),
  ).toMatchObject({ kind: "deny", code: "invalid_target_repo" });
});
