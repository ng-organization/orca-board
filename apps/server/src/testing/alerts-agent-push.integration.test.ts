// AI 状态变化到提醒的全链路：假 herdr-core 推状态（blocked = 等你、done = 新回复、error = 出错），后台稳住、合并后
// 经 SSE 发 alert_triggered、只给手机发加密网页推送。稳住 / 合并 / 去重这些规则本身在 service/ 的单元测试里测，这里只测接起来以后。
// 看板上：项目「zephyr-vault」（命中私人词）下有 lark-lead（干净）和 orion-helper（命中私人词）两个 AI。
// 推送「没有发生」用 expectNotWithin：在给定时间里一直等，要求等不到（不按固定毫秒睡）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { t } from "@orca-board/i18n";
import { AlertTriggeredEventSchema, parseJson, type AlertTriggeredEvent } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { issueHookToken } from "../device-pairing-test-fixture.ts";
import { isShownReachable, readMembers } from "./agent-machine-reachable-test-fixture.ts";
import { openPush, type FakeSubscription } from "./alerts-push-inbox-test-fixture.ts";
import {
  LARK, ORION, PRIVATE_WORDS, PROJECT_NAME, REMOTE, REMOTE_MACHINE, SECRET_COMMAND, SECRET_TITLE, SETTLE, bootAlertsServer, callRaw,
  cycleTo, eventsAfter, expectNotWithin, openBoardStream, pairAndSubscribe, runAlertsCleanups, waitForAgentStatus, waitForEvent, type AlertsEnv,
} from "./alerts-server-test-fixture.ts";
import type { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";

afterEach(runAlertsCleanups);

const SECRET_QUESTION = "Deploy secret-question to production?";
const NEUTRAL_PROJECT = [t("zh-CN", "common.neutral_project_name"), t("en", "common.neutral_project_name")];
const NEUTRAL_AI = [t("zh-CN", "common.neutral_ai_name"), t("en", "common.neutral_ai_name")];

/** LARK 自己登记一道待答问题（受限 hook 凭证绑在它身上），返回问题编号。 */
async function registerPendingQuestion(env: AlertsEnv): Promise<string> {
  const res = await callRaw(env, "POST", "/questions", issueHookToken(env.server), {
    source: "hook", kind: "ask_user",
    askUser: { items: [{ question: SECRET_QUESTION, multiSelect: false, allowFreeText: true, options: [{ label: "Yes" }] }] },
  });
  expect(res.status, `questions.register → ${res.text.slice(0, 300)}`).toBe(200);
  return parseJson(res.text, z.object({ question: z.object({ id: z.string() }) })).question.id;
}

function alertFor(stream: BoardStream, from: number, agentId: string): Promise<AlertTriggeredEvent> {
  return waitForEvent(stream, from, AlertTriggeredEventSchema, (e) => e.items.some((i) => i.agentId === agentId), `alert_triggered for ${agentId}`);
}

async function waitForPushCount(env: AlertsEnv, endpoint: string, count: number): Promise<void> {
  await vi.waitFor(() => { expect(env.inbox.to(endpoint)).toHaveLength(count); }, SETTLE);
}

/** 等 `phone` 收到第 `count` 条推送，解开最新那条；明文不含命令、标题、问题原文，也不含命中私人词的名字。 */
async function openNthPush(env: AlertsEnv, phone: FakeSubscription, count: number): Promise<ReturnType<typeof openPush>["payload"]> {
  await waitForPushCount(env, phone.endpoint, count);
  const push = env.inbox.to(phone.endpoint)[count - 1];
  if (push === undefined) throw new Error("phone push missing");
  const { plaintext, payload } = openPush(push, phone);
  for (const leaked of [SECRET_COMMAND, SECRET_TITLE, SECRET_QUESTION, "secret-", PROJECT_NAME]) {
    expect(plaintext, `push payload leaks "${leaked}"`).not.toContain(leaked);
  }
  expect(PRIVATE_WORDS.test(plaintext), `push payload contains a private word: ${plaintext}`).toBe(false);
  return payload;
}

function expectContainsOneOf(text: string, candidates: readonly string[], what: string): void {
  expect(candidates.some((c) => text.includes(c)), `${what}: "${text}" should contain one of ${JSON.stringify(candidates)}`).toBe(true);
}

const SentLogLineSchema = z.object({
  ts: z.string(),
  event: z.string(),
  fields: z.record(z.string(), z.unknown()).optional(),
});

function readSentPushLogs(env: AlertsEnv): readonly z.infer<typeof SentLogLineSchema>[] {
  const logDir = env.server.config.paths.logDir;
  return ["operation.jsonl", "diagnostic.jsonl"]
    .map((file) => join(logDir, file))
    .filter((file) => existsSync(file))
    .flatMap((file) => readFileSync(file, "utf8").split("\n"))
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => parseJson(line, SentLogLineSchema))
    .filter((entry) => entry.event === "alerts_web_push_sent");
}

