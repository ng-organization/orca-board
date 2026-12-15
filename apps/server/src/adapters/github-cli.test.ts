import { describe, expect, it } from "vitest";
import {
  DEFAULT_GITHUB_CLI_TIMEOUT_MS,
  MAX_GITHUB_CLI_TIMEOUT_MS,
  buildGhEnv,
  buildReadApiArgv,
  buildReadJsonArgv,
  classifyGhFailure,
  createGithubCliAdapter,
  isGhResourceNotFound,
  parseGhJsonOutput,
  parseGithubRemote,
  resolveGithubCliTimeoutMs,
} from "./github-cli.ts";

describe("parseGithubRemote", () => {
  it("parses valid github.com normalized remotes into lowercase owner/repo slugs", () => {
    expect(parseGithubRemote("github.com/acme/widgets")).toEqual({
      owner: "acme",
      repo: "widgets",
      slug: "acme/widgets",
    });
    expect(parseGithubRemote("GitHub.com/Acme.Org/My_Repo-1")).toEqual({
      owner: "acme.org",
      repo: "my_repo-1",
      slug: "acme.org/my_repo-1",
    });
  });

  it("rejects non-github hosts, custom ports, malformed paths, and flag-like segments", () => {
    for (const remote of [
      "gitlab.com/acme/widgets",
      "git.example.com/acme/widgets",
      "github.com:2222/acme/widgets",
      "github.com/acme",
      "github.com/acme/widgets/extra",
      "github.com/acme/..",
      "github.com/-acme/widgets",
      "github.com/acme/-widgets",
      "",
    ]) {
      expect(parseGithubRemote(remote)).toBeNull();
    }
  });
});

describe("buildGhEnv", () => {
  it("pins GH_HOST=github.com and strips GH_REPO, parent GH_HOST, and enterprise tokens", () => {
    const env = buildGhEnv({
      PATH: "/usr/bin",
      GH_TOKEN: "keep-token",
      GH_HOST: "ghe.internal.example",
      GH_REPO: "other/repo",
      GH_ENTERPRISE_TOKEN: "ent-secret",
      GITHUB_ENTERPRISE_TOKEN: "ent-secret-2",
    });

    expect(env["GH_HOST"]).toBe("github.com");
    expect(env["GH_REPO"]).toBeUndefined();
    expect(env["GH_ENTERPRISE_TOKEN"]).toBeUndefined();
    expect(env["GITHUB_ENTERPRISE_TOKEN"]).toBeUndefined();
    expect(env["GH_TOKEN"]).toBe("keep-token");
    expect(env["GH_PROMPT_DISABLED"]).toBe("1");
  });
});

describe("buildReadJsonArgv", () => {
  it("allows only the documented read-only subcommands and appends --repo", () => {
    const allowed: readonly (readonly string[])[] = [
      ["issue", "list", "--json", "number"],
      ["issue", "view", "1", "--json", "title"],
      ["pr", "list", "--json", "number"],
      ["pr", "view", "2", "--json", "title"],
      ["run", "list", "--json", "databaseId"],
      ["run", "view", "3", "--json", "status"],
      ["workflow", "list", "--json", "name"],
    ];
    for (const args of allowed) {
      expect(buildReadJsonArgv(args, "acme/widgets")).toEqual([...args, "--repo", "acme/widgets"]);
    }
    expect(buildReadJsonArgv(["issue", "list", "--", "extra"], "acme/widgets")).toEqual([
      "issue",
      "list",
      "--repo",
      "acme/widgets",
      "--",
      "extra",
    ]);
  });

  it("rejects non-allowlisted subcommands and caller-supplied repo override flags", () => {
    const disallowed: readonly (readonly string[])[] = [
      [],
      ["issue"],
      ["issue", "create", "--title", "x"],
      ["issue", "close", "1"],
      ["pr", "merge", "1"],
      ["run", "rerun", "1"],
      ["workflow", "run", "ci.yml"],
      ["workflow", "view", "ci.yml"],
      ["auth", "token"],
      ["api", "repos/acme/widgets"],
      ["issue", "list", "--repo", "other/repo"],
      ["issue", "list", "-R", "other/repo"],
      ["issue", "list", "--repo=other/repo"],
    ];
    for (const args of disallowed) {
      expect(buildReadJsonArgv(args, "acme/widgets")).toBeNull();
    }
  });
});

describe("buildReadApiArgv", () => {
  const target = { owner: "acme", repo: "widgets", slug: "acme/widgets" };

  it("accepts exact repos/<owner>/<repo> or orgs/<owner> paths with explicit GET", () => {
    expect(buildReadApiArgv("repos/{owner}/{repo}", target)).toEqual([
      "api",
      "--method",
      "GET",
      "repos/acme/widgets",
    ]);
    expect(buildReadApiArgv("repos/{owner}/{repo}/actions/runs?per_page=10", target)).toEqual([
      "api",
      "--method",
      "GET",
      "repos/acme/widgets/actions/runs?per_page=10",
    ]);
    expect(buildReadApiArgv("orgs/{org}/actions/runners?per_page=100", target)).toEqual([
      "api",
      "--method",
      "GET",
      "orgs/acme/actions/runners?per_page=100",
    ]);
    expect(buildReadApiArgv("orgs/acme/actions/runners", target)).toEqual([
      "api",
      "--method",
      "GET",
      "orgs/acme/actions/runners",
    ]);
  });

  it("rejects traversal, protocol prefixes, double slashes, encoded dots, and foreign paths", () => {
    for (const badPath of [
      "",
      "-XPOST",
      "repos/{owner}/{repo}/../other/issues",
      "repos/{owner}/{repo}/./issues",
      "repos/{owner}/{repo}/%2e%2e/other/issues",
      "repos/{owner}/{repo}/%2E%2E/other",
      "repos/{owner}/{repo}/%252e%252e/other",
      "repos/{owner}/{repo}/issues%2f..%2f..",
      "repos/{owner}/{repo}//issues",
      "//evil.example/repos/{owner}/{repo}/issues",
      "https://evil.example/repos/{owner}/{repo}/issues",
      "repos/{owner}/{repo}/https://evil.example",
      "repos/other/repo/issues",
      "repos/{owner}/{repo}2/issues",
      "/repos/{owner}/{repo}/issues",
      "orgs/other-org/actions/runners",
      "orgs/{org}2/actions/runners",
      "orgs/{org}/../other/actions/runners",
      "orgs/{org}/%2e%2e/other/actions/runners",
      "/orgs/{org}/actions/runners",
      "users/{owner}",
      "repos/{owner}/{repo}/issues --method POST",
    ]) {
      expect(buildReadApiArgv(badPath, target)).toBeNull();
    }
  });
});

