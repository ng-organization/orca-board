// 流水账服务小文件里的推送：推送出错不影响记账，关掉以后不再推。推什么、重复的不推，在 work-journal-write.test.ts 里测。
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { getWorkJournal, type JournalEntryDraft } from "../adapters/sqlite/sqlite-work-journal.ts";
import type { ServicePartDeps } from "./service-parts.ts";
import { tryRecordEntry } from "./work-journal-write.ts";
import { part } from "./work-journal.part.ts";

const PROJECT = "repo:0123456789abcdef";
const mistake = (issue: number): JournalEntryDraft => ({
  kind: "mistake", id: randomUUID(), occurredAt: "2026-12-20T08:00:00.000Z", precision: "exact", source: "ai",
  projectId: PROJECT, repo: null, groupId: "wg-101-abc123", issue, role: null, isLead: null, step: null, terminalId: null,
  agent: null, model: null, reportKind: null, prNumber: null, commit: null, note: "忘了跑类型检查",
});

async function openPart(publishJournalChanged: () => void) {
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  onTestFinished(() => { store.close(); });
  const warn = vi.fn();
  const deps = z.custom<ServicePartDeps>().parse({ store, eventBus: { publishJournalChanged }, logger: { warn } });
  return { store, warn, instance: await part.create(deps) };
}

it("推送出错：照样记上，日志留一条", async () => {
  const { store, warn } = await openPart(() => { throw new Error("bus is down"); });
  expect(tryRecordEntry(store, mistake(101))).toMatchObject({ ok: true });
  expect(getWorkJournal(store).list({ issue: 101 })).toHaveLength(1);
  expect(warn).toHaveBeenCalledExactlyOnceWith("work_journal_push_failed", expect.anything());
});

it("关掉以后再记的不推", async () => {
  const publish = vi.fn();
  const { store, instance } = await openPart(publish);
  tryRecordEntry(store, mistake(101));
  await instance.close?.();
  tryRecordEntry(store, mistake(102));
  expect(publish.mock.calls).toEqual([[PROJECT, 101]]);
});
