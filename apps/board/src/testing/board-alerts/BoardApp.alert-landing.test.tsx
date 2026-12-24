// @vitest-environment happy-dom
// 手机推送点开以后，看板落到对的 AI 与对应的问题，并向后台报 alert_opened（url / message / pickup + SW 版本，不含标题正文）。
// 覆盖 Claude（AskUserQuestion）、Codex（exec_command）、Antigravity（ask_question / run_command）三种真实样例，
// 以及真机与电脑模拟有别的四类情形、跨路去重、取一次作废、60 秒过期、外站拒认、合成提醒开首页、主屏幕直开不跳与有未发草稿时禁带 navigate 保护。
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it, onTestFinished, vi } from "vitest";
import { flushCrossThreadMessages, installFakePushEnvironment, setDocumentVisibility, type DeviceKind } from "./board-alerts-browser-test-fixture.ts";
import { boardSnapshot, type AgentSpec, type ProjectSpec } from "./board-alerts-data-test-fixture.ts";
import { makeAlertQuestion, mountConnectedAlertScene, renderAlertsBoard, resetBoardBetweenTests, tap } from "./board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer, readOpenedAlertReports } from "./board-alerts-server-test-fixture.ts";
import { BOARD_ORIGIN, shownNavigateUrl, tamperCachedAlertOrigin } from "./board-alerts-service-worker-test-fixture.ts";

const FACTORY: ProjectSpec = { id: "local:m1:aaaaaaaaaaaaaaaa", name: "社交内容工厂" };
const REBUILD: ProjectSpec = { id: "local:m1:bbbbbbbbbbbbbbbb", name: "看板重构" };
const CLAUDE_COORDINATOR: AgentSpec = { id: "m1:claude-7f3a", name: "总控助手", project: FACTORY, status: "idle", provider: "claude_code" };
const CODEX_RUNNER: AgentSpec = { id: "m1:codex-9b2c", name: "迁移执行工人", project: FACTORY, status: "new_reply", provider: "codex" };
const AGY_STYLIST: AgentSpec = { id: "m1:agy-4e1d", name: "夜间配色工人", project: REBUILD, status: "waiting", provider: "agy" };
const ALL_AGENTS = [CLAUDE_COORDINATOR, CODEX_RUNNER, AGY_STYLIST] as const;

const CLAUDE_QID = "q:claudeask0001";
const CODEX_QID = "q:codexexec0001";
const AGY_EARLIER_QID = "q:agyearlier001";
const AGY_ALERTED_QID = "q:agyask0000002";
const REAL_DRAFT = "**结论。**后文接着核对接口，全角标点：逗号，顿号、问号？叹号！还有 mixed 中英 text（括号）……";

const baseQ = (spec: AgentSpec, id: string, questionNumber: number, source: "hook" | "observed", kind: "ask_user" | "approval") => ({
  id, questionNumber, source, answerableOnBoard: true, kind, agentId: spec.id, agentName: spec.name,
  provider: spec.provider ?? "claude_code", machineCode: "m1", machineLabel: null,
  projectId: spec.project.id, projectName: spec.project.name, isWorkerRole: false, askedAt: "2026-12-20T09:00:00.000Z",
});
const CLAUDE_ASK_QUESTION = makeAlertQuestion({ ...baseQ(CLAUDE_COORDINATOR, CLAUDE_QID, 1, "hook", "ask_user"), askUser: { items: [{ header: "发布时间", question: "这批内容今晚发，还是等明早 9:00 再发？", multiSelect: false, allowFreeText: true, options: [{ label: "今晚就发" }, { label: "明早 9:00 发" }] }] } });
const CODEX_EXEC_APPROVAL = makeAlertQuestion({ ...baseQ(CODEX_RUNNER, CODEX_QID, 2, "hook", "approval"), approval: { toolName: "exec_command", summary: "执行数据库迁移", command: "pnpm run db:migrate", inputPreview: "{\"cmd\":\"pnpm run db:migrate\",\"workdir\":\"/work/social-factory\"}", suggestions: [] } });
const AGY_EARLIER_RUN_APPROVAL = makeAlertQuestion({ ...baseQ(AGY_STYLIST, AGY_EARLIER_QID, 3, "observed", "approval"), approval: { toolName: "run_command", summary: "检查样式令牌", command: "pnpm run check:style-tokens", inputPreview: "{\"CommandLine\":\"pnpm run check:style-tokens\",\"Cwd\":\"/work/orca-board\"}", suggestions: [] } });
const AGY_ASK_QUESTION = makeAlertQuestion({ ...baseQ(AGY_STYLIST, AGY_ALERTED_QID, 4, "observed", "ask_user"), askedAt: "2026-12-20T09:03:00.000Z", askUser: { items: [{ question: "夜间配色改好了，先在预发环境试一天还是直接发正式？", multiSelect: false, allowFreeText: true, options: [{ label: "先在预发试一天" }, { label: "直接发正式" }] }] } });

