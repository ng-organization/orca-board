// @vitest-environment happy-dom
import { AgentSummarySchema, parseJson, type AgentProvider, type AgentSummary, type SlashCommand } from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { MessageComposer } from "../composer/MessageComposer.tsx";

afterEach(() => {
  cleanup();
});

function makeAgent(
  provider: AgentProvider,
  overrides?: { readonly id?: "m1:t1" | "m1:t2" | "m1:t3"; readonly status?: "idle" | "waiting" },
): AgentSummary {
  const id = overrides?.id ?? (provider === "claude_code" ? "m1:t1" : "m1:t2");
  const status = overrides?.status ?? "idle";
  return AgentSummarySchema.parse({
    id, terminalId: id, machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
    name: provider === "claude_code" ? `claude-${id}` : `${provider}-dev`,
    parentTerminalId: null, roleLabel: null, groupLabel: null, provider, status,
    waitingKind: status === "waiting" ? "approval" : null,
    statusSince: "2026-12-10T09:00:00.000Z", activity: null, turnSeq: 1,
  });
}

function makeCommands(count: number): readonly SlashCommand[] {
  return [...Array(count).keys()].map((i) => {
    const n = String(i + 1).padStart(3, "0");
    return { name: `skill-${n}`, description: `Skill description ${n}`, argumentHint: "[arg]", aliases: [], builtin: i === 0 };
  });
}

interface RenderComposerOptions {
  readonly agent: AgentSummary;
  readonly commands?: readonly SlashCommand[];
  readonly supported?: boolean;
  readonly unavailable?: boolean;
  readonly locale?: "zh-CN" | "en";
}

function createFakeSlashFetch(
  options: RenderComposerOptions,
  calls: { readonly refresh: boolean }[],
  sent: string[],
): typeof globalThis.fetch {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const msgMatch = /^\/api\/agents\/([^/]+)\/messages$/u.exec(decodeURIComponent(url.pathname));
    if (req.method === "POST" && msgMatch !== null) {
      const body = parseJson(await req.text(), z.looseObject({ text: z.string() }));
      sent.push(body.text);
      return new Response(
        JSON.stringify({
          messageId: "msg:001122334455",
          agentId: msgMatch[1] ?? "m1:t1",
          deliveryState: "delivered",
          sentAt: "2026-12-10T09:00:01.000Z",
          imageCount: 0,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    calls.push({ refresh: url.searchParams.get("refresh") === "true" });
    const body = options.unavailable === true
      ? { defined: true, status: 502, code: "SLASH_COMMANDS_UNAVAILABLE", message: "SLASH_COMMANDS_UNAVAILABLE", data: { params: { reason: "probe_failed" }, retryable: true, aiHint: "retry_with_backoff" } }
      : { supported: options.supported ?? true, commands: [...(options.commands ?? makeCommands(3))], fetchedAt: "2026-12-10T09:00:00.000Z" };
    return new Response(JSON.stringify(body), {
      status: options.unavailable === true ? 502 : 200,
      headers: { "content-type": "application/json" },
    });
  };
}

function renderComposer(options: RenderComposerOptions) {
  const calls: { readonly refresh: boolean }[] = [];
  const sent: string[] = [];
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: createFakeSlashFetch(options, calls, sent),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const buildTree = (agent: AgentSummary, isDisconnected = false) => (
    <QueryClientProvider client={queryClient}>
      <MessageComposer
        locale={options.locale ?? "zh-CN"}
        apiBundle={apiBundle}
        agent={agent}
        viewingPreviousSession={false}
        isDisconnected={isDisconnected}
        quotes={[]}
        onRemoveQuote={() => undefined}
        onQuotesSent={() => undefined}
        onBackToCurrentSession={() => undefined}
        onOpenTerminalFallback={() => undefined}
        onMessageSent={() => undefined}
        onUnauthorized={() => undefined}
        onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>
  );
  const rendered = render(buildTree(options.agent));
  return {
    calls,
    sent,
    rerenderAgent: (nextAgent: AgentSummary, isDisconnected = false) => {
      rendered.rerender(buildTree(nextAgent, isDisconnected));
    },
  };
}

it("does not intercept picker or send keys while IME composition is active", async () => {
  const user = userEvent.setup();
  const { sent } = renderComposer({ agent: makeAgent("claude_code") });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "/");
  await waitFor(() => {
    expect(screen.getAllByRole("option")).toHaveLength(3);
  });
  const initialActive = textarea.getAttribute("aria-activedescendant");
  expect(initialActive).not.toBeNull();

  fireEvent.compositionStart(textarea);
  for (const key of ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"]) {
    const notCanceled = fireEvent.keyDown(textarea, { key });
    expect(notCanceled).toBe(true);
  }
  expect(textarea.getAttribute("aria-activedescendant")).toBe(initialActive);
  expect(screen.getByRole("listbox")).toBeTruthy();
  expect(sent).toEqual([]);

  fireEvent.compositionEnd(textarea);
  const composingEvent = new KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
    isComposing: true,
  });
  textarea.dispatchEvent(composingEvent);
  expect(composingEvent.defaultPrevented).toBe(false);
  expect(screen.getByRole("listbox")).toBeTruthy();

  fireEvent.keyDown(textarea, { key: "ArrowDown" });
  expect(textarea.getAttribute("aria-activedescendant")).not.toBe(initialActive);
  fireEvent.keyDown(textarea, { key: "Enter" });
  await waitFor(() => {
    expect(screen.queryByRole("listbox")).toBeNull();
  });
  expect(sent).toEqual([]);
  expect((textarea instanceof HTMLTextAreaElement ? textarea.value : "")).toBe("/skill-002 ");
});

