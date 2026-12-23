// @vitest-environment happy-dom
// 手机推送点开以后，看板落到对的 AI（ADR 0016「点开提醒进那个 AI 的对话」）。两条路：
// - 冷启动：从 `/?agent=<id>&focus=<waiting|new_reply|error>[&question=<qid>]` 打开；用完把这几个参数从地址里清掉，刷新不再重复跳；
// - 看板已经开着：从 navigator.serviceWorker 收到 `{ type: "orca:navigate-alert", url, agentId, focus, questionId }`；跳到待查看的 AI 照常标已读。
import { screen, waitFor, within } from "@testing-library/react";
import { expect, it, onTestFinished, vi } from "vitest";
import { installFakePushEnvironment, type DeviceKind } from "./board-alerts-browser-test-fixture.ts";
import { boardSnapshot, type AgentSpec, type ProjectSpec } from "./board-alerts-data-test-fixture.ts";
import { renderAlertsBoard, resetBoardBetweenTests } from "./board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer } from "./board-alerts-server-test-fixture.ts";

const FACTORY: ProjectSpec = { id: "local:m1:aaaaaaaaaaaaaaaa", name: "社交内容工厂" };
const REBUILD: ProjectSpec = { id: "local:m1:bbbbbbbbbbbbbbbb", name: "看板重构" };
const COORDINATOR: AgentSpec = { id: "m1:t1", name: "总控助手", project: FACTORY, status: "idle" };
const COVER_ARTIST: AgentSpec = { id: "m1:t3", name: "封面出图工人", project: FACTORY, status: "new_reply" };
const STYLIST: AgentSpec = { id: "m1:t5", name: "样式工人", project: REBUILD, status: "idle" };
const QUESTION_ID = "q:answer000001";

resetBoardBetweenTests();

function openBoard(device: DeviceKind, extra: Partial<Parameters<typeof renderAlertsBoard>[0]> = {}) {
  const env = installFakePushEnvironment({ device, permission: "granted" });
  const server = createAlertsFakeServer();
  renderAlertsBoard({ server, device, snapshot: boardSnapshot([COORDINATOR, COVER_ARTIST, STYLIST]), ...extra });
  return { env, server };
}

async function waitForOverview(): Promise<void> {
  await waitFor(() => { expect(screen.getAllByTestId(/^project-section-/u)).toHaveLength(2); });
  expect(screen.queryByTestId("conversation-view"), "还没打开任何对话").toBeNull();
}

async function expectAgentSelected(spec: AgentSpec, device: DeviceKind): Promise<void> {
  await waitFor(() => { expect(screen.getByTestId("conversation-view").textContent, `打开了 ${spec.name} 的对话`).toContain(spec.name); });
  const sidebar = device === "desktop" ? screen.getByTestId("sidebar-project-list") : null;
  await waitFor(() => {
    expect(sidebar === null ? "true" : within(sidebar).getByTestId(`agent-row-${spec.id}`).getAttribute("aria-selected"), `左栏选中 ${spec.name}`).toBe("true");
  });
}

it.each(["desktop", "iphone_standalone"] as const)("冷启动落页（%s）：从 /?agent=…&focus=waiting&question=… 打开，自动选中总控助手并清掉地址里的跳转参数", async (device) => {
  window.history.replaceState(null, "", `/?agent=${encodeURIComponent(COORDINATOR.id)}&focus=waiting&question=${encodeURIComponent(QUESTION_ID)}`);
  const replaceSpy = vi.spyOn(window.history, "replaceState");
  onTestFinished(() => { replaceSpy.mockRestore(); });
  openBoard(device, { locationHistory: { location: window.location, history: window.history } });

  await expectAgentSelected(COORDINATOR, device);
  await waitFor(() => {
    const params = new URLSearchParams(window.location.search);
    expect(["agent", "focus", "question"].filter((key) => params.has(key)), "用完清掉跳转参数，刷新不再重复跳").toEqual([]);
  });
  expect(replaceSpy, "用 replaceState 清地址，不多留一条历史").toHaveBeenCalled();
  expect(window.location.pathname).toBe("/");
});

it("在线跳转（电脑）：已打开的看板收到 SW 发来的 orca:navigate-alert，自动选中封面出图工人并照现有逻辑标已读", async () => {
  const { env, server } = openBoard("desktop");
  await waitForOverview();

  env.postFromServiceWorker({
    type: "orca:navigate-alert", url: `/?agent=${encodeURIComponent(COVER_ARTIST.id)}&focus=new_reply`,
    agentId: COVER_ARTIST.id, focus: "new_reply", questionId: null,
  });
  await expectAgentSelected(COVER_ARTIST, "desktop");
  await waitFor(() => { expect(server.requestsTo("POST", `/api/agents/${COVER_ARTIST.id}/read`).length, "待查看的跳过去后标已读").toBeGreaterThan(0); });
});

it("在线跳转（iPhone）：收到 SW 跳转消息时选中样式工人；不认识的消息类型不跳", async () => {
  const { env } = openBoard("iphone_standalone");
  await waitForOverview();

  env.postFromServiceWorker({ type: "orca:something-else", agentId: COORDINATOR.id });
  env.postFromServiceWorker({
    type: "orca:navigate-alert", url: `/?agent=${encodeURIComponent(STYLIST.id)}&focus=error`,
    agentId: STYLIST.id, focus: "error", questionId: null,
  });
  await expectAgentSelected(STYLIST, "iphone_standalone");
  expect(screen.getByTestId("conversation-view").textContent, "没被别的消息带去总控助手").not.toContain(COORDINATOR.name);
});
