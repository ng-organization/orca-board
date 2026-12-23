// 验收：单个 AI 的额度没查到时，后台给哪个原因，几个原因同时成立时先用哪个；认不出就不猜。
import { mkdirSync } from "node:fs";
import { QUOTA_PROVIDERS } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACCOUNT_LABEL, createQuotaDesk, failedPool, healthyPool, removeQuotaDesks, type QuotaDesk, type QuotaQuestion,
} from "./quota-agent-unknown-reason-test-fixture.ts";

afterEach(removeQuotaDesks);

const NOTHING = { accountId: null, slotNumber: null, shortName: null, poolKey: null, fiveHour: null, sevenDay: null, hasHighUsage: false };
const because = (reason: string): object => ({ ...NOTHING, status: "unavailable", unavailableReason: reason });
/** 结果里没有的账号编号。 */
const UNLISTED = "9";

/** 把一段对话的自报文件弄成用不了的三种样子，键就是该给的原因。 */
const BREAK = {
  session_quota_blocked: (desk: QuotaDesk, sessionId: string): void => { desk.writeRaw(sessionId, '{"account":"someone@example.test"}'); },
  session_quota_invalid: (desk: QuotaDesk, sessionId: string): void => { desk.writeRaw(sessionId, "{ not json"); },
  session_quota_unreadable: (desk: QuotaDesk, sessionId: string): void => { mkdirSync(desk.sessionFile(sessionId)); },
} as const;
type FileTrouble = keyof typeof BREAK;
const FILE_TROUBLES = ["session_quota_blocked", "session_quota_invalid", "session_quota_unreadable"] as const satisfies readonly FileTrouble[];

/** 当前对话的自报文件有这种毛病时，问一次额度。 */
async function askWithTrouble(trouble: FileTrouble, question: QuotaQuestion): Promise<object> {
  const desk = createQuotaDesk();
  BREAK[trouble](desk, "sess-now");
  return desk.ask({ ...question, currentSession: "sess-now" });
}

describe("每个原因什么时候给", () => {
  it.each(QUOTA_PROVIDERS)("[后台] %s 在另一台电脑上：remote_quota_not_queried，带不带标签都不去查", async (provider) => {
    const desk = createQuotaDesk();
    expect(await desk.ask({ provider, remote: true })).toMatchObject({ ...because("remote_quota_not_queried"), provider });
    expect(await desk.ask({ provider, remote: true, labeled: true })).toMatchObject(because("remote_quota_not_queried"));
    expect(desk.poolReads()).toBe(0);
  });

  it.each(["agy", "codex"] as const)("[后台] %s 没带标签、进程号也对不上：account_not_identified", async (provider) => {
    expect(await createQuotaDesk().ask({ provider })).toMatchObject(because("account_not_identified"));
  });

  it.each(QUOTA_PROVIDERS)("[后台] %s 的标签在配置里找不到、进程号也对不上：account_label_unmapped，不带出标签", async (provider) => {
    const output = await createQuotaDesk().ask({ provider, labeled: true });
    expect(output).toMatchObject(because("account_label_unmapped"));
    expect(JSON.stringify(output)).not.toContain(ACCOUNT_LABEL);
  });

  it.each([
    { who: "带标签的 Claude", question: { labeled: true } },
    { who: "没带标签的 agy", question: { provider: "agy" } },
    { who: "没带标签、没有自报的 Claude", question: {} },
  ] as const)("[后台] $who 认出了账号、结果里没有它：account_not_listed", async ({ question }) => {
    expect(await createQuotaDesk().ask({ ...question, identifiedAs: UNLISTED })).toMatchObject(because("account_not_listed"));
  });

  it("[后台] 手工起的 Claude 没有自报文件：session_quota_missing，source 是 null", async () => {
    const desk = createQuotaDesk();
    expect(await desk.ask()).toMatchObject({ ...because("session_quota_missing"), source: null, staleAt: null });
    expect(await desk.ask({ currentSession: "sess-no-file" })).toMatchObject(because("session_quota_missing"));
  });

  it.each(FILE_TROUBLES)("[后台] 手工起的 Claude 自报文件用不了：%s，source 是 null", async (trouble) => {
    expect(await askWithTrouble(trouble, {})).toMatchObject({ ...because(trouble), source: null, staleAt: null });
  });

  it("[后台] 手工起的 Claude 没配额度命令、没有自报文件：not_configured，source 是 null", async () => {
    expect(await createQuotaDesk().ask({ pool: failedPool("claude_code", "not_configured") })).toMatchObject({ ...because("not_configured"), source: null });
  });

  it.each([false, true])("[后台] other 本来就没有额度可查（在另一台电脑上：%s）：not_reported，不带原因，也不去查", async (remote) => {
    const desk = createQuotaDesk();
    expect(await desk.ask({ provider: "other", remote })).toMatchObject({ ...NOTHING, provider: "other", status: "not_reported", unavailableReason: null, source: null });
    expect(desk.poolReads()).toBe(0);
  });
});

