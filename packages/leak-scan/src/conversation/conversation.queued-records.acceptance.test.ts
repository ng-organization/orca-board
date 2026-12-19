import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { extractClaudeOwnerMessageFromRecord } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkTextAgainstOwnerQuoteCache,
  extractConversationLineDetails,
  extractOwnerMessagesFromConversation,
  isRoleMarkerOwnerMessage,
  mayContainOwnerMessageLine,
  updateOwnerQuoteCache,
} from "../index.ts";

// Acceptance tests for issue #337: owner text queued while the AI is busy lives in
// Claude Code `queue-operation` (enqueue) and `attachment` (queued_command) records.
// Every fixture below is invented for this test; none comes from a real conversation.

interface FixtureRecord {
  readonly type: string;
  readonly [key: string]: unknown;
}
type Overrides = Readonly<Record<string, unknown>>;

const TS = "2026-12-10T09:00:00.000Z";
const QUEUED_AT = "2026-12-10T08:59:30.000Z";
const NOW_MS = Date.parse("2026-12-10T12:00:00.000Z");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function queuedAttachment(prompt: unknown, outer: Overrides = {}, inner: Overrides = {}): FixtureRecord {
  return {
    type: "attachment", timestamp: TS, isSidechain: false, sessionId: "sess-q", ...outer,
    attachment: {
      type: "queued_command", prompt, origin: { kind: "human" }, commandMode: "prompt", timestamp: QUEUED_AT, ...inner,
    },
  };
}

function queueOp(operation: string, content: unknown, outer: Overrides = {}): FixtureRecord {
  return { type: "queue-operation", operation, timestamp: TS, sessionId: "sess-q", content, ...outer };
}

function userTurn(content: string): FixtureRecord {
  return { type: "user", timestamp: TS, sessionId: "sess-q", message: { role: "user", content } };
}

function ownerFromRecord(rec: FixtureRecord): string | null {
  return extractClaudeOwnerMessageFromRecord(rec);
}

function lineDetails(rec: FixtureRecord): ReturnType<typeof extractConversationLineDetails> {
  return extractConversationLineDetails("claude_code", JSON.stringify(rec));
}

function spacedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => spacedJson(item)).join(", ")}]`;
  if (typeof value === "object" && value !== null) {
    const fields = Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${spacedJson(item)}`);
    return `{${fields.join(", ")}}`;
  }
  return JSON.stringify(value);
}

function makeRoot(prefix: string): { readonly root: string; readonly cacheDir: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return { root: join(dir, "claude"), cacheDir: join(dir, "cache") };
}

function writeSession(root: string, name: string, lines: readonly string[]): void {
  const filePath = join(root, "projects", "-demo-repo", `${name}.jsonl`);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, lines.map((line) => `${line}\n`).join(""), "utf8");
}

function matched(root: string, cacheDir: string, text: string): boolean {
  return checkTextAgainstOwnerQuoteCache({ roots: [root], cacheDir, nowMs: NOW_MS, text }).matched;
}

const PASTED = 'Follow-up:\n<pasted_content id="q9">Step one\nStep two</pasted_content id="q9">';
const PASTED_TEXT = "Follow-up:\nStep one\nStep two";
const REMINDER = "<system-reminder>injected note</system-reminder>owner words after reminder";
const BLOCKS = [
  { type: "text", text: "first queued block" },
  { type: "image", source: { type: "base64", data: "AAAA" } },
  { type: "text", text: "<system-reminder>skip me</system-reminder>second queued block" },
];
const POSITIVE_PAYLOADS: readonly { readonly label: string; readonly payload: unknown; readonly expected: string }[] = [
  { label: "string", payload: "  queued plain sentence  ", expected: "queued plain sentence" },
  { label: "text-block array", payload: BLOCKS, expected: "first queued block\nsecond queued block" },
  { label: "<pasted_content> string", payload: PASTED, expected: PASTED_TEXT },
  { label: "<pasted_content> inside block array", payload: [{ type: "text", text: PASTED }], expected: PASTED_TEXT },
  { label: "<system-reminder> stripped", payload: REMINDER, expected: "owner words after reminder" },
];

