import { afterEach, expect, it } from "vitest";
import { GH_API_FORBIDDEN, writeFakeGh, type FakeGh } from "./github-cli-test-fixture.ts";
import { createGithubCliAdapter } from "./github-cli.ts";

const activeFakeGhs: FakeGh[] = [];

afterEach(() => {
  for (const gh of activeFakeGhs.splice(0)) gh.dispose();
});

function createFakeGh(behavior: Parameters<typeof writeFakeGh>[0]): FakeGh {
  const gh = writeFakeGh(behavior);
  activeFakeGhs.push(gh);
  return gh;
}

it("expands {org} from remote owner, executes read-only GET, and shares cache across repos in the same org", async () => {
  const payload = {
    total_count: 1,
    runners: [{ id: 1, name: "fixture-org-box-01", status: "online", busy: false, labels: [] }],
  };
  const gh = createFakeGh({ stdout: JSON.stringify(payload) });
  const clock = { ms: 1_000_000 };
  const adapter = createGithubCliAdapter({
    ghCommand: gh.command,
    timeoutMs: 3_000,
    cacheTtlMs: 10_000,
    now: () => clock.ms,
  });

  const first = await adapter.readApi(
    "github.com/fixture-org/repo-alpha",
    "orgs/{org}/actions/runners?per_page=100",
  );
  const second = await adapter.readApi(
    "github.com/fixture-org/repo-beta",
    "orgs/{org}/actions/runners?per_page=100",
  );

  expect(first).toEqual({ ok: true, data: payload });
  expect(second).toEqual({ ok: true, data: payload });
  const calls = gh.calls();
  expect(calls).toHaveLength(1);
  expect(calls[0]?.argv).toEqual([
    "api",
    "--method",
    "GET",
    "orgs/fixture-org/actions/runners?per_page=100",
  ]);

  clock.ms += 10_001;
  const third = await adapter.readApi(
    "github.com/fixture-org/repo-beta",
    "orgs/{org}/actions/runners?per_page=100",
  );
  expect(third).toEqual({ ok: true, data: payload });
  expect(gh.calls()).toHaveLength(2);
});

it("rejects foreign org paths without invoking gh and shares failure classification", async () => {
  const gh = createFakeGh(GH_API_FORBIDDEN);
  const adapter = createGithubCliAdapter({
    ghCommand: gh.command,
    timeoutMs: 3_000,
    cacheTtlMs: 0,
  });

  expect(
    await adapter.readApi("github.com/fixture-org/repo-alpha", "orgs/other-org/actions/runners"),
  ).toEqual({ ok: false, reason: "failed" });
  expect(gh.calls()).toHaveLength(0);

  expect(
    await adapter.readApi("gitlab.example.com/fixture-org/repo-alpha", "orgs/{org}/actions/runners"),
  ).toEqual({ ok: false, reason: "not_on_github" });
  expect(gh.calls()).toHaveLength(0);

  expect(
    await adapter.readApi("github.com/fixture-org/repo-alpha", "orgs/{org}/actions/runners"),
  ).toEqual({ ok: false, reason: "no_access" });
  expect(gh.calls()).toHaveLength(1);
});