it("AI 等你回答、另一个 AI 有新回复又等你批准（还没有问题号）：SSE 和未处理计数准确，只有手机收到加密推送，后台记 alerts_web_push_sent（只记编号种类台数、零标题正文），命中私人词的名字换成中性称呼", async () => {
  const env = await bootAlertsServer();
  const stream = await openBoardStream(env);
  const { sub: phone } = await pairAndSubscribe(env, "Phone", "web.push.apple.com", "mobile");
  const { sub: laptop } = await pairAndSubscribe(env, "Laptop", "fcm.googleapis.com", "desktop");
  const questionId = await registerPendingQuestion(env);

  let from = stream.frames.length;
  await env.core.setStatus(LARK.address, "blocked", "question");
  const waiting = await alertFor(stream, from, LARK.id);
  expect(waiting).toMatchObject({ severity: "waiting", waitingKind: "answer", merged: false, agentCount: 1, unreadCounts: { total: 1, waiting: 1, error: 0, newReply: 0 } });
  expect(waiting.items).toEqual([expect.objectContaining({ agentId: LARK.id, agentName: LARK.name, projectName: PROJECT_NAME, status: "waiting", waitingKind: "answer", questionId })]);
  const question = await openNthPush(env, phone, 1);
  expect(question.body, "clean AI name stays").toContain(LARK.name);
  expectContainsOneOf(question.body, NEUTRAL_PROJECT, "private project name becomes the neutral name");
  expect(decodeURIComponent(question.url ?? ""), "tapping the push jumps to the pending question").toContain(questionId);
  expect(env.scanner.scanned, "project and AI names went through the private-word check").toEqual(expect.arrayContaining([PROJECT_NAME, LARK.name]));

  from = stream.frames.length;
  await env.core.setStatus(ORION.address, "done");
  expect(await alertFor(stream, from, ORION.id)).toMatchObject({ severity: "new_reply", unreadCounts: { total: 2, waiting: 1, error: 0, newReply: 1 } });
  const reply = await openNthPush(env, phone, 2);
  expectContainsOneOf(reply.body, NEUTRAL_AI, "private AI name becomes the neutral name");
  expectContainsOneOf(reply.body, NEUTRAL_PROJECT, "private project name becomes the neutral name");

  from = stream.frames.length;
  await env.core.setStatus(ORION.address, "blocked");
  const approval = await alertFor(stream, from, ORION.id);
  expect(approval).toMatchObject({ severity: "waiting", waitingKind: "approval", unreadCounts: { total: 2, waiting: 2, error: 0, newReply: 0 } });
  expect(approval.items).toEqual([expect.objectContaining({ agentId: ORION.id, waitingKind: "approval", questionId: null })]);
  const { url } = await openNthPush(env, phone, 3);
  expect(url, "no pending question of its own: the link names the AI and carries no question").toBe(`/?agent=${encodeURIComponent(ORION.id)}&focus=waiting`);
  expect(env.inbox.to(laptop.endpoint), "Web Push only goes to phones, never to the desktop subscription").toHaveLength(0);

  await vi.waitFor(() => { expect(readSentPushLogs(env)).toHaveLength(3); }, SETTLE);
  const sentLogs = readSentPushLogs(env);
  expect(sentLogs.map((l) => ({ severity: l.fields?.["severity"], merged: l.fields?.["merged"], agentId: l.fields?.["agentId"] }))).toEqual([
    { severity: "waiting", merged: false, agentId: LARK.id },
    { severity: "new_reply", merged: false, agentId: ORION.id },
    { severity: "waiting", merged: false, agentId: ORION.id },
  ]);
  for (const log of sentLogs) {
    expect(Object.values(log.fields ?? {}), "记录发到 1 台手机").toContain(1);
    const raw = JSON.stringify(log);
    for (const leaked of [LARK.name, ORION.name, PROJECT_NAME, SECRET_COMMAND, SECRET_TITLE, SECRET_QUESTION, ...NEUTRAL_PROJECT, ...NEUTRAL_AI]) {
      expect(raw).not.toContain(leaked);
    }
  }
});

