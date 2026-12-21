// 验收测试：#1032 标准 3（上）——AI 状态变化全链路：稳住后经 SSE 发 alert_triggered、只给手机发加密网页推送、
// 等你回答时带 questionId、未处理计数准确、跨 AI 合并、更要紧照推、推送前过私人词检查。
// 假 herdr-core 推 AI 状态（blocked = 等你、done = 新回复、error = 出错）；规则窗长用毫秒级（见 FAST_RULES）。
// 看板上：项目「zephyr-vault」（命中私人词）下有 lark-lead（干净）和 orion-helper（命中私人词）两个 AI。
import { t } from "@orca-board/i18n";
import { AlertTriggeredEventSchema, LOCAL_MACHINE_CODE, parseJson, type AlertTriggeredEvent } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { openPush, type FakeSubscription } from "./alerts-1032-push-test-fixture.ts";
import {
  LARK, ORION, PROJECT_NAME, PRIVATE_WORDS, SECRET_COMMAND, SECRET_TITLE, SETTLE, bootAlertsServer, callRaw,
  openBoardStream, pairAndSubscribe, runAlertsCleanups, waitForAgentStatus, waitForEvent, eventsAfter, type AlertsEnv,
} from "./alerts-1032-test-fixture.ts";
import type { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";

afterEach(runAlertsCleanups);

const SECRET_QUESTION = "Deploy secret-question-1032 to production?";
const NEUTRAL_PROJECT = [t("zh-CN", "common.neutral_project_name"), t("en", "common.neutral_project_name")];
const NEUTRAL_AI = [t("zh-CN", "common.neutral_ai_name"), t("en", "common.neutral_ai_name")];

interface Phones {
  readonly env: AlertsEnv;
  readonly stream: BoardStream;
  readonly phone: FakeSubscription;
  readonly laptop: FakeSubscription;
}

/** 一台手机（mobile）和一台电脑（desktop）都开了提醒，外加一条在线看板 SSE 流。 */
async function bootWithPhoneAndLaptop(): Promise<Phones> {
  const env = await bootAlertsServer();
  const stream = await openBoardStream(env);
  const { sub: phone } = await pairAndSubscribe(env, "Phone 1032", "web.push.apple.com", "mobile");
  const { sub: laptop } = await pairAndSubscribe(env, "Laptop 1032", "fcm.googleapis.com", "desktop");
  return { env, stream, phone, laptop };
}

/** AI 自己登记一道待答问题（受限 hook 凭证绑在这个 AI 上），返回问题编号。 */
async function registerPendingQuestion(env: AlertsEnv, agentId: string): Promise<string> {
  const hook = env.server.authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId }, 300,
    { origin: "restricted_hook", boundAgentId: agentId },
  );
  const res = await callRaw(env, "POST", "/questions", hook.token, {
    source: "hook", kind: "ask_user",
    askUser: { items: [{ question: SECRET_QUESTION, multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }] }] },
  });
  expect(res.status, `questions.register → ${res.text.slice(0, 300)}`).toBe(200);
  return parseJson(res.text, z.object({ question: z.object({ id: z.string() }) })).question.id;
}

function alertFor(stream: BoardStream, from: number, agentId: string, severity: AlertTriggeredEvent["severity"]): Promise<AlertTriggeredEvent> {
  return waitForEvent(stream, from, AlertTriggeredEventSchema, (e) => e.severity === severity && e.items.some((i) => i.agentId === agentId), `alert_triggered ${severity} for ${agentId}`);
}

/** 等手机收到第 `count` 条推送，解开最新那条。 */
async function nthPhonePush(ctx: Phones, count: number): Promise<ReturnType<typeof openPush>> {
  await vi.waitFor(() => { expect(ctx.env.inbox.to(ctx.phone.endpoint)).toHaveLength(count); }, SETTLE);
  const push = ctx.env.inbox.to(ctx.phone.endpoint)[count - 1];
  if (push === undefined) throw new Error("phone push missing");
  return openPush(push, ctx.phone);
}

/** 锁屏载荷只有谁、哪个项目、什么事：不含命令、标题、问题原文，也不含命中私人词的名字。 */
function expectNoRawText(plaintext: string): void {
  for (const leaked of [SECRET_COMMAND, SECRET_TITLE, SECRET_QUESTION, "secret-", PROJECT_NAME]) {
    expect(plaintext, `push payload leaks "${leaked}"`).not.toContain(leaked);
  }
  expect(PRIVATE_WORDS.test(plaintext), `push payload contains a private word: ${plaintext}`).toBe(false);
}

function expectContainsOneOf(text: string, candidates: readonly string[], what: string): void {
  expect(candidates.some((c) => text.includes(c)), `${what}: "${text}" should contain one of ${JSON.stringify(candidates)}`).toBe(true);
}

