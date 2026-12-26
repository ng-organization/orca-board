// @vitest-environment happy-dom
import { BoardEventSchema, type BoardEvent } from "@orca-board/contract";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createBrowserCredentialStore, type StorageLike } from "../../pairing/shell/auth.ts";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import { overview as emptyOverview } from "../../work-groups/work-overview-test-fixture.ts";

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function createHashEventTarget(initialHash: string) {
  const listeners = new Set<() => void>();
  const replacedUrls: string[] = [];
  const state = { pathname: "/", search: "", hash: initialHash };
  const target = {
    location: state,
    history: {
      replaceState: (...args: readonly unknown[]) => {
        const nextUrl = typeof args[2] === "string" ? args[2] : "";
        replacedUrls.push(nextUrl);
        state.hash = "";
      },
    },
    addEventListener: (type: string, listener: () => void) => {
      if (type === "hashchange") listeners.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => {
      if (type === "hashchange") listeners.delete(listener);
    },
  };
  const navigateHash = (nextHash: string): void => {
    state.hash = nextHash;
    for (const listener of listeners) listener();
  };
  return { target, replacedUrls, navigateHash };
}

function createSnapshotAdapter(event: BoardEvent): EventStreamAdapter {
  return {
    subscribeEvents: (...args) => {
      const signal = args[1].signal;
      let sent = false;
      return Promise.resolve({
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (!sent) {
              sent = true;
              return Promise.resolve({ done: false, value: event });
            }
            return new Promise((resolve) => {
              if (signal.aborted) {
                resolve({ done: true, value: undefined });
                return;
              }
              signal.addEventListener(
                "abort",
                () => {
                  resolve({ done: true, value: undefined });
                },
                { once: true },
              );
            });
          },
        }),
      });
    },
  };
}

function makeUnreportedAndUnreachableSnapshot(): BoardEvent {
  return BoardEventSchema.parse({
    kind: "snapshot",
    seq: 1,
    serverTime: "2026-12-06T12:15:00.000Z",
    reason: "initial",
    projects: [
      {
        kind: "remote_repo",
        id: "repo:1111111111111111",
        machineCode: null,
        name: "demo-repo",
        agents: [
          {
            id: "m1:t1",
            terminalId: "m1:t1",
            machineCode: "m1",
            machineLabel: null,
            projectId: "repo:1111111111111111",
            name: "claude-missed",
            parentTerminalId: null,
            roleLabel: null,
            groupLabel: null,
            provider: "claude_code",
            status: "unreported",
            waitingKind: null,
            statusSince: "2026-12-06T12:00:00.000Z",
            activity: "Claude Code - ~/demo-repo",
            turnSeq: 0,
          },
          {
            id: "m2:t2",
            terminalId: "m2:t2",
            machineCode: "m2",
            machineLabel: "box-2",
            machineReachable: false,
            projectId: "repo:1111111111111111",
            name: "remote-agy",
            parentTerminalId: null,
            roleLabel: null,
            groupLabel: null,
            provider: "agy",
            status: "idle",
            waitingKind: null,
            statusSince: "2026-12-06T12:05:00.000Z",
            activity: null,
            turnSeq: 1,
          },
        ],
      },
    ],
  });
}

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 800 }]);
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  setViewportWidth(1024);
  vi.restoreAllMocks();
});

it("consumes #code= on same-page hashchange and exchanges credential (review #4a)", async () => {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  const { target, replacedUrls, navigateHash } = createHashEventTarget("");
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            token: "tok-from-hashchange",
            tokenType: "Bearer",
            identity: { kind: "owner" },
            device: {
              id: "dev:0194b8c2a1f04e7b",
              name: "Board",
              pairedAt: "2026-12-06T12:15:00.000Z",
              lastUsedAt: "2026-12-06T12:15:00.000Z",
            },
            expiresAt: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
  });

  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={createSnapshotAdapter(
        makeUnreportedAndUnreachableSnapshot(),
      )}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      pairingSuccessDelayMs={0}
      locationHistory={target}
    />,
  );
  expect(screen.getByTestId("auth-required")).toBeTruthy();

  navigateHash("#code=otc_same_page_99");

  await waitFor(() => {
    expect(credentialStore.read()).toBe("tok-from-hashchange");
  });
  expect(replacedUrls).toEqual(["/"]);
  await waitFor(() => {
    expect(screen.getByTestId("sidebar-project-list")).toBeTruthy();
  });
});

it("falls back to existing stored credential when a stale #code= fails exchange (review #4b)", async () => {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-existing-valid");
  const { target } = createHashEventTarget("#code=otc_already_used");
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      const jsonHeaders = { "content-type": "application/json" };
      if (path === "/api/questions") {
        return Promise.resolve(new Response(JSON.stringify({ serverTime: "2026-12-06T12:15:00.000Z", totalCount: 0, questions: [], groups: [] }), { status: 200, headers: jsonHeaders }));
      }
      if (path === "/api/work-overview") {
        return Promise.resolve(new Response(JSON.stringify(emptyOverview({})), { status: 200, headers: jsonHeaders }));
      }
      return Promise.resolve(new Response(JSON.stringify({ code: "INVALID_ONE_TIME_CODE", message: "INVALID_ONE_TIME_CODE", data: { params: {}, retryable: false, aiHint: "refresh_one_time_code" } }), { status: 401, headers: jsonHeaders }));
    },
  });

  render(
    <BoardApp
      apiBundle={apiBundle}
      eventStreamAdapter={createSnapshotAdapter(
        makeUnreportedAndUnreachableSnapshot(),
      )}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      locationHistory={target}
    />,
  );

  await waitFor(() => {
    expect(screen.getByTestId("sidebar-project-list")).toBeTruthy();
  });
  expect(screen.getByTestId("error-banner")).toBeTruthy();
  expect(credentialStore.read()).toBe("tok-existing-valid");
});

it("shows unreported restart hint even when terminal title is present, and shows unreachable machine badge (review #5)", async () => {
  setViewportWidth(390);
  const user = userEvent.setup();
  const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-valid");
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            serverTime: "2026-12-06T12:15:00.000Z",
            totalCount: 0,
            questions: [],
            groups: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
  });

  render(
    <BoardApp
      apiBundle={apiBundle}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      now={() => Date.parse("2026-12-06T12:15:00.000Z")}
      locationHistory={createHashEventTarget("").target}
      eventStreamAdapter={createSnapshotAdapter(
        makeUnreportedAndUnreachableSnapshot(),
      )}
    />,
  );

  await waitFor(() => {
    expect(screen.getByTestId("project-list")).toBeTruthy();
  });
  const overview = screen.getByTestId("project-list");
  const toggle = within(overview).getByTestId("project-row-repo:1111111111111111").querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  expect(within(overview).getByText("Claude Code - ~/demo-repo")).toBeTruthy();
  expect(
    within(overview).getByText("启动时错过上报，重开这个 AI 即可恢复报状态"),
  ).toBeTruthy();
  expect(within(overview).getByText("box-2")).toBeTruthy();
  expect(within(overview).getByText("对应电脑连不上")).toBeTruthy();

  const tickDelays = setIntervalSpy.mock.calls.map((call) => Number(call[1]));
  expect(tickDelays).toContain(15_000);
  expect(tickDelays).not.toContain(1_000);
});
