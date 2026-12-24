// @vitest-environment happy-dom
// 预写验收测试：整页重开或手动刷新以后，发话框没发出去的字、引用、已传好的图和提问卡自由回答经后台脚本内存找回；
// 发出或清空后不再冒出；还在上传保不住的图由 composer-dropped-images-notice 明示张数；发送未回时不重发；
// 401 清空；四种浏览器存储全程不落盘；后台脚本被系统停掉换新或从不回话时照样进对话、不报错不卡住。
import { ORPCError } from "@orpc/client";
import { t } from "@orca-board/i18n";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import {
  flushCrossThreadMessages,
  installFakePushEnvironment,
  setDocumentVisibility,
  watchUnhandledRejections,
} from "./board-alerts-browser-test-fixture.ts";
import { boardSnapshot, type AgentSpec, type ProjectSpec } from "./board-alerts-data-test-fixture.ts";
import {
  makeAlertQuestion,
  mountConnectedAlertScene,
  renderAlertsBoard,
  resetBoardBetweenTests,
  tap,
} from "./board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer } from "./board-alerts-server-test-fixture.ts";
import { BOARD_ORIGIN } from "./board-alerts-service-worker-test-fixture.ts";
import {
  DROPPED_IMAGES_NOTICE_TEST_ID,
  attachPngImages,
  expectAllFourStoragesFreeOf,
  expectDroppedImagesCopyConforms,
  expectOpenConversation,
  findEnabledComposer,
  quotePlainReplySubstring,
  tapSwitchAgent,
  trackAllDomStorageWrites,
  typeAndFlushComposer,
} from "./composer-draft-reload-test-fixture.tsx";

const SCHEDULE_PROJ: ProjectSpec = { id: "local:m1:1111111111111111", name: "排期工作台" };
const THEME_PROJ: ProjectSpec = { id: "local:m1:2222222222222222", name: "深色主题升级" };
const CLAUDE_PLANNER: AgentSpec = { id: "m1:claude-a101", name: "排期主控助手", project: SCHEDULE_PROJ, status: "idle", provider: "claude_code" };
const CODEX_CHECKER: AgentSpec = { id: "m1:codex-b202", name: "脚本巡检工人", project: SCHEDULE_PROJ, status: "new_reply", provider: "codex" };
const IDLE_WRITER: AgentSpec = { id: "m1:claude-d404", name: "文案校对助手", project: THEME_PROJ, status: "working", provider: "claude_code" };
const THREE_SENDABLE_AGENTS = [CLAUDE_PLANNER, CODEX_CHECKER, IDLE_WRITER] as const;

const CLAUDE_QID = "q:planask00001";
const CODEX_QID = "q:codexask0002";
const DRAFT_PLANNER = "**结论。**手动刷新后原样找回，全角标点：逗号、问号？还有 mixed 中英 text（括号）……";
const DRAFT_CHECKER = "脚本巡检工人这边的独立草稿：只属于本对话，不能串去排期主控助手。";
const ASK_FREE_DRAFT = "先发周三场，留出周五余量看首轮数据";
const FORBIDDEN_COPY_TOKENS = ["您", "它", "他", "用户", "面板", "前端", "通知", "会话记录", "聊天记录"] as const;

function makeHookAskQuestion(spec: AgentSpec, id: string, questionNumber: number, question: string) {
  return makeAlertQuestion({
    id, questionNumber, source: "hook", answerableOnBoard: true, kind: "ask_user",
    agentId: spec.id, agentName: spec.name, provider: spec.provider ?? "claude_code",
    machineCode: "m1", machineLabel: null, projectId: spec.project.id, projectName: spec.project.name,
    isWorkerRole: false, askedAt: "2026-12-20T09:00:00.000Z",
    askUser: {
      items: [{
        header: "排期确认", question, multiSelect: false, allowFreeText: true,
        options: [{ label: "先发周三场" }, { label: "周五场一起发" }],
      }],
    },
  });
}

const CLAUDE_HOOK_ASK = makeHookAskQuestion(CLAUDE_PLANNER, CLAUDE_QID, 1, "这批排期先发周三场还是周五场？");
const CODEX_HOOK_ASK = makeHookAskQuestion(CODEX_CHECKER, CODEX_QID, 2, "巡检脚本要不要顺带扫一遍历史目录？");

