import {
  AgentIdSchema,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  ISSUE_GROUP_KEYS,
  ProjectIdSchema,
  TerminalIdSchema,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { expect, it } from "vitest";
import {
  classifyApiError,
  createBoardApiClient,
  extractGithubUnavailableReason,
  extractSlashCommandsUnavailableReason,
  getErrorMessageKey,
} from "./api-client.ts";

function makeRecordingFetch(
  seen: { readonly method: string; readonly path: string; readonly contentType: string | null }[],
): typeof globalThis.fetch {
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    expect(req.headers.get(CONTRACT_VERSION_HEADER)).toBe(CONTRACT_VERSION);
    expect(req.headers.get("authorization")).toBe("Bearer tok-owner");
    const path = decodeURIComponent(url.pathname);
    seen.push({ method: req.method, path, contentType: req.headers.get("content-type") });
    if (path === "/api/agents/m1:t1/images") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            imageId: "img:1234567890abcdef",
            agentId: "m1:t1",
            mimeType: "image/png",
            sizeBytes: 4,
            expiresAt: "2026-12-07T11:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({
          terminalId: "m1:t9",
          serverTime: "2026-12-07T10:00:00.000Z",
          cols: 120,
          rows: 40,
          content: "hello screen",
          incomplete: false,
          incompleteReason: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  };
}

it("serializes Segment 3 endpoints including multipart image uploads via OpenAPILink", async () => {
  const seen: { readonly method: string; readonly path: string; readonly contentType: string | null }[] = [];
  const bundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: makeRecordingFetch(seen),
  });

  const file = new File([new Uint8Array([1, 2, 3, 4])], "shot.png", { type: "image/png" });
  const uploaded = await bundle.client.agents.uploadImage({
    agentId: AgentIdSchema.parse("m1:t1"),
    expectedStatus: "working",
    file,
  });
  expect(uploaded.imageId).toBe("img:1234567890abcdef");

  const screen = await bundle.client.terminals.readScreen({
    terminalId: TerminalIdSchema.parse("m1:t9"),
    lines: 50,
  });
  expect(screen.content).toBe("hello screen");
  expect(seen[0]?.method).toBe("POST");
  expect(seen[0]?.path).toBe("/api/agents/m1:t1/images");
  expect(seen[0]?.contentType).toContain("multipart/form-data");
  expect(seen[1]?.method).toBe("GET");
  expect(seen[1]?.path).toBe("/api/terminals/m1:t9/screen");
});

it("classifies Segment 3 ORPC error codes cleanly", () => {
  expect(classifyApiError(new ORPCError("AGENT_STATUS_NOT_SENDABLE", { status: 409 }))).toBe("AGENT_STATUS_NOT_SENDABLE");
  expect(classifyApiError(new ORPCError("TERMINAL_NOT_READY", { status: 503 }))).toBe("TERMINAL_NOT_READY");
  expect(classifyApiError(new ORPCError("UNKNOWN", { status: 413 }))).toBe("IMAGE_TOO_LARGE");
  expect(classifyApiError(new ORPCError("UNKNOWN", { status: 415 }))).toBe("UNSUPPORTED_IMAGE_TYPE");
});

it("sends owner messages via unified board client agents.sendMessage", async () => {
  const seen: { readonly method: string; readonly path: string }[] = [];
  const bundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      expect(req.headers.get(CONTRACT_VERSION_HEADER)).toBe(CONTRACT_VERSION);
      expect(req.headers.get("authorization")).toBe("Bearer tok-owner");
      seen.push({ method: req.method, path: decodeURIComponent(url.pathname) });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            messageId: "msg:0123456789abcdef",
            agentId: "m1:t1",
            deliveryState: "delivered",
            sentAt: "2026-12-07T10:00:00.000Z",
            imageCount: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    },
  });
  const out = await bundle.client.agents.sendMessage({
    agentId: AgentIdSchema.parse("m1:t1"),
    expectedStatus: "idle",
    text: "hello",
  });
  expect(out.deliveryState).toBe("delivered");
  expect(seen).toEqual([{ method: "POST", path: "/api/agents/m1:t1/messages" }]);
});

it("serializes listSlashCommands with optional refresh query and classifies SLASH_COMMANDS_UNAVAILABLE", async () => {
  const urls: string[] = [];
  const bundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      urls.push(req.url);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            supported: true,
            commands: [
              {
                name: "grilling",
                description: "Grill the user",
                argumentHint: "[topic]",
                aliases: [],
                builtin: false,
              },
            ],
            fetchedAt: "2026-12-10T09:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    },
  });

  const first = await bundle.client.agents.listSlashCommands({
    agentId: AgentIdSchema.parse("m1:t1"),
  });
  expect(first.supported).toBe(true);
  expect(first.commands[0]?.name).toBe("grilling");

  await bundle.client.agents.listSlashCommands({
    agentId: AgentIdSchema.parse("m1:t1"),
    refresh: true,
  });

  const firstUrl = new URL(urls[0] ?? "http://invalid");
  const secondUrl = new URL(urls[1] ?? "http://invalid");
  expect(decodeURIComponent(firstUrl.pathname)).toBe("/api/agents/m1:t1/slash-commands");
  expect(firstUrl.searchParams.get("refresh")).toBeNull();
  expect(decodeURIComponent(secondUrl.pathname)).toBe("/api/agents/m1:t1/slash-commands");
  expect(secondUrl.searchParams.get("refresh")).toBe("true");

  const err = new ORPCError("SLASH_COMMANDS_UNAVAILABLE", {
    status: 502,
    data: {
      params: { reason: "probe_exited_nonzero" },
      retryable: true,
      aiHint: "retry_with_backoff",
    },
  });
  expect(classifyApiError(err)).toBe("SLASH_COMMANDS_UNAVAILABLE");
  expect(extractSlashCommandsUnavailableReason(err)).toBe("probe_exited_nonzero");
  expect(extractSlashCommandsUnavailableReason(new ORPCError("INTERNAL_ERROR", { status: 500 }))).toBeNull();
});

