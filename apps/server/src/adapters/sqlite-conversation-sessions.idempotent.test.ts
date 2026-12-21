import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgentIdSchema, ConversationSessionIdSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createSqliteStore } from "./sqlite-store.ts";

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("upsertConversationSession short-circuits no-op writes and respects recordActivity", () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-conv-idem-"));
  createdDirs.push(dir);
  const dbFile = join(dir, "orca.sqlite");
  const store = createSqliteStore({ dbFile, backupsDir: join(dir, "backups") });
  const agentId = AgentIdSchema.parse("m1:t1");
  const s1 = ConversationSessionIdSchema.parse("sess-1");
  const s2 = ConversationSessionIdSchema.parse("sess-2");
  store.upsertConversationSession({
    agentId, sessionId: s1, provider: "claude_code", filePath: "/tmp/fake/s1.jsonl",
    title: "old", nowIso: "2026-12-06T08:00:00.000Z", markCurrent: false,
  });
  store.upsertConversationSession({
    agentId, sessionId: s2, provider: "claude_code", filePath: "/tmp/fake/s2.jsonl",
    title: "cur", nowIso: "2026-12-06T09:00:00.000Z", markCurrent: true,
  });

  const audit = new DatabaseSync(dbFile);
  audit.exec(`
    CREATE TABLE conv_writes (op TEXT NOT NULL, session_id TEXT NOT NULL);
    CREATE TRIGGER conv_ins AFTER INSERT ON conversation_sessions BEGIN INSERT INTO conv_writes VALUES ('i', NEW.session_id); END;
    CREATE TRIGGER conv_upd AFTER UPDATE ON conversation_sessions BEGIN INSERT INTO conv_writes VALUES ('u', NEW.session_id); END;
  `);
  const writes = (): unknown[] => audit.prepare("SELECT op, session_id FROM conv_writes ORDER BY rowid").all();

  store.upsertConversationSession({
    agentId, sessionId: s2, provider: "claude_code", filePath: "/tmp/fake/s2.jsonl",
    title: "cur", nowIso: "2026-12-06T10:00:00.000Z", markCurrent: true, recordActivity: false,
  });
  expect(writes()).toEqual([]);
  expect(store.getConversationSession(agentId, s2)?.lastActivityAt).toBe("2026-12-06T09:00:00.000Z");

  store.upsertConversationSession({
    agentId, sessionId: s2, provider: "claude_code", filePath: "/tmp/fake/s2.jsonl",
    title: "cur-renamed", nowIso: "2026-12-06T10:05:00.000Z", markCurrent: true, recordActivity: false,
  });
  expect(writes()).toEqual([{ op: "u", session_id: s2 }]);
  expect(store.getConversationSession(agentId, s2)).toMatchObject({
    title: "cur-renamed", lastActivityAt: "2026-12-06T09:00:00.000Z",
  });

  store.upsertConversationSession({
    agentId, sessionId: s2, provider: "claude_code", filePath: "/tmp/fake/s2.jsonl",
    nowIso: "2026-12-06T10:10:00.000Z", markCurrent: true, recordActivity: true,
  });
  expect(writes()).toEqual([{ op: "u", session_id: s2 }, { op: "u", session_id: s2 }]);
  expect(store.getConversationSession(agentId, s2)?.lastActivityAt).toBe("2026-12-06T10:10:00.000Z");

  store.upsertConversationSession({
    agentId, sessionId: s2, provider: "claude_code", filePath: "/tmp/fake/s2.jsonl",
    nowIso: "2026-12-06T10:10:00.000Z", markCurrent: true, recordActivity: true,
  });
  expect(writes()).toHaveLength(2);

  audit.close();
  store.close();
});