resetBoardBetweenTests();

it("手动刷新（不经过提醒）：重开前先按真浏览器顺序收到 visibilitychange(hidden) 与 pagehide（已在后台的不重复发），原来对话里的字一字不差还在", async () => {
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(THREE_SENDABLE_AGENTS),
  });
  await tapSwitchAgent(CLAUDE_PLANNER);
  await typeAndFlushComposer(DRAFT_PLANNER);

  const lifecycleEvents: string[] = [];
  const onVis = (): void => { lifecycleEvents.push(`visibilitychange:${document.visibilityState}`); };
  const onPageHide = (): void => { lifecycleEvents.push("pagehide"); };
  document.addEventListener("visibilitychange", onVis);
  window.addEventListener("pagehide", onPageHide);
  onTestFinished(() => {
    document.removeEventListener("visibilitychange", onVis);
    window.removeEventListener("pagehide", onPageHide);
  });

  scene.reopenAtUrl("/");
  expect(lifecycleEvents, "前台手动刷新先发 visibilitychange:hidden 再发 pagehide").toEqual(["visibilitychange:hidden", "pagehide"]);
  lifecycleEvents.length = 0;

  act(() => { setDocumentVisibility("hidden"); });
  expect(lifecycleEvents).toEqual(["visibilitychange:hidden"]);
  lifecycleEvents.length = 0;
  scene.reopenAtUrl("/");
  expect(lifecycleEvents, "已经在后台时重开不重复发 visibilitychange，只发 pagehide").toEqual(["pagehide"]);

  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  await tapSwitchAgent(CLAUDE_PLANNER);
  expect(await findEnabledComposer(), "手动刷新后原来对话里的字一字不差还在").toHaveProperty("value", DRAFT_PLANNER);
});

it("两个对话各打了不同的字，手动刷新后各回各的，绝不串到别的对话或空对话里", async () => {
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(THREE_SENDABLE_AGENTS),
  });
  await tapSwitchAgent(CLAUDE_PLANNER);
  await typeAndFlushComposer(DRAFT_PLANNER);
  await tapSwitchAgent(CODEX_CHECKER);
  await typeAndFlushComposer(DRAFT_CHECKER);

  scene.reopenAtUrl("/");
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  await tapSwitchAgent(IDLE_WRITER);
  expect(await findEnabledComposer(), "没打过字的第三个对话刷新后仍是空的").toHaveProperty("value", "");
  await tapSwitchAgent(CODEX_CHECKER);
  expect(await findEnabledComposer(), "脚本巡检工人的草稿原样回到脚本巡检工人").toHaveProperty("value", DRAFT_CHECKER);
  await tapSwitchAgent(CLAUDE_PLANNER);
  expect(await findEnabledComposer(), "排期主控助手的草稿原样回到排期主控助手").toHaveProperty("value", DRAFT_PLANNER);
});

it("发出去以后再刷新不会又冒出来；自己清空以后再刷新也不冒出来（含切过后台已交过一次后备草稿的情形）", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(THREE_SENDABLE_AGENTS),
  });
  await tapSwitchAgent(CLAUDE_PLANNER);
  await typeAndFlushComposer(DRAFT_PLANNER);
  scene.reopenAtUrl("/");
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  await tapSwitchAgent(CLAUDE_PLANNER);
  expect(await findEnabledComposer(), "前提：未发送时刷新能找回草稿").toHaveProperty("value", DRAFT_PLANNER);

  act(() => { setDocumentVisibility("hidden"); });
  await act(async () => { await flushCrossThreadMessages(); });
  act(() => { setDocumentVisibility("visible"); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(screen.getByTestId("composer-textarea")).toHaveProperty("value", ""); });
  await act(async () => { await flushCrossThreadMessages(); });

  scene.reopenAtUrl("/");
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  await tapSwitchAgent(CLAUDE_PLANNER);
  expect(await findEnabledComposer(), "发出去以后再刷新不会又冒出来").toHaveProperty("value", "");

  const box = await typeAndFlushComposer(DRAFT_CHECKER);
  act(() => { setDocumentVisibility("hidden"); });
  await act(async () => { await flushCrossThreadMessages(); });
  act(() => { setDocumentVisibility("visible"); });
  fireEvent.change(box, { target: { value: "" } });
  await act(async () => { await flushCrossThreadMessages(); });

  scene.reopenAtUrl("/");
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  await tapSwitchAgent(CLAUDE_PLANNER);
  expect(await findEnabledComposer(), "自己清空以后再刷新也不会冒出来").toHaveProperty("value", "");
});