describe("[AC-1] shared extraction of queued owner text", () => {
  it.each(POSITIVE_PAYLOADS)("[AC-1 attachment queued_command] extracts $label prompt", ({ payload, expected }) => {
    const rec = queuedAttachment(payload);
    expect(ownerFromRecord(rec)).toBe(expected);
    expect(lineDetails(rec)?.ownerMessage).toBe(expected);
  });

  it.each(POSITIVE_PAYLOADS)("[AC-1 queue-operation enqueue] extracts $label content", ({ payload, expected }) => {
    const rec = queueOp("enqueue", payload);
    expect(ownerFromRecord(rec)).toBe(expected);
    expect(lineDetails(rec)?.ownerMessage).toBe(expected);
  });

  it("[AC-1] strips paired <hc ...>...</hc> wrappers from queued text but keeps the raw text", () => {
    const wrapped = 'owner before\n<hc from="t4 lead">relayed hidden words</hc>\nowner after';
    for (const rec of [queuedAttachment(wrapped), queueOp("enqueue", wrapped)]) {
      const details = lineDetails(rec);
      expect(details?.ownerMessage).toContain("owner before");
      expect(details?.ownerMessage).toContain("owner after");
      expect(details?.ownerMessage).not.toContain("relayed hidden words");
      expect(details?.rawOwnerMessage).toContain("relayed hidden words");
    }
    const onlyRelayed = '<hc from="t4 lead">relayed only</hc>';
    expect(lineDetails(queueOp("enqueue", onlyRelayed))?.ownerMessage).toBeNull();
    expect(lineDetails(queuedAttachment(onlyRelayed))?.ownerMessage).toBeNull();
  });

  it("[AC-1] uses the outer timestamp and falls back to attachment.timestamp when it is missing", () => {
    expect(lineDetails(queueOp("enqueue", "queued with time"))?.timestampMs).toBe(Date.parse(TS));
    expect(lineDetails(queuedAttachment("queued with time"))?.timestampMs).toBe(Date.parse(TS));
    const noOuter = queuedAttachment("queued without outer time", { timestamp: undefined });
    expect(lineDetails(noOuter)?.ownerMessage).toBe("queued without outer time");
    expect(lineDetails(noOuter)?.timestampMs).toBe(Date.parse(QUEUED_AT));
  });

  it("[AC-3] keeps user-record extraction and orders it together with queued records", () => {
    const transcript = [
      userTurn("typed directly"),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ai reply" }] } }),
      queueOp("enqueue", "queued via enqueue"),
      queuedAttachment("queued via attachment"),
    ].map((item) => (typeof item === "string" ? item : JSON.stringify(item)));
    expect(extractOwnerMessagesFromConversation("claude_code", transcript.join("\n"))).toEqual([
      "typed directly", "queued via enqueue", "queued via attachment",
    ]);
    const agy = JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>agy still works</USER_REQUEST>" });
    expect(extractOwnerMessagesFromConversation("agy", agy)).toEqual(["agy still works"]);
  });
});

