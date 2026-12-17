// @vitest-environment happy-dom
import { AgentSummarySchema, type AgentSummary } from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { ComposerQueuedTray } from "./ComposerQueuedTray.tsx";
import { MessageComposer } from "./MessageComposer.tsx";

afterEach(cleanup);

function makeWorkingAgent(): AgentSummary {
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
    status: "working",
    waitingKind: null,
    statusSince: "2026-12-10T09:00:00.000Z",
    activity: null,
    turnSeq: 1,
  });
}

it("renders compact row for short queued text and stacked full-width card for 4-line mobile queued text", () => {
  const { rerender } = render(
    <ComposerQueuedTray
      locale="zh-CN"
      items={[
        {
          key: "q-short",
          testId: "queued-short",
          badgeTestId: "badge-short",
          deliveryState: "queued",
          text: "顺便核对一下电脑端左栏常开时的正文宽度",
          imageCount: 0,
        },
      ]}
    />,
  );
  const tray = screen.getByTestId("composer-queued-tray");
  expect(tray.className).toContain("max-h-56");
  const shortCard = screen.getByTestId("queued-short");
  expect(shortCard.className).toContain("shrink-0");
  expect(shortCard.className).toContain("items-center");
  expect(shortCard.className).not.toContain("flex-col");

  rerender(
    <ComposerQueuedTray
      locale="zh-CN"
      items={[
        {
          key: "q-multi",
          testId: "queued-multi",
          badgeTestId: "badge-multi",
          deliveryState: "queued",
          text: "多行排队说明：\n第一行检查手机宽度自动换行\n第二行保留 <title>内部标签</title>\n第三行按顺序落位\n第四行高度受控",
          imageCount: 2,
        },
      ]}
    />,
  );
  const multiCard = screen.getByTestId("queued-multi");
  expect(multiCard.className).toContain("flex-col");
  expect(multiCard.textContent).toContain("<title>内部标签</title>");
  expect(multiCard.textContent).toContain("附 2 张图片");
});

it("keeps pending stop disabled across session switch without resending and preserves textarea focus on settle", async () => {
  const user = userEvent.setup();
  let interruptCount = 0;
  let releaseGate = (): void => undefined;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const sessionSwitchBus = new EventTarget();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      if (req.method !== "POST" || !path.endsWith("/interrupt")) {
        return new Response("Not Found", { status: 404 });
      }
      interruptCount += 1;
      await gate;
      return new Response(
        JSON.stringify({
          defined: true, status: 409, code: "AGENT_NOT_RUNNING", message: "AGENT_NOT_RUNNING",
          data: { params: { agentId: "m1:t1" }, retryable: false, aiHint: "agent_not_running" },
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    },
  });
  const build = (viewingPreviousSession: boolean) => (
    <QueryClientProvider client={queryClient}>
      <MessageComposer
        locale="zh-CN" apiBundle={apiBundle}
        ownerSendClient={{ sendMessage: () => Promise.reject(new Error("unused")) }}
        agent={makeWorkingAgent()} viewingPreviousSession={viewingPreviousSession} sessionSwitchBus={sessionSwitchBus}
        quotes={[]} onRemoveQuote={() => undefined} onQuotesSent={() => undefined}
        onBackToCurrentSession={() => undefined} onOpenTerminalFallback={() => undefined}
        onMessageSent={() => undefined} onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>
  );

  const view = render(build(false));
  await user.click(screen.getByTestId("stop-agent-button"));
  await user.click(await screen.findByTestId("stop-confirm-button"));
  await waitFor(() => {
    expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(true);
  });

  sessionSwitchBus.dispatchEvent(new Event("switch"));
  view.rerender(build(true));
  expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(true);

  sessionSwitchBus.dispatchEvent(new Event("switch"));
  view.rerender(build(false));
  expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(true);
  expect(screen.getByTestId("stop-agent-button").textContent).toContain("叫停中");

  screen.getByTestId("composer-textarea").focus();
  releaseGate();
  await waitFor(() => {
    expect(screen.getByTestId("stop-error")).toBeTruthy();
  });
  expect(interruptCount).toBe(1);
  expect(document.activeElement).toBe(screen.getByTestId("composer-textarea"));
});
