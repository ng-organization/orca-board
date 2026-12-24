// 验收测试：#1342 换负责人时的答复（补充七、八、九、十）。额度用完的负责人由巡检换掉，这前后答的一件也不许丢了没人知道。
// 从「等全部组」的正式入口走一遍换人，看真发给各个终端的话。格号照负责人列的「换负责人时答复会不会丢」那张表。
// 换人的先后（#1555、#1590）：新的先起、接手提示送到了花名册才指向它，旧的最后停；没起成收掉新的，旧的留着。
// 接手提示发出以后才知道的答复，新负责人从直接送来的话或随后的补充里看到。
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { NEW_LEAD, TAKEOVER_PROMPT_HEAD, relaunchLead, type RelaunchHooks } from "../testing/work-group-asks-relaunch-test-fixture.ts";
import {
  GROUP_A, GROUP_B, OWNER, QUESTION, askEntry, callExport, rosterDoc, runAsksCleanups, startAsksRig, type AsksRig, type Fields,
} from "../testing/work-group-asks-test-fixture.ts";

/** 卡住的写，测试一完就放开：没等到头的那条不连累后面的。 */
const releases: (() => void)[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  vi.useRealTimers();
  await runAsksCleanups();
});

const HEADING = "# Lead Takeover Context";
const OUTDATED = "The latest inbox could not be read";
const READ_FAILED = "lead_takeover_inbox_read_failed";
const STILL_SENDING = "lead_takeover_answers_still_sending";
const UPDATE_HEAD = `${HEADING} Update`;
const SECRET = "先不迁，**周五**再说";
/** 第二次换号换上来的终端。 */
const NEXT_LEAD = "t52";
const TERMINALS = ["t1", "t5", "t6", "t2", "t7", "t8", "t9", NEW_LEAD, NEXT_LEAD];