resetBoardBetweenTests();

const alertPushPayload = (spec: AgentSpec, focus: "waiting" | "error" | "new_reply", questionId: string | null = null) => ({
  title: `${spec.name} · ${spec.project.name}`, body: "私密提醒正文不应上报", tag: `agent:${spec.id}`,
  url: `/?agent=${encodeURIComponent(spec.id)}&focus=${focus}${questionId !== null ? `&question=${encodeURIComponent(questionId)}` : ""}`,
  kind: focus, merged: false, agentId: spec.id, questionId, unreadCounts: { total: 2, waiting: 1, error: 0, newReply: 1 },
});

async function waitForOverview(): Promise<void> {
  await waitFor(() => { expect(screen.getAllByTestId(/^project-section-/u)).toHaveLength(2); });
  expect(screen.queryByTestId("conversation-view"), "还没打开任何对话").toBeNull();
}

async function expectAgentSelected(spec: AgentSpec, device: DeviceKind): Promise<void> {
  await waitFor(() => { expect(screen.getByTestId("conversation-view").textContent, `打开了 ${spec.name} 的对话`).toContain(spec.name); });
  const sidebar = device === "desktop" ? screen.getByTestId("sidebar-project-list") : null;
  await waitFor(() => { expect(sidebar === null ? "true" : within(sidebar).getByTestId(`agent-row-${spec.id}`).getAttribute("aria-selected"), `左栏选中 ${spec.name}`).toBe("true"); });
}

