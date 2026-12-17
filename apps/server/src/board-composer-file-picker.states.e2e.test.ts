import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { settleFrames } from "./board-composer-test-fixture.ts";
import {
  clearComposer,
  commandList,
  gate,
  readComposer,
  typeInComposer,
} from "./board-composer-slash-picker-page-test-fixture.ts";
import { withFileBoard, type FileBoard, type FilesAnswer } from "./board-composer-file-picker-test-fixture.ts";
import {
  control,
  filesUnavailablePrefix,
  shownFiles,
  waitForFiles,
} from "./board-composer-file-picker-page-test-fixture.ts";

// #517 验收标准第 5、6 条：读取中、没有匹配、出错和重试、不在 git 仓库里，以及旧结果不覆盖新的。
// 列文件接口在浏览器里截住：压着不回 / 回 AGENT_FILES_UNAVAILABLE / 回造好的清单 / 放行给真后台（真 git 仓库）。
// 「不在 git 仓库里」用真后台：file-plain 这个 AI 的工作目录不在任何仓库里。
const COMPOSER_BOX = "src/components/ComposerBox.tsx";

/** 打着字、按回车，发话接口收到的就是这段文字（出各种状态时都不挡）。 */
async function expectStillSends(board: FileBoard, more: string, expected: string, state: string): Promise<void> {
  const { page } = board;
  await page.keyboard.type(more);
  expect((await readComposer(page)).value, `${state}时照样能接着打字`).toBe(expected);
  const before = board.sentTexts().length;
  await page.keyboard.press("Enter");
  await expect.poll(() => board.sentTexts().length, { message: `${state}时回车照样发出`, timeout: 3_000 }).toBe(before + 1);
  expect(board.sentTexts().at(-1)?.trim(), `${state}时发出去的就是发话框里的文字`).toBe(expected.trim());
}

it("验收 5 读取中：接口没回时显示读取中，照样能打字、能发话；回来后显示清单", async () => {
  const held = gate<FilesAnswer>();
  await withFileBoard({ answer: () => held.promise }, async (board) => {
    const { page } = board;
    await typeInComposer(page, "@");
    await page.getByText("读取中").first().waitFor({ state: "visible" });
    await expect.poll(() => board.filesCalls().length, { message: "这时文件清单请求压着没回", timeout: 3_000 }).toBeGreaterThanOrEqual(1);
    held.open("pass");
    await waitForFiles(page, (files) => files.includes("README.md"), "接口回来后列出文件");
    await page.getByText("读取中").first().waitFor({ state: "hidden" });
  });

  const never = new Promise<FilesAnswer>(() => undefined);
  await withFileBoard({ answer: () => never }, async (board) => {
    await typeInComposer(board.page, "@");
    await board.page.getByText("读取中").first().waitFor({ state: "visible" });
    await expectStillSends(board, "README", "@README", "读取中");
  });
});

it("验收 5 没有匹配：显示「没有匹配的文件」，这时回车照常发出文字", async () => {
  await withFileBoard({}, async (board) => {
    const { page } = board;
    await typeInComposer(page, "@zzqx");
    await page.getByText("没有匹配的文件").first().waitFor({ state: "visible" });
    expect(await shownFiles(page), "没有匹配时一条文件都不列").toEqual([]);
    await expectStillSends(board, "", "@zzqx", "没有匹配");
  });
});

it("验收 5 出错：显示词典里的报错和「重试」，点重试带 refresh=true 再问，成功后列出文件", async () => {
  const message = await filesUnavailablePrefix("zh-CN");
  await withFileBoard({ answer: (call) => (call.refresh ? "pass" : { unavailable: "git_command_failed" }) }, async (board) => {
    const { page } = board;
    await typeInComposer(page, "@");
    await page.getByText(message).first().waitFor({ state: "visible" });
    await control(page, "重试").waitFor({ state: "visible" });
    expect(board.filesCalls().filter((c) => c.refresh), "点重试之前没有带 refresh=true 的请求").toEqual([]);

    await control(page, "重试").click();
    await expect.poll(() => board.filesCalls().filter((c) => c.refresh).length, { message: "点重试后带 refresh=true 再问", timeout: 3_000 }).toBeGreaterThanOrEqual(1);
    await waitForFiles(page, (files) => files.includes("README.md"), "重试成功后列出文件");
  });
});

