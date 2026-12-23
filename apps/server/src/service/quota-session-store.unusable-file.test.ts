// 验收：手工起的 Claude，自报文件有但是用不了时，按毛病给原因；回包和日志里不带路径、邮箱、文件内容，同一个原因的警告只记一次。
// 从 resolveAgentQuota 问，文件是临时目录里的真文件。
import { chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { CLAUDE_PID, NOW_MS, TERMINAL_CREATED_MS, createQuotaDesk, removeQuotaDesks, type QuotaDesk } from "./quota-agent-unknown-reason-test-fixture.ts";

afterEach(removeQuotaDesks);

const SESSION = "sess-now";
const EMAIL = "someone@example.test";
const SECRET = "secret-file-content";
/** 自报文件最多 64 KiB。 */
const TOO_BIG = JSON.stringify({ note: `${SECRET} `.repeat(4_000) });

/** 让文件读不出来。root 不受权限位管，换成同一个原因的另一种：不是普通文件。 */
function makeUnreadable(desk: QuotaDesk): void {
  if (process.getuid?.() === 0) mkdirSync(desk.sessionFile(SESSION));
  else {
    desk.report(SESSION);
    chmodSync(desk.sessionFile(SESSION), 0o000);
  }
}

interface FileCase {
  readonly what: string;
  readonly reason: string;
  readonly place: (desk: QuotaDesk) => void;
}

const FILE_CASES: readonly FileCase[] = [
  { what: "没权限读", reason: "session_quota_unreadable", place: makeUnreadable },
  { what: "是个目录", reason: "session_quota_unreadable", place: (desk) => { mkdirSync(desk.sessionFile(SESSION)); } },
  {
    what: "是个符号链接", reason: "session_quota_unreadable",
    place: (desk) => {
      desk.report("sess-elsewhere");
      symlinkSync(desk.sessionFile("sess-elsewhere"), desk.sessionFile(SESSION));
    },
  },
  { what: "太大", reason: "session_quota_invalid", place: (desk) => { desk.writeRaw(SESSION, TOO_BIG); } },
  { what: "是坏 JSON", reason: "session_quota_invalid", place: (desk) => { desk.writeRaw(SESSION, `{ "${SECRET}`); } },
  { what: "字段不对", reason: "session_quota_invalid", place: (desk) => { desk.writeRaw(SESSION, JSON.stringify({ note: SECRET })); } },
  {
    what: "里面写的是另一段对话", reason: "session_quota_invalid",
    place: (desk) => {
      const at = new Date(NOW_MS).toISOString();
      const none = { status: "not_reported" };
      desk.writeRaw(SESSION, JSON.stringify({ schemaVersion: 1, sessionId: SECRET, receivedAt: at, fiveHour: none, sevenDay: none }));
    },
  },
  { what: "带邮箱", reason: "session_quota_blocked", place: (desk) => { desk.writeRaw(SESSION, JSON.stringify({ account: EMAIL, note: SECRET })); } },
  { what: "带主目录路径", reason: "session_quota_blocked", place: (desk) => { desk.writeRaw(SESSION, JSON.stringify({ cwd: `/Users/${SECRET}/repo` })); } },
];

function expectNothingLeaked(text: string, desk: QuotaDesk): void {
  expect([desk.stateDir, EMAIL, SECRET, ".json"].filter((private_) => text.includes(private_))).toEqual([]);
}

/** 说到自报文件的警告。 */
const fileWarnings = (desk: QuotaDesk): readonly string[] => desk.warnings.filter((line) => line.includes("session_quota_"));

describe("自报文件用不了", () => {
  it.each(FILE_CASES)("[后台] $what：$reason，回包不带路径、邮箱、文件内容", async ({ reason, place }) => {
    const desk = createQuotaDesk();
    place(desk);
    const output = await desk.ask({ currentSession: SESSION });
    expect(output).toMatchObject({ status: "unavailable", unavailableReason: reason, source: null, fiveHour: null, sevenDay: null });
    expectNothingLeaked(JSON.stringify(output), desk);
  });

  it.each(FILE_CASES)("[日志] $what：问三次只记一条警告，写的是 $reason，不带路径和内容", async ({ reason, place }) => {
    const desk = createQuotaDesk();
    place(desk);
    for (let round = 0; round < 3; round += 1) await desk.ask({ currentSession: SESSION });
    expect(fileWarnings(desk)).toHaveLength(1);
    expect(fileWarnings(desk)[0]).toContain(reason);
    expectNothingLeaked(desk.warnings.join("\n"), desk);
  });

  it("[日志] 换了原因、换了一段对话，各记一条", async () => {
    const desk = createQuotaDesk();
    desk.writeRaw(SESSION, "{ not json");
    await desk.ask({ currentSession: SESSION });
    desk.writeRaw(SESSION, JSON.stringify({ account: EMAIL }));
    await desk.ask({ currentSession: SESSION });
    desk.writeRaw("sess-next", "{ not json");
    await desk.ask({ currentSession: "sess-next" });
    const reasons = fileWarnings(desk).map((line) => /session_quota_(?:blocked|invalid|unreadable)/u.exec(line)?.[0]);
    expect(reasons).toEqual(["session_quota_invalid", "session_quota_blocked", "session_quota_invalid"]);
  });

  it("[照旧][日志] 没有自报文件、自报合格，都不记警告", async () => {
    const desk = createQuotaDesk();
    await desk.ask({ currentSession: SESSION });
    desk.report(SESSION);
    await desk.ask({ currentSession: SESSION });
    expect(desk.warnings).toEqual([]);
  });

  it("[恢复][后台] 文件修好以后，不重启后台，下一次就查到了", async () => {
    const desk = createQuotaDesk();
    desk.writeRaw(SESSION, "{ not json");
    expect(await desk.ask({ currentSession: SESSION })).toMatchObject({ status: "unavailable", unavailableReason: "session_quota_invalid" });
    desk.report(SESSION);
    expect(await desk.ask({ currentSession: SESSION })).toMatchObject({ status: "matched", source: "session_self_reported", fiveHour: { usedPct: 42 } });
  });
});

describe("进程号索引", () => {
  it.each([
    { what: "写的是另一个进程", reason: "session_quota_invalid", extra: { pid: CLAUDE_PID + 1 } },
    { what: "带邮箱", reason: "session_quota_blocked", extra: { account: EMAIL } },
  ])("[后台] 索引$what：$reason", async ({ reason, extra }) => {
    const desk = createQuotaDesk();
    desk.report(SESSION);
    desk.pointClaudeAt(SESSION, extra);
    const output = await desk.ask();
    expect(output).toMatchObject({ status: "unavailable", unavailableReason: reason });
    expectNothingLeaked(JSON.stringify(output), desk);
  });

  it.each([
    { what: "时间早于这个终端", extra: { updatedAt: new Date(TERMINAL_CREATED_MS - 60_000).toISOString() } },
    { what: "启动时刻对不上", extra: { procStartTicks: 999 } },
  ])("[后台] 索引$what：是别的进程留下的旧文件，算没有，它指的坏文件也不看", async ({ extra }) => {
    const desk = createQuotaDesk();
    desk.writeRaw("sess-old", JSON.stringify({ account: EMAIL }));
    desk.pointClaudeAt("sess-old", extra);
    expect(await desk.ask()).toMatchObject({ status: "unavailable", unavailableReason: "session_quota_missing" });
    expect(desk.warnings).toEqual([]);
  });
});