/** 接手提示里写着 `id` 的那几条，一条一段。 */
const linesWith = (prompt: string, id: string): readonly string[] =>
  prompt.split(/\n(?=- |#)/u).filter((line) => line.split(/[^\w#:]+/u).includes(id));

const seqs = (count: number): readonly string[] => [...Array(count).keys()].map((index) => String(index + 1));

it("换号的接手提示：没答的一条不少，不受最近几条的限制；答过的带答复原文，没记的写明没记，顶掉的不列", async () => {
  const numbers = seqs(40);
  const answer = { at: "2026-12-20T07:30:00.000Z", by: { kind: "owner", terminalId: null }, text: "先不迁，**周五**再说", via: "sent", deliveredTo: "m1:t1" };
  const waiting = numbers.map((seq) => askEntry(`t5#${seq}`));
  const done = numbers.map((seq) => askEntry(`t6#${seq}`, { kind: "done", read: true }, null));
  const latest: Fields[] = [
    askEntry("t1#1", { answer }), askEntry("t1#2", {}, { issueNumber: 7 }), askEntry("t1#3", { supersededBy: "t1#4" }), askEntry("t1#4", {}, { version: 2 }),
  ];
  const prompt = z.string().parse(await callExport("../service/work-group-supervisor-relaunch.ts", "buildLeadTakeoverPrompt", [{
    roster: rosterDoc(GROUP_A, { completedIssues: [7] }), inbox: [...waiting, ...done, ...latest], newAccountAlias: "claude-b", reason: "quota", charterText: "charter",
  }]));

  for (const id of [...numbers.map((seq) => `t5#${seq}`), "t1#4"]) expect(linesWith(prompt, id), id).toEqual([expect.stringContaining("no answer yet")]);
  expect(linesWith(prompt, "t1#1")).toEqual([expect.stringMatching(/\banswered\b/u)]);
  expect(linesWith(prompt, "t1#1")[0]).toContain(answer.text);
  expect(linesWith(prompt, "t1#2")).toEqual([expect.stringContaining("no answer was recorded")]);
  expect(linesWith(prompt, "t1#3")).toEqual([]);
});

/** 真发给 `to` 的接手提示里，收件箱那一段。 */
function inboxSentToNewLead(rig: AsksRig, to: string = NEW_LEAD): string {
  const [prompt = "", ...more] = rig.textsTo(to).filter((text) => text.startsWith(TAKEOVER_PROMPT_HEAD));
  expect(more).toEqual([]);
  return /## Recent Inbox[\s\S]*?(?=\n## )/u.exec(prompt)?.[0] ?? "";
}
/** 换完以后发给新负责人的补充。 */
const updatesToNewLead = (rig: AsksRig): readonly string[] => rig.textsTo(NEW_LEAD).filter((text) => text.startsWith(UPDATE_HEAD));
type Sent = "prompt" | "update" | "answer";
/** 发给新负责人的话，按先后各是哪一种。 */
const sentToNewLead = (rig: AsksRig): readonly Sent[] => rig.textsTo(NEW_LEAD).map((text) =>
  text.startsWith(TAKEOVER_PROMPT_HEAD) ? "prompt" : text.startsWith(UPDATE_HEAD) ? "update" : "answer");
const isLive = async (rig: AsksRig, id: string): Promise<boolean> =>
  (await rig.client.listTerminals(true)).terminals.some((terminal) => terminal.address === id && terminal.state === "live");
/** 答复原文实际送到了谁那里，收到两遍就写两遍；接手提示不算。 */
const holdersOf = (rig: AsksRig): readonly string[] =>
  TERMINALS.flatMap((id) => rig.textsTo(id).filter((text) => text.includes(SECRET) && !text.startsWith(HEADING)).map(() => id));
const leadOf = (rig: AsksRig): unknown => Reflect.get(Object(rig.core.readDoc(`owg-${GROUP_A}`).value), "leadTerminalId");
/** 35 条已读的普通上报，把前面的条目挤出最后 30 条。 */
const laterReports = (): readonly Fields[] => seqs(35).map((seq) => askEntry(`t6#${seq}`, { kind: "done", read: true }, null));

type Answering = () => Promise<unknown>;
type AskState = "answered" | "no answer yet";
interface Moment {
  /** 这个时候的四格里头一格的格号；后面依次是：压在 30 条外、读不到、又压又读不到。 */
  readonly firstCell: number;
  readonly when: string;
  readonly hooks: (answer: Answering) => RelaunchHooks;
  /** 送给了谁；交办人答的，对接另有一份抄送。 */
  readonly deliveredTo: string;
  readonly holders: readonly string[];
  /** 提示里怎么写：重读到了，和没读到、用巡检开头那份。 */
  readonly latest: AskState;
  readonly outdated: AskState;
  /** 发给新负责人的话：重读得到时，和读不到时。 */
  readonly sent: readonly Sent[];
  readonly sentUnread: readonly Sent[];
}
const PROMPT_ONLY: readonly Sent[] = ["prompt"];
/** 旧的还是负责人时答的：话到旧负责人。 */
const TO_OLD = { deliveredTo: "t1", holders: ["t1", "t8"] } as const;
/** 提示里已经写明答过，不用补。 */
const IN_PROMPT = { ...TO_OLD, latest: "answered", sent: PROMPT_ONLY, sentUnread: PROMPT_ONLY } as const;
/** 提示发出以后、花名册换之前答的：旧的听到了，新的靠补充。 */
const AFTER_PROMPT = { ...TO_OLD, latest: "no answer yet", outdated: "no answer yet", sent: ["prompt", "update"], sentUnread: PROMPT_ONLY } as const;
const MOMENTS: readonly Moment[] = [
  { firstCell: 1, when: "负责人停住以后、巡检读收件箱之前", hooks: (stalled) => ({ stalled }), ...IN_PROMPT, outdated: "answered" },
  { firstCell: 1, when: "查额度时", hooks: (quota) => ({ quota }), ...IN_PROMPT, outdated: "no answer yet" },
  { firstCell: 5, when: "正在起新终端、旧的还在时", hooks: (launching) => ({ launching }), ...IN_PROMPT, outdated: "no answer yet" },
  { firstCell: 5, when: "提示送到了、花名册还没换时", hooks: (swapping) => ({ swapping }), ...AFTER_PROMPT },
  {
    firstCell: 9, when: "花名册换了、旧的停了、为补充重读收件箱之前", hooks: (rereading) => ({ rereading }),
    deliveredTo: NEW_LEAD, holders: ["t8", NEW_LEAD], latest: "no answer yet", outdated: "no answer yet",
    sent: ["prompt", "answer", "update"], sentUnread: ["prompt", "answer"],
  },
  { firstCell: 9, when: "接手提示正要发给新终端时", hooks: (sending) => ({ sending }), ...AFTER_PROMPT },
];

interface Read { readonly read: string; readonly inboxRead?: NonNullable<RelaunchHooks["inboxRead"]> }
const READ_OK: Read = { read: "读到" };
const READ_ERROR: Read = { read: "读的时候报错", inboxRead: () => { throw new Error(`bad inbox: ${QUESTION} ${SECRET}`); } };
const READ_MISSING: Read = { read: "文档不存在", inboxRead: () => ({ value: null, version: 0 }) };

const rowsOf = (moment: Moment, reads: readonly Read[]) => reads.flatMap((read) => [false, true].map((deep) => ({
  ...moment, ...read, deep, cell: moment.firstCell + (deep ? 1 : 0) + (read === READ_OK ? 0 : 2), depth: deep ? "压在 30 条外" : "没压",
})));
const ROWS = MOMENTS.flatMap((moment) => rowsOf(moment, moment.firstCell === 5 ? [READ_OK, READ_ERROR, READ_MISSING] : [READ_OK, READ_ERROR]));

it.each(ROWS)("第 $cell 格：$when 答的，$depth，收件箱 $read", async (row) => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1"), ...(row.deep ? laterReports() : []), askEntry("t1#2"), askEntry("t5#1", { summary: "卡住了", kind: "stuck" }, null)]);
  const { notices } = await relaunchLead(rig, {
    ...row.hooks(() => rig.answer(OWNER, { entryId: "t1#1", text: SECRET })), ...(row.inboxRead === undefined ? {} : { inboxRead: row.inboxRead }),
  });
  expect(notices.map((notice) => notice.kind)).toEqual(["quota_relaunched"]);
  expect(leadOf(rig)).toBe(NEW_LEAD);

  expect(holdersOf(rig)).toEqual(row.holders);
  expect(rig.entry("t1#1").answer).toMatchObject({ text: SECRET, deliveredTo: `m1:${row.deliveredTo}` });
  const told = rig.textsTo(row.deliveredTo).filter((text) => text.includes(SECRET) && !text.startsWith(HEADING));
  // 送给当时的负责人，不算「原来问的已经关了」。
  expect(told.map((text) => text.includes("has closed"))).toEqual([false]);
  expect(await isLive(rig, "t1")).toBe(false);

  const readable = row.inboxRead === undefined;
  expect(sentToNewLead(rig)).toEqual(readable ? row.sent : row.sentUnread);
  // 有补充就带着这一条的新状态和原话。
  for (const update of updatesToNewLead(rig)) {
    expect(linesWith(update, "t1#1")).toEqual([expect.stringMatching(/\banswered\b/u)]);
    expect(update).toContain(SECRET);
    expect(update).not.toContain(OUTDATED);
  }
  const state = readable ? row.latest : row.outdated;
  const inbox = inboxSentToNewLead(rig);
  expect(linesWith(inbox, "t1#1")).toEqual([expect.stringMatching(state === "answered" ? /\banswered\b/u : /\bno answer yet\b/u)]);
  expect(inbox.includes(SECRET)).toBe(state === "answered");
  expect(linesWith(inbox, "t1#2")).toEqual([expect.stringContaining("no answer yet")]);
  expect(inbox).toContain("卡住了");
  expect(inbox.includes(OUTDATED)).toBe(!readable);
  const warnings = rig.logs.filter((log) => JSON.stringify(log).includes(READ_FAILED));
  // 换人途中读两次：给接手提示的、给补充的。
  expect(warnings).toHaveLength(readable ? 0 : 2);
  for (const text of [QUESTION, SECRET, "卡住了"]) expect(JSON.stringify(warnings)).not.toContain(text);
});

it.each([
  { when: "接手提示正要发时", hooks: (sending: Answering): RelaunchHooks => ({ sending }), firstSent: "no answer yet" as const },
  { when: "提示送到了、花名册还没换时", hooks: (swapping: Answering): RelaunchHooks => ({ swapping }), firstSent: "no answer yet" as const },
])("$when 答的，为补充重读收件箱读不到：补充里写明可能缺，记一条不带内容的日志", async ({ hooks, firstSent }) => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1")]);
  const { notices } = await relaunchLead(rig, {
    ...hooks(() => rig.answer(OWNER, { entryId: "t1#1", text: SECRET })),
    inboxRead: (during) => { if (during === "update") throw new Error(`bad inbox: ${QUESTION} ${SECRET}`); return undefined; },
  });

  expect(notices.map((notice) => notice.kind)).toEqual(["quota_relaunched"]);
  expect(linesWith(inboxSentToNewLead(rig), "t1#1")).toEqual([expect.stringContaining(firstSent)]);
  expect(updatesToNewLead(rig)).toEqual([expect.stringContaining(OUTDATED)]);
  const warnings = rig.logs.filter((log) => JSON.stringify(log).includes(READ_FAILED));
  expect(warnings).toHaveLength(1);
  for (const text of [QUESTION, SECRET]) expect(JSON.stringify(warnings)).not.toContain(text);
});