it("引用的话（普通文字选区引用、多行代码块引用以及纯引用无正文）在整页刷新后一起回来，发出时仍带完整引用原文", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  server.setConversationReply(
    CLAUDE_PLANNER.id,
    "请先核对周三场灰度窗口。\n```ts\nconst grayWindowMinutes = 30;\nverifyRollout(grayWindowMinutes);\n```",
  );
  server.setConversationReply(CODEX_CHECKER.id, "巡检结论：全部脚本均已通过。");
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(THREE_SENDABLE_AGENTS),
  });

  await tapSwitchAgent(CLAUDE_PLANNER);
  await quotePlainReplySubstring("请先核对周三场灰度窗口。");
  const replyBlock = await screen.findByTestId("block-assistant-b-reply");
  await tap(user, within(replyBlock).getByRole("button", { name: t("zh-CN", "conversation.quote_code_block_aria") }));
  await waitFor(() => { expect(screen.getByTestId("composer-quote-1")).toBeTruthy(); });
  await typeAndFlushComposer("按这两处改");

  await tapSwitchAgent(CODEX_CHECKER);
  await quotePlainReplySubstring("巡检结论：全部脚本均已通过。");
  await act(async () => { await flushCrossThreadMessages(); });

  scene.reopenAtUrl("/");
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  await tapSwitchAgent(CODEX_CHECKER);
  expect((await screen.findByTestId("composer-quote-0")).textContent, "纯引用无正文刷新后也在").toContain("巡检结论：全部脚本均已通过。");
  expect(await findEnabledComposer()).toHaveProperty("value", "");

  await tapSwitchAgent(CLAUDE_PLANNER);
  expect((await screen.findByTestId("composer-quote-0")).textContent).toContain("请先核对周三场灰度窗口。");
  expect((await screen.findByTestId("composer-quote-1")).textContent).toContain("const grayWindowMinutes = 30;");
  expect(await findEnabledComposer()).toHaveProperty("value", "按这两处改");

  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.requestsTo("POST", `/api/agents/${CLAUDE_PLANNER.id}/messages`)).toHaveLength(1); });
  const sentBody = z.object({ text: z.string() }).parse(server.requestsTo("POST", `/api/agents/${CLAUDE_PLANNER.id}/messages`)[0]?.body);
  expect(sentBody.text, "多行代码块第二行与引用正文一并完整发出").toContain("verifyRollout(grayWindowMinutes);");
  expect(sentBody.text).toContain("> 请先核对周三场灰度窗口。");
  expect(sentBody.text).toContain("按这两处改");
});

it("图片：已经传好的刷新后还在附件里并能正常发出；还在上传保不住的显示 composer-dropped-images-notice 写明少了几张（照 docs/ui-copy.md）", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(THREE_SENDABLE_AGENTS),
  });
  await tapSwitchAgent(CLAUDE_PLANNER);
  await attachPngImages(["ready-arch.png"]);
  await waitFor(() => { expect(screen.getByTestId("composer-image-strip").textContent).toContain("ready-arch.png"); });

  const uploadPath = `/api/agents/${CLAUDE_PLANNER.id}/images`;
  const hold1 = server.holdNext("POST", uploadPath);
  const hold2 = server.holdNext("POST", uploadPath);
  onTestFinished(() => { hold1.release(); hold2.release(); });
  await attachPngImages(["uploading-1.png", "uploading-2.png"]);
  await waitFor(() => {
    expect(screen.getAllByTestId(/^composer-image-img-/u)).toHaveLength(3);
  });
  await typeAndFlushComposer("附图说明");

  scene.reopenAtUrl("/");
  hold1.release();
  hold2.release();
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  await tapSwitchAgent(CODEX_CHECKER);
  expect(screen.queryByTestId("composer-image-strip"), "别的对话不串图").toBeNull();
  expect(screen.queryByTestId(DROPPED_IMAGES_NOTICE_TEST_ID), "别的对话不出丢图提示").toBeNull();

  await tapSwitchAgent(CLAUDE_PLANNER);
  const composerAfter = await findEnabledComposer();
  const strip = await screen.findByTestId("composer-image-strip");
  expect(strip.textContent, "已经传好的图片刷新后还在附件里").toContain("ready-arch.png");
  expect(strip.textContent, "没传完的不会卡在上传中").not.toContain(t("zh-CN", "conversation.composer_image_uploading"));
  expect(composerAfter).toHaveProperty("value", "附图说明");

  const notice = await screen.findByTestId(DROPPED_IMAGES_NOTICE_TEST_ID);
  expectDroppedImagesCopyConforms(notice, 2, "zh-CN", FORBIDDEN_COPY_TOKENS);
  expect(notice.textContent, "写明少了 2 张，不把已传好的 1 张算进去").toMatch(/(?:^|\s)2 张/u);
  expect(notice.textContent).not.toMatch(/[了呢啦吧][。！!.]?$/u);

  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.requestsTo("POST", `/api/agents/${CLAUDE_PLANNER.id}/messages`)).toHaveLength(1); });
  const sent = z.object({ text: z.string(), imageIds: z.array(z.string()).optional() }).parse(
    server.requestsTo("POST", `/api/agents/${CLAUDE_PLANNER.id}/messages`)[0]?.body,
  );
  expect(sent).toEqual({ text: "附图说明", imageIds: ["img:1122334455667788"] });
});

