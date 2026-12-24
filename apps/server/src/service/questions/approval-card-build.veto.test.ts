import { afterEach, expect, it } from "vitest";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import { conversationHolding, observeHandStartedClaude, withConversationRead, type ObservedAsk } from "./questions.observed-ask-test-fixture.ts";
import { calls, CWD, observeFileApproval, returned, type FileAsk, type Row } from "./questions.observed-file-approval-test-fixture.ts";
import type { ConversationService } from "../conversation-service.ts";

// 改文件框的对话记录否决（ADR 0043「怎么判」第 4 条，判法沿用 #1767 那套），以及点的时候按到的是不是那个选项。

const INVENTORY = `${CWD}/inventory.txt`;
const EDIT_STATUS = `approve Update: ${INVENTORY}`;
const EDIT_SCREEN = claudeScreen("approval-edit-single");
const RUNNING = "✻ Running… (esc to interrupt)";

const opened: Array<ObservedAsk | FileAsk> = [];

afterEach(() => {
  for (const item of opened.splice(0)) item.close();
});

const editCall = (id: string): Row => calls(id, "Edit", { file_path: INVENTORY, old_string: "count: 4", new_string: "count: 7" });
const bashCall = (id: string, command: string): Row => calls(id, "Bash", { command, description: "Run shell command" });
const finishedReads = (count: number): readonly Row[] =>
  [...Array(count).keys()].map((at) => `r${String(at)}`).flatMap((id) => [
    calls(id, "Read", { file_path: `${CWD}/notes-${id}.txt` }),
    returned(id),
  ]);

/** 停在 inventory.txt 的改动框上：列出来的卡能不能点，硬点「允许」之后终端收到了哪些键。 */
async function allowOnEditBox(rows: readonly Row[], lateRows: readonly Row[] = []) {
  const ask = observeFileApproval({ rows, screens: [EDIT_SCREEN, RUNNING], statusText: EDIT_STATUS });
  opened.push(ask);
  const card = await ask.list();
  if (card === null) throw new Error("前提不成立：看板没有列出这张卡");
  ask.record(...lateRows);
  await ask.answer(card.id, { kind: "approval", decision: "allow" });
  return { answerable: card.answerableOnBoard, keys: ask.terminal.keys() };
}

it.each([
  "sudo sed -i 's/4/9/' inventory.txt",
  "timeout 30 sed -i 's/4/9/' inventory.txt",
  "time sed -i 's/4/9/' inventory.txt",
  "ls *.txt | xargs sed -i 's/4/9/'",
  "find . -name '*.txt' -exec sed -i 's/4/9/' {} +",
  "bash -c \"sed -i 's/4/9/' inventory.txt\"",
  "sh -c 'sed -i s/4/9/ inventory.txt'",
])("就地改文件的命令在等（%s）：造卡时不能点；造卡以后才写进记录的，点了也一个键都不按", async (command) => {
  expect(await allowOnEditBox([editCall("e1")]), "对照：只有这一处时能点能按").toEqual({ answerable: true, keys: ["enter"] });
  expect(await allowOnEditBox([editCall("e1"), bashCall("b1", command)])).toEqual({ answerable: false, keys: [] });
  expect((await allowOnEditBox([], [editCall("e1"), bashCall("b1", command)])).keys).toEqual([]);
});

it.each([
  { label: "同一文件第二处改动", second: editCall("e2") },
  { label: "sed -i", second: bashCall("b1", "sed -i 's/4/9/' inventory.txt") },
])("在等的 $label 后面又记了很多调用（超过一页 20 条）：照样数得到，一个键都不按", async ({ second }) => {
  const rows = [editCall("e1"), second, ...finishedReads(25)];
  expect(await allowOnEditBox(rows)).toEqual({ answerable: false, keys: [] });
  expect((await allowOnEditBox([], rows)).keys).toEqual([]);
});

it("在等的调用后面有一行记录读不了（可能就是第二处）：不能点，一个键都不按", async () => {
  const unreadable: Row = { type: "assistant", sessionId: "sess-file-approval", cwd: CWD, message: { role: "assistant", content: 7 } };
  expect(await allowOnEditBox([editCall("e1"), unreadable])).toEqual({ answerable: false, keys: [] });
});