it.each([
  { cell: 13, deep: false, depth: "没压", ...READ_OK }, { cell: 14, deep: true, depth: "压在 30 条外", ...READ_OK },
  { cell: 15, deep: false, depth: "没压", ...READ_ERROR }, { cell: 16, deep: true, depth: "压在 30 条外", ...READ_ERROR },
])("第 $cell 格：发提示失败、退回以后答的，$depth，收件箱 $read：话到留下的旧负责人，条目已答；冷却过后再换，新的看得到这个答复", async (row) => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1"), ...(row.deep ? laterReports() : [])]);
  let refused = 0;
  const { notices, runs, patrolAgain } = await relaunchLead(rig, {
    sending: () => { refused += 1; if (refused === 1) throw new Error("refused by core"); },
    ...(row.inboxRead === undefined ? {} : { inboxRead: row.inboxRead }),
  });
  expect(notices.map((notice) => notice.kind)).toEqual(["quota_relaunch_failed"]);
  expect(leadOf(rig)).toBe("m1:t1");
  expect([await isLive(rig, "t1"), await isLive(rig, NEW_LEAD)]).toEqual([true, false]);

  expect(await rig.answer(OWNER, { entryId: "t1#1", text: SECRET })).toMatchObject({ ok: true, output: { status: "answered" } });
  expect(holdersOf(rig)).toEqual(["t1", "t8"]);
  expect(rig.textsTo("t1").find((text) => text.includes(SECRET))).not.toContain("has closed");
  expect(rig.entry("t1#1").answer).toMatchObject({ text: SECRET, deliveredTo: "m1:t1" });
  expect(TERMINALS.flatMap((id) => rig.textsTo(id)).filter((text) => text.includes(HEADING))).toEqual([]);
  expect(rig.textsTo("t8").join("\n")).toContain("quota_relaunch_failed");

  // 过一个小时再巡检，换号的冷却早过了。
  rig.nowIso = "2026-12-20T09:00:00.000Z";
  expect((await patrolAgain()).map((notice) => notice.kind)).toEqual(["quota_relaunched"]);
  expect(runs()).toBe(2);
  expect(leadOf(rig)).toBe(NEXT_LEAD);
  const inbox = inboxSentToNewLead(rig, NEXT_LEAD);
  expect(linesWith(inbox, "t1#1")).toEqual([expect.stringMatching(/\banswered\b/u)]);
  expect(inbox).toContain(SECRET);
});

