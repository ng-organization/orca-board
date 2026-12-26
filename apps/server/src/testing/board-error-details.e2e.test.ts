import { hostname } from "node:os";
import { expect, it, vi } from "vitest";
import {
  DETAILED_PROMPT, countVisibleText, diagnosticLinesWith, failConversationReads, interceptConversationErrorIds,
  leakFragments, occurrences, openConversationIn, openRecentErrorsFromSidebar, promptToggle, readPromptFacts, rowTextOf,
  rowToggle, waitForDetailedPrompt, waitForRecentError, withErrorBoard,
} from "./board-error-details-test-fixture.ts";

// #1040 验收测试（桌面端，1280×800 鼠标，中文）：AC-1 详细出错提示与回查、AC-2 同因合并计数、AC-3 埋错守卫。
// 真实后台 + 真实打包的看板 + 共享浏览器，后台读取对话这一步（conversations.get）因定位对话文件抛未预料异常而失败。
// 只认看板上看得见的字和无障碍名字，约定见 board-error-details-test-fixture.ts 开头。

const ERROR_ID_IN_TEXT = /E-[0-9A-HJKMNP-TV-Z]{6}/u;
const GENERIC_OLD_ZH = "内部发生未预期错误。";
const GENERIC_OLD = [GENERIC_OLD_ZH, "An unexpected internal error occurred."] as const;
const ZH = { step: /读取对话失败/u, retry: /重试/u, generic: GENERIC_OLD } as const;
const ZH_ENTRY = /出错记录/u;
const ZH_TITLE = /出错记录/u;
const ZH_TEN_TIMES = /(?<!\d)10\s*次/u;
const WAIT = { timeout: 8_000, interval: 100 } as const;
// 假造的 Tailscale 域名与密钥拆开再拼，源码里不留完整原文（提交前的防泄露扫描会拦）。
const FAKE_TS_DOMAIN = ["demo", "tail1234", "ts", "net"].join(".");
const FAKE_BEARER_SECRET = ["tok", "secret", "1234567890"].join("_");
const MARK = "ps-snapshot-1040";
const LEAKY_CAUSE =
  `${MARK} 进程列表读取失败：open /Users/alice/private/doc.txt（账号 alice@example.com，主机 ${hostname()}，经 ${FAKE_TS_DOMAIN}）；auth Bearer ${FAKE_BEARER_SECRET} rejected`;
const BURST_MARK = "burst-1040";
const BURST_CAUSE = `${BURST_MARK} 进程树快照失败：spawn ps EAGAIN（资源暂时不可用）`;
const LEAKS = leakFragments([FAKE_TS_DOMAIN, "tail1234", FAKE_BEARER_SECRET]);

const leaksIn = (text: string): readonly string[] => LEAKS.filter((fragment) => text.includes(fragment));

it("[AC-1] 读取对话抛带本机路径、账号、机器名与密钥的未预料异常：提示写清步骤、可否重试、编号，展开后是清洗过的简短原因；同一编号在 diagnostic.jsonl 和看板「最近出错记录」页都查得到", async () => {
  await withErrorBoard(async ({ server, failLocate, open }) => {
    failLocate("err-alpha", LEAKY_CAUSE);
    const page = await open("desktop", "zh-CN");
    await openConversationIn(page, "m1:t1", "desktop");
    const entry = await waitForRecentError(server, (e) => e.step === "conversations.get" && e.summary.includes(MARK));
    expect(entry.errorId).toMatch(ERROR_ID_IN_TEXT);
    expect(leaksIn(entry.summary), "后台给出的简短原因已清洗").toEqual([]);

    const collapsed = await waitForDetailedPrompt(page, { errorId: entry.errorId, ...ZH });
    expect(collapsed.boxText ?? "", "提示里的编号合乎 E-XXXXXX").toMatch(ERROR_ID_IN_TEXT);
    expect(await countVisibleText(page, MARK), "简短原因默认收起，点开前看不见").toBe(0);

    await promptToggle(page, entry.errorId).click({ timeout: 8_000 });
    await expect.poll(() => countVisibleText(page, entry.summary), { message: "点开后看得见后台清洗过的简短原因", ...WAIT }).toBeGreaterThan(0);
    const shown = await page.getByText(MARK).filter({ visible: true }).allInnerTexts();
    const expanded = await readPromptFacts(page, { errorId: entry.errorId, ...ZH });
    expect(leaksIn([...shown, expanded.boxText ?? ""].join("\n")), "提示与展开的原因里没有本机路径、账号、机器名、域名、密钥").toEqual([]);

    const view = await openRecentErrorsFromSidebar(page, ZH_ENTRY, ZH_TITLE);
    await expect.poll(async () => (await view.innerText()).includes(entry.errorId), { message: `「最近出错记录」页列出 ${entry.errorId}`, ...WAIT }).toBe(true);
    await rowToggle(view, entry.errorId).click({ timeout: 8_000 });
    await expect.poll(async () => (await view.innerText()).includes(entry.summary), { message: "记录里点开后看得见原因原文", ...WAIT }).toBe(true);
    expect(leaksIn(await view.innerText()), "出错记录页里没有本机路径、账号、机器名、域名、密钥").toEqual([]);
    await vi.waitFor(() => {
      expect(diagnosticLinesWith(server, entry.errorId).length, `diagnostic.jsonl 里查得到 ${entry.errorId}`).toBeGreaterThan(0);
    }, WAIT);
  });
});

