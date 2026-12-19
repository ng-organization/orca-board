// 验收测试：#765（#763 第 2 张）终端画面能直接输入。本文件管第 2 条：电脑（1280×800）打开终端画面能直接用键盘输入送到终端。
// 第 1 条（手机）在 board-terminal-input.mobile.e2e.test.ts，第 3 条（iPhone 常见坑）在 board-terminal-input.iphone.e2e.test.ts；
// 要工人提供的 data-testid 和字节约定见 board-terminal-input.mobile.e2e.test.ts 开头。
//
// 只测外面看得到的行为：浏览器里的物理键盘、粘贴、输入法，假 herdr-core 附着通道上实际收到的 DATA 帧（kind=0）字节，焦点位置。
// 「送到终端」= 假 herdr-core 在该终端的附着通道上收到对应字节，每一下 2 秒内到；不许走发话/按键类 RPC（terminal.send、
// terminal.keys 等），也不许发自动输入帧（AUTOMATIC_INPUT，kind=6）。打字前先用鼠标点一下终端画面。
// 粘贴用系统剪贴板和快捷键（真实的粘贴）；输入法用浏览器自己的输入法入口（先出拼音草稿，再选字上屏）。
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { FramedAttachResultSchema, FramedRpcMessageSchema, HERDR_FRAME_DATA, HerdrFramedParser, encodeHerdrFrame } from "./adapters/herdr-framed-protocol.ts";
import { parseJson } from "@orca-board/contract";
import {
  CLAUDE, FALLBACK, SHELL, focusTerminal, inputProxyHasFocus, openClaudeScreen, openFallbackScreen, openShellScreen,
  otherInputSince, pasteText, typedInto, withInputBoard, withInputMethod, type InputBoard,
} from "./board-terminal-input-test-fixture.ts";
import { eventually, holdsFor } from "./board-live-terminal-test-fixture.ts";
import { FakeHerdrCore } from "./terminal-screen-stream-core-test-fixture.ts";
import { TerminalInputRecorder, UNMAPPED_CHANNEL } from "./terminal-input-recorder-test-fixture.ts";

/** Runs `act`, then returns what the terminal at `address` received because of it (once it matches `expected`, 2 s at most). */
async function sent(board: InputBoard, address: string, expected: string | RegExp, act: () => Promise<void>): Promise<string> {
  const from = board.recorder.offset(address);
  await act();
  return typedInto(board, address, from, expected, 2_000);
}

const PHYSICAL_KEYS: readonly (readonly [string, string])[] = [
  ["Enter", "\r"], ["ArrowUp", "\x1b[A"], ["ArrowDown", "\x1b[B"], ["ArrowLeft", "\x1b[D"], ["ArrowRight", "\x1b[C"],
  ["Escape", "\x1b"], ["Tab", "\t"], ["Control+c", "\x03"],
];

it("第 2 条：电脑打开普通终端画面，点一下后直接用键盘打字、回车、方向键、Esc、Tab、Ctrl+C、退格、粘贴，终端实时收到对应字节，焦点一直在 terminal-input-proxy", async () => {
  await withInputBoard("desktop", async (board) => {
    const { page } = board;
    await openShellScreen(board, "ti765-desk-ready");
    const mark = board.tap.mark();
    await focusTerminal(board);
    expect(await inputProxyHasFocus(page), "点终端画面后焦点在 terminal-input-proxy").toBe(true);
    expect(await sent(board, SHELL.address, "echo hi", () => page.keyboard.type("echo hi"))).toBe("echo hi");
    for (const [key, bytes] of PHYSICAL_KEYS) {
      expect(await sent(board, SHELL.address, bytes, () => page.keyboard.press(key)), `按 ${key} 送出 ${JSON.stringify(bytes)}`).toBe(bytes);
      expect(await inputProxyHasFocus(page), `按 ${key} 后焦点仍在 terminal-input-proxy`).toBe(true);
    }
    expect(await sent(board, SHELL.address, /^[\x7f\b]$/u, () => page.keyboard.press("Backspace")), "按退格").toMatch(/^[\x7f\b]$/u);
    expect(await sent(board, SHELL.address, "ti765-pasted", () => pasteText(page, "ti765-pasted")), "粘贴的文字原样送到终端").toBe("ti765-pasted");
    expect(otherInputSince(board, mark), "没有发话/按键 RPC，也没有自动输入帧").toEqual([]);
  });
});