const NON_HUMAN_ATTACHMENT_FIELDS = { prompt: "not owner text", origin: { kind: "human" }, content: "not owner text" };
const NEGATIVE_RECORDS: readonly { readonly label: string; readonly rec: FixtureRecord }[] = [
  { label: "attachment environment", rec: { type: "attachment", timestamp: TS, attachment: { type: "environment", ...NON_HUMAN_ATTACHMENT_FIELDS } } },
  { label: "attachment skill_listing", rec: { type: "attachment", timestamp: TS, attachment: { type: "skill_listing", ...NON_HUMAN_ATTACHMENT_FIELDS } } },
  { label: "attachment origin.kind task-notification", rec: queuedAttachment("background notice text", {}, { origin: { kind: "task-notification" } }) },
  { label: "attachment origin.kind other non-human", rec: queuedAttachment("coordinator injected text", {}, { origin: { kind: "coordinator" } }) },
  { label: "attachment commandMode task-notification", rec: queuedAttachment("notice in prompt mode", {}, { commandMode: "task-notification" }) },
  { label: "attachment isSidechain", rec: queuedAttachment("sidechain queued text", { isSidechain: true }) },
  { label: "attachment isMeta", rec: queuedAttachment("meta queued text", { isMeta: true }) },
  { label: "queue-operation remove", rec: queueOp("remove", "removed queued text") },
  { label: "queue-operation dequeue", rec: queueOp("dequeue", "dequeued queued text") },
  { label: "queue-operation popAll", rec: queueOp("popAll", "popped queued text") },
  { label: "enqueue <task-notification>", rec: queueOp("enqueue", "<task-notification><task-id>bg-1</task-id><status>completed</status><summary>job done</summary></task-notification>") },
  { label: "enqueue <local-command-stdout>", rec: queueOp("enqueue", "<local-command-stdout>local output text</local-command-stdout>") },
  { label: "enqueue slash-command wrapper", rec: queueOp("enqueue", "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>keep key points</command-args>") },
  { label: "enqueue isSidechain", rec: queueOp("enqueue", "sidechain enqueue text", { isSidechain: true }) },
  { label: "enqueue isMeta", rec: queueOp("enqueue", "meta enqueue text", { isMeta: true }) },
];

describe("[AC-1] non-human and unrelated records are ignored", () => {
  it.each(NEGATIVE_RECORDS)("[AC-1 filter] ignores $label", ({ rec }) => {
    expect(ownerFromRecord(rec)).toBeNull();
    expect(lineDetails(rec)?.rawOwnerMessage ?? null).toBeNull();
    expect(extractOwnerMessagesFromConversation("claude_code", JSON.stringify(rec))).toEqual([]);
  });

  it("[AC-1 role marker] keeps the raw [orca-board:role] text of queued records for role detection", () => {
    const plain = lineDetails(queueOp("enqueue", "  [orca-board:role] worker\nrole task body"));
    expect(isRoleMarkerOwnerMessage(plain?.rawOwnerMessage ?? "")).toBe(true);
    const wrapped = lineDetails(queuedAttachment('<hc from="t1 lead">[orca-board:role] worker\nrole task body</hc>'));
    expect(wrapped?.ownerMessage).toBeNull();
    expect(isRoleMarkerOwnerMessage(wrapped?.rawOwnerMessage ?? "")).toBe(true);
  });
});

describe("[AC-2] byte pre-filter", () => {
  const passing: readonly FixtureRecord[] = [queueOp("enqueue", "queued pre-filter text"), queuedAttachment("queued pre-filter text")];
  const skipped: readonly FixtureRecord[] = [
    { type: "attachment", timestamp: TS, attachment: { type: "environment", content: "env details" } },
    { type: "assistant", timestamp: TS, message: { role: "assistant", content: [{ type: "text", text: "ai words" }] } },
  ];

  it("[AC-2 mayContainOwnerMessageLine] passes compact and spaced enqueue / queued_command lines", () => {
    for (const rec of passing) {
      expect(mayContainOwnerMessageLine("claude_code", Buffer.from(JSON.stringify(rec), "utf8"))).toBe(true);
      expect(mayContainOwnerMessageLine("claude_code", Buffer.from(spacedJson(rec), "utf8"))).toBe(true);
      expect(extractConversationLineDetails("claude_code", spacedJson(rec))?.ownerMessage).toBe("queued pre-filter text");
    }
  });

  it("[AC-2 mayContainOwnerMessageLine] still skips environment attachments and other non-human lines", () => {
    for (const rec of skipped) {
      expect(mayContainOwnerMessageLine("claude_code", Buffer.from(JSON.stringify(rec), "utf8"))).toBe(false);
      expect(mayContainOwnerMessageLine("claude_code", Buffer.from(spacedJson(rec), "utf8"))).toBe(false);
    }
  });
});