/** 答复先送后记：话送出去以后，让记进 `groupId` 收件箱的那一步卡住，直到 `release`。 */
function holdRecording(rig: AsksRig, groupId: string): { readonly reached: Promise<void>; readonly release: () => void } {
  const reached = Promise.withResolvers<undefined>();
  const held = Promise.withResolvers<undefined>();
  rig.beforeWrite = (docName) => {
    if (docName !== `oin-${groupId}`) return undefined;
    reached.resolve(undefined);
    return held.promise;
  };
  const release = (): void => { held.resolve(undefined); };
  releases.push(release);
  return { reached: reached.promise, release };
}

/** 停旧负责人之前或换人途中送出去、还没记上，换人这边先走；走到换花名册就返回。 */
async function relaunchWhileRecording(rig: AsksRig, hooks: Moment["hooks"]) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const recording = holdRecording(rig, GROUP_A);
  const swapping = Promise.withResolvers<undefined>();
  let answering: Promise<unknown> = Promise.resolve();
  const relaunching = relaunchLead(rig, {
    ...hooks(async () => {
      answering = rig.answer(OWNER, { entryId: "t1#1", text: SECRET });
      await recording.reached;
    }),
    swapping: () => { swapping.resolve(undefined); return Promise.resolve(); },
  });
  await swapping.promise;
  return { relaunching, recorded: () => { recording.release(); return answering; } };
}