it("在等的调用是这一页最早的一个、更早还有记录没读进来：第二处可能在页外，不能点、一个键都不按", async () => {
  const reads = finishedReads(204);
  // 一页 200 块：前面 5 个读完的调用落在页外，这一页从在等的改动开始。
  const atPageStart = [...reads.slice(0, 10), editCall("e1"), ...reads.slice(10)];
  expect(await allowOnEditBox(atPageStart)).toEqual({ answerable: false, keys: [] });
  expect((await allowOnEditBox([], atPageStart)).keys).toEqual([]);
  expect(await allowOnEditBox([...reads, editCall("e1")]), "对照：页里在它前面还有别的调用").toEqual({ answerable: true, keys: ["enter"] });
});

it("另一条在等的命令长到读不全：看不出它改不改文件，不能点、一个键都不按；读得全的长命令照常能点", async () => {
  const echo = (length: number): Row => bashCall("b1", `echo ${"x".repeat(length)}`);
  expect(await allowOnEditBox([editCall("e1"), echo(20_000)])).toEqual({ answerable: true, keys: ["enter"] });
  expect(await allowOnEditBox([editCall("e1"), echo(200_000)])).toEqual({ answerable: false, keys: [] });
  expect((await allowOnEditBox([], [editCall("e1"), echo(200_000)])).keys).toEqual([]);
});

it("只读卡附的画面超长时留尾部：底下的框不被截掉", async () => {
  const scrolled = claudeScreen("approval-scrolled");
  const ask = observeHandStartedClaude({
    screens: [`${"earlier output line\n".repeat(1_000)}${scrolled}`], waitingKind: "approval", statusText: EDIT_STATUS,
  });
  opened.push(ask);
  const card = await ask.list();
  expect(card?.answerableOnBoard).toBe(false);
  expect(card?.observedFallbackScreen?.endsWith(scrolled.slice(-200))).toBe(true);
});

it("终端里光标已经挪到别的选项上：「允许」「拒绝」仍按到 Yes 和 No，不按到中间那项", async () => {
  const onMiddle = EDIT_SCREEN.replace(" ❯ 1. Yes", "   1. Yes").replace("   2. Yes, and switch", " ❯ 2. Yes, and switch");
  for (const [decision, stop] of [["allow", 0], ["deny", 2]] as const) {
    const ask = observeHandStartedClaude({ screens: [onMiddle, RUNNING], waitingKind: "approval", statusText: EDIT_STATUS });
    opened.push(ask);
    const card = await ask.list();
    expect(card?.answerableOnBoard).toBe(true);
    expect(await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision })).toMatchObject({ ok: true });
    expect(ask.terminal.taken(), decision).toEqual([{ stop, ticked: [] }]);
  }
});

it("点的那一刻记录落到终端兜底（读得到回应、但不是对话）：改文件框一个键都不按", async () => {
  let fellBack = false;
  const conversation = (): ConversationService => {
    const inner = conversationHolding([]);
    return withConversationRead(inner, async (identity, input) => {
      const read = await inner.getConversation(identity, input);
      if (!fellBack || !read.ok || read.output.mode !== "conversation") return read;
      const { agentId, serverTime, conversationSeq, hasPreviousSessions, sessionId, isCurrentSession } = read.output;
      const base = { agentId, serverTime, conversationSeq, hasPreviousSessions, sessionId, isCurrentSession };
      return { ok: true, output: { ...base, mode: "terminal_fallback", fallbackReason: "unreadable_format", terminalId: "m1:t1" } };
    });
  };
  const ask = observeHandStartedClaude({ screens: [EDIT_SCREEN, RUNNING], waitingKind: "approval", statusText: EDIT_STATUS, conversation });
  opened.push(ask);
  const card = await ask.list();
  expect(card?.answerableOnBoard).toBe(true);
  fellBack = true;
  expect((await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
  expect(ask.terminal.keys()).toEqual([]);
});