it("serializes issues.list and extracts GITHUB_UNAVAILABLE reason", async () => {
  const paths: string[] = [];
  const projectId = ProjectIdSchema.parse("repo:aaaaaaaaaaaaaaaa");
  const bundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      paths.push(decodeURIComponent(new URL(req.url).pathname));
      return Promise.resolve(
        new Response(
          JSON.stringify({
            projectId,
            truncated: false,
            groups: ISSUE_GROUP_KEYS.map((key) => ({ key, issues: [] })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    },
  });

  const result = await bundle.client.issues.list({ projectId });
  expect(result.projectId).toBe(projectId);
  expect(result.groups).toHaveLength(5);
  expect(paths).toEqual(["/api/projects/repo:aaaaaaaaaaaaaaaa/issues"]);

  const ghErr = new ORPCError("GITHUB_UNAVAILABLE", {
    status: 502,
    data: {
      params: { reason: "not_logged_in" },
      retryable: false,
      aiHint: "request_owner_action",
    },
  });
  expect(classifyApiError(ghErr)).toBe("GITHUB_UNAVAILABLE");
  expect(extractGithubUnavailableReason(ghErr)).toBe("not_logged_in");
  expect(extractGithubUnavailableReason(new ORPCError("INTERNAL_ERROR", { status: 500 }))).toBeNull();
});

it("serializes issues.get and maps ISSUE_NOT_FOUND to its dedicated board i18n key", async () => {
  const paths: string[] = [];
  const projectId = ProjectIdSchema.parse("repo:aaaaaaaaaaaaaaaa");
  const sampleUrl = `${["https", "://"].join("")}${["github", "com"].join(".")}/example-org/example-repo/issues/111`;
  const bundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      paths.push(decodeURIComponent(new URL(req.url).pathname));
      return Promise.resolve(
        new Response(
          JSON.stringify({
            number: 111,
            title: "Sample issue",
            url: sampleUrl,
            labels: [],
            updatedAt: "2026-12-07T09:00:00.000Z",
            closedAt: null,
            pullRequests: [],
            workGroups: [],
            body: "Issue body",
            comments: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    },
  });

  const detail = await bundle.client.issues.get({ projectId, number: 111 });
  expect(detail.number).toBe(111);
  expect(paths).toEqual(["/api/projects/repo:aaaaaaaaaaaaaaaa/issues/111"]);

  const notFoundErr = new ORPCError("ISSUE_NOT_FOUND", {
    status: 404,
    data: {
      params: { projectId, number: 111 },
      retryable: false,
      aiHint: "fix_input",
    },
  });
  expect(classifyApiError(notFoundErr)).toBe("ISSUE_NOT_FOUND");
  expect(getErrorMessageKey("ISSUE_NOT_FOUND")).toBe("board.issues_not_found");
  expect(getErrorMessageKey("ISSUE_NOT_FOUND")).not.toBe("errors.message.agent_not_found");
});

it("serializes terminals.pin POST /api/terminals/{terminalId}/pin", async () => {
  const seen: { readonly method: string; readonly path: string; readonly body: string }[] = [];
  const bundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      seen.push({
        method: req.method,
        path: decodeURIComponent(new URL(req.url).pathname),
        body: await req.text(),
      });
      return new Response(
        JSON.stringify({
          terminalId: "m1:t1",
          pinnedAt: "2026-12-10T10:00:00.000Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const terminalId = TerminalIdSchema.parse("m1:t1");
  const out = await bundle.client.terminals.pin({ terminalId, pinned: true });
  expect(out).toEqual({
    terminalId: "m1:t1",
    pinnedAt: "2026-12-10T10:00:00.000Z",
  });
  expect(seen).toEqual([
    {
      method: "POST",
      path: "/api/terminals/m1:t1/pin",
      body: JSON.stringify({ pinned: true }),
    },
  ]);

  expect(classifyApiError(new ORPCError("RATE_LIMITED", { status: 429 }))).toBe("RATE_LIMITED");
  expect(getErrorMessageKey("RATE_LIMITED")).toBe("errors.message.rate_limited");
  expect(classifyApiError(new ORPCError("PUSH_SUBSCRIPTION_NOT_FOUND", { status: 404 }))).toBe(
    "PUSH_SUBSCRIPTION_NOT_FOUND",
  );
  expect(getErrorMessageKey("PUSH_SUBSCRIPTION_NOT_FOUND")).toBe("board.push_subscription_not_found");
  expect(getErrorMessageKey("PUSH_SUBSCRIPTION_NOT_FOUND")).not.toBe("errors.message.agent_not_found");
});
