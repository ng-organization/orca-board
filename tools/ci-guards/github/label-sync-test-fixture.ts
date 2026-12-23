import { syncIssueLabelChangeToOpenPrs } from "./check-issue-label-sync.ts";
import { ISSUE, LABEL_AT_MS, iso, type FakeGitHub } from "./fake-github-actions-test-fixture.ts";
import type { WaitRunCompletionOptions } from "./rerun-after-label-change.ts";

/** 在假 GitHub 前面截下某些请求；返回 null 就照常交给它。 */
export type Intercept = (method: string, path: string) => Response | null;

export function sync(
  github: FakeGitHub,
  options: { readonly intercept?: Intercept; readonly wait?: WaitRunCompletionOptions } = {},
): ReturnType<typeof syncIssueLabelChangeToOpenPrs> {
  return syncIssueLabelChangeToOpenPrs({
    client: {
      repo: { owner: "ng-technology-llc", repo: "orca-board" },
      token: "test-token",
      fetchImpl: (input, init) => {
        const path = new URL(input).pathname.replace(/^\/repos\/[^/]+\/[^/]+/u, "");
        const intercepted = options.intercept?.(init?.method ?? "GET", path) ?? null;
        return intercepted === null ? github.fetchImpl(input, init) : Promise.resolve(intercepted);
      },
    },
    issueNumber: ISSUE,
    labelName: "bug",
    labelChangedAt: iso(LABEL_AT_MS),
    waitOptions: { now: github.now, sleep: github.sleep, ...options.wait },
  });
}

export function serverError(): Response {
  return new Response(JSON.stringify({ message: "Server Error" }), { status: 502 });
}