describe("classifyGhFailure", () => {
  it("maps exit code 4 and 401/auth prompts to not_logged_in", () => {
    expect(classifyGhFailure(4, "")).toBe("not_logged_in");
    expect(classifyGhFailure(1, "gh: Bad credentials (HTTP 401)\n")).toBe("not_logged_in");
    expect(
      classifyGhFailure(
        1,
        "HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login -h github.com\n",
      ),
    ).toBe("not_logged_in");
  });

  it("maps HTTP 403 rate limits to failed instead of no_access", () => {
    expect(
      classifyGhFailure(1, "gh: API rate limit exceeded for user ID 123 (HTTP 403)\n"),
    ).toBe("failed");
    expect(
      classifyGhFailure(
        1,
        "gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)\n",
      ),
    ).toBe("failed");
    expect(
      classifyGhFailure(1, "gh: Request triggered an abuse detection mechanism (HTTP 403)\n"),
    ).toBe("failed");
  });

  it("maps HTTP 403/404 access failures, missing scope, and GraphQL unresolved repository to no_access", () => {
    expect(classifyGhFailure(1, "gh: Not Found (HTTP 404)\n")).toBe("no_access");
    expect(
      classifyGhFailure(1, "gh: Resource not accessible by integration (HTTP 403)\n"),
    ).toBe("no_access");
    expect(
      classifyGhFailure(
        1,
        "GraphQL: Could not resolve to a Repository with the name 'acme/widgets'. (repository)\n",
      ),
    ).toBe("no_access");
    expect(
      classifyGhFailure(
        1,
        'gh: Not Found (HTTP 404)\ngh: This API operation needs the "user" scope. To request it, run:  gh auth refresh -h github.com -s user\n',
      ),
    ).toBe("no_access");
  });

  it("maps unrecognized non-zero exit codes or null exit codes to failed", () => {
    expect(classifyGhFailure(1, "gh: Internal Server Error (HTTP 500)\n")).toBe("failed");
    expect(classifyGhFailure(null, "")).toBe("failed");
  });
});

describe("isGhResourceNotFound", () => {
  it("detects GraphQL unresolved issue or pull request errors without matching repository errors", () => {
    expect(
      isGhResourceNotFound(
        "GraphQL: Could not resolve to an issue or pull request with the number of 9999. (repository.issue)\n",
      ),
    ).toBe(true);
    expect(
      isGhResourceNotFound(
        "GraphQL: Could not resolve to an Issue with the number of 42.\n",
      ),
    ).toBe(true);
    expect(
      isGhResourceNotFound(
        "GraphQL: Could not resolve to a Repository with the name 'acme/widgets'. (repository)\n",
      ),
    ).toBe(false);
    expect(isGhResourceNotFound("gh: Internal Server Error (HTTP 500)\n")).toBe(false);
  });
});

describe("parseGhJsonOutput", () => {
  it("parses valid JSON values and maps malformed or empty output to failed", () => {
    expect(parseGhJsonOutput('{"ok":true,"items":[1,2]}')).toEqual({
      ok: true,
      data: { ok: true, items: [1, 2] },
    });
    expect(parseGhJsonOutput("not-json {")).toEqual({ ok: false, reason: "failed" });
    expect(parseGhJsonOutput("")).toEqual({ ok: false, reason: "failed" });
  });
});

describe("resolveGithubCliTimeoutMs", () => {
  it("falls back to 15_000 ms when omitted or undefined and preserves valid positive finite timeouts", () => {
    expect(DEFAULT_GITHUB_CLI_TIMEOUT_MS).toBe(15_000);
    expect(resolveGithubCliTimeoutMs()).toBe(15_000);
    expect(resolveGithubCliTimeoutMs(undefined)).toBe(15_000);
    expect(resolveGithubCliTimeoutMs(300)).toBe(300);
    expect(resolveGithubCliTimeoutMs(0.5)).toBe(1);
    expect(resolveGithubCliTimeoutMs(MAX_GITHUB_CLI_TIMEOUT_MS)).toBe(MAX_GITHUB_CLI_TIMEOUT_MS);
  });

  it("rejects non-positive, non-finite, or 32-bit timer overflow timeout values", () => {
    for (const invalid of [
      0,
      -1,
      -15_000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      MAX_GITHUB_CLI_TIMEOUT_MS + 1,
    ]) {
      expect(() => resolveGithubCliTimeoutMs(invalid)).toThrow(RangeError);
      expect(() => createGithubCliAdapter({ timeoutMs: invalid, cacheTtlMs: 0 })).toThrow(
        RangeError,
      );
    }
  });
});