it("第 2 条：电脑打开 AI 终端的「终端画面」和对话读不到时的兜底终端画面，点一下后同样能直接用键盘打字回车，字节送到对应的那个终端", async () => {
  await withInputBoard("desktop", async (board) => {
    const { page } = board;
    const mark = board.tap.mark();
    await openClaudeScreen(board, "ti765-desk-claude-ready");
    await focusTerminal(board);
    expect(await sent(board, CLAUDE.address, "claude-desk", () => page.keyboard.type("claude-desk")), "AI 终端画面能打字").toBe("claude-desk");
    expect(await sent(board, CLAUDE.address, "\r", () => page.keyboard.press("Enter")), "AI 终端画面回车").toBe("\r");

    await openFallbackScreen(board, "ti765-desk-fallback-ready");
    await focusTerminal(board);
    expect(await sent(board, FALLBACK.address, "fallback-desk", () => page.keyboard.type("fallback-desk")), "兜底终端画面能打字").toBe("fallback-desk");
    expect(await sent(board, FALLBACK.address, "\x1b[A", () => page.keyboard.press("ArrowUp")), "兜底终端画面方向键").toBe("\x1b[A");

    expect(board.recorder.typedSince(SHELL.address), "没打开的普通终端收不到字").toBe("");
    expect(otherInputSince(board, mark), "没有发话/按键 RPC，也没有自动输入帧").toEqual([]);
  });
});

it("第 2 条：电脑上用中文输入法：选字过程中不往终端送拼音，选定上屏后终端只收到一次选中的字（含全角标点）", async () => {
  await withInputBoard("desktop", async (board) => {
    await openShellScreen(board, "ti765-desk-ime-ready");
    const mark = board.tap.mark();
    await focusTerminal(board);
    await withInputMethod(board.page, async (ime) => {
      for (const [drafts, chosen] of [[["zh", "zhong", "zhongwen"], "中文"], [["dou", "douhao"], "，"]] as const) {
        const from = board.recorder.offset(SHELL.address);
        for (const draft of drafts) await ime.compose(draft);
        expect(await holdsFor(() => board.recorder.typedSince(SHELL.address, from) === "", 400), `选「${chosen}」的过程中不送拼音`).toBe(true);
        expect(await sent(board, SHELL.address, chosen, () => ime.commit(chosen)), `「${chosen}」上屏后只送一次`).toBe(chosen);
      }
    });
    expect(otherInputSince(board, mark), "没有发话/按键 RPC，也没有自动输入帧").toEqual([]);
  });
});

it("第 1、2 条（夹具自检）：记录器从 terminal.attach 回复认出附着通道属于哪个终端，原样记下该通道上 DATA 帧（kind=0）的字节（跨帧拆开的中文也能拼回）；没附着过的通道单独记", async () => {
  const core = await FakeHerdrCore.start(tmpdir(), [SHELL]);
  const recorder = await TerminalInputRecorder.start(core.port);
  const socket = connect(recorder.port, "127.0.0.1");
  try {
    let channel = 0;
    const parser = new HerdrFramedParser({
      onHelloLine: () => {
        const attach = { jsonrpc: "2.0", id: 1, method: "terminal.attach", params: { terminal: SHELL.address, cols: 80, rows: 24 } };
        socket.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, Buffer.from(JSON.stringify(attach), "utf8")));
      },
      onFrame: (frame) => {
        if (frame.channel !== 0) return;
        const reply = FramedAttachResultSchema.safeParse(parseJson(frame.payload.toString("utf8"), FramedRpcMessageSchema).result);
        if (reply.success) channel = reply.data.channel;
      },
      onProtocolError: () => undefined,
    });
    socket.on("data", (chunk: Buffer) => { parser.push(chunk); });
    socket.write('{"jsonrpc":"2.0","id":0,"method":"hello","params":{"framed":true}}\n');
    expect(await eventually(() => channel > 0, 2_000), "附着成功").toBe(true);
    const bytes = Buffer.from("中\x1b[A", "utf8");
    socket.write(encodeHerdrFrame(channel, HERDR_FRAME_DATA, bytes.subarray(0, 2)));
    socket.write(encodeHerdrFrame(channel, HERDR_FRAME_DATA, bytes.subarray(2)));
    socket.write(encodeHerdrFrame(channel + 40, HERDR_FRAME_DATA, Buffer.from("x", "utf8")));
    expect(await eventually(() => recorder.typedSince(UNMAPPED_CHANNEL) === "x", 2_000), "没附着过的通道单独记").toBe(true);
    expect(recorder.typedSince(SHELL.address)).toBe("中\x1b[A");
    expect(recorder.typedSince(SHELL.address, recorder.offset(SHELL.address))).toBe("");
  } finally {
    socket.destroy();
    await recorder.close();
    await core.close();
  }
});