const Q_ENQ = "排队时只记在入队记录里的这句交办说明，原话库建好以后必须能够查到它";
const Q_ATT = "只出现在排队附件记录中的这条补充要求，同步建库后同样应该被原话比对命中";
const Q_CYCLE = "按真实生命周期先入队再移除最后变成附件的这句话，整套流程走完仍要命中";
const Q_SPACED = "冒号后面带空格写法的入队记录里藏着的这句要求，也不能被字节预过滤漏掉";
const Q_NEG = ["后台任务通知里夹带的这段摘要文字不是交办人打的字，绝对不应该进入原话库",
  "来源不是人工的排队附件里这段由程序注入的文字，同样不能被当作交办人原话收录",
  "旁支对话里排队的这句内容属于子任务内部往来，任何情况下都不应该被原话比对命中",
  "旁支对话里的排队附件这段说明同样是子任务内部的话，原话库必须继续把它排除在外"];
const Q_ROLE = ["角色会话首条排队消息带记号以后，后面交办人再打的这句话也要随整份会话一起排除",
  "角色记号包在协调通道转发标签里落在排队附件上时，整份会话后续这句排队内容依旧不收",
  "首条普通消息带角色记号的会话里后来又排队打了这句话，原话库仍然要整份跳过不收录"];

describe("[AC-2] owner-quote cache end to end", () => {
  it("[AC-2 cache] matches queued quotes from enqueue only, attachment only, the full lifecycle, and spaced JSON", () => {
    const { root, cacheDir } = makeRoot("oq-queued-pos-");
    const lifecycle = [queueOp("enqueue", Q_CYCLE), queueOp("remove", Q_CYCLE, { reason: "absorbed_mid_turn" }), queuedAttachment(Q_CYCLE)];
    writeSession(root, "sess-enq", [userTurn("short opener"), queueOp("enqueue", Q_ENQ)].map((rec) => JSON.stringify(rec)));
    writeSession(root, "sess-att", [queuedAttachment(Q_ATT, { timestamp: undefined })].map((rec) => JSON.stringify(rec)));
    writeSession(root, "sess-cycle", lifecycle.map((rec) => JSON.stringify(rec)));
    writeSession(root, "sess-spaced", [spacedJson(queueOp("enqueue", Q_SPACED))]);
    updateOwnerQuoteCache({ roots: [root], cacheDir });
    expect([Q_ENQ, Q_ATT, Q_CYCLE, Q_SPACED].map((text) => matched(root, cacheDir, text))).toEqual([true, true, true, true]);
  });

  it("[AC-2 cache] does not match task-notification, non-human, sidechain queued records", () => {
    const { root, cacheDir } = makeRoot("oq-queued-neg-");
    const control = "同一份会话里正常排队的这句交办说明作为对照组，应当能被原话库正常命中才对";
    writeSession(root, "sess-neg", [
      userTurn("short opener"),
      queueOp("enqueue", `<task-notification><task-id>bg-7</task-id><summary>${Q_NEG[0] ?? ""}</summary></task-notification>`),
      queuedAttachment(Q_NEG[1], {}, { origin: { kind: "task-notification" } }),
      queueOp("enqueue", Q_NEG[2], { isSidechain: true }),
      queuedAttachment(Q_NEG[3], { isSidechain: true }),
      queueOp("enqueue", control),
    ].map((rec) => JSON.stringify(rec)));
    expect(matched(root, cacheDir, control)).toBe(true);
    expect(Q_NEG.map((text) => matched(root, cacheDir, text))).toEqual([false, false, false, false]);
  });

  it("[AC-1/AC-2 role marker] excludes the whole conversation when the role marker lands on a queued record", () => {
    const { root, cacheDir } = makeRoot("oq-queued-role-");
    const control = "没有角色记号的普通会话里排队打的这句话作为对照，原话库应该照常收录并命中";
    writeSession(root, "sess-role-enq", [queueOp("enqueue", "[orca-board:role] worker\nrole task"), userTurn(Q_ROLE[0] ?? "")].map((rec) => JSON.stringify(rec)));
    writeSession(root, "sess-role-att", [
      queuedAttachment('<hc from="t3 lead">[orca-board:role] verifier\nrole task</hc>'),
      queueOp("enqueue", Q_ROLE[1]),
    ].map((rec) => JSON.stringify(rec)));
    writeSession(root, "sess-role-user", [
      userTurn("[orca-board:role] worker\nrole task"), queueOp("enqueue", Q_ROLE[2]), queuedAttachment(Q_ROLE[2]),
    ].map((rec) => JSON.stringify(rec)));
    writeSession(root, "sess-plain", [JSON.stringify(queueOp("enqueue", control))]);
    expect(matched(root, cacheDir, control)).toBe(true);
    expect(Q_ROLE.map((text) => matched(root, cacheDir, text))).toEqual([false, false, false]);
  });
});

