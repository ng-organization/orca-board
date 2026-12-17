import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  U6_LONG_CMD,
  buildU6HistoryRecords,
  buildU6LiveBashRecords,
  buildU6LiveLongCmdRecords,
  buildU6LiveReadRecords,
} from "./board-conversation-u6-records-test-fixture.ts";
import {
  U6_MOBILE,
  listTogglesBetween,
  openU6Conversation,
  withU6Board,
  type U6TerminalSpec,
} from "./board-conversation-u6-test-fixture.ts";
import { readTokenColor } from "./board-shell-test-fixture.ts";

// #643 + #606 + 决定第 83 条验收测试（操作记录折叠、读文件/搜索合并与 AI 干活时对话最底下一行）。

const CMD_TOKENS = [
  "safe-area-u6-cmd1", "u6-cmd2.css", "u6-cmd3.css", "u6-cmd4-fail",
  "fix-u6-cmd5.mjs", "u6-cmd6-pass", "u6-cmd7", "u6-cmd8",
] as const;

const READ_SEARCH_TOKENS = [
  "u6-read-1.ts", "u6-read-2.ts", "u6-read-3.ts", "u6-read-4.ts", "u6-read-5.ts",
  "U6_GREP_PATTERN_ALPHA", "u6-glob.ts",
] as const;

const FailedRowCheckSchema = z.object({
  allCommandsVisible: z.boolean(),
  failedHasMarker: z.boolean(),
  failedVisuallyDistinct: z.boolean(),
  okHasDoneMarker: z.boolean(),
});

const LiveRowSchema = z.object({
  found: z.boolean(), text: z.string(), height: z.number(),
  top: z.number(), bottom: z.number(), composerTop: z.number(), lastMsgBottom: z.number(),
  pageScrollWidth: z.number(), pageClientWidth: z.number(),
  durationVisible: z.boolean(), durationRight: z.number(), commandTruncated: z.boolean(),
});

async function inspectExpandedCommands(
  page: Page,
  errorTokens: readonly string[],
): Promise<z.infer<typeof FailedRowCheckSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`((tokens, errColors) => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    if (view === null) throw new Error("missing conversation-view");
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const isReddish = (rgb) => { const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/.exec(rgb); return m !== null && Number(m[1]) > Number(m[2]) + 30 && Number(m[1]) > Number(m[3]) + 30; };
    const findVis = (needle) => {
      const w = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n !== null; n = w.nextNode()) if (n.data.includes(needle) && n.parentElement !== null && visible(n.parentElement)) return n.parentElement;
      return null;
    };
    const allCommandsVisible = tokens.every((tk) => findVis(tk) !== null);
    const [okEl, failEl] = [findVis("safe-area-u6-cmd1"), findVis("u6-cmd4-fail")];
    if (okEl === null || failEl === null) return { allCommandsVisible, failedHasMarker: false, failedVisuallyDistinct: false, okHasDoneMarker: false };
    const rowOf = (el, other) => { let cur = el; while (cur.parentElement !== null && cur.parentElement !== view && !cur.parentElement.contains(other)) cur = cur.parentElement; return cur; };
    const [okRow, failRow] = [rowOf(okEl, failEl), rowOf(failEl, okEl)];
    const hasWord = (root, re) => re.test(root.textContent ?? "") || [root, ...root.querySelectorAll("*")].some((el) => re.test(el.getAttribute("title") ?? "") || re.test(el.getAttribute("aria-label") ?? ""));
    const colorsIn = (root) => [root, ...root.querySelectorAll("*")].flatMap((el) => { const s = getComputedStyle(el); return [s.color, s.backgroundColor]; });
    const failHasErrColor = colorsIn(failRow).some((c) => errColors.includes(c) || isReddish(c));
    const okHasErrColor = colorsIn(okRow).some((c) => errColors.includes(c) || isReddish(c));
    return {
      allCommandsVisible,
      failedHasMarker: hasWord(failRow, /失败|failed|error/iu),
      failedVisuallyDistinct: (failHasErrColor && !okHasErrColor) || getComputedStyle(failRow).backgroundColor !== getComputedStyle(okRow).backgroundColor,
      okHasDoneMarker: hasWord(okRow, /完成|done|succeeded/iu) || okRow.querySelector("svg") !== null,
    };
  })(${JSON.stringify(CMD_TOKENS)}, ${JSON.stringify(errorTokens)})`);
  return FailedRowCheckSchema.parse(raw);
}

