// @vitest-environment happy-dom
// AI 走了（终端里的 AI 退出，从名单里消失）以后，它那儿没发出去的东西怎么办。AI 编号就是终端编号，同一个终端里再起一个，编号一样。
// 没发出去的消息绝不送给后来的那个；打了一半的字留着，不自动发；没发的图删掉；看不见的字不挡自动换新版。
// 电脑连不上不算走，什么都不动（这一条改之前就绿，是守着的）。电脑、手机两种视图跑同一张表。
// 改前：重试接着跑，送给了后来的 AI；图、「未送出」的消息都串过去；留下的字一直挡着换新版。
import type { AgentId } from "@orca-board/contract";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectStillNoReload } from "../board-shell/ask-draft-version-update-test-fixture.tsx";
import {
  build,
  foregroundAndSettle,
  installHealthStub,
  resetBrowserState,
  waitForBaseline,
  type HealthStub,
} from "../board-shell/foreground-version-update-test-fixture.tsx";
import { CODER_ID, HELPER_ID, REMOTE_ID, VIEWPORTS, setViewport } from "../conversation/composer-draft-test-fixture.tsx";
import {
  attachImage,
  enterView,
  leaveView,
  letRetriesRun,
  mountUnsentBoard,
  pressSend,
  readComposer,
  typeInComposer,
  type UnsentBoard,
} from "./unsent-drafts-test-fixture.tsx";

const MESSAGE = "先把这条送过去，改完再合。";
const DRAFT = "下一句还没想好";
const RETRYING = /重试中/u;
const FAILED = /未送出：/u;
const WHERE = [{ where: "人在乙那儿", viewing: HELPER_ID }, { where: "人就开着甲这一页", viewing: CODER_ID }];

let health: HealthStub;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetBrowserState();
  health = installHealthStub(build("b1"));
});

afterEach(() => {
  cleanup();
  leaveView();
  resetBrowserState();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setViewport({ width: 1024, height: 768 });
});

async function startOn(view: (typeof VIEWPORTS)[number], agentId: AgentId): Promise<UnsentBoard> {
  const board = mountUnsentBoard(view);
  await waitForBaseline(health);
  await board.open(agentId);
  return board;
}

/** 发一句，后台没准备好，气泡写着「重试中」。 */
async function sendWhileDown(board: UnsentBoard): Promise<void> {
  await typeInComposer(MESSAGE);
  board.sends.link = "down";
  await pressSend(board);
  await screen.findByText(RETRYING);
}

async function expectReloads(board: UnsentBoard, why: string): Promise<void> {
  await foregroundAndSettle(health, build("b2"));
  await waitFor(() => { expect(board.onReload, why).toHaveBeenCalledTimes(1); });
}

describe.each(VIEWPORTS)("$name $width×$height：甲走了，输入框里的字和图", (view) => {
  beforeEach(() => { enterView(view); });

  it.each(WHERE)("打了一半的字，$where：不挡自动换新版", async ({ viewing }) => {
    const board = await startOn(view, CODER_ID);
    await typeInComposer(DRAFT);
    if (viewing !== CODER_ID) await board.open(viewing);
    act(() => { board.removeAgent(CODER_ID); });
    await expectReloads(board, "字看不见也清不掉，不能一直挡着");
  });

  it("同编号再来：字还在、没自动发出去、又算草稿挡着换新版；图没了；人点发送，只送字", async () => {
    const board = await startOn(view, CODER_ID);
    await typeInComposer(DRAFT);
    await attachImage("shot.png");
    await board.open(HELPER_ID);
    act(() => { board.removeAgent(CODER_ID); });
    act(() => { board.returnAgent(CODER_ID); });
    await foregroundAndSettle(health, build("b2"));
    await expectStillNoReload(board.onReload);

    await board.open(CODER_ID);
    expect(await readComposer()).toBe(DRAFT);
    expect(screen.queryByTestId("composer-image-strip"), "后台已经删了这张图").toBeNull();
    expect(board.sends.attempts).toEqual([]);
    await pressSend(board);
    await waitFor(() => { expect(board.sends.delivered).toMatchObject([{ agentId: CODER_ID, text: DRAFT, imageIds: [] }]); });
  });
});