function simulateLegacyV4Cache(cacheDir: string): void {
  // Pretend this database was written by schema v4, which never indexed queued records:
  // the transcript row stays (same size / mtime), but no docs or postings exist for it.
  const db = new DatabaseSync(join(cacheDir, "owner-quote.sqlite"));
  try {
    db.exec(`
      DELETE FROM postings;
      DELETE FROM docs;
      UPDATE files SET role_state = 0;
      DELETE FROM meta WHERE key IN ('bloom', 'bloom_sha256');
      UPDATE meta SET value = X'30' WHERE key = 'posting_count';
      UPDATE meta SET value = X'34' WHERE key = 'schema_version';
    `);
  } finally {
    db.close();
  }
}

function readSchemaVersion(cacheDir: string): string | null {
  const db = new DatabaseSync(join(cacheDir, "owner-quote.sqlite"));
  try {
    const value = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.["value"];
    return value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : null;
  } finally {
    db.close();
  }
}

it("[AC-2 schema_version 4 -> 5] rebuilds an untouched legacy v4 cache and then matches queued quotes", () => {
  const { root, cacheDir } = makeRoot("oq-queued-v4-");
  const enqQuote = "旧版缓存里从来没收进去的这句入队原话，升级版本号以后应该自动重建再命中";
  const attQuote = "旧版缓存同样漏掉的这句排队附件原话，对话文件没改动也要靠升级触发重建";
  writeSession(root, "sess-v4", [queueOp("enqueue", enqQuote), queuedAttachment(attQuote)].map((rec) => JSON.stringify(rec)));
  updateOwnerQuoteCache({ roots: [root], cacheDir });
  simulateLegacyV4Cache(cacheDir);
  expect(matched(root, cacheDir, enqQuote)).toBe(true);
  expect(matched(root, cacheDir, attQuote)).toBe(true);
  // #368 bumped cache schema version from 5 to 6 (added root_hash / exclude_hash columns).
  expect(readSchemaVersion(cacheDir)).toBe("6");
});

it("[AC-4] fixtures in this file are self-made and carry no local home path, user name or host name", () => {
  const source = readFileSync(join(import.meta.dirname, "conversation.queued-records.acceptance.test.ts"), "utf8");
  const localValues = [homedir(), userInfo().username, hostname()].filter((value) => value.length >= 3);
  for (const value of localValues) {
    expect(source.includes(value)).toBe(false);
  }
  expect(/["'`]\/(?:Users|home)\/[A-Za-z]/u.test(source)).toBe(false);
});
