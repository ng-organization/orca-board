import type { Page, Response } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  clearComposer,
  commandList,
  gate,
  readComposer,
  readPickerGeometry,
  typeInComposer,
  visibleStrings,
} from "./board-composer-slash-picker-page-test-fixture.ts";
import {
  IGNORED_FILES,
  REPO_FILES,
  withFileBoard,
  type FileBoard,
  type FilesAnswer,
} from "./board-composer-file-picker-test-fixture.ts";
import {
  baseName,
  filesUnavailablePrefix,
  insertedFor,
  matchesInOrder,
  nameTail,
  openWithFile,
  readFileOptions,
  waitForFiles,
} from "./board-composer-file-picker-page-test-fixture.ts";

// #517 验收标准第 1–4、8–11 条（归并 open / select / layout / a11y-i18n；中文状态文案由 states 覆盖，i18n 仅测英文零中文残留）。
const README = "README.md";
const COMPOSER_BOX = "src/components/ComposerBox.tsx";
const SPACED = "docs/my notes/plan draft.md";
const COMP_FILES: readonly string[] = REPO_FILES.filter((path) => matchesInOrder(path, "comp"));
const WIDE = { width: 1440, height: 900 } as const;
const NARROW = { width: 360, height: 740 } as const;
const EDGE_PX = 1;
const LONG = REPO_FILES.find((path) => path.length > 100) ?? "";
const CJK_RE = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u;
const LATIN_RE = /[A-Za-z]/u;

async function expectInsertedThenSend(
  board: FileBoard,
  how: string,
  parts: { readonly before: string; readonly path: string; readonly after: string },
  beforeCount: number,
): Promise<void> {
  const { page } = board;
  const inserted = insertedFor(board.repoRoot, parts.path);
  const expected = `${parts.before}${inserted}${parts.after}`;
  await commandList(page).waitFor({ state: "hidden" });
  const after = await readComposer(page);
  expect(after.value, `${how}后 @ 和打的字换成绝对路径加一个空格，前后文字不变`).toBe(expected);
  const caret = parts.before.length + inserted.length;
  expect.soft([after.selectionStart, after.selectionEnd], `${how}后光标在插入路径空格后面`).toEqual([caret, caret]);
  expect.soft(after.focused, `${how}后焦点还在发话框`).toBe(true);
  expect.soft(after.expanded, `${how}后发话框不再标成展开`).not.toBe("true");
  expect.soft(board.sentTexts().length, `${how}后什么都没发出去`).toBe(beforeCount);

  await page.keyboard.press("Enter");
  await expect.poll(() => board.sentTexts().length, { message: `${how}后再按回车才发出`, timeout: 3_000 }).toBe(beforeCount + 1);
  expect(board.sentTexts().at(-1)?.trim(), `${how}后再按回车发出完整文字`).toBe(expected.trim());
  await expect.poll(async () => (await readComposer(page)).value, { message: "发话完成后输入框清空", timeout: 3_000 }).toBe("");
}

async function verifyOpenFilterAriaAndGeometry(page: Page): Promise<void> {
  const beforeScroll = (await page.getByTestId("conversation-scroll").boundingBox()) ?? { x: NaN, y: NaN, width: NaN, height: NaN };
  expect((await readComposer(page)).value, "发话框一开始是空的").toBe("");
  await typeInComposer(page, "@");
  await commandList(page).waitFor({ state: "visible" });
  const all = await waitForFiles(page, (files) => files.includes(README) && files.includes(COMPOSER_BOX), "只打 @ 列出仓库文件");
  for (const ignored of IGNORED_FILES) expect.soft(all, `只打 @ 时忽略文件 ${ignored} 不出现`).not.toContain(ignored);

  const g = await readPickerGeometry(page);
  expect.soft(g.messages.top, "消息列表上沿不变").toBeCloseTo(beforeScroll.y, 0);
  expect.soft(g.messages.left, "消息列表左沿不变").toBeCloseTo(beforeScroll.x, 0);
  expect.soft(g.messages.height, "消息列表高度不变").toBeCloseTo(beforeScroll.height, 0);
  expect.soft(g.messages.width, "消息列表宽度不变").toBeCloseTo(beforeScroll.width, 0);
  expect.soft(Math.abs(g.panel.left - g.capsule.left), "列表左边跟发话框对齐").toBeLessThanOrEqual(EDGE_PX);
  expect.soft(Math.abs(g.panel.right - g.capsule.right), "列表右边跟发话框对齐").toBeLessThanOrEqual(EDGE_PX);

  const open = await readComposer(page);
  expect.soft(open.role, "发话框 role=combobox").toBe("combobox");
  expect.soft(open.expanded, "发话框 aria-expanded=true").toBe("true");
  expect.soft(await commandList(page).count(), "有一个看得见的 role=listbox").toBe(1);
  const start = await readFileOptions(page);
  expect.soft(start.options.every((o) => o.file !== null), "每个 option 都是文件").toBe(true);
  const ids = start.options.map((o) => o.id);
  expect(ids.every((id) => id !== ""), "每条 option 都有 id").toBe(true);
  const startIndex = open.activeDescendant === null ? -1 : ids.indexOf(open.activeDescendant);
  expect.soft(open.activeDescendant === null || open.activeDescendant === "" || startIndex >= 0, "初始 activedescendant 合法").toBe(true);
  await page.keyboard.press("ArrowDown");
  expect((await readComposer(page)).activeDescendant, "按↓后 activedescendant 指向下一条").toBe(ids[startIndex < 0 ? 0 : startIndex + 1]);

  await page.keyboard.type("comp");
  const narrowed = await waitForFiles(page, (files) => files.length > 0 && !files.includes(README) && files.includes(COMPOSER_BOX), "@comp 收窄");
  expect.soft(narrowed.filter((f) => f === null || !COMP_FILES.includes(f)), "@comp 仅含按顺序匹配的文件").toEqual([]);
  expect.soft(narrowed.length, "@comp 条数比只打 @ 少").toBeLessThan(all.length);
  for (const ignored of IGNORED_FILES) expect.soft(narrowed, `@comp 时忽略文件 ${ignored} 不出现`).not.toContain(ignored);
}

