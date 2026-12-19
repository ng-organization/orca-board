// @vitest-environment happy-dom
import { ISSUE_GROUP_KEYS, ProjectIdSchema } from "@orca-board/contract";
import { enMessages } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { detectInitialLocale, persistLocale, readStoredLocale } from "../../pairing/shell/locale.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { SidebarIssuesPage } from "./SidebarIssuesPage.tsx";

const ALPHA_ID = ProjectIdSchema.parse("repo:aaaaaaaaaaaaaaaa");
const BETA_ID = ProjectIdSchema.parse("repo:bbbbbbbbbbbbbbbb");
const ORIGINAL_WINDOW_STORAGE = Object.getOwnPropertyDescriptor(window, "localStorage");

afterEach(() => {
  cleanup();
  if (ORIGINAL_WINDOW_STORAGE === undefined) Reflect.deleteProperty(window, "localStorage");
  else Object.defineProperty(window, "localStorage", ORIGINAL_WINDOW_STORAGE);
  globalThis.localStorage.removeItem("orca-board.issues.expanded-projects");
});

function jsonResponse(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );
}

function emptyIssuesPayload(projectId: string, firstIssueTitle?: string) {
  const now = "2026-12-07T09:00:00.000Z";
  return {
    projectId,
    truncated: false,
    groups: ISSUE_GROUP_KEYS.map((key, idx) => ({
      key,
      issues: idx === 0 && firstIssueTitle !== undefined
        ? [{
            number: 1, title: firstIssueTitle, url: "https://github.com/example-org/example-repo/issues/1",
            labels: [], updatedAt: now, closedAt: null, pullRequests: [], workGroups: [],
          }]
        : [],
    })),
  };
}

async function expandProjectCard(user: UserEvent, projectId: string): Promise<void> {
  const card = screen.getByTestId(`issues-project-${projectId}`);
  await user.click(within(within(card).getByRole("heading", { level: 3 })).getByRole("button"));
}

it("renders empty GitHub projects message without calling issues.list when no remote_repo exists", () => {
  const fetchSpy = vi.fn<typeof globalThis.fetch>();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-owner", fetch: fetchSpy,
  });

  render(
    <SidebarIssuesPage
      locale="en" projects={[]} selectedProjectId={null} projectFilter={<div />}
      apiBundle={apiBundle} onUnauthorized={vi.fn()} onVersionMismatch={vi.fn()}
    />,
  );

  expect(screen.getByText(enMessages["board.ci_no_github_projects"])).toBeTruthy();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("retries only the failed project in All projects view without re-requesting healthy siblings", async () => {
  const user = userEvent.setup();
  const calls: string[] = [];
  let alphaFails = true;

  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      calls.push(path);
      if (path.includes(ALPHA_ID) && alphaFails) {
        return jsonResponse({
          defined: true, status: 502, code: "GITHUB_UNAVAILABLE", message: "GITHUB_UNAVAILABLE",
          data: { params: { reason: "timeout" }, retryable: true, aiHint: "retry_with_backoff" },
        }, 502);
      }
      const id = path.includes(ALPHA_ID) ? ALPHA_ID : BETA_ID;
      const title = id === ALPHA_ID ? "alpha recovered issue" : "beta steady issue";
      return jsonResponse(emptyIssuesPayload(id, title));
    },
  });

  render(
    <SidebarIssuesPage
      locale="en"
      projects={[{ id: ALPHA_ID, name: "alpha-remote" }, { id: BETA_ID, name: "beta-remote" }]}
      selectedProjectId={null} projectFilter={<div />} apiBundle={apiBundle}
      onUnauthorized={vi.fn()} onVersionMismatch={vi.fn()}
    />,
  );

  await screen.findByText(enMessages["errors.github.timeout"]);
  await expandProjectCard(user, BETA_ID);
  const betaIssue = await screen.findByText("beta steady issue");
  expect(betaIssue.closest("[hidden]")).toBeNull();
  const betaCallsBefore = calls.filter((p) => p.includes(BETA_ID)).length;

  alphaFails = false;
  await user.click(screen.getByRole("button", { name: enMessages["board.ci_retry"] }));

  await expandProjectCard(user, ALPHA_ID);
  const alphaIssue = await screen.findByText("alpha recovered issue");
  expect(alphaIssue.closest("[hidden]")).toBeNull();
  const betaCallsAfter = calls.filter((p) => p.includes(BETA_ID)).length;
  expect(betaCallsAfter).toBe(betaCallsBefore);
});