it.each<Pick<Moment, "when" | "hooks">>([
  { when: "起新终端之前", hooks: (quota) => ({ quota }) },
  { when: "正在起新终端时", hooks: (launching) => ({ launching }) },
])("$when 送出去、换完人才记上的：等它记上再停旧的、再读，发给新负责人的补充写明答过，带答复原文", async ({ hooks }) => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1"), askEntry("t1#2")]);
  const { relaunching, recorded } = await relaunchWhileRecording(rig, hooks);
  await vi.advanceTimersByTimeAsync(1);
  expect(leadOf(rig)).toBe(NEW_LEAD);
  // 还没记上：旧的先不停，补充也先不发。
  expect(await isLive(rig, "t1")).toBe(true);
  expect(sentToNewLead(rig)).toEqual(["prompt"]);
  await recorded();
  const { notices } = await relaunching;

  expect(notices.map((notice) => notice.kind)).toEqual(["quota_relaunched"]);
  expect(holdersOf(rig)).toEqual(["t1", "t8"]);
  expect(rig.entry("t1#1").answer).toMatchObject({ text: SECRET });
  const inbox = inboxSentToNewLead(rig);
  expect(linesWith(inbox, "t1#2")).toEqual([expect.stringContaining("no answer yet")]);
  expect(inbox).not.toContain(OUTDATED);
  const [update = "", ...more] = updatesToNewLead(rig);
  expect(more).toEqual([]);
  expect(linesWith(update, "t1#1")).toEqual([expect.stringMatching(/\banswered\b/u)]);
  expect(update).toContain(SECRET);
  expect(update).not.toContain(OUTDATED);
});

it("本组没有正在送的答复，换负责人一点不多等，哪怕别的组有一件卡着", async () => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1")]);
  rig.putInbox(GROUP_B, [askEntry("t2#1", {}, { issueNumber: 7 })]);
  // 假时钟一直不拨：要是等了什么，这条就等不到头。
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const recording = holdRecording(rig, GROUP_B);
  let answering: Promise<unknown> = Promise.resolve();
  const { notices } = await relaunchLead(rig, {
    quota: async () => {
      answering = rig.answer(OWNER, { entryId: "t2#1", groupId: GROUP_B, text: SECRET });
      await recording.reached;
    },
  });

  expect(notices.map((notice) => notice.kind)).toEqual(["quota_relaunched"]);
  expect(rig.textsTo(NEW_LEAD).join("\n")).not.toContain(OUTDATED);
  expect(JSON.stringify(rig.logs)).not.toContain(STILL_SENDING);
  recording.release();
  expect(await answering).toMatchObject({ ok: true, output: { status: "answered" } });
});

it("送出去的一直记不上：等到比发话的时限略长就不等了，照样换、补充照样发，写明可能缺；日志不带收件箱内容", async () => {
  const sendTimeoutMs = z.number().positive().parse(Reflect.get(Object(await import("../adapters/herdr-dispatch.ts")), "SEND_CALL_TIMEOUT_MS"));
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1")]);
  const { relaunching, recorded } = await relaunchWhileRecording(rig, (quota) => ({ quota }));
  await vi.advanceTimersByTimeAsync(sendTimeoutMs);
  expect(leadOf(rig)).toBe(NEW_LEAD);
  // 还在等：旧的没停，补充没发。
  expect(await isLive(rig, "t1")).toBe(true);
  expect(sentToNewLead(rig)).toEqual(["prompt"]);
  await vi.advanceTimersByTimeAsync(sendTimeoutMs / 2);
  const { notices } = await relaunching;

  expect(notices.map((notice) => notice.kind)).toEqual(["quota_relaunched"]);
  expect(await isLive(rig, "t1")).toBe(false);
  expect(updatesToNewLead(rig)).toEqual([expect.stringContaining(OUTDATED)]);
  expect(linesWith(inboxSentToNewLead(rig), "t1#1")).toEqual([expect.stringContaining("no answer yet")]);
  const [log, ...more] = rig.logs.filter((item) => JSON.stringify(item).includes(STILL_SENDING));
  expect(more).toEqual([]);
  const anyNumber: unknown = expect.any(Number);
  expect(log).toEqual([STILL_SENDING, { groupId: GROUP_A, waitedMs: anyNumber }]);
  const waitedMs = z.tuple([z.string(), z.object({ waitedMs: z.number() })]).parse(log)[1].waitedMs;
  expect(waitedMs).toBeGreaterThan(sendTimeoutMs);
  for (const text of [QUESTION, SECRET]) expect(JSON.stringify(rig.logs)).not.toContain(text);
  await recorded();
});