it("[AC-2] 读取对话同因连抛 10 次：看板「最近出错记录」页里这个原因只有 1 条、次数显示 10，不刷屏", async () => {
  await withErrorBoard(async ({ server, failLocate, open }) => {
    failLocate("err-beta", BURST_CAUSE);
    await failConversationReads(server, "m1:t2", 10);
    failLocate("err-beta", null);
    const entry = await waitForRecentError(server, (e) => e.summary.includes(BURST_MARK));
    expect(entry, "后台合并成 1 条、计数 10").toMatchObject({ step: "conversations.get", count: 10 });

    const page = await open("desktop", "zh-CN");
    const view = await openRecentErrorsFromSidebar(page, ZH_ENTRY, ZH_TITLE);
    await expect.poll(async () => occurrences(await view.innerText(), entry.errorId), { message: `${entry.errorId} 在列表里只出现 1 次`, ...WAIT }).toBe(1);
    expect(await countVisibleText(page, BURST_MARK), "英文原文默认收起，点开前看不见").toBe(0);
    await rowToggle(view, entry.errorId).click({ timeout: 8_000 });
    await expect.poll(() => countVisibleText(page, BURST_MARK), { message: "点开后看得见合并条目的原因原文", ...WAIT }).toBeGreaterThan(0);
    expect(occurrences(await view.innerText(), BURST_MARK), "同一原因只列 1 条").toBe(1);
    expect(await rowTextOf(view, entry.errorId, BURST_MARK), "这一条显示次数 10").toMatch(ZH_TEN_TIMES);
  });
});

it("[AC-3] 埋错守卫：提示必须同时有具体步骤名和合法编号；提示退回笼统旧句「内部发生未预期错误。」或响应去掉 errorId 时，同一检查必须不过", async () => {
  await withErrorBoard(async ({ server, failLocate, open }) => {
    failLocate("err-alpha", LEAKY_CAUSE);
    const page = await open("desktop", "zh-CN");
    const stripErrorIds = await interceptConversationErrorIds(page);
    await openConversationIn(page, "m1:t1", "desktop");
    const entry = await waitForRecentError(server, (e) => e.step === "conversations.get" && e.summary.includes(MARK));
    const target = { errorId: entry.errorId, ...ZH };

    await waitForDetailedPrompt(page, target);
    const generic = await readPromptFacts(page, { ...target, replaceBoxWith: GENERIC_OLD_ZH });
    expect(generic, "提示退回笼统旧句时检查认得出").toMatchObject({ genericShown: true, stepShown: false, idShown: false });
    expect(generic, "笼统旧句不算合格提示").not.toMatchObject(DETAILED_PROMPT);

    stripErrorIds();
    await page.reload();
    await openConversationIn(page, "m1:t1", "desktop");
    const stripped = await vi.waitFor(async () => {
      const facts = await readPromptFacts(page, target);
      expect(facts.stepShown || facts.genericShown, "响应去掉 errorId 后看板仍给出出错提示").toBe(true);
      return facts;
    }, WAIT);
    expect(stripped.idShown, "响应没有 errorId 时提示里不可能有这个编号").toBe(false);
    expect(stripped, "缺编号不算合格提示").not.toMatchObject(DETAILED_PROMPT);
  });
});