it("图片（英文界面）：还在上传保不住的图片刷新后在 composer-dropped-images-notice 显示不夹中文的英文张数提示", async () => {
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", locale: "en", server, snapshot: boardSnapshot(THREE_SENDABLE_AGENTS),
  });
  await tapSwitchAgent(CLAUDE_PLANNER);
  const uploadPath = `/api/agents/${CLAUDE_PLANNER.id}/images`;
  const hold1 = server.holdNext("POST", uploadPath);
  const hold2 = server.holdNext("POST", uploadPath);
  onTestFinished(() => { hold1.release(); hold2.release(); });
  await attachPngImages(["pending-a.png", "pending-b.png"]);
  await waitFor(() => { expect(screen.getAllByTestId(/^composer-image-img-/u)).toHaveLength(2); });
  await act(async () => { await flushCrossThreadMessages(); });

  scene.reopenAtUrl("/");
  hold1.release();
  hold2.release();
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  await tapSwitchAgent(CLAUDE_PLANNER);
  const notice = await screen.findByTestId(DROPPED_IMAGES_NOTICE_TEST_ID);
  expectDroppedImagesCopyConforms(notice, 2, "en");
});

it("提问卡里自己打的字（还没提交的自由回答）在整页刷新后一起回来，且刷新过程不会自动提交", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  server.setQuestions([CLAUDE_HOOK_ASK]);
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(THREE_SENDABLE_AGENTS),
  });
  await tapSwitchAgent(CLAUDE_PLANNER);
  const freeTextBox = await screen.findByTestId(`ask-freetext-${CLAUDE_QID}-0`);
  fireEvent.change(freeTextBox, { target: { value: ASK_FREE_DRAFT } });
  await act(async () => { await flushCrossThreadMessages(); });

  scene.reopenAtUrl("/");
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  expect(server.requestsTo("POST", `/api/questions/${CLAUDE_QID}/answer`), "刷新不会替交办人自动提交回答").toEqual([]);
  await tapSwitchAgent(CLAUDE_PLANNER);
  const restoredBox = await screen.findByTestId(`ask-freetext-${CLAUDE_QID}-0`);
  expect(restoredBox, "提问卡里还没提交的自由回答一字不差回来").toHaveProperty("value", ASK_FREE_DRAFT);

  await tap(user, screen.getByTestId(`question-submit-ask-${CLAUDE_QID}`));
  await waitFor(() => { expect(server.requestsTo("POST", `/api/questions/${CLAUDE_QID}/answer`)).toHaveLength(1); });
  expect(JSON.stringify(server.requestsTo("POST", `/api/questions/${CLAUDE_QID}/answer`)[0]?.body)).toContain(ASK_FREE_DRAFT);
});

