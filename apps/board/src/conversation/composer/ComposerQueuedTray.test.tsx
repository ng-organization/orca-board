// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  parseJson,
  type AgentStatus,
  type AgentSummary,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import type { ComposerQuote } from "./composer-quote-format.ts";
import { ComposerQueuedTray } from "./ComposerQueuedTray.tsx";
import { MessageComposer } from "./MessageComposer.tsx";

afterEach(cleanup);

function makeAgent(
  status: AgentStatus = "working",
  overrides: Readonly<Record<string, unknown>> = {},
): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    name: "u7-worker",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status,
    waitingKind: status === "waiting" ? "approval" : null,
    statusSince: "2026-12-10T09:00:00.000Z",
    activity: null,
    turnSeq: 1,
    ...overrides,
  });
}

interface StopHarnessOpts {
  readonly agent?: AgentSummary;
  readonly viewingPreviousSession?: boolean;
  readonly quotes?: readonly ComposerQuote[];
}

function createStopTestApiBundle(
  params: {
    readonly holdByAgent?: Readonly<Record<string, Promise<void>>>;
    readonly failAgents?: ReadonlySet<string>;
  },
  interruptCalls: { readonly agentId: string; readonly body: unknown }[],
) {
  return createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      if (path.endsWith("/slash-commands")) {
        return new Response(
          JSON.stringify({ supported: true, fetchedAt: "2026-12-10T09:00:00.000Z", commands: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const match = /\/agents\/([^/]+)\/interrupt$/u.exec(path);
      if (req.method !== "POST" || match === null) return new Response("Not Found", { status: 404 });
      const agentId = match[1] ?? "m1:t1";
      interruptCalls.push({ agentId, body: parseJson(await req.text(), z.unknown()) });
      const hold = params.holdByAgent?.[agentId];
      if (hold !== undefined) await hold;
      if (params.failAgents?.has(agentId) === true) {
        return new Response(
          JSON.stringify({
            defined: true, status: 409, code: "AGENT_NOT_RUNNING", message: "AGENT_NOT_RUNNING",
            data: { params: { agentId }, retryable: false, aiHint: "agent_not_running" },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ agentId, outcome: "interrupted", status: "idle", interruptedAt: "2026-12-10T09:01:00.000Z" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
}

function createStopTestHarness(params: {
  readonly holdByAgent?: Readonly<Record<string, Promise<void>>>;
  readonly failAgents?: ReadonlySet<string>;
  readonly getHoldSend?: () => Promise<void> | undefined;
}) {
  const interruptCalls: { readonly agentId: string; readonly body: unknown }[] = [];
  const sessionSwitchBus = new EventTarget();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const apiBundle = createStopTestApiBundle(params, interruptCalls);
  const build = (opts: StopHarnessOpts = {}) => (
    <QueryClientProvider client={queryClient}>
      <MessageComposer
        locale="zh-CN" apiBundle={apiBundle}
        ownerSendClient={{
          sendMessage: async (req) => {
            const holdSend = params.getHoldSend?.();
            if (holdSend !== undefined) await holdSend;
            return { messageId: "msg:111122223333", agentId: req.agentId, deliveryState: "queued", sentAt: "2026-12-10T09:00:30.000Z", imageCount: 0 };
          },
        }}
        agent={opts.agent ?? makeAgent("working")} viewingPreviousSession={opts.viewingPreviousSession === true}
        sessionSwitchBus={sessionSwitchBus} quotes={opts.quotes ?? []}
        onRemoveQuote={() => undefined} onQuotesSent={() => undefined}
        onBackToCurrentSession={() => undefined} onOpenTerminalFallback={() => undefined}
        onMessageSent={() => undefined} onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>
  );
  const view = render(build());
  return { interruptCalls, sessionSwitchBus, rerenderWith: (opts: StopHarnessOpts) => { view.rerender(build(opts)); } };
}

it("renders compact row for short queued text and stacked full-width card for 4-line mobile queued text", () => {
  const { rerender } = render(
    <ComposerQueuedTray
      locale="zh-CN"
      items={[{ key: "q-short", testId: "queued-short", badgeTestId: "badge-short", deliveryState: "queued", text: "顺便核对一下电脑端左栏常开时的正文宽度", imageCount: 0 }]}
    />,
  );
  expect(screen.getByTestId("composer-queued-tray").className).toContain("max-h-56");
  const shortCard = screen.getByTestId("queued-short");
  expect(shortCard.className).toContain("items-center");
  expect(shortCard.className).not.toContain("flex-col");

  rerender(
    <ComposerQueuedTray
      locale="zh-CN"
      items={[{ key: "q-multi", testId: "queued-multi", badgeTestId: "badge-multi", deliveryState: "queued", text: "多行排队说明：\n第一行检查手机宽度自动换行\n第二行保留 <title>内部标签</title>\n第三行按顺序落位\n第四行高度受控", imageCount: 2 }]}
    />,
  );
  const multiCard = screen.getByTestId("queued-multi");
  expect(multiCard.className).toContain("flex-col");
  expect(multiCard.textContent).toContain("<title>内部标签</title>");
  expect(multiCard.textContent).toContain("附 2 张图片");
});

it("keeps pending stop disabled across session switch, guards synchronous double-confirm, and yields to typing/sending", async () => {
  const user = userEvent.setup();
  let releaseStop = (): void => undefined;
  let releaseSend = (): void => undefined;
  const holdStop = new Promise<void>((r) => { releaseStop = r; });
  const holdSend = new Promise<void>((r) => { releaseSend = r; });
  const { interruptCalls, sessionSwitchBus, rerenderWith } = createStopTestHarness({
    holdByAgent: { "m1:t1": holdStop },
    failAgents: new Set(["m1:t1"]),
    getHoldSend: () => holdSend,
  });

  await user.click(screen.getByTestId("stop-agent-button"));
  const confirmBtn = await screen.findByTestId("stop-confirm-button");
  fireEvent.click(confirmBtn);
  fireEvent.click(confirmBtn);
  await waitFor(() => {
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(true);
  });
  expect(interruptCalls).toHaveLength(1);
  expect(interruptCalls[0]?.body).toEqual({ confirmed: true });

  sessionSwitchBus.dispatchEvent(new Event("switch"));
  rerenderWith({ viewingPreviousSession: true });
  expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(true);

  sessionSwitchBus.dispatchEvent(new Event("switch"));
  rerenderWith({ viewingPreviousSession: false });
  expect(screen.getByTestId("stop-agent-button").textContent).toContain("叫停中");

  const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  await user.type(textarea, "补充说明");
  expect(screen.queryByTestId("stop-agent-button")).toBeNull();
  const sendBtn = screen.getByTestId<HTMLButtonElement>("composer-send-button");
  expect(sendBtn.disabled).toBe(false);

  await user.click(sendBtn);
  await waitFor(() => {
    expect(screen.queryByTestId("stop-agent-button")).toBeNull();
    expect(screen.getByTestId("composer-send-button").getAttribute("aria-label")).toContain("发送中");
  });
  releaseSend();
  await waitFor(() => {
    expect(textarea.value).toBe("");
    expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(true);
  });

  textarea.focus();
  releaseStop();
  await waitFor(() => { expect(screen.getByTestId("stop-error")).toBeTruthy(); });
  expect(interruptCalls).toHaveLength(1);
  expect(document.activeElement).toBe(textarea);
});

it("auto-closes plus menu and stop dialog when locked or sending", async () => {
  const user = userEvent.setup();
  let releaseSend = (): void => undefined;
  let currentHoldSend: Promise<void> | undefined;
  const armSendHold = (): void => {
    currentHoldSend = new Promise<void>((r) => { releaseSend = r; });
  };
  const { rerenderWith } = createStopTestHarness({
    getHoldSend: () => currentHoldSend,
  });

  await user.click(screen.getByTestId("composer-plus-button"));
  expect(await screen.findByRole("menu")).toBeTruthy();
  rerenderWith({ agent: makeAgent("unreported") });
  await waitFor(() => { expect(screen.queryByRole("menu")).toBeNull(); });

  armSendHold();
  rerenderWith({ agent: makeAgent("working"), quotes: [{ text: "引用片段", fromCode: false }] });
  await user.click(screen.getByTestId("composer-plus-button"));
  expect(await screen.findByRole("menu")).toBeTruthy();
  fireEvent.submit(screen.getByTestId("message-composer"));
  await waitFor(() => { expect(screen.queryByRole("menu")).toBeNull(); });
  releaseSend();
  await waitFor(() => { expect(screen.getByTestId<HTMLButtonElement>("composer-plus-button").disabled).toBe(false); });

  rerenderWith({ agent: makeAgent("working"), quotes: [] });
  await user.click(screen.getByTestId("stop-agent-button"));
  expect(await screen.findByRole("alertdialog")).toBeTruthy();
  rerenderWith({ viewingPreviousSession: true });
  await waitFor(() => { expect(screen.queryByRole("alertdialog")).toBeNull(); });

  armSendHold();
  rerenderWith({ viewingPreviousSession: false });
  await user.click(screen.getByTestId("stop-agent-button"));
  expect(await screen.findByRole("alertdialog")).toBeTruthy();
  rerenderWith({ quotes: [{ text: "待发引用", fromCode: false }] });
  fireEvent.submit(screen.getByTestId("message-composer"));
  await waitFor(() => { expect(screen.queryByRole("alertdialog")).toBeNull(); });
  releaseSend();
  await waitFor(() => { expect(screen.getByTestId<HTMLButtonElement>("composer-plus-button").disabled).toBe(false); });
});

it("isolates pending stop state per agent when the same composer instance switches agents", async () => {
  const user = userEvent.setup();
  let releaseA = (): void => undefined;
  const holdA = new Promise<void>((r) => { releaseA = r; });
  const { interruptCalls, sessionSwitchBus, rerenderWith } = createStopTestHarness({
    holdByAgent: { "m1:t1": holdA },
  });

  await user.click(screen.getByTestId("stop-agent-button"));
  await user.click(await screen.findByTestId("stop-confirm-button"));
  await waitFor(() => { expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(true); });

  const agentB = makeAgent("working", { id: "m1:t2", terminalId: "m1:t2", name: "other-ai" });
  rerenderWith({ agent: agentB });
  expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(false);

  await user.click(screen.getByTestId("stop-agent-button"));
  expect((await screen.findByRole("alertdialog")).textContent).toContain("确认叫停 other-ai？");
  await user.click(screen.getByTestId("stop-confirm-button"));
  await waitFor(() => { expect(screen.getByTestId("stop-outcome").textContent).toContain("已发送叫停按键"); });
  expect(interruptCalls.map((c) => c.agentId)).toEqual(["m1:t1", "m1:t2"]);

  rerenderWith({ agent: makeAgent("working") });
  expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(true);
  releaseA();
  await waitFor(() => {
    expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(false);
    expect(screen.getByTestId("stop-outcome").textContent).toContain("已发送叫停按键");
  });

  sessionSwitchBus.dispatchEvent(new Event("switch"));
  await waitFor(() => { expect(screen.queryByTestId("stop-outcome")).toBeNull(); });
});
