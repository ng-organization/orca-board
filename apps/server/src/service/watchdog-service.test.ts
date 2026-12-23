// #1196：台账里的坏记录与断电留下的残缺写入（验收做不到黑盒的部分），以及统计口径的边角。
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TerminalIdSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { createWatchdogService } from "./watchdog-service.ts";

const NOW = new Date("2026-12-22T08:00:00.000Z");
const T1 = TerminalIdSchema.parse("m1:t1");
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-watchdog-ledger-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function open(dir: string) {
  const store: StoragePort = createSqliteStore({ dbFile: join(dir, "orca.db"), backupsDir: join(dir, "backups") });
  cleanups.push(() => { store.close(); });
  const clock = { nowMs: NOW.getTime() };
  const warnings: { readonly event: string; readonly fields: unknown }[] = [];
  const service = createWatchdogService({
    store,
    readPatrolStatus: () => ({ running: false, lastScanAt: null, monitoredTerminalCount: 0, stallMinutes: 20 }),
    logger: { warn: (event, fields) => { warnings.push({ event, fields }); } },
    now: () => new Date(clock.nowMs),
  });
  return { service, warnings, clock };
}

it("坏记录不计入统计，每条只记一次日志，日志不带记录内容；其余照样算", () => {
  const dir = tempDir();
  const { service, warnings } = open(dir);
  for (let i = 0; i < 4; i += 1) service.submitFeedback({ terminalId: T1, verdict: "true_stuck", reasonKind: "quota_prompt" });
  const raw = new DatabaseSync(join(dir, "orca.db"));
  raw.exec("UPDATE watchdog_feedback SET recorded_at = 'secret-time' WHERE rowid = 2");
  raw.exec("UPDATE watchdog_feedback SET verdict = 'secret-verdict', terminal_id = '' WHERE rowid = 3");
  raw.close();

  expect(service.getStats({})).toMatchObject({ totalCount: 2, trueStuckCount: 2 });
  service.getStats({ windowDays: 1 });
  expect(warnings).toEqual([
    { event: "watchdog_feedback_record_invalid", fields: { rowNumber: 2, invalidFields: ["recorded_at"] } },
    { event: "watchdog_feedback_record_invalid", fields: { rowNumber: 3, invalidFields: ["terminal_id", "verdict"] } },
  ]);
});

it("最后一条只写了一半就断电：重开后前面的记录都在，残缺的那条不算，还能接着记", () => {
  const live = tempDir();
  const before = open(live);
  before.service.submitFeedback({ terminalId: T1, verdict: "true_stuck" });
  const walFile = join(live, "orca.db-wal");
  const sizeAfterFirst = statSync(walFile).size;
  before.service.submitFeedback({ terminalId: T1, verdict: "false_positive" });
  const sizeAfterSecond = statSync(walFile).size;
  expect(sizeAfterSecond).toBeGreaterThan(sizeAfterFirst);

  const crashed = join(tempDir(), "crashed");
  mkdirSync(crashed);
  copyFileSync(join(live, "orca.db"), join(crashed, "orca.db"));
  copyFileSync(walFile, join(crashed, "orca.db-wal"));
  truncateSync(join(crashed, "orca.db-wal"), Math.floor((sizeAfterFirst + sizeAfterSecond) / 2));

  const after = open(crashed);
  expect(after.service.getStats({})).toMatchObject({ totalCount: 1, trueStuckCount: 1, falsePositiveCount: 0 });
  after.service.submitFeedback({ terminalId: T1, verdict: "false_positive" });
  expect(after.service.getStats({})).toMatchObject({ totalCount: 2, falsePositiveRate: 0.5 });
  expect(after.warnings).toEqual([]);
});

it("没填原因的回报归到 unspecified，分组之和等于总数；空台账误报率为 0", () => {
  const { service } = open(tempDir());
  expect(service.getStats({})).toEqual({ windowDays: 7, totalCount: 0, trueStuckCount: 0, falsePositiveCount: 0, falsePositiveRate: 0, byReason: {} });
  service.submitFeedback({ terminalId: T1, verdict: "false_positive" });
  expect(service.getStats({}).byReason).toEqual({ unspecified: { totalCount: 1, trueStuckCount: 0, falsePositiveCount: 1 } });
});

it("备注坏了不影响统计：那条的真卡住 / 误报照样计入，也不算坏记录", () => {
  const dir = tempDir();
  const { service, warnings } = open(dir);
  service.submitFeedback({ terminalId: T1, verdict: "true_stuck", note: "real" });
  service.submitFeedback({ terminalId: T1, verdict: "false_positive", note: "false alarm" });
  const raw = new DatabaseSync(join(dir, "orca.db"));
  raw.exec("UPDATE watchdog_feedback SET note = '' WHERE rowid = 1");
  raw.prepare("UPDATE watchdog_feedback SET note = ? WHERE rowid = 2").run("x".repeat(5_000));
  raw.close();

  expect(service.getStats({})).toMatchObject({ totalCount: 2, trueStuckCount: 1, falsePositiveCount: 1, falsePositiveRate: 0.5 });
  expect(warnings).toEqual([]);
});

it("刚好满 7 天的记录算进窗口，再早 1 毫秒就不算", () => {
  const { service, clock } = open(tempDir());
  const windowStart = NOW.getTime() - 7 * 24 * 60 * 60 * 1_000;
  clock.nowMs = windowStart - 1;
  service.submitFeedback({ terminalId: T1, verdict: "true_stuck" });
  clock.nowMs = windowStart;
  service.submitFeedback({ terminalId: T1, verdict: "false_positive" });
  clock.nowMs = NOW.getTime();
  expect(service.getStats({})).toMatchObject({ totalCount: 1, trueStuckCount: 0, falsePositiveCount: 1 });
});