it("验收 1、4、9、10 归并：打 @ 弹出与过滤、.gitignore 排除、浮层几何与读屏属性、邮箱不弹、Esc/空格/退格关闭", async () => {
  await withFileBoard({ viewport: WIDE }, async ({ page }) => {
    await verifyOpenFilterAriaAndGeometry(page);

    await clearComposer(page);
    await typeInComposer(page, "a@b.com");
    const emailState = await readComposer(page);
    expect.soft(emailState.value, "邮箱文字打进去了").toBe("a@b.com");
    expect.soft(await commandList(page).count(), "a@b.com 不弹列表").toBe(0);
    expect.soft(emailState.expanded, "邮箱未标展开").not.toBe("true");

    await openWithFile(page, "看 @comp", COMPOSER_BOX);
    expect.soft((await readComposer(page)).expanded, "空格后打 @ 正常展开").toBe("true");
    await page.keyboard.press("Escape");
    await commandList(page).waitFor({ state: "hidden" });
    expect.soft((await readComposer(page)).value, "Esc 后文字不变").toBe("看 @comp");
    expect.soft((await readComposer(page)).expanded, "Esc 后不再标成展开").not.toBe("true");

    await openWithFile(page, "看 @comp", COMPOSER_BOX);
    await page.keyboard.type(" ");
    await commandList(page).waitFor({ state: "hidden" });
    expect.soft((await readComposer(page)).value, "打了空格").toBe("看 @comp ");

    await openWithFile(page, "看 @c", COMPOSER_BOX);
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    expect.soft((await readComposer(page)).value, "@ 和后面的字删掉了").toBe("看 ");
    await commandList(page).waitFor({ state: "hidden" });
  });
});

async function pickMidSentenceWithArrows(page: Page): Promise<void> {
  await clearComposer(page);
  await typeInComposer(page, "看看  再说");
  for (let i = 0; i < " 再说".length; i += 1) await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("@comp");
  await commandList(page).waitFor({ state: "visible" });
  await waitForFiles(page, (files) => files.includes(COMPOSER_BOX) && !files.includes(README), "@comp 含 ComposerBox.tsx");
  const start = await readFileOptions(page);
  const target = start.options.findIndex((o) => o.file === COMPOSER_BOX);
  for (let guard = 0; guard < start.options.length * 2; guard += 1) {
    const now = (await readFileOptions(page)).highlightedIndex;
    if (now === target) break;
    await page.keyboard.press(now < target ? "ArrowDown" : "ArrowUp");
  }
  expect((await readFileOptions(page)).highlightedIndex, "方向键移到 ComposerBox.tsx").toBe(target);
  await page.keyboard.press("Enter");
}