async function tapSwitchToAgentOnPhone(spec: AgentSpec): Promise<void> {
  const user = userEvent.setup();
  const drawerBtn = screen.queryByTestId("mobile-drawer-trigger");
  if (drawerBtn !== null) await tap(user, drawerBtn);
  const scope = drawerBtn !== null ? await screen.findByRole("dialog") : document.body;
  const toggle = (await within(scope).findByTestId(`project-row-${spec.project.id}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await tap(user, toggle);
  await tap(user, await within(scope).findByTestId(`agent-open-${spec.id}`));
  await expectAgentSelected(spec, "iphone_standalone");
}

it.each(["desktop", "iphone_standalone"] as const)("情形 5（冷启动 url，%s）：从 /?agent=…&focus=waiting&question=… 打开，选中总控助手、停在那个问题、清掉地址参数并报 alert_opened(url)", async (device) => {
  const server = createAlertsFakeServer();
  server.setQuestions([CLAUDE_ASK_QUESTION]);
  const replaceSpy = vi.spyOn(window.history, "replaceState");
  onTestFinished(() => { replaceSpy.mockRestore(); });
  await mountConnectedAlertScene({ device, server, snapshot: boardSnapshot(ALL_AGENTS), initialUrl: `/?agent=${encodeURIComponent(CLAUDE_COORDINATOR.id)}&focus=waiting&question=${encodeURIComponent(CLAUDE_QID)}` });

  await expectAgentSelected(CLAUDE_COORDINATOR, device);
  await screen.findByTestId(`ask-user-dock-${CLAUDE_QID}`);
  await waitFor(() => { expect(["agent", "focus", "question"].filter((k) => new URLSearchParams(window.location.search).has(k)), "用完清掉跳转参数，刷新不再重复跳").toEqual([]); });
  expect(replaceSpy, "用 replaceState 清地址，不多留一条历史").toHaveBeenCalled();
  expect(window.location.pathname).toBe("/");
  await waitFor(() => { expect(readOpenedAlertReports(server)).toMatchObject([{ agentId: CLAUDE_COORDINATOR.id, route: "url", hasNonEmptySwVersion: true, hasTitleOrBody: false }]); });
});

it("情形 5、9（电脑在线 message）：已打开的看板收到 SW 的 orca:navigate-alert，选中迁移执行工人、标已读并报 alert_opened(message)", async () => {
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({ device: "desktop", server, snapshot: boardSnapshot(ALL_AGENTS) });
  await waitForOverview();
  await scene.sw().deliverPush(alertPushPayload(CODEX_RUNNER, "new_reply"));
  await scene.sw().clickAlertAt(0);

  await expectAgentSelected(CODEX_RUNNER, "desktop");
  expect(scene.sw().openedUrls, "电脑浏览器不多开窗口").toEqual([]);
  await waitFor(() => { expect(server.requestsTo("POST", `/api/agents/${CODEX_RUNNER.id}/read`).length, "待查看的跳过去后标已读").toBeGreaterThan(0); });
  await waitFor(() => { expect(readOpenedAlertReports(server)).toMatchObject([{ agentId: CODEX_RUNNER.id, route: "message", hasNonEmptySwVersion: true, hasTitleOrBody: false }]); });
  expect(readOpenedAlertReports(server)[0]?.rawText).not.toContain("私密提醒正文不应上报");
});

it.each(["iphone_standalone", "ipad_standalone"] as const)("情形 1（%s，notificationclick 不触发）：SW 重起后收到 Antigravity 带问题号推送，系统照 navigate 打开地址，停在提醒说的那一题并报 alert_opened(url)", async (device) => {
  const server = createAlertsFakeServer();
  server.setQuestions([AGY_EARLIER_RUN_APPROVAL, AGY_ASK_QUESTION]);
  const scene = await mountConnectedAlertScene({ device, server, snapshot: boardSnapshot(ALL_AGENTS) });
  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  act(() => { setDocumentVisibility("hidden"); });

  await scene.restartSw();
  await scene.sw().deliverPush(alertPushPayload(AGY_STYLIST, "waiting", AGY_ALERTED_QID));
  scene.simulateSystemTapWithoutClickEvent(0);

  await expectAgentSelected(AGY_STYLIST, device);
  await screen.findByTestId(`ask-user-dock-${AGY_ALERTED_QID}`);
  expect(screen.queryByTestId(`approval-dock-${AGY_EARLIER_QID}`), "停在提醒说的那一题，不是更早那一题").toBeNull();
  await waitFor(() => { expect(readOpenedAlertReports(server)).toMatchObject([{ agentId: AGY_STYLIST.id, route: "url", hasNonEmptySwVersion: true, hasTitleOrBody: false }]); });
});

it("情形 2（触发了 notificationclick，但 focus() 报错且冻结页没收到 postMessage）：页面回到前台从 Cache Storage 取到 Codex 去处并停在批准卡，报 alert_opened(pickup)", async () => {
  const server = createAlertsFakeServer();
  server.setQuestions([CODEX_EXEC_APPROVAL]);
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS), swOptions: { focusFails: true, dropPostMessage: true } });
  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  act(() => { setDocumentVisibility("hidden"); });

  await scene.sw().deliverPush(alertPushPayload(CODEX_RUNNER, "waiting", CODEX_QID));
  await scene.sw().clickAlertAt(0);
  act(() => { setDocumentVisibility("visible"); });

  await expectAgentSelected(CODEX_RUNNER, "iphone_standalone");
  await screen.findByTestId(`approval-dock-${CODEX_QID}`);
  await waitFor(() => { expect(readOpenedAlertReports(server)).toMatchObject([{ agentId: CODEX_RUNNER.id, route: "pickup", hasNonEmptySwVersion: true, hasTitleOrBody: false }]); });
});

it.each(["visibilitychange", "pageshow"] as const)("情形 3、6（触发了 notificationclick，postMessage 没报错也没送到；经 %s 回前台）：从 Cache Storage 取到去处跳到那一题，取一次即作废，再切出去切回来不再被拉走", async (wakeVia) => {
  const server = createAlertsFakeServer();
  server.setQuestions([AGY_EARLIER_RUN_APPROVAL, AGY_ASK_QUESTION]);
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS), swOptions: { dropPostMessage: true } });
  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  act(() => { setDocumentVisibility("hidden"); });

  await scene.sw().deliverPush(alertPushPayload(AGY_STYLIST, "waiting", AGY_ALERTED_QID));
  await scene.sw().clickAlertAt(0);
  act(() => {
    if (wakeVia === "visibilitychange") setDocumentVisibility("visible", true);
    else { setDocumentVisibility("visible", false); window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); }
  });
  await expectAgentSelected(AGY_STYLIST, "iphone_standalone");
  await screen.findByTestId(`ask-user-dock-${AGY_ALERTED_QID}`);
  await waitFor(() => { expect(readOpenedAlertReports(server)).toMatchObject([{ agentId: AGY_STYLIST.id, route: "pickup" }]); });

  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  act(() => { setDocumentVisibility("hidden"); setDocumentVisibility("visible"); });
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByTestId("conversation-view").textContent, "取过作废：再切后台切回来仍留在总控助手").toContain(CLAUDE_COORDINATOR.name);
  expect(readOpenedAlertReports(server), "不重复报第二次 alert_opened").toHaveLength(1);
});

it("情形 4（前后两种次序）：页面先回到前台、notificationclick 晚一步才存进 Cache Storage，分几次重试照样取到并跳转", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => { vi.useRealTimers(); });
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS), swOptions: { dropPostMessage: true } });
  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  await scene.sw().deliverPush(alertPushPayload(CODEX_RUNNER, "new_reply"));
  act(() => { setDocumentVisibility("hidden"); setDocumentVisibility("visible"); });
  await act(async () => { await vi.advanceTimersByTimeAsync(80); });
  await scene.sw().clickAlertAt(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });

  await expectAgentSelected(CODEX_RUNNER, "iphone_standalone");
  await waitFor(() => { expect(readOpenedAlertReports(server)).toMatchObject([{ agentId: CODEX_RUNNER.id, route: "pickup" }]); });
});

it("情形 6（跨路去重：先消息后取）：先收到 postMessage 跳过一次以后，Cache Storage 里同一次点按存下的去处在回前台时不会再跳第二次", async () => {
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS) });
  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  await scene.sw().deliverPush(alertPushPayload(CODEX_RUNNER, "new_reply"));
  await scene.sw().clickAlertAt(0);
  await expectAgentSelected(CODEX_RUNNER, "iphone_standalone");
  await waitFor(() => { expect(readOpenedAlertReports(server)).toHaveLength(1); });

  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  act(() => { setDocumentVisibility("hidden"); setDocumentVisibility("visible"); });
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByTestId("conversation-view").textContent, "消息已跳过一次后，回前台不会被同一份缓存再拉去第二次").toContain(CLAUDE_COORDINATOR.name);
  expect(readOpenedAlertReports(server)).toHaveLength(1);
});

it("情形 6（跨路去重：先地址后取、先取后晚到消息）：同一条去处不管哪条路先到，后到的都不会再跳第二次", async () => {
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS), swOptions: { dropPostMessage: true } });
  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  const codexAlert = alertPushPayload(CODEX_RUNNER, "new_reply");
  await scene.sw().deliverPush(codexAlert);
  await scene.sw().clickAlertAt(0);
  scene.reopenAtUrl(codexAlert.url);
  await expectAgentSelected(CODEX_RUNNER, "iphone_standalone");
  await waitFor(() => { expect(readOpenedAlertReports(server)).toMatchObject([{ agentId: CODEX_RUNNER.id, route: "url" }]); });

  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  act(() => { setDocumentVisibility("hidden"); setDocumentVisibility("visible"); });
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByTestId("conversation-view").textContent).toContain(CLAUDE_COORDINATOR.name);
  expect(readOpenedAlertReports(server)).toHaveLength(1);

  await scene.restartSw({ holdPostMessage: true });
  act(() => { setDocumentVisibility("hidden"); });
  await scene.sw().deliverPush(alertPushPayload(AGY_STYLIST, "waiting"));
  await scene.sw().clickAlertAt(0);
  act(() => { setDocumentVisibility("visible"); });
  await expectAgentSelected(AGY_STYLIST, "iphone_standalone");
  await waitFor(() => { expect(readOpenedAlertReports(server)).toHaveLength(2); });

  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  act(() => { scene.sw().flushHeldPostMessages(); });
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByTestId("conversation-view").textContent).toContain(CLAUDE_COORDINATOR.name);
  expect(readOpenedAlertReports(server)).toHaveLength(2);
});

it("情形 6（超过 60 秒不认、不是本站地址的不认）：过期或外站去处回到前台都不跳、不报 alert_opened", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => { vi.useRealTimers(); });
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS), swOptions: { dropPostMessage: true } });
  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  act(() => { setDocumentVisibility("hidden"); });

  await scene.sw().deliverPush(alertPushPayload(CODEX_RUNNER, "new_reply"));
  await scene.sw().clickAlertAt(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
  act(() => { setDocumentVisibility("visible"); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
  expect(screen.getByTestId("conversation-view").textContent, "超过 60 秒的去处不认").toContain(CLAUDE_COORDINATOR.name);

  act(() => { setDocumentVisibility("hidden"); });
  await scene.sw().clickAlertAt(0);
  await tamperCachedAlertOrigin(scene.caches, CODEX_RUNNER.id, "https://evil.example");
  act(() => { setDocumentVisibility("visible"); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
  expect(screen.getByTestId("conversation-view").textContent, "外站地址不认").toContain(CLAUDE_COORDINATOR.name);
  expect(readOpenedAlertReports(server)).toEqual([]);
});

it("情形 7、10 与退路第 3 条：主屏幕图标直开不跳；弹提醒但没点就回前台不跳；多 AI 合成提醒照 navigate 打开首页回到总览", async () => {
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS) });
  await waitForOverview();
  expect(readOpenedAlertReports(server), "从主屏幕图标直接点开停在总览，不跳").toEqual([]);

  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  act(() => { setDocumentVisibility("hidden"); });
  await scene.sw().deliverPush(alertPushPayload(CODEX_RUNNER, "new_reply"));
  act(() => { setDocumentVisibility("visible"); });
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByTestId("conversation-view").textContent, "只收到 push 没点提醒，回前台不误跳").toContain(CLAUDE_COORDINATOR.name);

  act(() => { setDocumentVisibility("hidden"); });
  await scene.sw().deliverPush({ title: "2 个 AI 等你处理", body: "社交内容工厂、看板重构", tag: "orca-board:merged:waiting", url: "/", kind: "waiting", merged: true, agentId: null, questionId: null, unreadCounts: { total: 2, waiting: 2, error: 0, newReply: 0 } });
  scene.simulateSystemTapWithoutClickEvent(1);
  await waitForOverview();
  expect(readOpenedAlertReports(server)).toEqual([]);
});

it("情形 8（有未发文字时不带 navigate、页面不重开、点提醒走退路切对话且原草稿还在内存；清空、发出去、页面重开后又恢复带 navigate）", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  server.setQuestions([AGY_ASK_QUESTION]);
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS), swOptions: { dropPostMessage: true } });
  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  fireEvent.change(await screen.findByTestId("composer-textarea"), { target: { value: REAL_DRAFT } });
  await act(async () => { await flushCrossThreadMessages(); });

  await scene.sw().deliverPush(alertPushPayload(AGY_STYLIST, "waiting", AGY_ALERTED_QID));
  expect(shownNavigateUrl(scene.sw().alerts[0]), "有未发草稿时提醒不带 navigate").toBeUndefined();
  act(() => { setDocumentVisibility("hidden"); });
  await scene.sw().clickAlertAt(0);
  act(() => { setDocumentVisibility("visible"); });
  await expectAgentSelected(AGY_STYLIST, "iphone_standalone");
  await screen.findByTestId(`ask-user-dock-${AGY_ALERTED_QID}`);

  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  const textarea = await screen.findByTestId("composer-textarea");
  expect(textarea, "页面没重开，内存里的原草稿一字不差还在").toHaveProperty("value", REAL_DRAFT);

  fireEvent.change(textarea, { target: { value: "" } });
  await act(async () => { await flushCrossThreadMessages(); });
  const codexPush = alertPushPayload(CODEX_RUNNER, "new_reply");
  const codexHref = new URL(codexPush.url, BOARD_ORIGIN).href;
  await scene.sw().deliverPush(codexPush);
  expect(shownNavigateUrl(scene.sw().alerts[1]), "清空草稿后下一条提醒恢复带 navigate").toBe(codexHref);

  fireEvent.change(textarea, { target: { value: REAL_DRAFT } });
  await act(async () => { await flushCrossThreadMessages(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(screen.getByTestId("composer-textarea")).toHaveProperty("value", ""); });
  await act(async () => { await flushCrossThreadMessages(); });
  await scene.sw().deliverPush(codexPush);
  expect(shownNavigateUrl(scene.sw().alerts[2]), "草稿发送出去后提醒恢复带 navigate").toBe(codexHref);
  scene.simulateSystemTapWithoutClickEvent(2);
  await expectAgentSelected(CODEX_RUNNER, "iphone_standalone");

  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  fireEvent.change(await screen.findByTestId("composer-textarea"), { target: { value: REAL_DRAFT } });
  await act(async () => { await flushCrossThreadMessages(); });
  scene.reopenAtUrl("/");
  await waitForOverview();
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  const restoredTextarea = await screen.findByTestId("composer-textarea");
  expect(restoredTextarea, "页面重开后回到原来那个对话，找回的字和重开前一字不差").toHaveProperty("value", REAL_DRAFT);
  await scene.sw().deliverPush(codexPush);
  expect(shownNavigateUrl(scene.sw().alerts[3]), "重开找回未发草稿时提醒仍不带 navigate").toBeUndefined();

  fireEvent.change(restoredTextarea, { target: { value: "" } });
  await act(async () => { await flushCrossThreadMessages(); });
  await scene.sw().deliverPush(codexPush);
  expect(shownNavigateUrl(scene.sw().alerts[4]), "页面重新加载后清空找回的草稿，告诉 SW 没有草稿，恢复带 navigate").toBe(codexHref);
});

it("情形 8（有意的取舍钉住）：既有未发内容、系统又没触发 notificationclick 时，只回到前台不切对话，发话框里的字一字不差还在", async () => {
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({ device: "iphone_standalone", server, snapshot: boardSnapshot(ALL_AGENTS) });
  await tapSwitchToAgentOnPhone(CLAUDE_COORDINATOR);
  fireEvent.change(await screen.findByTestId("composer-textarea"), { target: { value: REAL_DRAFT } });
  await act(async () => { await flushCrossThreadMessages(); });
  act(() => { setDocumentVisibility("hidden"); });

  await scene.sw().deliverPush(alertPushPayload(AGY_STYLIST, "waiting", AGY_ALERTED_QID));
  expect(shownNavigateUrl(scene.sw().alerts[0])).toBeUndefined();
  scene.simulateSystemTapWithoutClickEvent(0);
  await act(async () => { await Promise.resolve(); });

  expect(screen.getByTestId("conversation-view").textContent, "不自动切去别的对话").toContain(CLAUDE_COORDINATOR.name);
  expect(screen.getByTestId("composer-textarea"), "未发出的字原样保住").toHaveProperty("value", REAL_DRAFT);
  expect(readOpenedAlertReports(server)).toEqual([]);
});

it("在线跳转（iPhone）：收到不认识的 SW 消息不跳、不报；收到 orca:navigate-alert 时选中夜间配色工人并报 alert_opened(message)", async () => {
  const env = installFakePushEnvironment({ device: "iphone_standalone", permission: "granted" });
  const server = createAlertsFakeServer();
  renderAlertsBoard({ server, device: "iphone_standalone", snapshot: boardSnapshot(ALL_AGENTS) });
  await waitForOverview();

  env.postFromServiceWorker({ type: "orca:something-else", agentId: CLAUDE_COORDINATOR.id });
  await act(async () => { await Promise.resolve(); });
  expect(screen.queryByTestId("conversation-view")).toBeNull();
  expect(readOpenedAlertReports(server)).toEqual([]);

  env.postFromServiceWorker({ type: "orca:navigate-alert", url: `/?agent=${encodeURIComponent(AGY_STYLIST.id)}&focus=error`, agentId: AGY_STYLIST.id, focus: "error", questionId: null });
  await expectAgentSelected(AGY_STYLIST, "iphone_standalone");
  expect(screen.getByTestId("conversation-view").textContent, "没被别的消息带去总控助手").not.toContain(CLAUDE_COORDINATOR.name);
  await waitFor(() => { expect(readOpenedAlertReports(server)).toMatchObject([{ agentId: AGY_STYLIST.id, route: "message" }]); });
});
