// @vitest-environment happy-dom
// 验收打回（#1772）：发出去的字不能因为整页重开又填回来造成发两遍；还没送到后台的字则不能丢。
import { act, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { flushCrossThreadMessages, setDocumentVisibility } from "./board-alerts-browser-test-fixture.ts";
import { boardSnapshot, type AgentSpec, type ProjectSpec } from "./board-alerts-data-test-fixture.ts";
import {
  mountConnectedAlertScene,
  renderAlertsBoard,
  resetBoardBetweenTests,
  tap,
} from "./board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer } from "./board-alerts-server-test-fixture.ts";
import { BOARD_ORIGIN } from "./board-alerts-service-worker-test-fixture.ts";
import { findEnabledComposer, tapSwitchAgent, typeAndFlushComposer } from "./composer-draft-reload-test-fixture.tsx";

const PROJ: ProjectSpec = { id: "local:m1:6666666666666666", name: "发送途中核对台" };
const AGENT: AgentSpec = { id: "m1:claude-f601", name: "发送核对助手", project: PROJ, status: "idle", provider: "claude_code" };
const OTHER: AgentSpec = { id: "m1:codex-f602", name: "另一个对话工人", project: PROJ, status: "new_reply", provider: "codex" };
const OTHER_TEXT = "另一个对话里还没发的半句话，不能跟着丢";
const TEXT = "**结论。**这一句只该发一次，全角标点：逗号、问号？还有 mixed 中英 text（括号）……";
const SEND_PATH = `/api/agents/${AGENT.id}/messages`;
const SentBodySchema = z.object({ text: z.string(), messageId: z.string() });

resetBoardBetweenTests();

async function settle(): Promise<void> {
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
}

it("发送途中整页重开、后台其实收到了：用户对着填回来的字再点一次发送，也只算同一条消息（后台按编号去重）", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot([AGENT]) });
  await tapSwitchAgent(AGENT);
  await typeAndFlushComposer(TEXT);
  const hold = server.holdNext("POST", SEND_PATH);
  onTestFinished(() => { hold.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.requestsTo("POST", SEND_PATH)).toHaveLength(1); });

  scene.reopenAtUrl("/");
  hold.release();
  await settle();
  await tapSwitchAgent(AGENT);
  const box = await findEnabledComposer();
  if (box.value !== "") await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(box).toHaveProperty("value", ""); });

  const sent = server.requestsTo("POST", SEND_PATH).map((request) => SentBodySchema.parse(request.body));
  expect(new Set(sent.map((body) => body.messageId)).size, "同一句话带了两个消息编号，对话里会出现两遍").toBe(1);
});

it("发送途中切到后台、发成功时还在后台，之后页面没发任何离开事件就被系统收掉：重开不把发出去的字填回来", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot([AGENT, OTHER]) });
  await tapSwitchAgent(OTHER);
  await typeAndFlushComposer(OTHER_TEXT);
  await tapSwitchAgent(AGENT);
  await typeAndFlushComposer(TEXT);
  const hold = server.holdNext("POST", SEND_PATH);
  onTestFinished(() => { hold.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.requestsTo("POST", SEND_PATH)).toHaveLength(1); });

  act(() => { setDocumentVisibility("hidden"); });
  await settle();
  hold.release();
  await waitFor(() => { expect(screen.getByTestId("composer-textarea")).toHaveProperty("value", ""); });
  await settle();
  scene.unmount();

  setDocumentVisibility("visible", false);
  const reopened = renderAlertsBoard({ server, device: "iphone_standalone", snapshot: boardSnapshot([AGENT, OTHER]), baseUrl: BOARD_ORIGIN });
  onTestFinished(() => { reopened.unmount(); });
  await settle();
  await tapSwitchAgent(AGENT);
  expect(await findEnabledComposer(), "已经发出去的字又填回发话框").toHaveProperty("value", "");
  await tapSwitchAgent(OTHER);
  expect(await findEnabledComposer(), "另一个对话里没发的字还在").toHaveProperty("value", OTHER_TEXT);
});

it("发送请求还没到后台页面就整页重开：这句话仍在发话框里，不丢", async () => {
  const user = userEvent.setup();
  const base = createAlertsFakeServer();
  let swallowed = 0;
  const server = {
    ...base,
    fetch: ((input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.method === "POST" && decodeURIComponent(new URL(request.url).pathname) === SEND_PATH) {
        swallowed += 1;
        return new Promise<Response>(() => undefined);
      }
      return base.fetch(input, init);
    }) satisfies typeof globalThis.fetch,
  };
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot([AGENT]) });
  await tapSwitchAgent(AGENT);
  await typeAndFlushComposer(TEXT);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(swallowed).toBe(1); });

  scene.reopenAtUrl("/");
  await settle();
  await tapSwitchAgent(AGENT);
  expect(await findEnabledComposer(), "没送到后台的话不能丢").toHaveProperty("value", TEXT);
});

it("发送途中整页重开后，用户把找回的字改过再发：改后的话照样送到，不会被当成刚才那一条吞掉", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot([AGENT]) });
  await tapSwitchAgent(AGENT);
  await typeAndFlushComposer(TEXT);
  const hold = server.holdNext("POST", SEND_PATH);
  onTestFinished(() => { hold.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.requestsTo("POST", SEND_PATH)).toHaveLength(1); });

  scene.reopenAtUrl("/");
  hold.release();
  await settle();
  await tapSwitchAgent(AGENT);
  const edited = `${TEXT}再补一句`;
  await typeAndFlushComposer(edited);
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.requestsTo("POST", SEND_PATH)).toHaveLength(2); });

  const [first, second] = server.requestsTo("POST", SEND_PATH).map((request) => SentBodySchema.parse(request.body));
  expect(second?.text).toBe(edited);
  expect(second?.messageId, "改过的话沿用旧编号会被后台按重复丢掉").not.toBe(first?.messageId);
});