async function readLiveActivityRow(
  page: Page,
  opts: { readonly needle: string; readonly lastMsgMarker: string; readonly fullCommandLength?: number },
): Promise<z.infer<typeof LiveRowSchema>> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`((opts) => {
    const view = document.querySelector('[data-testid="conversation-view"]');
    const ta = document.querySelector('[data-testid="composer-textarea"]');
    if (view === null || ta === null) throw new Error("missing conversation-view or composer");
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
    const durRe = /(?:\\d+\\s*(?:秒|分钟|小时|天)|不到\\s*1\\s*分钟|\\d+\\s*(?:s|m|h)|<\\s*1\\s*m)/iu;
    const norm = (s) => s.replace(/\\s+/g, " ").trim();
    const findHost = (needle) => {
      const w = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n !== null; n = w.nextNode()) if (n.data.includes(needle) && n.parentElement !== null && visible(n.parentElement)) return n.parentElement;
      return null;
    };
    const [lastMsg, tr] = [findHost(opts.lastMsgMarker), ta.getBoundingClientRect()];
    const candidates = [...view.querySelectorAll("*")].filter((el) => {
      if (!visible(el) || el.closest("header") !== null || el.contains(ta) || ta.contains(el)) return false;
      const txt = norm(el.textContent ?? "");
      return txt.includes(opts.needle) && durRe.test(txt) && txt.length < 320;
    });
    const deepest = candidates.filter((el) => !candidates.some((other) => other !== el && el.contains(other)));
    const row = deepest.sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height)[0] ?? null;
    const base = {
      found: false, text: "", height: 0, top: 0, bottom: 0, composerTop: tr.top,
      lastMsgBottom: lastMsg !== null ? lastMsg.getBoundingClientRect().bottom : 0,
      pageScrollWidth: document.documentElement.scrollWidth, pageClientWidth: document.documentElement.clientWidth,
      durationVisible: false, durationRight: 0, commandTruncated: false,
    };
    if (row === null) return base;
    const [rr, txt] = [row.getBoundingClientRect(), norm(row.textContent ?? "")];
    let durNode = null;
    const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n !== null; n = w.nextNode()) if (durRe.test(n.data) && n.parentElement !== null && visible(n.parentElement)) durNode = n;
    let durVis = false; let durRight = 0;
    if (durNode !== null) {
      const range = document.createRange(); range.selectNodeContents(durNode);
      const r = range.getBoundingClientRect(); let [l, rt] = [r.left, r.right];
      for (let a = durNode.parentElement; a !== null && a !== document.documentElement; a = a.parentElement) {
        const s = getComputedStyle(a); const ab = a.getBoundingClientRect();
        if (s.overflowX === "hidden" || s.overflowX === "clip") { l = Math.max(l, ab.left); rt = Math.min(rt, ab.right); }
      }
      durVis = rt - l > 4 && l >= -0.5 && rt <= window.innerWidth + 0.5; durRight = rt;
    }
    const cssTrunc = [row, ...row.querySelectorAll("*")].some((el) => { const s = getComputedStyle(el); return (s.overflowX === "hidden" || s.overflowX === "clip") && el.scrollWidth > el.clientWidth + 1; });
    const textTrunc = /[…\\u2026]|\\.\\.\\./u.test(txt) && (opts.fullCommandLength === undefined || txt.length < opts.fullCommandLength);
    return { ...base, found: true, text: txt, height: rr.height, top: rr.top, bottom: rr.bottom, durationVisible: durVis, durationRight: durRight, commandTruncated: cssTrunc || textTrunc };
  })(${JSON.stringify(opts)})`);
  return LiveRowSchema.parse(raw);
}