it("验收 2、3、8 归并：表驱动三种选中方式、路径带空格自动加双引号（m3）、子目录 AI 与 agy AI 支持", async () => {
  await withFileBoard({}, async (board) => {
    const { page } = board;
    const cases: readonly { readonly how: string; readonly before: string; readonly path: string; readonly after: string; readonly act: () => Promise<void> }[] = [
      { how: "方向键 + 回车选中", before: "看看 ", path: COMPOSER_BOX, after: " 再说", act: () => pickMidSentenceWithArrows(page) },
      {
        how: "Tab 选中", before: "你好 ", path: COMPOSER_BOX, after: "",
        act: async () => {
          await openWithFile(page, "你好 @ComposerBox", COMPOSER_BOX);
          expect(await waitForFiles(page, (shown) => shown.length === 1, "只剩一条"), "唯一匹配").toEqual([COMPOSER_BOX]);
          await page.keyboard.press("Tab");
        },
      },
      {
        how: "鼠标点选中", before: "", path: COMPOSER_BOX, after: "",
        act: async () => {
          await openWithFile(page, "@comp", COMPOSER_BOX);
          await commandList(page).getByRole("option").filter({ hasText: baseName(COMPOSER_BOX) }).first().click();
        },
      },
      {
        how: "选中带空格的路径", before: "", path: SPACED, after: "",
        act: async () => {
          expect(insertedFor(board.repoRoot, SPACED).startsWith('"'), "带空格路径期望值以双引号开头").toBe(true);
          await openWithFile(page, "@plandraft", SPACED);
          await commandList(page).getByRole("option").filter({ hasText: baseName(SPACED) }).first().click();
        },
      },
    ];
    for (const c of cases) {
      const beforeCount = board.sentTexts().length;
      await c.act();
      await expectInsertedThenSend(board, c.how, c, beforeCount);
    }

    const beforeSubCalls = board.filesCalls().length;
    await board.openAgent("sub");
    await typeInComposer(page, "@");
    await commandList(page).waitFor({ state: "visible" });
    await waitForFiles(page, (files) => files.includes(README) && files.includes(COMPOSER_BOX), "子目录 AI 列出全仓文件");
    const subCalls = board.filesCalls().slice(beforeSubCalls);
    expect(subCalls.length, "切到子目录 AI 后确实发出了列文件请求").toBeGreaterThan(0);
    expect(subCalls.every((c) => c.agentId === board.agentId("sub")), "切到子目录 AI 后列文件请求全部问的是 file-sub").toBe(true);
    const beforeSubSend = board.sentTexts().length;
    await openWithFile(page, "@ComposerBox", COMPOSER_BOX);
    await commandList(page).getByRole("option").filter({ hasText: baseName(COMPOSER_BOX) }).first().click();
    await expectInsertedThenSend(board, "子目录 AI 选中", { before: "", path: COMPOSER_BOX, after: "" }, beforeSubSend);

    await board.openAgent("agy");
    await typeInComposer(page, "@");
    await commandList(page).waitFor({ state: "visible" });
    await waitForFiles(page, (files) => files.includes(README), "agy 对话里打 @ 列出仓库文件");
    expect(board.filesCalls().some((c) => c.agentId === board.agentId("agy")), "列文件接口问了 agy AI").toBe(true);
  });
});

it("验收 9 手机：360 像素宽触屏下（含超长路径）列表不出屏幕、整页无横向溢出，手指点选插入路径", async () => {
  await withFileBoard({ viewport: NARROW, touch: true }, async (board) => {
    const { page } = board;
    await typeInComposer(page, "@extremely");
    await commandList(page).waitFor({ state: "visible" });
    await waitForFiles(page, (files) => files.includes(LONG), "列表里有超长路径");
    const g = await readPickerGeometry(page);
    expect.soft(g.panel.left >= -0.5 && g.panel.right <= NARROW.width + 0.5, "列表左右不出屏幕").toBe(true);
    expect.soft(g.panel.top >= -0.5 && g.panel.bottom <= NARROW.height + 0.5, "列表上下不出屏幕").toBe(true);
    const overflow = z.number().parse(await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"));
    expect.soft(overflow, "整页没有横向溢出").toBeLessThanOrEqual(1);

    await commandList(page).getByRole("option").filter({ hasText: nameTail(LONG) }).first().tap();
    await commandList(page).waitFor({ state: "hidden" });
    expect((await readComposer(page)).value, "手指点选后插入绝对路径加空格").toBe(insertedFor(board.repoRoot, LONG));
  });
});

const isFileData = (s: string, repoRoot: string): boolean =>
  s.includes(repoRoot) || REPO_FILES.some((path) => path.includes(s) || s.includes(path)) || s.startsWith("@");
const minus = (after: readonly string[], before: readonly string[]): readonly string[] => after.filter((s) => !before.includes(s));
const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((s) => b.includes(s));

function filesResponse(page: Page, agentId: string, query?: string): Promise<Response> {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return decodeURIComponent(url.pathname) === `/api/agents/${agentId}/files` && (query === undefined || (url.searchParams.get("query") ?? "") === query);
  }, { timeout: 5_000 });
}