it("点了发送、后台结果还没回来时整页重开：新页面不自己再发一次（后台收到的发送只有一次），发话框也不卡在禁用态", async () => {
  const user = userEvent.setup();
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(THREE_SENDABLE_AGENTS),
  });
  await tapSwitchAgent(CLAUDE_PLANNER);
  await typeAndFlushComposer("刚点发送还没回包就整页重开的这一句");

  const sendPath = `/api/agents/${CLAUDE_PLANNER.id}/messages`;
  const holdSend = server.holdNext("POST", sendPath);
  onTestFinished(() => { holdSend.release(); });
  await tap(user, screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.requestsTo("POST", sendPath)).toHaveLength(1); });

  scene.reopenAtUrl("/");
  holdSend.release();
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  await tapSwitchAgent(CLAUDE_PLANNER);
  const composerAfter = await findEnabledComposer();
  expect(composerAfter.disabled, "重开后的新页面发话框不卡在发送中禁用态").toBe(false);
  expect(server.requestsTo("POST", sendPath), "后台从头到尾只收到一次发送请求").toHaveLength(1);
});

it("退出配对、设备被撤掉（401）以后再开或重新配对：留着的字一并清掉，不会回到新会话里", async () => {
  const secretDraftA = "撤掉设备前切过后台留下的半句话A";
  const secretDraftB = "重开页面那一下才发现设备已被撤掉的半句话B";
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(THREE_SENDABLE_AGENTS),
  });
  await tapSwitchAgent(CLAUDE_PLANNER);
  await typeAndFlushComposer(secretDraftA);
  scene.reopenAtUrl("/");
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  await tapSwitchAgent(CLAUDE_PLANNER);
  expect(await findEnabledComposer(), "前提：未撤掉设备时整页重开能找回草稿").toHaveProperty("value", secretDraftA);

  act(() => { setDocumentVisibility("hidden"); });
  await act(async () => { await flushCrossThreadMessages(); });
  act(() => {
    setDocumentVisibility("visible");
    scene.feed().failCurrent(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }));
  });
  await screen.findByTestId("auth-required");
  await act(async () => { await flushCrossThreadMessages(); });

  scene.reopenAtUrl("/#code=otc_reauth_after_401_a");
  await waitFor(() => { expect(scene.feed().connectCount).toBeGreaterThanOrEqual(1); });
  act(() => { scene.feed().push(boardSnapshot(THREE_SENDABLE_AGENTS)); });
  await act(async () => { await flushCrossThreadMessages(); });
  await tapSwitchAgent(CLAUDE_PLANNER);
  expect(await findEnabledComposer(), "401 退回配对页再重新配对后，旧草稿绝不回来").toHaveProperty("value", "");

  await typeAndFlushComposer(secretDraftB);
  scene.reopenAtUrl("/");
  act(() => {
    scene.feed().failCurrent(new ORPCError("UNAUTHORIZED", { status: 401, message: "UNAUTHORIZED" }));
  });
  await screen.findByTestId("auth-required");
  act(() => {
    window.location.hash = "#code=otc_reauth_after_401_b";
    window.dispatchEvent(new Event("hashchange"));
  });
  await waitFor(() => { expect(screen.queryByTestId("auth-required")).toBeNull(); });
  act(() => { scene.feed().push(boardSnapshot(THREE_SENDABLE_AGENTS)); });
  await act(async () => { await flushCrossThreadMessages(); });
  await tapSwitchAgent(CLAUDE_PLANNER);
  expect(await findEnabledComposer(), "重开后立即遇到 401 再重新配对，旧草稿也绝不回来").toHaveProperty("value", "");
});