describe.each(VIEWPORTS)("$name $width×$height：甲走了，没发出去的消息", (view) => {
  beforeEach(() => { enterView(view); });

  it.each(WHERE)("正在重试时走了、$where，同编号再来，通了：一次都没送给它，对话里没有旧消息", async ({ viewing }) => {
    const board = await startOn(view, CODER_ID);
    await sendWhileDown(board);
    if (viewing !== CODER_ID) await board.open(viewing);
    act(() => { board.removeAgent(CODER_ID); });
    const attempts = board.sends.attempts.length;
    act(() => { board.returnAgent(CODER_ID); });
    board.sends.link = "up";
    await letRetriesRun(20_000);
    expect(board.sends.attempts, "旧消息不许再发").toHaveLength(attempts);
    expect(board.sends.delivered).toEqual([]);

    await board.open(CODER_ID);
    expect(await readComposer()).toBe("");
    expect(screen.queryByText(MESSAGE)).toBeNull();
  });

  it("正在重试时走了、人开着这一页：写着未送出、不再试、挡着换新版；离开这一页就删，照常刷新", async () => {
    const board = await startOn(view, CODER_ID);
    await sendWhileDown(board);
    act(() => { board.removeAgent(CODER_ID); });
    const attempts = board.sends.attempts.length;
    await waitFor(() => { expect(screen.getByText(MESSAGE).closest("article")?.textContent).toMatch(FAILED); });
    await letRetriesRun(20_000);
    expect(board.sends.attempts).toHaveLength(attempts);
    await foregroundAndSettle(health, build("b2"));
    await expectStillNoReload(board.onReload);

    await board.open(HELPER_ID);
    await expectReloads(board, "离开就删，没有东西挡着了");
  });

  it("第一次请求还没回就走了，随后回的是没准备好：不再试，也不送给同编号再来的；字回到输入框，能接着打", async () => {
    const board = await startOn(view, CODER_ID);
    await typeInComposer(MESSAGE);
    const release = board.sends.hold();
    await pressSend(board);
    await waitFor(() => { expect(board.sends.attempts).toHaveLength(1); });
    act(() => { board.removeAgent(CODER_ID); });
    board.sends.link = "down";
    release();
    await letRetriesRun(1_000);
    act(() => { board.returnAgent(CODER_ID); });
    board.sends.link = "up";
    await letRetriesRun(20_000);
    expect(board.sends.attempts).toHaveLength(1);
    expect(board.sends.delivered).toEqual([]);
    expect(screen.queryByText(RETRYING)).toBeNull();
    expect(await readComposer()).toBe(MESSAGE);
    await typeInComposer(DRAFT);
  });
});

describe.each(VIEWPORTS)("$name $width×$height：电脑连不上，AI 还在名单里", (view) => {
  beforeEach(() => { enterView(view); });

  // 假后台不给这个 AI 传图，图停在「上传失败」；这里只看图还在不在。
  it("字、图、重试都不动；连上以后旧消息送出一次", async () => {
    const board = await startOn(view, REMOTE_ID);
    await sendWhileDown(board);
    await typeInComposer(DRAFT);
    fireEvent.change(screen.getByTestId("composer-image-input"), { target: { files: [new File(["png"], "shot.png", { type: "image/png" })] } });
    await screen.findByRole("button", { name: "移除图片 shot.png" });
    await board.open(HELPER_ID);
    act(() => { board.setReachable(REMOTE_ID, false); });
    const attempts = board.sends.attempts.length;
    await letRetriesRun(10_000);
    expect(board.sends.attempts.length, "照旧接着试").toBeGreaterThan(attempts);

    act(() => { board.setReachable(REMOTE_ID, true); });
    board.sends.link = "up";
    await letRetriesRun(10_000);
    expect(board.sends.delivered.map((message) => message.text)).toEqual([MESSAGE]);
    await board.open(REMOTE_ID);
    expect(await readComposer()).toBe(DRAFT);
    expect(screen.getByRole("button", { name: "移除图片 shot.png" })).toBeTruthy();
  });
});
