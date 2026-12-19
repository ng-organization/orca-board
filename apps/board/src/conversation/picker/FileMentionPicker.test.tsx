// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  parseJson,
  type AgentFilesUnavailableReason,
  type AgentSummary,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { MessageComposer } from "../composer/MessageComposer.tsx";

afterEach(() => {
  cleanup();
});

function makeAgent(provider: "claude_code" | "agy", id: "m1:t1" | "m1:t2" = "m1:t1"): AgentSummary {
  return AgentSummarySchema.parse({
    id, terminalId: id, machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
    name: provider === "claude_code" ? "claude-dev" : `agy-${id}`,
    parentTerminalId: null, roleLabel: null, groupLabel: null, provider, status: "idle",
    waitingKind: null, statusSince: "2026-12-11T09:00:00.000Z", activity: null, turnSeq: 1,
  });
}

interface FilesFetchCall { readonly query: string; readonly refresh: boolean; }
type FilesReply =
  | { readonly root: string; readonly files: readonly string[] }
  | { readonly unavailable: AgentFilesUnavailableReason };

function makeFilesResponse(reply: FilesReply): Response {
  if ("unavailable" in reply) {
    return new Response(
      JSON.stringify({
        defined: true, status: 502, code: "AGENT_FILES_UNAVAILABLE", message: "AGENT_FILES_UNAVAILABLE",
        data: { params: { reason: reply.unavailable }, retryable: reply.unavailable !== "not_in_git_repo", aiHint: "retry_with_backoff" },
      }),
      { status: 502, headers: { "content-type": "application/json" } },
    );
  }
  return new Response(
    JSON.stringify({
      root: reply.root, files: reply.files.map((path) => ({ path })),
      truncated: false, indexTruncated: false, fetchedAt: "2026-12-11T09:00:00.000Z",
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function createFakeFetch(
  handler: (call: FilesFetchCall) => FilesReply | Promise<FilesReply>,
  calls: FilesFetchCall[],
  sendOpts?: { readonly sent?: string[]; readonly sendGate?: Promise<void> },
): typeof globalThis.fetch {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    const msgMatch = /^\/api\/agents\/([^/]+)\/messages$/u.exec(path);
    if (req.method === "POST" && msgMatch !== null) {
      const body = parseJson(await req.text(), z.looseObject({ text: z.string() }));
      sendOpts?.sent?.push(body.text);
      if (sendOpts?.sendGate !== undefined) await sendOpts.sendGate;
      return new Response(
        JSON.stringify({
          messageId: "msg:001122334455", agentId: msgMatch[1] ?? "m1:t1",
          deliveryState: "delivered", sentAt: "2026-12-11T09:00:01.000Z", imageCount: 0,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (path.endsWith("/slash-commands")) {
      return new Response(
        JSON.stringify({ supported: true, commands: [], fetchedAt: "2026-12-11T09:00:00.000Z" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const call: FilesFetchCall = {
      query: url.searchParams.get("query") ?? "",
      refresh: url.searchParams.get("refresh") === "true",
    };
    calls.push(call);
    return makeFilesResponse(await handler(call));
  };
}

function renderFileComposer(options: {
  readonly agent?: AgentSummary; readonly projectName?: string | null;
  readonly locale?: "zh-CN" | "en"; readonly strictMode?: boolean;
  readonly handler: (call: FilesFetchCall) => FilesReply | Promise<FilesReply>;
}) {
  const calls: FilesFetchCall[] = [];
  const sent: string[] = [];
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-owner",
    fetch: createFakeFetch(options.handler, calls, { sent }),
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const buildTree = (agent: AgentSummary) => {
    const inner = (
      <QueryClientProvider client={queryClient}>
        <MessageComposer
          locale={options.locale ?? "zh-CN"} apiBundle={apiBundle}
          agent={agent} projectName={options.projectName} viewingPreviousSession={false} quotes={[]}
          onRemoveQuote={() => undefined} onQuotesSent={() => undefined}
          onBackToCurrentSession={() => undefined} onOpenTerminalFallback={() => undefined}
          onMessageSent={() => undefined} onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
        />
      </QueryClientProvider>
    );
    return options.strictMode === true ? <StrictMode>{inner}</StrictMode> : inner;
  };
  const rendered = render(buildTree(options.agent ?? makeAgent("agy")));
  return { calls, sent, rerenderAgent: (next: AgentSummary) => { rendered.rerender(buildTree(next)); } };
}

it("does not intercept file picker navigation or selection keys during IME composition", async () => {
  const user = userEvent.setup();
  const { sent } = renderFileComposer({
    handler: () => ({ root: "/work/repo", files: ["README.md", "src/app.ts"] }),
  });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "@");
  await waitFor(() => { expect(screen.getAllByRole("option")).toHaveLength(2); });
  const initialActive = textarea.getAttribute("aria-activedescendant");
  expect(initialActive).not.toBeNull();

  fireEvent.compositionStart(textarea);
  for (const key of ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"]) {
    expect(fireEvent.keyDown(textarea, { key })).toBe(true);
  }
  expect(textarea.getAttribute("aria-activedescendant")).toBe(initialActive);
  expect(sent).toEqual([]);

  fireEvent.compositionEnd(textarea);
  fireEvent.keyDown(textarea, { key: "ArrowDown" });
  fireEvent.keyDown(textarea, { key: "Enter" });
  await waitFor(() => { expect(screen.queryByRole("listbox")).toBeNull(); });
  expect(textarea instanceof HTMLTextAreaElement ? textarea.value : "").toBe("/work/repo/src/app.ts ");
  expect(sent).toEqual([]);
});

it("shows dedicated not-in-git-repo message without retry button and still allows sending", async () => {
  const user = userEvent.setup();
  const { sent } = renderFileComposer({ locale: "zh-CN", handler: () => ({ unavailable: "not_in_git_repo" }) });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "@");
  await waitFor(() => { expect(screen.getByText("当前工作目录不在 git 仓库里")).toBeTruthy(); });
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();

  await user.keyboard("{Enter}");
  await waitFor(() => { expect(sent).toEqual(["@"]); });
});

it("ignores stale responses when an earlier query resolves after a newer query", async () => {
  const user = userEvent.setup();
  let resolveStale: (reply: FilesReply) => void = () => undefined;
  const stalePromise = new Promise<FilesReply>((resolve) => { resolveStale = resolve; });

  renderFileComposer({
    handler: (call) => call.query === "" ? stalePromise : { root: "/work/repo", files: ["src/components/ComposerBox.tsx"] },
  });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "@");
  await waitFor(() => { expect(screen.getByText("读取中…")).toBeTruthy(); });
  await user.type(textarea, "comp");
  await waitFor(() => { expect(screen.getByRole("option").textContent).toContain("ComposerBox.tsx"); });

  resolveStale({ root: "/work/repo", files: ["stale-file.ts"] });
  await Promise.resolve();
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(screen.getByRole("option").textContent).toContain("ComposerBox.tsx");
});

it("retains previous ready results without flashing loading while next query is pending, blocks stale Enter/Tab selection, and selects new match once resolved", async () => {
  const user = userEvent.setup();
  let resolveComp: (reply: FilesReply) => void = () => undefined;
  const pendingComp = new Promise<FilesReply>((resolve) => { resolveComp = resolve; });
  let resolveEmpty: (reply: FilesReply) => void = () => undefined;
  const pendingEmpty = new Promise<FilesReply>((resolve) => { resolveEmpty = resolve; });
  const { sent } = renderFileComposer({
    projectName: "orca-demo",
    handler: (call) => {
      if (call.query === "comp") return pendingComp;
      if (call.query === "compz") return pendingEmpty;
      return { root: "/work/orca-demo", files: ["src/color.ts"] };
    },
  });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "@co");
  await waitFor(() => { expect(screen.getByRole("option").textContent).toContain("color.ts"); });
  expect(screen.getByText("文件 · orca-demo")).toBeTruthy();

  await user.type(textarea, "mp");
  expect(screen.queryByText("读取中…")).toBeNull();
  expect(screen.getByText("文件 · orca-demo")).toBeTruthy();
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(screen.getByRole("option").textContent).toContain("color.ts");
  expect(textarea.getAttribute("aria-activedescendant")).toBeNull();

  fireEvent.keyDown(textarea, { key: "Tab" });
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(textarea instanceof HTMLTextAreaElement ? textarea.value : "").toBe("@comp");
  expect(sent).toEqual([]);

  resolveComp({ root: "/work/orca-demo", files: ["src/components/ComposerBox.tsx"] });
  await waitFor(() => { expect(screen.getByRole("option").textContent).toContain("ComposerBox.tsx"); });
  expect(textarea.getAttribute("aria-activedescendant")).not.toBeNull();

  await user.type(textarea, "z");
  expect(screen.queryByText("读取中…")).toBeNull();
  resolveEmpty({ root: "/work/orca-demo", files: [] });
  await waitFor(() => { expect(screen.getByText("没有匹配的文件")).toBeTruthy(); });
  expect(screen.getByText("文件 · orca-demo")).toBeTruthy();
  expect(screen.queryAllByRole("option")).toEqual([]);

  await user.keyboard("{Backspace}");
  await waitFor(() => { expect(screen.getByRole("option").textContent).toContain("ComposerBox.tsx"); });
  await waitFor(() => { expect(textarea.getAttribute("aria-activedescendant")).not.toBeNull(); });
  fireEvent.keyDown(textarea, { key: "Enter" });
  await waitFor(() => { expect(screen.queryByRole("listbox")).toBeNull(); });
  expect(textarea instanceof HTMLTextAreaElement ? textarea.value : "").toBe("/work/orca-demo/src/components/ComposerBox.tsx ");
  expect(sent).toEqual([]);
});

it("preserves refresh=true on retry under React StrictMode double-invoked effects", async () => {
  const user = userEvent.setup();
  const { calls } = renderFileComposer({
    locale: "en", strictMode: true,
    handler: (call) => call.refresh ? { root: "/work/repo", files: ["README.md"] } : { unavailable: "git_command_failed" },
  });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "@");
  await waitFor(() => {
    expect(screen.getByText("Repository files are currently unavailable for this agent (git_command_failed).")).toBeTruthy();
  });
  expect(calls.some((c) => c.refresh)).toBe(false);

  await user.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => { expect(screen.getByRole("option").textContent).toContain("README.md"); });
  expect(calls.some((c) => c.refresh)).toBe(true);
});

it("resets tracked caret when switching agents so existing @ text does not auto-open picker", async () => {
  const user = userEvent.setup();
  const { rerenderAgent } = renderFileComposer({
    agent: makeAgent("agy", "m1:t1"),
    handler: () => ({ root: "/work/repo", files: ["src/components/ComposerBox.tsx"] }),
  });
  const textarea = screen.getByTestId("composer-textarea");

  await user.type(textarea, "@comp");
  await waitFor(() => { expect(screen.getByRole("option").textContent).toContain("ComposerBox.tsx"); });

  rerenderAgent(makeAgent("agy", "m1:t2"));
  await waitFor(() => { expect(screen.queryByRole("listbox")).toBeNull(); });
  expect(textarea instanceof HTMLTextAreaElement ? textarea.value : "").toBe("@comp");
});

it("disables composer synchronously on Enter without waiting for async mutation notifications", async () => {
  const user = userEvent.setup();
  let resolveSend: () => void = () => undefined;
  const sendGate = new Promise<void>((resolve) => { resolveSend = resolve; });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-owner",
    fetch: createFakeFetch(() => ({ unavailable: "not_in_git_repo" }), [], { sendGate }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MessageComposer
        locale="zh-CN" apiBundle={apiBundle}
        agent={makeAgent("agy")} viewingPreviousSession={false} quotes={[]}
        onRemoveQuote={() => undefined} onQuotesSent={() => undefined}
        onBackToCurrentSession={() => undefined} onOpenTerminalFallback={() => undefined}
        onMessageSent={() => undefined} onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>,
  );
  const textarea = screen.getByTestId("composer-textarea");
  await user.type(textarea, "@x");
  await waitFor(() => { expect(screen.getByText("当前工作目录不在 git 仓库里")).toBeTruthy(); });

  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(textarea instanceof HTMLTextAreaElement ? textarea.disabled : false).toBe(true);
  resolveSend();
  await waitFor(() => { expect(textarea instanceof HTMLTextAreaElement ? textarea.disabled : true).toBe(false); });
});