it("四种存储（localStorage、sessionStorage、IndexedDB、Cache Storage）在打字时、交出去之后、要回来之后都搜不到那段字", async () => {
  const probeComposer = "绝不落盘探针_发话框正文_9981";
  const probeQuote = "绝不落盘探针_引用原话_9982";
  const probeAsk = "绝不落盘探针_提问卡自由回答_9983";
  const markers = [probeComposer, probeQuote, probeAsk, "9981", "9982", "9983"] as const;
  const readWrites = trackAllDomStorageWrites();

  const server = createAlertsFakeServer();
  server.setConversationReply(CLAUDE_PLANNER.id, `核对回复：${probeQuote}`);
  server.setQuestions([CODEX_HOOK_ASK]);
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(THREE_SENDABLE_AGENTS),
  });

  await tapSwitchAgent(CLAUDE_PLANNER);
  await quotePlainReplySubstring(probeQuote);
  await typeAndFlushComposer(probeComposer);

  await tapSwitchAgent(CODEX_CHECKER);
  fireEvent.change(await screen.findByTestId(`ask-freetext-${CODEX_QID}-0`), { target: { value: probeAsk } });
  await act(async () => { await flushCrossThreadMessages(); });
  await expectAllFourStoragesFreeOf(scene, readWrites(), markers, "while-typing");

  act(() => {
    setDocumentVisibility("hidden");
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
  });
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  await expectAllFourStoragesFreeOf(scene, readWrites(), markers, "after-handoff");

  scene.reopenAtUrl("/");
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });
  await tapSwitchAgent(CLAUDE_PLANNER);
  expect(await findEnabledComposer(), "要回来之后发话框正文还在").toHaveProperty("value", probeComposer);
  expect((await screen.findByTestId("composer-quote-0")).textContent).toContain(probeQuote);
  await tapSwitchAgent(CODEX_CHECKER);
  expect(await screen.findByTestId(`ask-freetext-${CODEX_QID}-0`)).toHaveProperty("value", probeAsk);
  await expectAllFourStoragesFreeOf(scene, readWrites(), markers, "after-restore");
});

it("要不回来（重开前后台脚本被系统停掉换成新的、内存没了，或旧后台脚本从不回话）：点提醒照样进对话，发话框为空且不报错不卡住无错误横幅", async () => {
  const readRejections = watchUnhandledRejections();
  const server = createAlertsFakeServer();
  const scene = await mountConnectedAlertScene({
    device: "iphone_standalone", server, snapshot: boardSnapshot(THREE_SENDABLE_AGENTS),
  });
  await tapSwitchAgent(CLAUDE_PLANNER);
  await typeAndFlushComposer(DRAFT_PLANNER);

  const codexAlertUrl = `/?agent=${encodeURIComponent(CODEX_CHECKER.id)}&focus=new_reply`;
  await scene.reopenAfterSwRestart(codexAlertUrl);
  await act(async () => { await flushCrossThreadMessages(); await flushCrossThreadMessages(); });

  await expectOpenConversation(CODEX_CHECKER);
  expect(await findEnabledComposer(), "点提醒照样进目标对话且发话框为空可输入").toHaveProperty("value", "");
  expect(screen.queryByRole("alert"), "没有错误横幅").toBeNull();
  expect(screen.queryByTestId("composer-error")).toBeNull();
  expect(screen.queryByTestId(DROPPED_IMAGES_NOTICE_TEST_ID)).toBeNull();

  await tapSwitchAgent(CLAUDE_PLANNER);
  expect(await findEnabledComposer(), "后台脚本内存没了时原对话发话框为空且不卡住").toHaveProperty("value", "");
  expect(screen.queryByRole("alert")).toBeNull();

  scene.unmount();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => { vi.useRealTimers(); });
  const silentUser = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTimeAsync(ms) });
  installFakePushEnvironment({ device: "iphone_standalone", permission: "granted" });
  const silentBoard = renderAlertsBoard({
    server, device: "iphone_standalone", snapshot: boardSnapshot(THREE_SENDABLE_AGENTS), baseUrl: BOARD_ORIGIN,
    locationHistory: { location: { pathname: "/", search: codexAlertUrl.slice(1), hash: "" }, history: { replaceState: () => undefined } },
  });
  onTestFinished(() => { silentBoard.unmount(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  await expectOpenConversation(CODEX_CHECKER);
  const silentComposer = await findEnabledComposer();
  expect(silentComposer, "旧后台脚本从不回话时发话框为空且未禁用").toHaveProperty("value", "");
  const typedAfterSilentSw = "旧后台脚本从不回话也能继续打字";
  await silentUser.type(silentComposer, typedAfterSilentSw);
  expect(silentComposer, "旧后台脚本从不回话时发话框能正常打字").toHaveProperty("value", typedAfterSilentSw);
  expect(screen.queryByRole("alert"), "旧后台脚本从不回话时没有错误横幅").toBeNull();
  expect(screen.queryByTestId("error-banner")).toBeNull();
  expect(screen.queryByTestId("composer-error")).toBeNull();
  expect(screen.queryByTestId(DROPPED_IMAGES_NOTICE_TEST_ID)).toBeNull();
  expect(await readRejections(), "全程无未捕获的 Promise 拒绝").toEqual([]);
});