it("delegates 401 UNAUTHORIZED and 426 CONTRACT_VERSION_MISMATCH to auth callbacks", async () => {
  const onUnauthorized = vi.fn();
  const onVersionMismatch = vi.fn();
  let statusToReturn = 401;

  const makeBundle = () =>
    createBoardApiClient({
      baseUrl: "http://127.0.0.1:47130",
      getToken: () => "tok-owner",
      fetch: () => {
        const code = statusToReturn === 401 ? "UNAUTHORIZED" : "CONTRACT_VERSION_MISMATCH";
        return jsonResponse({
          defined: true, status: statusToReturn, code, message: code,
          data: { params: {}, retryable: false, aiHint: "check_credentials" },
        }, statusToReturn);
      },
    });

  const { unmount } = render(
    <SidebarIssuesPage
      locale="en" projects={[{ id: ALPHA_ID, name: "alpha-remote" }]} selectedProjectId={ALPHA_ID}
      projectFilter={<div />} apiBundle={makeBundle()}
      onUnauthorized={onUnauthorized} onVersionMismatch={onVersionMismatch}
    />,
  );
  await waitFor(() => { expect(onUnauthorized).toHaveBeenCalledTimes(1); });
  unmount();

  statusToReturn = 426;
  render(
    <SidebarIssuesPage
      locale="en" projects={[{ id: ALPHA_ID, name: "alpha-remote" }]} selectedProjectId={ALPHA_ID}
      projectFilter={<div />} apiBundle={makeBundle()}
      onUnauthorized={onUnauthorized} onVersionMismatch={onVersionMismatch}
    />,
  );
  await waitFor(() => { expect(onVersionMismatch).toHaveBeenCalledTimes(1); });
});

it("renders work group names and localized linked PR count in issue row secondary metadata", async () => {
  const basePayload = emptyIssuesPayload(ALPHA_ID, "Polish issue summary metadata row");
  const sampleUrl = basePayload.groups[0]?.issues[0]?.url ?? window.location.href;
  const payload = {
    ...basePayload,
    groups: basePayload.groups.map((group) =>
      group.key === "waiting_on_owner"
        ? {
            ...group,
            issues: group.issues.map((issue) => ({
              ...issue,
              workGroups: [{ name: "board-650", agents: [{ id: "m2:t9", status: "working" }] }],
              pullRequests: [
                { number: 701, url: sampleUrl, isDraft: false },
                { number: 702, url: sampleUrl, isDraft: true },
              ],
            })),
          }
        : group,
    ),
  };
  const apiBundle = createBoardApiClient({
    baseUrl: window.location.origin, getToken: () => "tok-owner", fetch: () => jsonResponse(payload),
  });

  render(
    <SidebarIssuesPage
      locale="zh-CN" projects={[{ id: ALPHA_ID, name: "alpha-remote" }]} selectedProjectId={ALPHA_ID}
      projectFilter={<div />} apiBundle={apiBundle} onUnauthorized={vi.fn()} onVersionMismatch={vi.fn()}
    />,
  );

  const titleEl = await screen.findByText("Polish issue summary metadata row");
  const rowButton = titleEl.closest("button");
  expect(rowButton).not.toBeNull();
  expect(rowButton?.textContent).toContain("board-650");
  expect(rowButton?.textContent).toContain("关联 2 个 PR");
});

it("falls back cleanly in locale helpers when window.localStorage getter throws SecurityError", () => {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get() { throw new DOMException("localStorage blocked", "SecurityError"); },
  });
  expect(readStoredLocale()).toBeNull();
  expect(detectInitialLocale({ navigatorLanguage: "en-US" })).toBe("en");
  expect(detectInitialLocale({ navigatorLanguage: "zh-CN" })).toBe("zh-CN");
  expect(() => { persistLocale("en"); }).not.toThrow();
});
