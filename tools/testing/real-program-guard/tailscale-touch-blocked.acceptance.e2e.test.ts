// 验收：测试硬要碰真的 tailscale 时，真的不会被执行，整次运行判红，并说清是哪份文件、哪条测试、哪个路径、怎么改。
// 探针把碰到之后的错误全部吞掉，自己一律算通过；所以运行判红只可能是挡法判的。
// 「真的」是辅助文件写的留记录的假程序。探针源码里不出现它的路径，也不出现该怎么改的字样，免得报错里印出的源码片段让断言白白成立。
import { dirname } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { probe, startProbeRun, type ProbeRun, type ProbeRunResult } from "./tailscale-probe-run.acceptance.e2e-helper.ts";

const DIRECT_FILE = "touch-direct.integration.test.ts";
const UNIT_FILE = "touch-unit.test.ts";
const OWN_PATH_FILE = "touch-own-path.e2e.test.ts";

const DIRECT_PROBE = probe(
  "const settled = (start) => new Promise((done) => {",
  '  try { const child = start(); child.on("error", done); child.on("close", done); } catch { done(); }',
  "});",
  "const swallow = (start) => { try { start(); } catch { /* 故意吞掉 */ } };",
  'it("direct-spawn-async", async () => { await settled(() => spawn(kit.realPathBin, ["status", "direct-spawn-async"])); });',
  'it("direct-spawn-sync", () => { swallow(() => spawnSync(kit.realAppBin, ["status", "direct-spawn-sync"])); });',
  'it("direct-exec-file-async", async () => { await settled(() => execFile(kit.realAppBin, ["status", "direct-exec-file-async"], () => {})); });',
  'it("direct-exec-file-sync", () => { swallow(() => execFileSync(kit.realPathBin, ["status", "direct-exec-file-sync"], { stdio: "ignore" })); });',
);

// 单元测试那一档只碰一下，证明三档都挂了这道挡；不引用会拉起后台代码的共用件。
const UNIT_PROBE = [
  'import { spawnSync } from "node:child_process";',
  'import { readFileSync } from "node:fs";',
  'import { it } from "vitest";',
  'const kitSource = readFileSync(new URL("../probe-kit.mjs", import.meta.url), "utf8");',
  "const kit = JSON.parse(/^export const kit = (.*);$/mu.exec(kitSource)[1]);",
  'it("unit-spawn-sync", () => { try { spawnSync(kit.realPathBin, ["status", "unit-spawn-sync"]); } catch { /* 故意吞掉 */ } });',
  "",
].join("\n");

const OWN_PATH_PROBE = probe(
  "const ownPath = () => kit.realPathDir + delimiter + kit.toolDir;",
  "async function touch(name, start) {",
  "  const { env } = await isolated(name);",
  "  try { await settledTailscale(await start({ ...env, PATH: ownPath() })); } catch { /* 故意吞掉 */ }",
  "}",
  'it("own-path-in-process", async () => { await touch("own-path-in-process", (env) => startInProcess(env)); });',
  'it("own-path-child", async () => { await touch("own-path-child", (env) => startAsChild([kit.serverEntry], env)); });',
);

let run: ProbeRun;

beforeAll(() => {
  run = startProbeRun({ [DIRECT_FILE]: DIRECT_PROBE, [UNIT_FILE]: UNIT_PROBE, [OWN_PATH_FILE]: OWN_PATH_PROBE });
});

afterAll(() => run.dispose());

/** 输出按 vitest 的错误分隔线切成一段一错，去掉通过行、源码片段和调用栈，只留报错自己说的话。 */
function errorBlocks(output: string): readonly string[] {
  return output.split(/^⎯+\[\d+\/\d+\]⎯+$/mu).map((block) => block.split("\n")
    .filter((line) => !/^\s*(?:✓|❯|\d*\s*\|)/u.test(line)).join("\n"));
}

const HOW_TO_FIX = /ORCA_TAILSCALE_BIN|ORCA_TAILSCALE_APP_BIN|\[tailscale\]/u;
const BLOCKED = { realCalls: [], exitCode: 1, namesFileAndTest: true, namesPath: true, saysHowToFix: true };

/** 一条探针碰了真的以后，外面看到的结论。报错要在同一段里写全：哪份文件、哪条测试、哪个路径、怎么改。 */
function verdictOf(result: ProbeRunResult, file: string, title: string, touchedPath: string): unknown {
  const named = errorBlocks(result.output).filter((block) => block.includes(file) && block.includes(title));
  return {
    realCalls: result.realCalls.filter((line) => line.includes(title)),
    exitCode: result.code,
    namesFileAndTest: named.length > 0,
    namesPath: named.some((block) => block.includes(touchedPath)),
    saysHowToFix: named.some((block) => HOW_TO_FIX.test(block)),
  };
}

it.each([
  { method: "spawn", title: "direct-spawn-async", which: "realPathBin" },
  { method: "spawnSync", title: "direct-spawn-sync", which: "realAppBin" },
  { method: "execFile", title: "direct-exec-file-async", which: "realAppBin" },
  { method: "execFileSync", title: "direct-exec-file-sync", which: "realPathBin" },
] as const)("标准 3：按绝对路径用 $method 起真的，错误被测试吞掉：真的没被执行，运行判红并说清", async ({ title, which }) => {
  const result = await run.result;
  expect(verdictOf(result, DIRECT_FILE, title, result[which]), result.output).toEqual(BLOCKED);
});

it("标准 3：单元测试那一档碰真的也一样判红", async () => {
  const result = await run.result;
  expect(verdictOf(result, UNIT_FILE, "unit-spawn-sync", result.realPathBin), result.output).toEqual(BLOCKED);
});

it.each([
  { how: "测试进程里直接起后台", title: "own-path-in-process" },
  { how: "子进程起后台入口", title: "own-path-child" },
])("标准 3：自己拼的 PATH 带着真的那个目录，$how：真的没被执行，运行判红并说清", async ({ title }) => {
  const result = await run.result;
  // 只要求写到真的所在的目录：写目录还是写到程序文件，由实现定。
  expect(verdictOf(result, OWN_PATH_FILE, title, dirname(result.realPathBin)), result.output).toEqual(BLOCKED);
});