it("两个 AI 同时有新回复：SSE 只发一条合并提醒，手机只响一次，后台记 alerts_web_push_sent（merged: true, agentId: null）且不含命令原文和私人词", async () => {
  const env = await bootAlertsServer();
  const stream = await openBoardStream(env);
  const { sub: phone } = await pairAndSubscribe(env, "Phone", "web.push.apple.com", "mobile");

  const from = stream.frames.length;
  await env.core.setStatus(LARK.address, "done");
  await env.core.setStatus(ORION.address, "done");
  const merged = await waitForEvent(stream, from, AlertTriggeredEventSchema, (e) => e.agentCount === 2, "merged alert_triggered");
  expect(merged).toMatchObject({ merged: true, severity: "new_reply", unreadCounts: { total: 2, waiting: 0, error: 0, newReply: 2 } });
  expect(merged.items.map((item) => item.agentId).sort()).toEqual([LARK.id, ORION.id]);
  await openNthPush(env, phone, 1);

  await cycleTo(env, LARK, "error");
  await waitForEvent(stream, from, AlertTriggeredEventSchema, (e) => e.severity === "error", "alert_triggered for the error");
  expect((await openNthPush(env, phone, 2)).body, "the next push is the later error, not a second one for the merged alert").toContain(LARK.name);
  expect(eventsAfter(stream, from, AlertTriggeredEventSchema).map((e) => e.agentCount), "one merged alert, then the error").toEqual([2, 1]);
  await vi.waitFor(() => { expect(readSentPushLogs(env)).toHaveLength(2); }, SETTLE);
  expect(readSentPushLogs(env).map((l) => ({ severity: l.fields?.["severity"], merged: l.fields?.["merged"], agentId: l.fields?.["agentId"] }))).toEqual([
    { severity: "new_reply", merged: true, agentId: null },
    { severity: "error", merged: false, agentId: LARK.id },
  ]);
});

async function waitForRemoteReachable(env: AlertsEnv, reachable: boolean): Promise<void> {
  await vi.waitFor(async () => {
    const members = await readMembers(env.server);
    expect(isShownReachable(members.get(REMOTE.id)), `${REMOTE.id} reachable on /api/agents`).toBe(reachable);
    expect(members.get(REMOTE.id)?.status).toBe("waiting");
  }, SETTLE);
}

it("启动时已在等你的 AI、远端机器连上时状态没变的 AI、herdr-core 重连快照都不算新进入；之后真变化照常提醒且计数含远端", async () => {
  const env = await bootAlertsServer({
    ais: [{ ...LARK, state: "blocked", kind: "question" }, { ...REMOTE, state: "blocked" }],
    machines: { [REMOTE_MACHINE]: "unreachable" },
  });
  const stream = await openBoardStream(env);
  const { sub } = await pairAndSubscribe(env, "Phone", "web.push.apple.com", "mobile");
  await waitForAgentStatus(env, LARK.id, "waiting");
  await waitForRemoteReachable(env, false);

  const from = stream.frames.length;
  env.core.setMachineState(REMOTE_MACHINE, "connected");
  await waitForRemoteReachable(env, true);
  await env.core.resendSnapshot();
  const alerted = (): boolean => eventsAfter(stream, from, AlertTriggeredEventSchema).length > 0 || env.inbox.requests.length > 0;
  await expectNotWithin(alerted, 400, "no alert for states that were already there before the backend saw them");

  await env.core.setStatus(REMOTE.address, "error");
  expect(await alertFor(stream, from, REMOTE.id)).toMatchObject({ severity: "error", agentCount: 1, unreadCounts: { total: 2, waiting: 1, error: 1, newReply: 0 } });
  expect((await openNthPush(env, sub, 1)).body, "the error push names the AI and leaks no command").toContain(REMOTE.name);
});

/** 本进程里还挂着的计时器个数（稳住、合并、干活重置计时器都算在内）。 */
function activeTimeouts(): number {
  return process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
}

it("有 AI 正在稳住、合并窗里还压着提醒时 server.stop() 正常结束、不留计时器，停服后不再有任何推送", async () => {
  const timersBefore = activeTimeouts();
  const env = await bootAlertsServer({ rules: { holdMs: { error: 20, new_reply: 400, waiting: 400 }, mergeWindowMs: 250 } });
  const { sub } = await pairAndSubscribe(env, "Phone", "web.push.apple.com", "mobile");
  await env.core.setStatus(LARK.address, "error");
  await waitForPushCount(env, sub.endpoint, 1);

  await env.core.setStatus(ORION.address, "done");
  await cycleTo(env, LARK, "error");
  await waitForAgentStatus(env, ORION.id, "new_reply");
  await waitForAgentStatus(env, LARK.id, "error");
  await env.server.stop();
  expect(env.server.isShuttingDown()).toBe(true);
  expect(activeTimeouts(), "server.stop() cleared every hold / merge / working-reset timer").toBeLessThanOrEqual(timersBefore);
  await expectNotWithin(() => env.inbox.requests.length > 1, 900, "no delayed push after server.stop()");
});
