// @vitest-environment happy-dom
// 补充验收测试（#1772）：发送途中重开找回后不发、再重开一次后点发送仍沿用原消息编号；
// 找回后一旦清空发话框，再打出完全相同的字发送则使用新消息编号；
// StrictMode 双次初始化下「只有引用」的在途发送重开找回后不被误判为已清空，仍沿用原消息编号。
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";
import {
  deviceEnvironmentFor,
  flushCrossThreadMessages,
  installFakePushEnvironment,
  setDocumentVisibility,
} from "./board-alerts-browser-test-fixture.ts";
import { boardSnapshot, type AgentSpec, type ProjectSpec } from "./board-alerts-data-test-fixture.ts";
import {
  BoardEventFeed,
  IPHONE_VIEWPORT,
  mountConnectedAlertScene,
  resetBoardBetweenTests,
  setViewport,
  tap,
} from "./board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer, type AlertsFakeServer } from "./board-alerts-server-test-fixture.ts";
import {
  BOARD_ORIGIN,
  bootConnectedServiceWorker,
  createFakeCacheStorage,
  createFakeIndexedDb,
} from "./board-alerts-service-worker-test-fixture.ts";
import {
  findEnabledComposer,
  quotePlainReplySubstring,
  tapSwitchAgent,
  typeAndFlushComposer,
} from "./composer-draft-reload-test-fixture.tsx";

const RESEND_PROJ: ProjectSpec = { id: "local:m1:7777777777777777", name: "连续重开去重台" };
const RESEND_AGENT: AgentSpec = {
  id: "m1:claude-g701",
  name: "去重核对助手",
  project: RESEND_PROJ,
  status: "idle",
  provider: "claude_code",
};
const RESEND_TEXT = "发送途中连续重开也要认出是同一条的原话_7801";
const STRICT_QUOTE_SNIPPET = "只发引用不带正文也要保住原编号。";
const RESEND_PATH = `/api/agents/${RESEND_AGENT.id}/messages`;
const SentMessageBodySchema = z.object({ text: z.string(), messageId: z.string() });

resetBoardBetweenTests();

async function settleMessages(): Promise<void> {
  await act(async () => {
    await flushCrossThreadMessages();
    await flushCrossThreadMessages();
  });
}

function renderStrictBoardPage(
  server: AlertsFakeServer,
  credentialStore: ReturnType<typeof createBrowserCredentialStore>,
) {
  const eventStreamAdapter: EventStreamAdapter = {
    subscribeEvents: (input, options) =>
      new BoardEventFeed(boardSnapshot([RESEND_AGENT])).toAdapter().subscribeEvents(input, options),
  };
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(new QueueStream<never>().toIterable(args[1].signal)),
  };
  const apiBundle = createBoardApiClient({
    baseUrl: BOARD_ORIGIN,
    getToken: () => credentialStore.read(),
    fetch: server.fetch,
  });
  return render(
    <StrictMode>
      <BoardApp
        baseUrl={BOARD_ORIGIN}
        pairingSuccessDelayMs={0}
        apiBundle={apiBundle}
        eventStreamAdapter={eventStreamAdapter}
        conversationStreamAdapter={convAdapter}
        credentialStore={credentialStore}
        initialLocale="zh-CN"
        onReload={() => undefined}
        now={() => Date.now()}
        deviceEnvironment={deviceEnvironmentFor("iphone_standalone")}
        locationHistory={{
          location: { pathname: "/", search: "", hash: "" },
          history: { replaceState: () => undefined },
        }}
      />
    </StrictMode>,
  );
}

async function mountStrictModeReloadableScene(server: AlertsFakeServer) {
  setViewport(IPHONE_VIEWPORT.width, IPHONE_VIEWPORT.height);
  const caches = createFakeCacheStorage(BOARD_ORIGIN);
  const indexedDb = createFakeIndexedDb();
  const sw = await bootConnectedServiceWorker({ origin: BOARD_ORIGIN, caches, indexedDb });
  const env = installFakePushEnvironment({
    device: "iphone_standalone",
    permission: "granted",
    caches,
    indexedDb,
    onServiceWorkerMessage: (msg) => {
      sw.receivePageMessage({
        data: msg.data,
        ports: msg.ports,
        reply: msg.reply,
        ...(msg.clientId !== undefined ? { clientId: msg.clientId } : {}),
        clientUrl: msg.clientUrl ?? window.location.href,
      }).catch((err: unknown) => ({
        ok: false as const,
        reason: err instanceof Error ? err.message : String(err),
      }));
    },
  });
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  vi.stubGlobal("fetch", server.fetch);

  let mounted = renderStrictBoardPage(server, credentialStore);
  await settleMessages();
  return {
    reopen: () => {
      act(() => {
        if (document.visibilityState !== "hidden") setDocumentVisibility("hidden", true);
        const pageHide = typeof PageTransitionEvent === "function"
          ? new PageTransitionEvent("pagehide", { persisted: false })
          : Object.assign(new Event("pagehide"), { persisted: false });
        window.dispatchEvent(pageHide);
      });
      mounted.unmount();
      cleanup();
      env.advanceWindowClient();
      setDocumentVisibility("visible", false);
      mounted = renderStrictBoardPage(server, credentialStore);
    },
    unmount: () => {
      mounted.unmount();
      cleanup();
    },
  };
}

