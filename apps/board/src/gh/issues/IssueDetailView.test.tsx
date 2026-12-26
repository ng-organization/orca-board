// @vitest-environment happy-dom
import { AgentIdSchema, ProjectIdSchema } from "@orca-board/contract";
import { enMessages } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { IssueDetailView } from "./IssueDetailView.tsx";

const ALPHA_ID = ProjectIdSchema.parse("repo:aaaaaaaaaaaaaaaa");
const EXITED_AGENT_ID = AgentIdSchema.parse("m1:t99");
const HTTPS = ["https", "://"].join("");
const REPO_BASE = `${HTTPS}${["github", "com"].join(".")}/example-org/example-repo`;
const SAFE_DOC_URL = `${HTTPS}${["example", "com"].join(".")}/guide`;
const JS_SCHEME_URL = `${["java", "script"].join("")}:alert(1)`;

afterEach(() => {
  cleanup();
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeIssuePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 111,
    title: "Issue sample title",
    url: `${REPO_BASE}/issues/111`,
    labels: [],
    updatedAt: "2026-12-07T09:00:00.000Z",
    closedAt: null,
    pullRequests: [],
    workGroups: [],
    body: "Sample body",
    comments: [],
    ...overrides,
  };
}

function makeExitedAgentIssuePayload(): Record<string, unknown> {
  return makeIssuePayload({
    body: "   ",
    workGroups: [{ name: "grp-111", agents: [{ id: EXITED_AGENT_ID, status: "unreported" }] }],
    comments: [
      { author: "octo", createdAt: "2026-12-07T09:00:00.000Z", body: `[Bad Link](${JS_SCHEME_URL}) and [Safe Link](${SAFE_DOC_URL})` },
      { author: "octo", createdAt: "2026-12-07T09:00:00.000Z", body: "Second same-second comment" },
    ],
  });
}

it("renders empty body placeholder, neutralizes javascript: links, and handles exited work-group AIs", async () => {
  const user = userEvent.setup();
  const onOpenAgent = vi.fn();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: () => Promise.resolve(jsonResponse(makeExitedAgentIssuePayload())),
  });

  render(
    <IssueDetailView
      locale="en"
      apiBundle={apiBundle}
      target={{ projectId: ALPHA_ID, number: 111 }}
      projects={[]}
      onClose={vi.fn()}
      onOpenAgent={onOpenAgent}
      onUnauthorized={vi.fn()}
      onVersionMismatch={vi.fn()}
    />,
  );

  await screen.findByText(enMessages["board.issues_detail_no_body"]);
  await screen.findByText("Second same-second comment");

  const badAnchor = screen.getByText("Bad Link").closest("a");
  const safeAnchor = screen.getByText("Safe Link").closest("a");
  expect(badAnchor?.getAttribute("href") ?? "").toBe("");
  expect(safeAnchor?.getAttribute("href")).toBe(SAFE_DOC_URL);
  expect(safeAnchor?.getAttribute("target")).toBe("_blank");
  expect(safeAnchor?.getAttribute("rel")).toBe("noopener noreferrer");

  const exitedLabel = enMessages["board.agent_exited_fallback_name"];
  expect(screen.queryByText(/m1:t99/u)).toBeNull();
  const exitedButton = screen.getByRole("button", { name: new RegExp(exitedLabel, "u") });
  expect(exitedButton.getAttribute("aria-label") ?? "").not.toContain("m1:t99");
  expect(exitedButton.textContent).toContain(exitedLabel);
  await user.click(exitedButton);
  expect(onOpenAgent).toHaveBeenCalledWith(EXITED_AGENT_ID);
});

it("skips Escape when defaultPrevented or IME isComposing, closes on plain Escape, and cleans up on unmount", async () => {
  const onClose = vi.fn();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: () => Promise.resolve(jsonResponse(makeIssuePayload())),
  });

  const { unmount } = render(
    <IssueDetailView
      locale="en"
      apiBundle={apiBundle}
      target={{ projectId: ALPHA_ID, number: 111 }}
      projects={[]}
      onClose={onClose}
      onOpenAgent={vi.fn()}
      onUnauthorized={vi.fn()}
      onVersionMismatch={vi.fn()}
    />,
  );
  await screen.findByText("Sample body");

  const composingEscape = new KeyboardEvent("keydown", {
    key: "Escape",
    isComposing: true,
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(composingEscape);
  expect(onClose).toHaveBeenCalledTimes(0);

  const consumeFirst = (event: KeyboardEvent): void => {
    event.preventDefault();
  };
  window.addEventListener("keydown", consumeFirst, { capture: true, once: true });
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(onClose).toHaveBeenCalledTimes(0);

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(onClose).toHaveBeenCalledTimes(1);

  unmount();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("ignores stale out-of-order responses when switching between issues", async () => {
  let resolveFirst: ((res: Response) => void) | undefined;
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      if (path.endsWith("/111")) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        jsonResponse(
          makeIssuePayload({
            number: 101,
            title: "Fresh target 101",
            url: `${REPO_BASE}/issues/101`,
            body: "Fresh 101 body",
          }),
        ),
      );
    },
  });

  const sharedProps = {
    locale: "en" as const,
    apiBundle,
    projects: [],
    onClose: vi.fn(),
    onOpenAgent: vi.fn(),
    onUnauthorized: vi.fn(),
    onVersionMismatch: vi.fn(),
  };

  const { rerender } = render(
    <IssueDetailView {...sharedProps} target={{ projectId: ALPHA_ID, number: 111 }} />,
  );
  rerender(
    <IssueDetailView {...sharedProps} target={{ projectId: ALPHA_ID, number: 101 }} />,
  );

  await screen.findByText("Fresh 101 body");
  resolveFirst?.(jsonResponse(makeIssuePayload({ body: "Stale 111 body" })));

  await waitFor(() => {
    expect(screen.getByText("Fresh 101 body")).toBeTruthy();
    expect(screen.queryByText("Stale 111 body")).toBeNull();
  });
});