it("#1032 标准 3-①：AI 进入等你回答并稳住：SSE 带 questionId 与准确未处理计数，只有手机收到加密推送，载荷换成中性称呼、不含命令和问题原文", async () => {
  const ctx = await bootWithPhoneAndLaptop();
  const { env, stream } = ctx;
  const questionId = await registerPendingQuestion(env, LARK.id);

  const from = stream.frames.length;
  await env.core.setStatus(LARK.address, "blocked", "question");
  const alert = await alertFor(stream, from, LARK.id, "waiting");
  expect(alert).toMatchObject({ waitingKind: "answer", merged: false, agentCount: 1, unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 } });
  expect(alert.items).toEqual([expect.objectContaining({ agentId: LARK.id, agentName: LARK.name, projectName: PROJECT_NAME, status: "waiting", waitingKind: "answer", questionId })]);

  const opened = await nthPhonePush(ctx, 1);
  expect(opened.payload.body, "clean AI name stays").toContain(LARK.name);
  expectContainsOneOf(opened.payload.body, NEUTRAL_PROJECT, "private project name becomes the neutral name");
  expectNoRawText(opened.plaintext);
  expect(decodeURIComponent(opened.payload.url ?? ""), "tapping the push jumps to the pending question").toContain(questionId);
  expect(env.scanner.scanned, "project and AI names went through the private-word check").toEqual(expect.arrayContaining([PROJECT_NAME, LARK.name]));
  expect(env.inbox.to(ctx.laptop.endpoint), "Web Push only goes to phones, never to the desktop subscription").toHaveLength(0);
});

it("#1032 标准 3-②：新回复、更要紧的等你照推、出错各自稳住后推送；命中私人词的 AI 名只剩中性称呼；未处理计数跟看板一致", async () => {
  const ctx = await bootWithPhoneAndLaptop();
  const { env, stream } = ctx;

  let from = stream.frames.length;
  await env.core.setStatus(ORION.address, "done");
  expect((await alertFor(stream, from, ORION.id, "new_reply")).unreadCounts).toEqual({ total: 1, waiting: 0, error: 0, newReply: 1 });
  const reply = await nthPhonePush(ctx, 1);
  expectContainsOneOf(reply.payload.body, NEUTRAL_AI, "private AI name becomes the neutral name");
  expectContainsOneOf(reply.payload.body, NEUTRAL_PROJECT, "private project name becomes the neutral name");
  expectNoRawText(reply.plaintext);

  from = stream.frames.length;
  await env.core.setStatus(ORION.address, "blocked");
  const escalated = await alertFor(stream, from, ORION.id, "waiting");
  expect(escalated).toMatchObject({ waitingKind: "approval", unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 } });
  expectNoRawText((await nthPhonePush(ctx, 2)).plaintext);

  from = stream.frames.length;
  await env.core.setStatus(LARK.address, "error");
  expect((await alertFor(stream, from, LARK.id, "error")).unreadCounts).toEqual({ total: 2, waiting: 1, error: 1, newReply: 0 });
  const failed = await nthPhonePush(ctx, 3);
  expect(failed.payload.body).toContain(LARK.name);
  expectNoRawText(failed.plaintext);
  expect(env.inbox.to(ctx.laptop.endpoint), "desktop subscription never gets Web Push").toHaveLength(0);
});

it("#1032 标准 3-③：两个 AI 在合并窗内同时稳住：SSE 只发一条合并的 alert_triggered，手机只响一次，合并文案也不含私人词", async () => {
  const ctx = await bootWithPhoneAndLaptop();
  const { env, stream } = ctx;

  const from = stream.frames.length;
  await env.core.setStatus(LARK.address, "done");
  await env.core.setStatus(ORION.address, "done");
  const merged = await waitForEvent(stream, from, AlertTriggeredEventSchema, (e) => e.agentCount === 2, "merged alert_triggered");
  expect(merged).toMatchObject({ merged: true, severity: "new_reply", unreadCounts: { total: 2, waiting: 0, error: 0, newReply: 2 } });
  expect(merged.items.map((i) => i.agentId).sort()).toEqual([LARK.id, ORION.id]);

  const opened = await nthPhonePush(ctx, 1);
  expectNoRawText(opened.plaintext);
  await waitForAgentStatus(env, LARK.id, "new_reply");
  expect(eventsAfter(stream, from, AlertTriggeredEventSchema), "one merged alert, not one per AI").toHaveLength(1);
  expect(env.inbox.to(ctx.phone.endpoint), "the phone rings once").toHaveLength(1);
  expect(env.inbox.to(ctx.laptop.endpoint)).toHaveLength(0);
});
