import { expect, it } from "vitest";
import {
  AIS,
  dangerousInputs,
  pastedTexts,
  promptText,
  typedBeforeFirstPaste,
  withSendEnv,
  type AiSpec,
  type SendEnv,
  type TerminalInput,
} from "./owner-send-slash-command-test-fixture.ts";

// #1027 验收测试：看板发 `/` 开头的话，AI 那边的终端收到的是什么。
// 只看外面看得到的：交办人发话接口 `POST /api/agents/<id>/messages`（发之前像看板输入框那样先调一次
// `GET /api/agents/<id>/slash-commands`，输入 `/` 时看板就会去取），和假 herdr-core 收到、送进终端的东西。
//
// 假终端接受的 RPC 约定（照真 herdr-core / `hc` 实测的行为）：
// - `terminal.send {terminal, text, if?}`：整段粘贴，终端收到 ESC[200~ + text + ESC[201~ + 回车（和 `hc send` 一样）。
// - `terminal.keys {terminal, keys}`：逐个按键。每个键只能是单个可打印 ASCII 字符（如 `/` `c`）或命名键
//   （`space` `enter` `tab` `esc` `up` `f5` `ctrl+c` `alt+x` ……）；多字符串（如 `/compact`）或中文（如 `保`）
//   会让整次调用报 `unknown key "…"`，一个键都不按。一次调完还是拆成多次调都行。
// - `terminal.attach` 通道上的输入帧：原样写进终端的字节，等同逐字键入（不带 ESC[200~ 的部分不算粘贴）。
// - `machine.exec`：Claude Code 命令列表探测（stdin 上的 initialize 请求）回 compact、clear、grilling 三条；
//   在 claude-probe-broken 的工作目录里、或探测的不是 `claude` 时，探测退出码 1（探测失败）。
//
// 判法：把终端收到的东西按到达顺序拼起来，粘贴段展开，得到「输入框里最后是什么、在哪里回车」。

const COMPACT_NOTE = "保留关于架构决定的要点，不要丢掉细节";
const SHORT_COMPACT = "/compact 保留要点";

function report(inputs: readonly TerminalInput[]): string {
  return `终端收到（按到达顺序）：${JSON.stringify(inputs)}`;
}

/** 发一句话，等它在终端里回车提交，返回这句话送进终端的全部内容。 */
async function sendAndWait(env: SendEnv, ai: AiSpec, text: string): Promise<readonly TerminalInput[]> {
  const from = env.inputs(ai).length;
  await env.send(ai, text);
  return env.waitForSubmit(ai, from);
}

/** 照旧整段粘贴时终端收到的全部内容：只有一次 `terminal.send`，内容就是原话；没有任何按键、没有原始字节。 */
function pastedAsIs(text: string): readonly TerminalInput[] {
  return [{ via: "paste", text }];
}

function expectNoDangerousKeys(env: SendEnv, ai: AiSpec, inputs: readonly TerminalInput[]): void {
  expect(dangerousInputs(inputs), report(inputs)).toEqual([]);
  expect(env.rejectedKeys(ai), "herdr-core 不认的按键调用").toEqual([]);
}

it("#1027 验收 1：Claude Code 认得的带说明命令 /compact——命令逐字键入、不整段粘贴，说明随后完整送达并回车", async () => {
  await withSendEnv(async (env) => {
    expect((await env.listCommands(AIS.claude)).status, "假 Claude Code 的命令列表应探测成功").toBe(200);
    const text = `/compact ${COMPACT_NOTE}`;
    const inputs = await sendAndWait(env, AIS.claude, text);
    expect(pastedTexts(inputs).filter((pasted) => pasted.includes("/compact")), `/compact 不能出现在整段粘贴里。${report(inputs)}`).toEqual([]);
    expect(typedBeforeFirstPaste(inputs).startsWith("/compact"), `/compact 应先逐字键入。${report(inputs)}`).toBe(true);
    expect(promptText(inputs), `命令、空格和说明都要送到，最后回车一次。${report(inputs)}`).toBe(`${text}\r`);
    expectNoDangerousKeys(env, AIS.claude, inputs);
  });
});