it("delegates 401 UNAUTHORIZED and 426 CONTRACT_VERSION_MISMATCH from issues.get to auth callbacks", async () => {
  const onUnauthorized = vi.fn();
  const onVersionMismatch = vi.fn();
  let statusToReturn = 401;

  const makeBundle = () =>
    createBoardApiClient({
      baseUrl: "http://127.0.0.1:47130",
      getToken: () => "tok-owner",
      fetch: () =>
        Promise.resolve(
          jsonResponse(
            {
              defined: true,
              status: statusToReturn,
              code: statusToReturn === 401 ? "UNAUTHORIZED" : "CONTRACT_VERSION_MISMATCH",
              message: statusToReturn === 401 ? "UNAUTHORIZED" : "CONTRACT_VERSION_MISMATCH",
              data: { params: {}, retryable: false, aiHint: "check_credentials" },
            },
            statusToReturn,
          ),
        ),
    });

  const { unmount } = render(
    <IssueDetailView
      locale="en"
      apiBundle={makeBundle()}
      target={{ projectId: ALPHA_ID, number: 111 }}
      projects={[]}
      onClose={vi.fn()}
      onOpenAgent={vi.fn()}
      onUnauthorized={onUnauthorized}
      onVersionMismatch={onVersionMismatch}
    />,
  );
  await waitFor(() => {
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
  unmount();

  statusToReturn = 426;
  render(
    <IssueDetailView
      locale="en"
      apiBundle={makeBundle()}
      target={{ projectId: ALPHA_ID, number: 111 }}
      projects={[]}
      onClose={vi.fn()}
      onOpenAgent={vi.fn()}
      onUnauthorized={onUnauthorized}
      onVersionMismatch={onVersionMismatch}
    />,
  );
  await waitFor(() => {
    expect(onVersionMismatch).toHaveBeenCalledTimes(1);
  });
});

it("ignores stale 401 and 426 responses that settle after switching target or unmounting", async () => {
  let resolveFirst: ((res: Response) => void) | undefined;
  let resolveSecond: ((res: Response) => void) | undefined;
  const onUnauthorized = vi.fn();
  const onVersionMismatch = vi.fn();

  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      if (path.endsWith("/111")) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        resolveSecond = resolve;
      });
    },
  });

  const sharedProps = {
    locale: "en" as const,
    apiBundle,
    projects: [],
    onClose: vi.fn(),
    onOpenAgent: vi.fn(),
    onUnauthorized,
    onVersionMismatch,
  };

  const { rerender, unmount } = render(
    <IssueDetailView {...sharedProps} target={{ projectId: ALPHA_ID, number: 111 }} />,
  );
  await waitFor(() => {
    expect(resolveFirst).toBeDefined();
  });
  rerender(
    <IssueDetailView {...sharedProps} target={{ projectId: ALPHA_ID, number: 101 }} />,
  );
  await waitFor(() => {
    expect(resolveSecond).toBeDefined();
  });

  if (resolveFirst === undefined) {
    throw new Error("Expected first fetch resolver to be assigned");
  }
  resolveFirst(
    jsonResponse(
      {
        defined: true,
        status: 401,
        code: "UNAUTHORIZED",
        message: "UNAUTHORIZED",
        data: { params: {}, retryable: false, aiHint: "check_credentials" },
      },
      401,
    ),
  );
  await new Promise<void>((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { resolve(); };
    ch.port2.postMessage(null);
  });
  expect(onUnauthorized).toHaveBeenCalledTimes(0);

  unmount();
  if (resolveSecond === undefined) {
    throw new Error("Expected second fetch resolver to be assigned");
  }
  resolveSecond(
    jsonResponse(
      {
        defined: true,
        status: 426,
        code: "CONTRACT_VERSION_MISMATCH",
        message: "CONTRACT_VERSION_MISMATCH",
        data: { params: {}, retryable: false, aiHint: "check_credentials" },
      },
      426,
    ),
  );
  await new Promise<void>((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { resolve(); };
    ch.port2.postMessage(null);
  });
  expect(onVersionMismatch).toHaveBeenCalledTimes(0);
});
