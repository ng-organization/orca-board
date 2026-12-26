// #1537 验收测试（集成层）：走真 HTTP 接口、真 SQLite 存储与事件流。
// 覆盖：后台重起恢复、解散被拦住、listAsks 取全/读不出来/权限、新路径权限、日志和推送不含原文。
import { AgentIdSchema, LOCAL_MACHINE_CODE, ProjectIdSchema, WORK_GROUP_DISPATCH_INBOX_DOC_NAME, workGroupInboxDocName } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { api } from "../device-pairing-test-fixture.ts";
import { BoardStream } from "./project-other-group-upgrade-test-fixture.ts";
import { PROJECT_ID, addMember, boot, call, createHarness, okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";

const streams: BoardStream[] = [];
afterEach(async () => {
  for (const stream of streams.splice(0)) stream.close();
  await runCleanups();
});

const SECRET = "绝密回答原文-1537-别写进日志和推送";
const ListAsksSchema = z.looseObject({
  now: z.string(),
  items: z.array(z.looseObject({ groupId: z.string(), projectId: z.string().nullable(), entry: z.looseObject({ id: z.string() }) })),
  unreadable: z.array(z.looseObject({ groupId: z.string().nullable(), doc: z.string() })),
});

function makeAsk(id: string, from: string, fromLead: boolean, since: string, extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id, seq: Number(id.split("#")[1] ?? "1"), time: since, from, role: from === "m1:t9" ? "dispatcher" : fromLead ? "lead" : "worker",
    kind: "decide", summary: "Need decision", links: [], read: false,
    ask: {
      question: "Need decision?", options: ["A", "B"], recommendation: "A", reason: "Safer",
      optionEffects: [null, null], version: 1, since, fromLead, issueNumber: from === "m1:t9" ? null : 123456, projectId: PROJECT_ID,
    },
    ...extra,
  };
}

it("后台重起：没到点的接着等，过了点的马上送，一句不丢；解散被拦住", async () => {
  const h = await createHarness();
  const booted1 = await boot(h, "[limits]\nanswer_undo_seconds = 1\n");
  const { groupId } = await startGroup(booted1.server);
  await addMember(h, "m1:t5", groupId);
  const inboxDoc = workGroupInboxDocName(groupId);
  const now = new Date();
  const pastAccepted = new Date(now.getTime() - 20_000).toISOString();
  const pastSend = new Date(now.getTime() - 10_000).toISOString();
  const futureSend = new Date(now.getTime() + 1_500).toISOString();
  h.core.writeDocDirect(inboxDoc, {
    groupId,
    entries: [
      makeAsk("t1#1", "m1:t1", true, pastAccepted, {
        pending: { text: "过了点马上送", by: { kind: "owner", terminalId: null }, version: 1, acceptedAt: pastAccepted, sendAt: pastSend, toLiaison: false },
      }),
      makeAsk("t1#2", "m1:t1", true, now.toISOString(), {
        pending: { text: "没到点接着等", by: { kind: "owner", terminalId: null }, version: 1, acceptedAt: now.toISOString(), sendAt: futureSend, toLiaison: false },
      }),
    ],
  });

  // 还没送出前解散必须被拦住（force 也不绕过）。
  const blocked = await call(booted1.server, "POST", `/work-groups/${groupId}/disband`, { force: true });
  expect(blocked.status).toBe(400);
  expect(blocked.text).toContain("t1#1");

  await booted1.server.stop();

  await boot(h, "[limits]\nanswer_undo_seconds = 1\n");
  await vi.waitFor(() => {
    expect(h.core.sendsTo("m1:t1").some((send) => send.text.includes("过了点马上送"))).toBe(true);
  }, { timeout: 2_000, interval: 20 });
  expect(h.core.sendsTo("m1:t1").some((send) => send.text.includes("没到点接着等"))).toBe(false);

  await vi.waitFor(() => {
    expect(h.core.sendsTo("m1:t1").some((send) => send.text.includes("没到点接着等"))).toBe(true);
  }, { timeout: 3_000, interval: 50 });
});

it("listAsks 两个组加调度一次取全并按等得久的排；一份读不出来照实带出；AI 凭证被拒", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId: groupA } = await startGroup(server);
  await h.core.addTerminal("m1:t2", { "orca.role": "lead" });
  const { groupId: groupB } = await startGroup(server, "m1:t2");
  h.core.writeDocDirect(workGroupInboxDocName(groupA), {
    groupId: groupA,
    entries: [
      makeAsk("t1#1", "m1:t1", true, "2026-12-25T08:00:00.000Z"),
      makeAsk("t5#1", "m1:t5", false, "2026-12-25T07:00:00.000Z"),
    ],
  });
  h.core.writeDocDirect(workGroupInboxDocName(groupB), {
    groupId: groupB,
    entries: [makeAsk("t1#2", "m1:t1", true, "2026-12-25T09:00:00.000Z")],
  });
  h.core.writeDocDirect(WORK_GROUP_DISPATCH_INBOX_DOC_NAME, {
    groupId: "dispatch",
    entries: [makeAsk("t9#1", "m1:t9", false, "2026-12-25T08:30:00.000Z")],
  });

  const listed = ListAsksSchema.parse(okJson(await call(server, "GET", "/work-groups/asks"), "workGroups.listAsks"));
  expect(listed.items.map((item) => item.entry.id)).toEqual(["t1#1", "t9#1", "t1#2"]);
  expect(listed.unreadable).toEqual([]);

  const { token: aiToken } = server.authService.issueCredential(
    { kind: "role", role: "worker", machineCode: LOCAL_MACHINE_CODE, projectId: ProjectIdSchema.parse(PROJECT_ID), workGroupId: `${LOCAL_MACHINE_CODE}:${groupA}`, issueNumber: 123456 },
    undefined,
    { boundAgentId: AgentIdSchema.parse("m1:t5") },
  );
  for (const [method, path, body] of [
    ["GET", "/work-groups/asks", undefined],
    ["POST", "/work-groups/answer/undo", { groupId: groupA, entryId: "t1#1" }],
    ["POST", "/work-groups/answer/check", { groupId: groupA, entryId: "t1#1" }],
  ] as const) {
    const refused = await api(server, method, path, { token: aiToken, ...(body !== undefined ? { body } : {}) });
    expect(refused.status, `${method} ${path}`).toBe(403);
  }

  h.core.writeDocDirect(workGroupInboxDocName(groupB), { groupId: groupB, entries: "corrupted" });
  const partial = ListAsksSchema.parse(okJson(await call(server, "GET", "/work-groups/asks"), "workGroups.listAsks"));
  expect(partial.items.map((item) => item.entry.id)).toEqual(["t1#1", "t9#1"]);
  expect(partial.unreadable).toEqual([expect.objectContaining({ groupId: groupB, doc: "inbox" })]);
});