it("最近答过的按答复时间只列 30 条：更早答过、又不在最后 30 条里的不列；两头都占的只列一遍，先后照收件箱", async () => {
  const rig = await startAsksRig();
  const answered = (id: string, at: string): Fields =>
    askEntry(id, { answer: { at, by: { kind: "owner", terminalId: null }, text: `答复(${id})`, via: "sent", deliveredTo: "m1:t1" } });
  // 答得早的 6 条夹在中间：按收件箱先后取，从哪头取都会取错。
  const early = seqs(21).slice(15).map((seq) => `t5#${seq}`);
  const older = seqs(35).map((seq) => `t5#${seq}`);
  rig.putInbox(GROUP_A, [
    ...older.map((id) => answered(id, early.includes(id) ? "2026-12-19T23:00:00.000Z" : "2026-12-20T07:30:00.000Z")), ...laterReports(),
    answered("t1#1", "2026-12-20T07:40:00.000Z"), answered("t1#2", "2026-12-18T07:00:00.000Z"),
  ]);
  await relaunchLead(rig, {});

  const inbox = inboxSentToNewLead(rig);
  const listed = [...older.filter((id) => !early.includes(id)), "t1#1", "t1#2"];
  expect([...inbox.matchAll(/\[entry ([^\]\s]+)\]/gu)].map((match) => match[1])).toEqual(listed);
  for (const id of listed) expect(linesWith(inbox, id)[0], id).toContain(`答复(${id})`);
  for (const id of early) expect(inbox).not.toContain(`答复(${id})`);
});

// 失败原因只说哪一步没成，不带异常原文（ADR 0032 §3.7）。
it.each([["起终端", "could not start the terminal"], ["发提示", "Sending the first message failed"]] as const)("%s报错、报错里带着整段接手提示：失败原因、推给对接的话和日志里都没有答复原文", async (step, said) => {
  const rig = await startAsksRig();
  const answer = { at: rig.nowIso, by: { kind: "owner", terminalId: null }, text: SECRET, via: "sent", deliveredTo: "m1:t1" };
  rig.putInbox(GROUP_A, [askEntry("t1#1", { answer })]);
  const prompt = z.string().parse(await callExport("../service/work-group-supervisor-relaunch.ts", "buildLeadTakeoverPrompt", [{
    roster: rosterDoc(GROUP_A), inbox: rig.inbox(), newAccountAlias: "acct-b", reason: "quota", charterText: "charter",
  }]));
  expect(prompt).toContain(SECRET);
  const thrown: string[] = [];
  const refuse = (text: string): never => { thrown.push(text); throw new Error(`refused by core: ${text}`); };
  const { notices } = await relaunchLead(rig, step === "起终端" ? { launching: () => Promise.resolve().then(() => refuse(prompt)) } : { sending: refuse });

  expect(thrown.join("\n"), "这一步真的走到了，抛出去的报错里带着答复原文").toContain(SECRET);
  const atStep: unknown = expect.stringContaining(said);
  expect(notices).toEqual([expect.objectContaining({ kind: "quota_relaunch_failed", summary: atStep })]);
  expect(notices[0]?.summary).not.toContain("refused by core");
  for (const seen of [notices, rig.textsTo("t8"), rig.logs]) expect(JSON.stringify(seen)).not.toContain(SECRET);
});