it("验收 5 出错不挡：接口出错时照样能打字、能发话", async () => {
  const message = await filesUnavailablePrefix("zh-CN");
  await withFileBoard({ answer: () => ({ unavailable: "git_command_failed" }) }, async (board) => {
    await typeInComposer(board.page, "@");
    await board.page.getByText(message).first().waitFor({ state: "visible" });
    expect(board.filesCalls().length, "文件清单请求回了错").toBeGreaterThanOrEqual(1);
    await expectStillSends(board, "comp", "@comp", "出错");
  });
});

it("验收 5 不在仓库里：AI 的工作目录不在 git 仓库里时显示专门的一句（不是通用报错），照样能打字、能发话", async () => {
  const generic = await filesUnavailablePrefix("zh-CN");
  await withFileBoard({ startAgent: "plain" }, async (board) => {
    const { page } = board;
    const before = await page.locator("body").innerText();
    await typeInComposer(page, "@");
    await expect.poll(() => board.filesCalls().length, { message: "列文件接口被问过", timeout: 3_000 }).toBeGreaterThanOrEqual(1);
    const special = page.getByText(/git|仓库/iu).filter({ visible: true });
    await expect.poll(async () => (await special.allInnerTexts()).filter((t) => !before.includes(t)).length, {
      message: "出现一句提到仓库或 git 的新提示", timeout: 5_000,
    }).toBeGreaterThan(0);
    expect.soft(await page.getByText(generic).filter({ visible: true }).count(), "显示的不是通用的「暂时无法获取…」报错").toBe(0);
    await expectStillSends(board, "x", "@x", "不在仓库里");
  });
});

async function waitAnswered(board: FileBoard, count: number, page: Page): Promise<void> {
  await expect.poll(() => board.filesAnswered(), { message: "压着的旧请求已经回了（或已被取消）", timeout: 3_000 }).toBeGreaterThanOrEqual(count);
  await settleFrames(page);
  await settleFrames(page);
}

it("验收 6 旧结果不覆盖新的：@c 的请求压着，@comp 的先回；再放 @c 回来，列表仍是 @comp 的结果", async () => {
  const STALE = "stale/old-result-for-c.ts";
  const held = gate<FilesAnswer>();
  const answer = ({ query }: { readonly query: string }): FilesAnswer | Promise<FilesAnswer> => (query === "c" ? held.promise : "pass");
  await withFileBoard({ answer }, async (board) => {
    const { page } = board;
    await clearComposer(page);
    await typeInComposer(page, "@c");
    await expect.poll(() => board.filesCalls().some((c) => c.query === "c"), { message: "query=c 的请求发出了", timeout: 5_000 }).toBe(true);
    await page.keyboard.type("omp");
    await commandList(page).waitFor({ state: "visible" });
    await waitForFiles(page, (files) => files.includes(COMPOSER_BOX) && !files.includes("README.md"), "@comp 的结果显示出来");

    const answeredBefore = board.filesAnswered();
    held.open({ files: [STALE] });
    await waitAnswered(board, answeredBefore + 1, page);
    const files = await shownFiles(page, [STALE]);
    expect.soft(files, "旧的 @c 结果回来后没有覆盖").not.toContain(STALE);
    expect.soft(files, "列表仍是 @comp 的结果").toContain(COMPOSER_BOX);
    expect.soft((await readComposer(page)).value, "发话框里还是 @comp").toBe("@comp");
  });
});