it("日志和推送里没有回答原文", async () => {
  const h = await createHarness();
  const { server } = await boot(h, "[limits]\nanswer_undo_seconds = 1\n");
  const { groupId } = await startGroup(server);
  await addMember(h, "m1:t5", groupId);
  h.core.writeDocDirect(workGroupInboxDocName(groupId), {
    groupId,
    entries: [makeAsk("t5#1", "m1:t5", false, "2026-12-25T08:00:00.000Z")],
  });
  const stream = await BoardStream.open(server, null);
  streams.push(stream);

  const accepted = await call(server, "POST", "/work-groups/answer", { groupId, entryId: "t5#1", text: SECRET, undoable: true });
  expect(accepted.status).toBe(200);
  expect(accepted.text).toContain("pending");

  const undone = await call(server, "POST", "/work-groups/answer/undo", { groupId, entryId: "t5#1" });
  expect(undone.status).toBe(200);
  expect(undone.text).toContain("undone");

  await vi.waitFor(() => {
    const changes = stream.frames.map((frame) => frame.data).filter((data) => data?.["kind"] === "inbox_changed");
    expect(changes.length).toBeGreaterThanOrEqual(2);
  }, { timeout: 2_000, interval: 20 });
  expect(JSON.stringify(stream.frames)).not.toContain(SECRET);
});

const AnswerResultSchema = z.looseObject({
  status: z.string(),
  entry: z.looseObject({
    id: z.string(),
    answer: z.looseObject({ text: z.string() }).optional(),
  }),
});

it("#2093 甲答 A 撤回窗内被乙撤回改答 B 送出后，listAsks 返回空列表，answer 和 undoAnswer 返回 already_answered 并带真送出的 B", async () => {
  const h = await createHarness();
  const { server } = await boot(h, "[limits]\nanswer_undo_seconds = 1\n");
  const { groupId } = await startGroup(server);
  h.core.writeDocDirect(workGroupInboxDocName(groupId), {
    groupId,
    entries: [makeAsk("t1#1", "m1:t1", true, "2026-12-25T08:00:00.000Z")],
  });

  const listedBefore = ListAsksSchema.parse(okJson(await call(server, "GET", "/work-groups/asks"), "workGroups.listAsks"));
  expect(listedBefore.items.map((item) => item.entry.id)).toEqual(["t1#1"]);

  const acceptedA = AnswerResultSchema.parse(
    okJson(await call(server, "POST", "/work-groups/answer", { groupId, entryId: "t1#1", text: "方案 A", undoable: true }), "workGroups.answer"),
  );
  expect(acceptedA.status).toBe("pending");

  const undone = AnswerResultSchema.parse(
    okJson(await call(server, "POST", "/work-groups/answer/undo", { groupId, entryId: "t1#1" }), "workGroups.undoAnswer"),
  );
  expect(undone.status).toBe("undone");

  const acceptedB = AnswerResultSchema.parse(
    okJson(await call(server, "POST", "/work-groups/answer", { groupId, entryId: "t1#1", text: "方案 B", undoable: true }), "workGroups.answer"),
  );
  expect(acceptedB.status).toBe("pending");

  await vi.waitFor(() => {
    expect(h.core.sendsTo("m1:t1").some((send) => send.text.includes("方案 B"))).toBe(true);
  }, { timeout: 3_000, interval: 50 });
  expect(h.core.sendsTo("m1:t1").some((send) => send.text.includes("方案 A"))).toBe(false);

  const listed = ListAsksSchema.parse(okJson(await call(server, "GET", "/work-groups/asks"), "workGroups.listAsks"));
  expect(listed.items).toEqual([]);

  const answeredAgain = AnswerResultSchema.parse(
    okJson(await call(server, "POST", "/work-groups/answer", { groupId, entryId: "t1#1", text: "方案 A", undoable: true }), "workGroups.answer"),
  );
  expect(answeredAgain.status).toBe("already_answered");
  expect(answeredAgain.entry.answer?.text).toBe("方案 B");
  expect(JSON.stringify(answeredAgain)).not.toContain("方案 A");

  const undoneAgain = AnswerResultSchema.parse(
    okJson(await call(server, "POST", "/work-groups/answer/undo", { groupId, entryId: "t1#1" }), "workGroups.undoAnswer"),
  );
  expect(undoneAgain.status).toBe("already_answered");
  expect(undoneAgain.entry.answer?.text).toBe("方案 B");
  expect(JSON.stringify(undoneAgain)).not.toContain("方案 A");
});