async function newFixedStrings(
  page: Page, repoRoot: string, before: readonly string[], ready: () => Promise<void>, loading?: readonly string[],
): Promise<readonly string[]> {
  await ready();
  await expect.poll(async () => minus(await visibleStrings(page), before).length, { message: "出现新文字", timeout: 3_000 }).toBeGreaterThan(0);
  const fixed = async (): Promise<readonly string[]> => minus(await visibleStrings(page), before).filter((s) => !isFileData(s, repoRoot));
  if (loading !== undefined) {
    await expect.poll(async () => {
      const cur = await fixed();
      return cur.length > 0 && !sameSet(cur, loading);
    }, { message: "离开读取中文案", timeout: 3_000 }).toBe(true);
  }
  return fixed();
}

function expectEnglishFixed(strings: readonly string[], state: string): void {
  expect.soft(strings.filter((s) => CJK_RE.test(s)), `英文界面${state}时没有中文`).toEqual([]);
  expect.soft(strings.some((s) => LATIN_RE.test(s)), `英文界面${state}时有英文固定文字`).toBe(true);
}

type FilesPhase = "loading" | "error";
type EnglishFilesAnswer = (input: { readonly refresh: boolean }) => FilesAnswer | Promise<FilesAnswer>;

/** A files answer that stays held while `phase` is "loading" and fails once it is "error" (a retry passes). */
function phasedAnswer(): { readonly answer: EnglishFilesAnswer; readonly setPhase: (next: FilesPhase) => void; readonly release: () => void } {
  let phase: FilesPhase = "loading";
  const held = gate<FilesAnswer>();
  return {
    answer: ({ refresh }) => (phase === "loading" ? held.promise : refresh ? "pass" : { unavailable: "git_command_failed" }),
    setPhase: (next) => { phase = next; },
    release: () => { held.open("pass"); },
  };
}

/** Types "@" while the answer is held, so the page shows its loading text. */
async function readLoadingText(board: FileBoard): Promise<{ readonly baseline: readonly string[]; readonly loading: readonly string[] }> {
  const { page, repoRoot } = board;
  const baseline = await visibleStrings(page);
  const loading = await newFixedStrings(page, repoRoot, baseline, () => typeInComposer(page, "@"));
  expectEnglishFixed(loading, "读取中");
  return { baseline, loading };
}

it("验收 11 英文界面：读取中、没有匹配的文字均从英文词典来且无中文残留", async () => {
  const files = phasedAnswer();

  await withFileBoard({ locales: ["en"], answer: files.answer }, async (board) => {
    const { page, repoRoot } = board;
    const { baseline, loading } = await readLoadingText(board);

    files.release();
    await clearComposer(page);
    const noMatch = await newFixedStrings(page, repoRoot, baseline, async () => {
      const answered = filesResponse(page, board.agentId("claude"), "zzqx");
      await typeInComposer(page, "@zzqx");
      await answered;
      await expect.poll(async () => (await readFileOptions(page)).options.length, { timeout: 5_000 }).toBe(0);
    }, loading);
    expectEnglishFixed(noMatch, "没有匹配");
  });
});

it("验收 11 英文界面：出错和重试、不在仓库里的文字均从英文词典来且无中文残留", async () => {
  const files = phasedAnswer();

  await withFileBoard({ locales: ["en"], answer: files.answer }, async (board) => {
    const { repoRoot } = board;
    const { loading } = await readLoadingText(board);
    files.release();
    await clearComposer(board.page);

    files.setPhase("error");
    await board.reopen();
    const message = await filesUnavailablePrefix("en");
    const errorBase = await visibleStrings(board.page);
    const error = await newFixedStrings(board.page, repoRoot, errorBase, async () => {
      await typeInComposer(board.page, "@");
      await board.page.getByText(message).first().waitFor({ state: "visible" });
    });
    expectEnglishFixed(error, "出错");
    expect.soft(error.some((s) => s.includes(message)), "英文出错显示词典报错").toBe(true);
    expect.soft(error.some((s) => !s.includes(message) && LATIN_RE.test(s)), "英文出错含重试文字").toBe(true);

    files.setPhase("loading");
    await board.openAgent("plain");
    const plainBase = await visibleStrings(board.page);
    const nonRepo = await newFixedStrings(board.page, repoRoot, plainBase, async () => {
      const answered = filesResponse(board.page, board.agentId("plain"));
      await typeInComposer(board.page, "@");
      await expect.poll(() => board.filesCalls().some((c) => c.agentId === board.agentId("plain")), { timeout: 3_000 }).toBe(true);
      await answered;
    }, loading);
    expectEnglishFixed(nonRepo, "不在仓库里");
  });
});