it("#1027 验收 1（按键序列）：走 terminal.keys 时依次按 / c o m p a c t，不按危险控制键", async () => {
  await withSendEnv(async (env) => {
    await env.listCommands(AIS.claude);
    const inputs = await sendAndWait(env, AIS.claude, `/compact ${COMPACT_NOTE}`);
    const typed = inputs.filter((input) => input.via !== "paste");
    expect(typed.length, `应有逐字键入（terminal.keys 或终端原始字节）。${report(inputs)}`).toBeGreaterThan(0);
    const keys = inputs.flatMap((input) => (input.via === "keys" ? input.keys : []));
    const raw = inputs.flatMap((input) => (input.via === "raw" ? [input.bytes] : [])).join("");
    expect(keys.length === 0 ? raw.slice(0, 8) : keys.slice(0, 8).join(""), report(inputs)).toBe("/compact");
    expect(keys.slice(0, 8).every((key) => key.length === 1), `每个键是单个字符。${report(inputs)}`).toBe(true);
    expectNoDangerousKeys(env, AIS.claude, inputs);
  });
});

it("#1027 验收 2：Claude Code 认得的无参数命令 /clear——逐字键入 / c l e a r 后回车，terminal.send 0 次", async () => {
  await withSendEnv(async (env) => {
    expect((await env.listCommands(AIS.claude)).status).toBe(200);
    const inputs = await sendAndWait(env, AIS.claude, "/clear");
    expect(inputs.filter((input) => input.via === "paste"), `不能走整段粘贴。${report(inputs)}`).toEqual([]);
    expect(pastedTexts(inputs), report(inputs)).toEqual([]);
    expect(promptText(inputs), `应逐字键入 /clear 再回车。${report(inputs)}`).toBe("/clear\r");
    expectNoDangerousKeys(env, AIS.claude, inputs);
  });
});

it("#1027 验收 3：普通的话照旧整段粘贴，原文不变，不按任何键", async () => {
  await withSendEnv(async (env) => {
    await env.listCommands(AIS.claude);
    const text = "请帮我检查这个函数";
    expect(await sendAndWait(env, AIS.claude, text)).toEqual(pastedAsIs(text));
  });
});

it("#1027 验收 4：以 / 开头的文件路径和 Claude Code 不认得的命令，照旧整段粘贴，原文不变，不按任何键", async () => {
  await withSendEnv(async (env) => {
    expect((await env.listCommands(AIS.claude)).status).toBe(200);
    for (const text of ["/Users/example/src/app.ts", "/home/example/notes.md 看看这个文件", "/unknown-cmd 参数"]) {
      expect(await sendAndWait(env, AIS.claude, text)).toEqual(pastedAsIs(text));
    }
  });
});

it("#1027 验收 5：agy 还没有命令列表时发 /compact 保留要点，照旧整段粘贴", async () => {
  await withSendEnv(async (env) => {
    await env.listCommands(AIS.agy);
    expect(await sendAndWait(env, AIS.agy, SHORT_COMPACT)).toEqual(pastedAsIs(SHORT_COMPACT));
  });
});

it("#1027 验收 5：codex 还没有命令列表时发 /compact 保留要点，照旧整段粘贴", async () => {
  await withSendEnv(async (env) => {
    await env.listCommands(AIS.codex);
    expect(await sendAndWait(env, AIS.codex, SHORT_COMPACT)).toEqual(pastedAsIs(SHORT_COMPACT));
  });
});

it("#1027 验收 5：Claude Code 命令列表探测失败时发 /compact 保留要点、/clear，照旧整段粘贴", async () => {
  await withSendEnv(async (env) => {
    expect((await env.listCommands(AIS.claudeProbeBroken)).status, "探测应失败").not.toBe(200);
    for (const text of [SHORT_COMPACT, "/clear"]) {
      expect(await sendAndWait(env, AIS.claudeProbeBroken, text)).toEqual(pastedAsIs(text));
    }
  });
});

it("#1027 验收 6：说明里写着按键名（ctrl+c、esc、alt+x、shift+tab）也只当字送进去，发话不按任何危险控制键", async () => {
  await withSendEnv(async (env) => {
    await env.listCommands(AIS.claude);
    const command = "/compact 别按 ctrl+c esc alt+x shift+tab enter，这些只是说明里的字";
    const commandInputs = await sendAndWait(env, AIS.claude, command);
    expect(promptText(commandInputs), report(commandInputs)).toBe(`${command}\r`);
    expectNoDangerousKeys(env, AIS.claude, commandInputs);
    const plain = "ctrl+c esc alt+x";
    expect(await sendAndWait(env, AIS.claude, plain)).toEqual(pastedAsIs(plain));
    expectNoDangerousKeys(env, AIS.claude, env.inputs(AIS.claude));
  });
});
