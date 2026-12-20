// #978 验收预写（验收标准 1：字节级透明透传，经 orca setup 装好的包装命令）：同一份原状态栏命令，包装前（settings.json 原命令）与
// 包装后（orca setup 写进 settings.json 的 <binDir>/orca-claude-statusline 命令）按 Claude Code 的跑法各跑一次——同一 stdin、
// 同一 COLUMNS / LINES / TERM、同一工作目录——stdout / stderr 原始字节与退出码必须一字不差；删掉状态文件或删掉安装根之后照样一字不差。
// 全部跑在 setup-doctor.integration-helper.ts 的一次性隔离安装里（ORCA_HOME + ORCA_ISOLATED_RUN=1），共用桩见 statusline-world.integration-helper.ts。
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { disposeWorlds, findCheck, isPass } from "../testing/setup-doctor.integration-helper.ts";
import {
  SETUP_CHECK_ID, byteView, createStatuslineWorld, managedCommand, runSetup, runStatusCommand, statusPayload, useRealNode, writeSettings, type StatuslineWorld,
} from "./statusline-world.integration-helper.ts";

afterEach(disposeWorlds);

/** 装好包装命令并换上真 Node，返回 settings.json 里的包装命令。 */
async function wrap(w: StatuslineWorld, command: string): Promise<string> {
  await writeSettings(w, { statusLine: { type: "command", command, padding: 1 } });
  const setup = await runSetup(w);
  expect(isPass(findCheck(setup.doc, SETUP_CHECK_ID)?.status ?? "missing"), setup.run.stdout).toBe(true);
  await useRealNode(w);
  const managed = await managedCommand(w);
  expect(managed).not.toBe(command);
  return managed;
}

const CASES = [
  {
    label: "~ 家目录、管道与单双引号",
    code: 0,
    command: String.raw`cat ~/statusline/note.txt | tr 'a-z' 'A-Z' | sed 's/^/[home] /'; printf '%s|%s\n' "it's \"dq\" \$KEEP" 'sq '\''inner'\'' end'`,
  },
  {
    label: "bash [[ ]] 与 COLUMNS / LINES / TERM 透传",
    code: 0,
    command: String.raw`if [[ "$COLUMNS" -gt 100 && -n "$LINES" && "$TERM" == xterm* ]]; then printf 'wide cols=%s lines=%s term=%s\n' "$COLUMNS" "$LINES" "$TERM"; else echo narrow; fi`,
  },
  { label: "相对路径脚本与 stdin 全量回显", code: 0, command: String.raw`./scripts/status.sh "a b" 'c'"'"'d'; cat` },
  {
    label: "多行、ANSI 颜色与 OSC 8 超链接（结尾不带换行）",
    code: 0,
    command: String.raw`printf '\033[1;31mred\033[0m \033[38;5;208morange\033[0m\n'; printf '\033]8;;https://example.com/q?a=1&b=2\033\\link\033]8;;\033\\\n'; printf 'L1\nL2\n\n  L4 tail  '`,
  },
  { label: "只读一点 stdin 后以非 0 退出码退出并写 stderr", code: 7, command: String.raw`head -c 16; echo; echo "to-err" >&2; exit 7` },
];

it.each(CASES)("AC1 字节级透明透传：$label —— 包装前后 stdout / stderr / 退出码一字不差", async ({ command, code }) => {
  const w = await createStatuslineWorld();
  const managed = await wrap(w, command);
  const stdin = statusPayload();
  const before = runStatusCommand(w, command, stdin);
  expect(before.code).toBe(code);
  const after = runStatusCommand(w, managed, stdin);
  expect(byteView(after)).toEqual(byteView(before));
  expect(existsSync(w.quotaFile), "包装后走的是桥接正常分支（本次 stdin 已转存），不是兜底").toBe(true);
});

it("AC1 字节级透明透传：stdin 含中文与表情、超过 4 MiB 解析上限时，原命令收到的 stdin 仍一字不差", async () => {
  const w = await createStatuslineWorld();
  const managed = await wrap(w, "cat");
  const stdin = statusPayload("é\u{1f600}".repeat(900 * 1024));
  expect(stdin.length).toBeGreaterThan(5 * 1024 * 1024);
  const before = runStatusCommand(w, "cat", stdin);
  expect(before.stdout.equals(stdin)).toBe(true);
  expect(byteView(runStatusCommand(w, managed, stdin))).toEqual(byteView(before));
});

const KITCHEN_SINK = String.raw`printf '%s|%s\n' "it's \"dq\"" 'sq '\''x'\'''; head -c 24; echo; printf '\033[32mok\033[0m\n'; echo warn-line >&2; exit 3`;

it.each([
  { label: "删掉状态文件", breakIt: (w: StatuslineWorld): Promise<void> => rm(w.stateFile) },
  { label: "删掉安装根（current/ 缺失）", breakIt: (w: StatuslineWorld): Promise<void> => rm(w.sb.installRoot, { recursive: true, force: true }) },
])("AC1 $label 后调用包装命令，输出仍与原命令逐字节一致", async ({ breakIt }) => {
  const w = await createStatuslineWorld();
  const managed = await wrap(w, KITCHEN_SINK);
  expect(existsSync(w.stateFile)).toBe(true);
  await breakIt(w);
  const stdin = statusPayload();
  const before = runStatusCommand(w, KITCHEN_SINK, stdin);
  expect(before.code).toBe(3);
  expect(byteView(runStatusCommand(w, managed, stdin))).toEqual(byteView(before));
});
