import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { readClaudeRecordFacts } from "./claude-reader-subagents.ts";
import { createLocalFileSliceReader, type FileSliceReaderPort } from "./local-file-slice-reader.ts";

// The record shapes follow what Claude Code 2.1.x writes: see #1767.

const root = mkdtempSync(join(tmpdir(), "orca-subagents-"));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

type Row = Readonly<Record<string, unknown>>;

const calls = (id: string, name: string): Row => (
  { type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } }
);
const returns = (id: string, content = "ok", toolUseResult?: Row, isError = false): Row => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
  ...(toolUseResult === undefined ? {} : { toolUseResult }),
});
const note = (tags: Row): string => [
  "<task-notification>",
  ...Object.entries(tags).map(([name, value]) => `<${name}>${String(value)}</${name}>`),
  "</task-notification>",
].join("\n");
const reports = (tags: Row): Row => (
  { type: "user", origin: { kind: "task-notification" }, message: { content: note(tags) } }
);
const launched = (id: string): readonly Row[] => [
  calls(id, "Agent"), returns(id, `Async agent launched successfully. (internal)\nagentId: helper-${id}`),
];
const done = (id: string): Row => reports({ "tool-use-id": id, status: "completed" });

let files = 0;
function recordFile(rows: readonly Row[]): string {
  files += 1;
  const path = join(root, `${String(files)}.jsonl`);
  writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""), "utf8");
  return path;
}
const countIn = async (reader: FileSliceReaderPort, path: string): Promise<number | null> => (
  (await readClaudeRecordFacts(reader, path))?.unreportedSubagents ?? null
);
const count = (rows: readonly Row[], reader: FileSliceReaderPort = createLocalFileSliceReader()) => (
  countIn(reader, recordFile(rows))
);

it("a launch told only by the words of its result is at work until it reports", async () => {
  expect(await count(launched("a1"))).toBe(1);
  expect(await count([...launched("a1"), done("a1")])).toBe(0);
  expect(await count([...launched("a1"), reports({ "task-id": "helper-a1", status: "stopped" })])).toBe(0);
  expect(await count([...launched("a1"), reports({ "tool-use-id": "a1" })]), "no status is not the end").toBe(1);
});

it("a report pasted by the owner says nothing", async () => {
  const pasted = { type: "user", message: { content: note({ "tool-use-id": "a1", status: "completed" }) } };
  expect(await count([...launched("a1"), pasted])).toBe(1);
});

it("a finished helper that was sent another message is at work again", async () => {
  const again = [
    ...launched("a1"), done("a1"), calls("s1", "SendMessage"),
    returns("s1", "ok", { success: true, resumedAgentId: "helper-a1", message: "Resuming agent" }),
  ];
  expect(await count(again)).toBe(1);
  expect(await count([...again, reports({ "task-id": "helper-a1", "tool-use-id": "s1", status: "completed" })])).toBe(0);
  const plain = [calls("s2", "SendMessage"), returns("s2", "ok", { success: true, message: "Message sent" })];
  expect(await count(plain)).toBe(0);
});

it("a stopped helper is done, a teammate never reports", async () => {
  const stop = [calls("k1", "TaskStop"), returns("k1", "ok", { task_id: "helper-a1", task_type: "local_agent" })];
  expect(await count([...launched("a1"), ...stop])).toBe(0);
  const teammate = [calls("a2", "Agent"), returns("a2", "Spawned successfully.", { status: "teammate_spawned" })];
  expect(await count(teammate)).toBe(1);
});

it("a refused or interrupted helper call is over, and a helper's own records do not count", async () => {
  expect(await count([calls("a1", "Task"), returns("a1", "Interrupted", undefined, true)])).toBe(0);
  expect(await count([{ ...calls("a1", "Agent"), isSidechain: true }])).toBe(0);
});

it("lines split between two reads of a long file are put together", async () => {
  const filler: Row = { type: "user", message: { content: "x".repeat(700_000) } };
  expect(await count([filler, ...launched("a1"), filler, filler, done("a1"), ...launched("a2")])).toBe(1);
});

it("gives no count when the file cannot be read to its end", async () => {
  const half = recordFile(launched("a1"));
  appendFileSync(half, '{"type":"user","origin"');
  const local = createLocalFileSliceReader();
  expect(await countIn(local, half), "half-written line").toBeNull();
  const broken = recordFile([]);
  writeFileSync(broken, '{"name":"Agent",\n');
  expect(await countIn(local, broken), "unreadable line").toBeNull();
  expect(await countIn(local, join(root, "gone.jsonl")), "missing").toBeNull();
  const empty: FileSliceReaderPort = {
    ...local,
    readRange: async (path, offset) => ({ ...(await local.readRange(path, offset, 0)) }),
  };
  expect(await count(launched("a1"), empty), "short read").toBeNull();
});

it("a forked skill is at work until it reports, however it was started; any other skill is over at once", async () => {
  const forked = { success: true, commandName: "tidy", status: "forked", background: true, agentId: "helper-s1" };
  const skill = [calls("s1", "Skill"), returns("s1", "Skill launched (forked execution, running in the background).", forked)];
  expect(await count(skill)).toBe(1);
  expect(await count([...skill, done("s1")])).toBe(0);
  expect(await count([calls("s2", "Skill"), returns("s2", "Launching skill: tidy", { success: true })])).toBe(0);
  expect(await count([calls("s3", "Skill"), returns("s3", "done", { success: true, status: "forked" })])).toBe(0);
  expect(await count([calls("s4", "Skill")]), "not returned yet").toBe(1);
  const typed = {
    type: "system", subtype: "local_command",
    content: '<local-command-stdout>Running in the background as @tidy</local-command-stdout>\n<forked-skill-launch>{"agentId":"helper-t1"}</forked-skill-launch>',
  };
  expect(await count([typed])).toBe(1);
  expect(await count([typed, reports({ "task-id": "helper-t1", status: "completed" })])).toBe(0);
});

it("gives no count when a part of a line that can matter cannot be read", async () => {
  const odd = { type: "assistant", message: { content: [{ type: "tool_use", id: "a1", name: "Agent" }, "stray"] } };
  expect(await count([odd])).toBeNull();
  expect(await count([{ type: "assistant", message: "Agent", note: { name: "Agent" } }])).toBeNull();
});

it("takes the directory from the latest record that names one, not a helper's own", async () => {
  const at = async (rows: readonly Row[]) => (await readClaudeRecordFacts(createLocalFileSliceReader(), recordFile(rows)))?.cwd;
  const said = (cwd: string, rest: Row = {}): Row => ({ type: "user", cwd, message: { content: "hi" }, ...rest });
  const queued: Row = { type: "queue-operation", content: "next" };
  expect(await at([said("/demo/a"), said("/demo/b"), queued])).toBe("/demo/b");
  expect(await at([said("/demo/a"), said("/demo/a/sub", { isSidechain: true })])).toBe("/demo/a");
  expect(await at([said("/demo/a"), said("/demo/b", { toolUseResult: { cwd: "/demo/a" } })])).toBe("/demo/b");
  expect(await at([said("/demo/a"), said("")])).toBeNull();
  expect(await at([queued])).toBeNull();
});
