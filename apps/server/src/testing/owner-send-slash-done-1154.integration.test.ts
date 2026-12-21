import { expect, it } from "vitest";
import { dangerousInputs, pastedTexts, promptText, typedBeforeFirstPaste, type TerminalInput } from "../owner-send-slash-command-test-fixture.ts";
import { HERDR_CORE_STATE_MEANINGS, withDoneEnv, type DoneEnv, type HerdrCoreState } from "./owner-send-slash-done-1154-test-fixture.ts";

// #1154 验收测试：看板发 `/compact <说明>`，Claude Code 终端处在 herdr-core 真实会报的各种状态时，终端收到的是什么。
// 只看外面看得到的：交办人发话接口 `POST /api/agents/<id>/messages`（带上交办人在看板上看到的状态 expectedStatus），
// 和假 herdr-core 送进终端的东西。herdr-core 状态值全集和含义见夹具里的 HERDR_CORE_STATE_MEANINGS：
// - idle：停在输入框等输入，没有刚答完的一轮（如刚启动）；看板显示「空着」。
// - done：答完一轮、停在输入框等输入——Claude Code 答完一轮后报的就是它；这一轮交办人没看过，看板显示「有新回复」(new_reply)，看过显示「空着」(idle)。
// - working：正在干活；blocked：弹窗等交办人（批准 / 回答 / 登录），看板显示「等你」(waiting)；error：出错。
// idle 和 done 都是「Claude Code 在等输入」，斜杠命令都要逐字键入；working、blocked、error 不逐字键入。
//
// 假终端照真 herdr-core 的行为（细节见夹具开头）：`terminal.send` 带 `if` 时只有状态「正好等于」它才送（`hc send --help`），
// 否则报 status_mismatch、一个字也不送；`terminal.keys` 只认单个可打印字符或命名键（`backspace` `space` `enter` ……）。
// 判法：把终端收到的东西按到达顺序拼起来，粘贴段展开，得到「输入框里最后是什么、在哪里回车」。

const NOTE = "保留关于架构决定的要点，不要丢掉细节";
const COMPACT = `/compact ${NOTE}`;
const TYPED_PREFIX = "/compact ";

function report(env: DoneEnv): string {
  return `终端收到（按到达顺序）：${JSON.stringify(env.inputs())}；herdr-core 因 if 拒掉的送字：${JSON.stringify(env.refusedSends())}`;
}

/** 逐字键入的每一下：可打印字符原样，`space` 是空格，`enter` 是回车，退格（`backspace` 键或 0x7f / 0x08 字节）记为 "\b"。 */
function strokes(inputs: readonly TerminalInput[]): readonly string[] {
  const named: Readonly<Record<string, string>> = { space: " ", enter: "\r", return: "\r", backspace: "\b", "\u007f": "\b", "\b": "\b" };
  return inputs.flatMap((input) => {
    if (input.via === "paste") return [];
    const pressed = input.via === "keys" ? input.keys : Array.from(input.bytes);
    return pressed.map((key) => named[key.toLowerCase()] ?? key);
  });
}

/** 只有逐字键入（没有粘贴）时，输入框最后剩下的字：退格删掉前一个字。 */
function boxAfterTyping(inputs: readonly TerminalInput[]): string {
  return strokes(inputs).reduce((box, stroke) => (stroke === "\b" ? box.slice(0, -1) : box + stroke), "");
}

function backspaceCount(inputs: readonly TerminalInput[]): number {
  return strokes(inputs).filter((stroke) => stroke === "\b").length;
}

/** 斜杠命令逐字键入、不进整段粘贴；整句话最后完整送到并回车一次；没按危险控制键、没有被 herdr-core 拒掉的调用。 */
function expectTypedCommand(env: DoneEnv, command: string, text: string): void {
  const inputs = env.inputs();
  expect(env.refusedSends(), `不应有被 herdr-core 拒掉的送字。${report(env)}`).toEqual([]);
  expect(pastedTexts(inputs).filter((pasted) => pasted.includes(command)), `${command} 不能出现在整段粘贴里。${report(env)}`).toEqual([]);
  expect(typedBeforeFirstPaste(inputs).startsWith(command), `${command} 应先逐字键入。${report(env)}`).toBe(true);
  expect(promptText(inputs), `命令和说明都要送到，最后回车一次。${report(env)}`).toBe(`${text}\r`);
  expect(dangerousInputs(inputs), report(env)).toEqual([]);
  expect(env.refusedKeys(), "herdr-core 不认的按键调用").toEqual([]);
}

/** 看板上看到 `board` 后（`read` 为真时先标成已读），像看板输入框那样先取一次命令列表。 */
async function openComposer(env: DoneEnv, board: string, read = false): Promise<void> {
  if (read) await env.markRead();
  await env.waitForBoardStatus(board);
  expect((await env.listCommands()).status, "假 Claude Code 的命令列表应探测成功").toBe(200);
}

interface WaitingForInput {
  readonly label: string;
  readonly state: HerdrCoreState;
  readonly read: boolean;
  readonly board: string;
}

const WAITING_FOR_INPUT: readonly WaitingForInput[] = [
  { label: "done（Claude 刚答完一轮、交办人还没看，看板显示 new_reply）", state: "done", read: false, board: "new_reply" },
  { label: "done（这一轮交办人已看过，看板显示 idle）", state: "done", read: true, board: "idle" },
  { label: "idle（照旧）", state: "idle", read: false, board: "idle" },
];