it("#643 + 决定第 83 条验收（连着操作记录折叠、中间夹消息分两行、读文件与搜索合并一行）", async () => {
  const terminals: readonly U6TerminalSpec[] = [
    { address: "t1", name: "u6-ops-bot", project: "u6-repo", state: "idle", records: buildU6HistoryRecords() },
  ];
  await withU6Board({ terminals }, async ({ openPage }) => {
    const page = await openPage(U6_MOBILE);
    await openU6Conversation(page, "m1:t1");
    await page.getByTestId("conversation-view").getByText("U6_FINAL_REPLY_MARK").waitFor({ state: "visible", timeout: 5_000 });
    const errTokens = await Promise.all([
      readTokenColor(page, "--color-status-error-fg"), readTokenColor(page, "--color-danger-fg"),
      readTokenColor(page, "--color-status-error-bg"), readTokenColor(page, "--color-danger-bg"),
    ]);
    const toggles = page.getByTestId("conversation-view").locator('button[aria-expanded], [role="button"][aria-expanded]');

    const g1 = await listTogglesBetween(page, "U6_CMD_INTRO", "U6_MIDDLE_AI_SPLIT_REPLY");
    expect(g1.length, "8 条连着命令默认收起合成 1 行").toBe(1);
    const t1 = g1[0];
    if (t1 === undefined) throw new Error("missing collapsed 8-command toggle");
    expect(t1.expanded, "8 条命令默认收起").toBe("false");
    expect(t1.text, "收起行含数量 8").toMatch(/8/u);
    expect(await page.getByText("safe-area-u6-cmd1").isVisible(), "收起态隐藏单条命令明细").toBe(false);

    const g2 = await listTogglesBetween(page, "U6_MIDDLE_AI_SPLIT_REPLY", "U6_READ_SEARCH_INTRO");
    expect(g2.length, "中间夹 AI 回复后，后面的 2 条命令独立成另一行").toBe(1);
    const t2 = g2[0];
    if (t2 === undefined) throw new Error("missing collapsed 2-command toggle");
    expect(t2.text, "第二组折叠行含数量 2 且不跨消息合并成 10").toMatch(/2/u);
    expect(t2.text, "第二组折叠行不含 10").not.toMatch(/10/u);

    await toggles.nth(t1.idx).click();
    const cmds = await inspectExpandedCommands(page, errTokens);
    expect.soft(cmds.allCommandsVisible, "点开后展示全部 8 条命令与参数").toBe(true);
    expect.soft(cmds.failedHasMarker, "失败命令有明确失败标记").toBe(true);
    expect.soft(cmds.failedVisuallyDistinct, "失败命令与成功命令有醒目视觉区分").toBe(true);
    expect.soft(cmds.okHasDoneMarker, "成功命令有完成标记").toBe(true);
    expect(await page.getByText("u6-after-cmd1").isVisible(), "展开第一组时第二组仍保持收起").toBe(false);
    await toggles.nth(t1.idx).click();
    expect(await page.getByText("safe-area-u6-cmd1").isVisible(), "再点一次收起 8 条命令").toBe(false);

    const rs = await listTogglesBetween(page, "U6_READ_SEARCH_INTRO", "U6_DIFF_SINGLE_INTRO");
    expect(rs.length, "5 次 Read + 2 次搜索合并成 1 行不出卡片").toBe(1);
    const trs = rs[0];
    if (trs === undefined) throw new Error("missing collapsed read/search toggle");
    expect(trs.text, "读文件与搜索合并行含文件数 5 与搜索次数 2").toMatch(/5[\s\S]*2/u);
    expect(trs.height, "读文件与搜索收起行单行紧凑").toBeLessThanOrEqual(48);
    expect(await page.getByText("u6-read-1.ts").isVisible(), "收起态隐藏读文件明细").toBe(false);

    await toggles.nth(trs.idx).click();
    for (const token of READ_SEARCH_TOKENS) {
      expect.soft(await page.getByText(token).first().isVisible(), `点开后可见 ${token}`).toBe(true);
    }
    await toggles.nth(trs.idx).click();
    expect(await page.getByText("u6-read-1.ts").isVisible(), "再点一次收起读文件与搜索明细").toBe(false);
    await page.context().close();
  });
});