it("handles 150 commands smoothly when filtering and navigating", async () => {
  const user = userEvent.setup();
  renderComposer({
    agent: makeAgent("claude_code"),
    commands: makeCommands(150),
  });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "/");
  await waitFor(() => {
    expect(screen.getAllByRole("option")).toHaveLength(150);
  });

  await user.type(textarea, "skill-14");
  await waitFor(() => {
    expect(screen.getAllByRole("option")).toHaveLength(10);
  });

  fireEvent.keyDown(textarea, { key: "ArrowDown" });
  fireEvent.keyDown(textarea, { key: "Tab" });
  await waitFor(() => {
    expect(screen.queryByRole("listbox")).toBeNull();
  });
  expect(textarea instanceof HTMLTextAreaElement ? textarea.value : "").toBe("/skill-141 ");
  expect(textarea instanceof HTMLTextAreaElement ? textarea.selectionStart : -1).toBe(11);
});

it("does not open picker when backend reports supported=false or agent provider is unsupported", async () => {
  const user = userEvent.setup();
  const codexRun = renderComposer({ agent: makeAgent("codex") });
  await user.type(screen.getByTestId("composer-textarea"), "/");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(codexRun.calls).toEqual([]);
  cleanup();

  const unsupportedRun = renderComposer({
    agent: makeAgent("claude_code"),
    supported: false,
    commands: [],
  });
  await waitFor(() => {
    expect(unsupportedRun.calls).toHaveLength(1);
  });
  await user.type(screen.getByTestId("composer-textarea"), "/");
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("shows localized unavailable error and still allows sending with Enter", async () => {
  const user = userEvent.setup();
  const { sent } = renderComposer({
    agent: makeAgent("claude_code"),
    unavailable: true,
    locale: "en",
  });
  const textarea = screen.getByTestId("composer-textarea");
  await user.type(textarea, "/custom");
  await waitFor(() => {
    expect(
      screen.getByText(
        "Slash commands are currently unavailable for this agent (probe_failed).",
      ),
    ).toBeTruthy();
  });
  await user.keyboard("{Enter}");
  await waitFor(() => {
    expect(sent).toEqual(["/custom"]);
  });
});

it("resets stuck IME composition flag when composer is disabled, locked, or blurred without compositionend", async () => {
  const user = userEvent.setup();
  const idleAgent = makeAgent("claude_code", { id: "m1:t1", status: "idle" });
  const { sent, rerenderAgent } = renderComposer({ agent: idleAgent });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "hello");
  fireEvent.compositionStart(textarea);
  rerenderAgent(idleAgent, true);
  rerenderAgent(idleAgent, false);
  fireEvent.keyDown(textarea, { key: "Enter" });
  await waitFor(() => { expect(sent).toEqual(["hello"]); });

  await user.type(textarea, "locked");
  fireEvent.compositionStart(textarea);
  rerenderAgent(makeAgent("claude_code", { id: "m1:t1", status: "waiting" }));
  expect(screen.getByTestId("composer-lock-banner")).toBeTruthy();
  rerenderAgent(idleAgent);
  const remounted = screen.getByTestId("composer-textarea");
  fireEvent.keyDown(remounted, { key: "Enter" });
  await waitFor(() => { expect(sent).toEqual(["hello", "locked"]); });

  await user.type(remounted, "world");
  fireEvent.compositionStart(remounted);
  fireEvent.blur(remounted);
  fireEvent.focus(remounted);
  fireEvent.keyDown(remounted, { key: "Enter" });
  await waitFor(() => { expect(sent).toEqual(["hello", "locked", "world"]); });
});

it("resets Escape-dismissed state when switching to another Claude agent", async () => {
  const user = userEvent.setup();
  const { rerenderAgent } = renderComposer({
    agent: makeAgent("claude_code", { id: "m1:t1" }),
  });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "/");
  await waitFor(() => {
    expect(screen.getAllByRole("option")).toHaveLength(3);
  });

  fireEvent.keyDown(textarea, { key: "Escape" });
  expect(screen.queryByRole("listbox")).toBeNull();

  rerenderAgent(makeAgent("claude_code", { id: "m1:t3" }));
  await waitFor(() => {
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(screen.getAllByRole("option")).toHaveLength(3);
  });
});

it("uses stable command-name option ids and resets listbox scrollTop when filtered list changes", async () => {
  const user = userEvent.setup();
  renderComposer({
    agent: makeAgent("claude_code"),
    commands: makeCommands(20),
  });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "/");
  await waitFor(() => {
    expect(screen.getAllByRole("option")).toHaveLength(20);
  });

  const listbox = screen.getByRole("listbox");
  const optTenBefore = screen
    .getAllByRole("option")
    .find((el) => el.textContent.includes("/skill-010"));
  expect(optTenBefore?.id).toBeTruthy();
  expect(optTenBefore?.id).toMatch(/^[^\s]+$/u);

  listbox.scrollTop = 200;
  await user.type(textarea, "skill-01");
  await waitFor(() => {
    expect(screen.getAllByRole("option")).toHaveLength(10);
  });

  const optTenAfter = screen
    .getAllByRole("option")
    .find((el) => el.textContent.includes("/skill-010"));
  expect(optTenAfter?.id).toBe(optTenBefore?.id);
  expect(listbox.scrollTop).toBe(0);
});

it("renders Skills & commands header title alongside Refresh button and triggers refresh=true", async () => {
  const user = userEvent.setup();
  const { calls } = renderComposer({ agent: makeAgent("claude_code") });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "/");
  await waitFor(() => {
    expect(screen.getAllByRole("option")).toHaveLength(3);
  });
  expect(screen.getByText("技能与命令")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => {
    expect(calls.some((call) => call.refresh)).toBe(true);
  });
});