it("发送途中重开，找回后不发、再重开一次，然后发：消息编号还是原来那个", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot([RESEND_AGENT]),
  });
  onTestFinished(() => { scene.unmount(); });

  await tapSwitchAgent(RESEND_AGENT);
  await typeAndFlushComposer(RESEND_TEXT);
  const hold = server.holdNext("POST", RESEND_PATH);
  onTestFinished(() => { hold.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.requestsTo("POST", RESEND_PATH)).toHaveLength(1); });

  scene.reopenAtUrl("/");
  hold.release();
  await settleMessages();
  await tapSwitchAgent(RESEND_AGENT);
  expect(await findEnabledComposer(), "第一次重开后找回在途正文且未点发送").toHaveProperty("value", RESEND_TEXT);

  scene.reopenAtUrl("/");
  await settleMessages();
  await tapSwitchAgent(RESEND_AGENT);
  const secondRestoredBox = await findEnabledComposer();
  expect(secondRestoredBox, "第二次重开后在途正文原样还在").toHaveProperty("value", RESEND_TEXT);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(secondRestoredBox).toHaveProperty("value", ""); });

  const sent = server.requestsTo("POST", RESEND_PATH).map((req) => SentMessageBodySchema.parse(req.body));
  expect(sent).toHaveLength(2);
  expect(sent[1]?.text).toBe(RESEND_TEXT);
  expect(sent[1]?.messageId, "找回后未发又重开一次再发，仍沿用原消息编号").toBe(sent[0]?.messageId);
});

it("发送途中重开，找回后清空发话框，再打一模一样的字发：用新编号", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone",
    server,
    snapshot: boardSnapshot([RESEND_AGENT]),
  });
  onTestFinished(() => { scene.unmount(); });

  await tapSwitchAgent(RESEND_AGENT);
  await typeAndFlushComposer(RESEND_TEXT);
  const holdFirst = server.holdNext("POST", RESEND_PATH);
  onTestFinished(() => { holdFirst.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.requestsTo("POST", RESEND_PATH)).toHaveLength(1); });

  scene.reopenAtUrl("/");
  holdFirst.release();
  await settleMessages();
  await tapSwitchAgent(RESEND_AGENT);
  const untouchedBox = await findEnabledComposer();
  expect(untouchedBox).toHaveProperty("value", RESEND_TEXT);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(untouchedBox).toHaveProperty("value", ""); });

  await typeAndFlushComposer(RESEND_TEXT);
  const holdSecond = server.holdNext("POST", RESEND_PATH);
  onTestFinished(() => { holdSecond.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.requestsTo("POST", RESEND_PATH)).toHaveLength(3); });

  scene.reopenAtUrl("/");
  holdSecond.release();
  await settleMessages();
  await tapSwitchAgent(RESEND_AGENT);
  const boxToClear = await findEnabledComposer();
  expect(boxToClear).toHaveProperty("value", RESEND_TEXT);

  fireEvent.change(boxToClear, { target: { value: "" } });
  expect(boxToClear).toHaveProperty("value", "");
  await typeAndFlushComposer(RESEND_TEXT);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(boxToClear).toHaveProperty("value", ""); });

  const sent = server.requestsTo("POST", RESEND_PATH).map((req) => SentMessageBodySchema.parse(req.body));
  expect(sent).toHaveLength(4);
  expect(sent[1]?.messageId, "前提：未清空未改动直接再发沿用旧编号").toBe(sent[0]?.messageId);
  expect(sent[3]?.text).toBe(RESEND_TEXT);
  expect(sent[3]?.messageId, "清空发话框后再打一模一样的字发送必须换用新编号").not.toBe(sent[2]?.messageId);
});

it("StrictMode 下只有引用的在途发送整页重开：引用不被误判为已清空，再点发送仍沿用原消息编号", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  server.setConversationReply(RESEND_AGENT.id, `严格模式核查回复：${STRICT_QUOTE_SNIPPET}`);
  const scene = await mountStrictModeReloadableScene(server);
  onTestFinished(() => { scene.unmount(); });

  await tapSwitchAgent(RESEND_AGENT);
  await quotePlainReplySubstring(STRICT_QUOTE_SNIPPET);
  expect(await findEnabledComposer()).toHaveProperty("value", "");

  const hold = server.holdNext("POST", RESEND_PATH);
  onTestFinished(() => { hold.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.requestsTo("POST", RESEND_PATH)).toHaveLength(1); });

  scene.reopen();
  hold.release();
  await settleMessages();

  await tapSwitchAgent(RESEND_AGENT);
  expect((await screen.findByTestId("composer-quote-0")).textContent).toContain(STRICT_QUOTE_SNIPPET);
  const restoredBox = await findEnabledComposer();
  expect(restoredBox).toHaveProperty("value", "");

  fireEvent.change(restoredBox, { target: { value: "临时补字" } });
  fireEvent.change(restoredBox, { target: { value: "" } });
  expect(screen.getByTestId("composer-quote-0").textContent, "引用仍在发话框里，发话框并未清空").toContain(STRICT_QUOTE_SNIPPET);

  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(screen.queryByTestId("composer-quote-0")).toBeNull(); });

  const sent = server.requestsTo("POST", RESEND_PATH).map((req) => SentMessageBodySchema.parse(req.body));
  expect(sent).toHaveLength(2);
  expect(sent[1]?.text).toBe(`> ${STRICT_QUOTE_SNIPPET}`);
  expect(sent[1]?.messageId, "StrictMode 下只有引用时旧消息编号未被误丢").toBe(sent[0]?.messageId);
});