describe("没带标签的 Claude，几个原因同时成立", () => {
  it.each(FILE_TROUBLES)("[照旧][后台] 第 2 级先于第 3 级：额度命令失败，%s 也成立，用命令的原因", async (trouble) => {
    expect(await askWithTrouble(trouble, { pool: failedPool("claude_code", "timeout") })).toMatchObject({ ...because("timeout"), source: null });
  });

  it.each([
    { first: "session_quota_blocked", second: "session_quota_invalid" },
    { first: "session_quota_invalid", second: "session_quota_unreadable" },
    { first: "session_quota_blocked", second: "session_quota_unreadable" },
  ] as const)("[后台] 第 3 级里面：$first 先于 $second，哪份文件有哪种毛病都一样", async ({ first, second }) => {
    for (const [byProcess, current] of [[first, second], [second, first]] as const) {
      const desk = createQuotaDesk();
      desk.pointClaudeAt("sess-by-process");
      BREAK[byProcess](desk, "sess-by-process");
      BREAK[current](desk, "sess-current");
      expect(await desk.ask({ currentSession: "sess-current" }), `进程索引指的那份是 ${byProcess}`).toMatchObject(because(first));
    }
  });

  it.each(FILE_TROUBLES)("[后台] 第 3 级先于第 4 级：没配额度命令，%s 也成立，用自报文件的原因", async (trouble) => {
    expect(await askWithTrouble(trouble, { pool: failedPool("claude_code", "not_configured") })).toMatchObject(because(trouble));
  });

  it("[后台] 第 4 级先于第 5 级：没配额度命令，进程号又指着一个结果里没有的账号，用 not_configured", async () => {
    const question = { pool: failedPool("claude_code", "not_configured"), identifiedAs: UNLISTED };
    expect(await createQuotaDesk().ask(question)).toMatchObject(because("not_configured"));
  });

  it("[后台] 第 3 级先于第 5 级：自报文件坏了，账号又不在结果里，用自报文件的原因", async () => {
    expect(await askWithTrouble("session_quota_invalid", { identifiedAs: UNLISTED })).toMatchObject(because("session_quota_invalid"));
  });

  it("[后台] 第 5 级先于第 6 级：没有自报文件，账号又不在结果里，用 account_not_listed", async () => {
    expect(await createQuotaDesk().ask({ identifiedAs: UNLISTED, currentSession: "sess-no-file" })).toMatchObject(because("account_not_listed"));
  });

  it.each(FILE_TROUBLES)("[照旧][后台] 第 1 级最先：账号池认出来了，%s 也照样是查到了", async (trouble) => {
    expect(await askWithTrouble(trouble, { identifiedAs: "1" })).toMatchObject({ status: "matched", unavailableReason: null, source: "account_pool", accountId: "1" });
  });

  it.each(FILE_TROUBLES)("[照旧][后台] 第 1 级最先：进程索引指的那份 %s，当前对话的自报合格，用合格的", async (trouble) => {
    const desk = createQuotaDesk();
    desk.pointClaudeAt("sess-by-process");
    BREAK[trouble](desk, "sess-by-process");
    desk.report("sess-current");
    expect(await desk.ask({ currentSession: "sess-current" })).toMatchObject({ status: "matched", source: "session_self_reported", fiveHour: { usedPct: 42 } });
  });
});

describe("带标签的（以及 agy、Codex），几个原因同时成立", () => {
  it.each(QUOTA_PROVIDERS)("[照旧][后台] %s 额度命令失败（含没配），标签又对不上：用命令的原因，source 是 account_pool", async (provider) => {
    const desk = createQuotaDesk();
    for (const reason of ["command_failed", "not_configured"] as const) {
      const pool = failedPool(provider, reason);
      expect(await desk.ask({ provider, labeled: true, pool })).toMatchObject({ ...because(reason), source: "account_pool" });
      expect(await desk.ask({ provider, labeled: true, pool, identifiedAs: UNLISTED })).toMatchObject(because(reason));
    }
  });

  it("[后台] 带标签的 Claude 自报文件坏了也不看它：标签对不上还是 account_label_unmapped", async () => {
    expect(await askWithTrouble("session_quota_blocked", { labeled: true })).toMatchObject(because("account_label_unmapped"));
  });
});

describe("认不出就不猜", () => {
  it.each(QUOTA_PROVIDERS)("[照旧][后台] %s 没带标签又认不出：不拿工具的当前账号顶上", async (provider) => {
    const output = await createQuotaDesk().ask({ provider, pool: healthyPool(provider) });
    expect(output).toMatchObject(NOTHING);
    expect(output.status).not.toBe("matched");
  });

  it("[照旧][后台] 别的 AI 有自报，这个 AI 没有：不拿别人的顶上", async () => {
    const desk = createQuotaDesk();
    desk.report("sess-of-another-ai");
    expect(await desk.ask({ currentSession: "sess-mine" })).toMatchObject(NOTHING);
    expect(await desk.ask()).toMatchObject(NOTHING);
  });

  it("[照旧][后台] 带标签的失败了、对不上，都不退回自报", async () => {
    const desk = createQuotaDesk();
    desk.pointClaudeAt("sess-now");
    desk.report("sess-now");
    const question = { labeled: true, currentSession: "sess-now" };
    expect(await desk.ask(question)).toMatchObject(NOTHING);
    expect(await desk.ask({ ...question, pool: failedPool("claude_code", "timeout") })).toMatchObject({ ...because("timeout"), source: "account_pool" });
  });
});