it.each(WAITING_FOR_INPUT)("#1154 验收 1：终端状态 $label 时发 /compact <说明>——/compact 逐字键入，说明随后完整送达并回车", async ({ state, read, board }) => {
  await withDoneEnv(state, async (env) => {
    await openComposer(env, board, read);
    const reply = await env.send(COMPACT, board);
    expect(reply.status, `发话应成功：${reply.body}。${report(env)}`).toBe(200);
    await env.waitForSubmit();
    expectTypedCommand(env, "/compact", COMPACT);
  });
});

it("#1154 验收 1：终端状态 done 时发无参数命令 /clear——逐字键入 / c l e a r 再回车，不走整段粘贴", async () => {
  await withDoneEnv("done", async (env) => {
    await openComposer(env, "new_reply");
    const reply = await env.send("/clear", "new_reply");
    expect(reply.status, `发话应成功：${reply.body}。${report(env)}`).toBe(200);
    await env.waitForSubmit();
    expect(env.inputs().filter((input) => input.via === "paste"), `不能走整段粘贴。${report(env)}`).toEqual([]);
    expectTypedCommand(env, "/clear", "/clear");
  });
});

it("#1154 验收 2：终端状态 working（正在干活）时发 /compact <说明>——不逐字键入，照旧整段粘贴原话", async () => {
  await withDoneEnv("working", async (env) => {
    await openComposer(env, "working");
    const reply = await env.send(COMPACT, "working");
    expect(reply.status, `发话应成功（排队）：${reply.body}。${report(env)}`).toBe(200);
    expect(env.inputs(), `只能有一次整段粘贴、内容是原话，不能按任何键。${report(env)}`).toEqual([{ via: "paste", text: COMPACT }]);
  });
});

it.each([
  { state: "blocked", board: "waiting" },
  { state: "error", board: "error" },
] as const)("#1154 验收 2：终端状态 $state 时发 /compact <说明>——不收，终端一个键、一个字都收不到", async ({ state, board }) => {
  await withDoneEnv(state, async (env) => {
    await openComposer(env, board);
    for (const expectedStatus of ["idle", "new_reply", "working"]) {
      const reply = await env.send(COMPACT, expectedStatus);
      expect(reply.status, `状态 ${state} 时不该收（expectedStatus=${expectedStatus}）：${reply.body}`).not.toBe(200);
    }
    expect(env.inputs(), report(env)).toEqual([]);
  });
});

it("#1154 验收 3（清理已键入前缀）：done 时 /compact 已键入、送说明失败且仍是 done——按退格把已键入的「/compact 」正好清干净，与 idle 一致", async () => {
  await withDoneEnv("done", async (env) => {
    await openComposer(env, "new_reply");
    env.failNextPaste(() => Promise.resolve());
    const reply = await env.send(COMPACT, "new_reply");
    expect(reply.status, `送说明失败，发话应报错：${reply.body}`).not.toBe(200);
    const inputs = env.inputs();
    expect(env.refusedSends(), `不应有被 herdr-core 拒掉的送字。${report(env)}`).toEqual([]);
    expect(typedBeforeFirstPaste(inputs).startsWith(TYPED_PREFIX), `应先逐字键入「/compact 」。${report(env)}`).toBe(true);
    expect(pastedTexts(inputs), report(env)).toEqual([]);
    expect(backspaceCount(inputs), `退格次数应正好等于已键入的字数。${report(env)}`).toBe(TYPED_PREFIX.length);
    expect(boxAfterTyping(inputs), `输入框应被清空。${report(env)}`).toBe("");
    expect(env.refusedKeys(), "herdr-core 不认的按键调用").toEqual([]);
  });
});

it.each([
  { to: "working", board: "working" },
  { to: "blocked", board: "waiting" },
] as const)("#1154 验收 3（清理已键入前缀）：done 时 /compact 已键入、送说明失败时状态已变成 $to——一个退格也不按", async ({ to, board }) => {
  await withDoneEnv("done", async (env) => {
    await openComposer(env, "new_reply");
    env.failNextPaste(async () => {
      env.setState(to);
      await env.waitForBoardStatus(board);
    });
    const reply = await env.send(COMPACT, "new_reply");
    expect(reply.status, `送说明失败，发话应报错：${reply.body}`).not.toBe(200);
    const inputs = env.inputs();
    expect(typedBeforeFirstPaste(inputs), `应已逐字键入「/compact 」，之后再没按别的键。${report(env)}`).toBe(TYPED_PREFIX);
    expect(backspaceCount(inputs), `状态已是 ${to}，不能按退格。${report(env)}`).toBe(0);
    expect(boxAfterTyping(inputs), report(env)).toBe(TYPED_PREFIX);
  });
});

it("#1154 验收 3（键入前复查）：done 时发 /compact <说明>、取命令列表期间状态变成 working——不按任何键", async () => {
  await withDoneEnv("done", async (env) => {
    await env.waitForBoardStatus("new_reply");
    env.beforeNextProbeAnswer(async () => {
      env.setState("working");
      await env.waitForBoardStatus("working");
    });
    await env.send(COMPACT, "new_reply");
    expect(env.inputs().filter((input) => input.via !== "paste"), `状态已是 working，不能逐字键入。${report(env)}`).toEqual([]);
    expect(env.refusedKeys(), "herdr-core 不认的按键调用").toEqual([]);
  });
});

it("#1154：本文件覆盖的终端状态正是 herdr-core 会报的全部取值", () => {
  const covered = new Set<HerdrCoreState>([...WAITING_FOR_INPUT.map((c) => c.state), "working", "blocked", "error"]);
  expect([...covered].sort()).toEqual(Object.keys(HERDR_CORE_STATE_MEANINGS).sort());
});