it("#643 + #606 + 补画 10 验收（AI 干活时对话最底下一行）：跑命令、读文件、超长命令 390 宽省略与干完实时消失", async () => {
  const nowMs = Date.now();
  const terminals: readonly U6TerminalSpec[] = [
    { address: "t2", name: "u6-live-bash", project: "u6-repo", state: "working", statusMs: nowMs - 185_000, activityMsg: "pnpm test", records: buildU6LiveBashRecords(nowMs) },
    { address: "t3", name: "u6-live-read", project: "u6-repo", state: "working", statusMs: nowMs - 15_000, records: buildU6LiveReadRecords(nowMs) },
    { address: "t4", name: "u6-live-long", project: "u6-repo", state: "working", statusMs: nowMs - 125_000, activityMsg: U6_LONG_CMD, records: buildU6LiveLongCmdRecords(nowMs) },
  ];
  await withU6Board({ terminals }, async ({ core, openPage }) => {
    const page = await openPage(U6_MOBILE);
    await openU6Conversation(page, "m1:t2");
    await page.getByTestId("conversation-view").getByText("U6_LIVE_BASH_INTRO").waitFor({ state: "visible", timeout: 5_000 });
    const bashRow = await readLiveActivityRow(page, { needle: "pnpm test", lastMsgMarker: "U6_LIVE_BASH_INTRO" });
    expect.soft(bashRow.found, "AI 跑命令时最底下一行可见且含命令与已耗时").toBe(true);
    expect.soft(bashRow.text, "跑命令最底下一行含动作词").toMatch(/正在|命令|跑|执行|运行/u);
    expect.soft(bashRow.top, "最底下一行位于最后消息下方").toBeGreaterThanOrEqual(bashRow.lastMsgBottom - 4);
    expect.soft(bashRow.bottom, "最底下一行位于输入框上方").toBeLessThanOrEqual(bashRow.composerTop + 4);

    core.setStatus("t2", "idle");
    await expect.poll(
      async () => (await page.locator('[data-testid="conversation-view"] header').innerText()).includes("完成"),
      { message: "页头状态实时切换为完成", timeout: 5_000 },
    ).toBe(true);
    await expect.poll(
      async () => (await readLiveActivityRow(page, { needle: "pnpm test", lastMsgMarker: "U6_LIVE_BASH_INTRO" })).found,
      { message: "AI 干完切到 idle 后最底下一行实时消失", timeout: 5_000 },
    ).toBe(false);

    await openU6Conversation(page, "m1:t3");
    await page.getByTestId("conversation-view").getByText("U6_LIVE_READ_INTRO").waitFor({ state: "visible", timeout: 5_000 });
    const readRow = await readLiveActivityRow(page, { needle: "u6-live-app.ts", lastMsgMarker: "U6_LIVE_READ_INTRO" });
    expect.soft(readRow.found, "AI 读文件时最底下一行可见且含文件路径与已耗时").toBe(true);
    expect.soft(readRow.text, "读文件最底下一行含读文件动作").toMatch(/读|文件/u);

    await openU6Conversation(page, "m1:t4");
    await page.getByTestId("conversation-view").getByText("U6_LIVE_LONG_INTRO").waitFor({ state: "visible", timeout: 5_000 });
    const longRow = await readLiveActivityRow(page, { needle: "pnpm --filter", lastMsgMarker: "U6_LIVE_LONG_INTRO", fullCommandLength: U6_LONG_CMD.length });
    expect.soft(longRow.found, "超长命令下最底下一行可见且含命令前缀与已耗时").toBe(true);
    expect.soft(longRow.pageScrollWidth, "390 宽下超长命令不撑宽").toBeLessThanOrEqual(longRow.pageClientWidth + 1);
    expect.soft(longRow.height, "超长命令仍保持单行紧凑").toBeLessThanOrEqual(48);
    expect.soft(longRow.commandTruncated, "超长命令在 390 宽下有省略处理").toBe(true);
    expect.soft(longRow.durationVisible, "超长命令下时长文字仍在视口内完整可见").toBe(true);
    expect.soft(longRow.durationRight, "时长文字右沿不超出 390px 视口").toBeLessThanOrEqual(U6_MOBILE.width + 0.5);
    await page.context().close();
  });
});
