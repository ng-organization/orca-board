// 验收：测试没给假的 tailscale 时一律当「没装」，真的一次都不被执行；测试自己给的假的照常叫得到。
// 做法：起一次子 vitest（仓库自己的 vitest.config.ts），三份探针一起跑，各用例只看自己那几条的记录和结果。
// 「真的」是辅助文件写的留记录的假程序，见 tailscale-probe-run.acceptance.e2e-helper.ts 的文件头。
//
// 环境里连 PATH 都没有的子进程，系统会默认去 /usr/bin、/bin 找程序，装了 Tailscale 的电脑上那里就是真的。
// 那一例因此不起后台也不起 orca：子进程只报告自己收到的 PATH 和 ORCA_TAILSCALE_APP_BIN，由探针判会落到哪里。
import { afterAll, beforeAll, expect, it } from "vitest";
import { probe, startProbeRun, type ProbeRun, type ProbeRunResult } from "./tailscale-probe-run.acceptance.e2e-helper.ts";

const IN_PROCESS_PROBE = probe(
  'it("in-process-no-path", async () => {',
  '  const { env } = await isolated("in-process-no-path");',
  "  expect(await settledTailscale(await startInProcess(env))).toEqual(NOT_INSTALLED);",
  "});",
  'it("in-process-copied-path", async () => {',
  '  const { env } = await isolated("in-process-copied-path");',
  "  expect(await settledTailscale(await startInProcess({ ...env, PATH: process.env.PATH }))).toEqual(NOT_INSTALLED);",
  "});",
  'it("in-process-fixture-env", async () => {',
  '  const { env } = await isolated("in-process-fixture-env");',
  "  expect(await settledTailscale(await startWithFixtureEnv(env.ORCA_HOME))).toEqual(NOT_INSTALLED);",
  "});",
);

const CHILD_PROCESS_PROBE = probe(
  'it("child-server-entry", async () => {',
  '  const { env } = await isolated("child-server-entry");',
  "  const baseUrl = await startAsChild([kit.serverEntry], { ...env, PATH: process.env.PATH });",
  "  expect(await settledTailscale(baseUrl)).toEqual(NOT_INSTALLED);",
  "});",
  'it("child-orca-serve", async () => {',
  '  const { env } = await isolated("child-orca-serve");',
  '  const baseUrl = await startAsChild([kit.orcaBin, "serve"], { ...env, PATH: process.env.PATH });',
  "  expect(await settledTailscale(baseUrl)).toEqual(NOT_INSTALLED);",
  "});",
  'it("child-orca-tailscale-check", async () => {',
  '  const { env } = await isolated("child-orca-tailscale-check");',
  "  expect((await checkTailscale({ ...env, PATH: process.env.PATH })).installed).toBe(false);",
  "});",
  "",
  "const REPORT_ENV = 'process.stdout.write(JSON.stringify({ path: process.env.PATH ?? null, app: process.env.ORCA_TAILSCALE_APP_BIN ?? null }))';",
  'const MACOS_APP_BIN = "/Applications/Tailscale.app/Contents/MacOS/tailscale";',
  "const isReal = (file) => [kit.realPathBin, kit.realAppBin, MACOS_APP_BIN].includes(existsSync(file) ? realpathSync(file) : file);",
  'it.each(["copied", "empty", "missing", "inherited"])("child-env-%s", async (shape) => {',
  '  const { env, emptyDir } = await isolated("child-env-" + shape);',
  "  const given = { copied: { ...env, PATH: process.env.PATH }, empty: { ...env, PATH: emptyDir }, missing: env, inherited: undefined }[shape];",
  '  const seen = await runForJson(["-e", REPORT_ENV], given);',
  '  expect(seen.app, "ORCA_TAILSCALE_APP_BIN in the child").toEqual(expect.stringMatching(/^\\//));',
  '  expect(isReal(seen.app), "child is pointed at the real program: " + seen.app).toBe(false);',
  '  expect(seen.path, "PATH in the child (without it the system falls back to /usr/bin:/bin)").toEqual(expect.stringMatching(/./));',
  // 按顺序找第一个 tailscale；还没找到就先走到系统目录的，等于会用上电脑里真装着的那个。
  "  const dirs = seen.path.split(delimiter);",
  '  const first = dirs.findIndex((dir) => existsSync(join(dir, "tailscale")));',
  '  const system = dirs.findIndex((dir) => ["/usr/bin", "/bin"].includes(dir));',
  '  expect(first >= 0 && isReal(join(dirs[first], "tailscale")), "first tailscale on the child PATH is the real one: " + seen.path).toBe(false);',
  '  expect(system >= 0 && (first < 0 || first >= system), "child PATH reaches the system directories first: " + seen.path).toBe(false);',
  "});",
);

const OWN_FAKE_PROBE = probe(
  "const callsOf = (fake) => readFileSync(fake.calls, 'utf8').split('\\n').filter((line) => line !== '').length;",
  'const WAYS = ["path-first", "bin-variable", "app-bin-variable", "config-bin"];',
  "async function given(way, name) {",
  "  const fake = writeOwnFake(join(kit.casesDir, name, 'own-fake'));",
  "  const { env, emptyDir } = await isolated(name, way === 'config-bin' ? '[tailscale]\\nbin = ' + JSON.stringify(fake.bin) + '\\n' : '');",
  "  const extra = {",
  '    "path-first": { PATH: fake.dir + delimiter + process.env.PATH },',
  '    "bin-variable": { PATH: process.env.PATH, ORCA_TAILSCALE_BIN: fake.bin },',
  '    "app-bin-variable": { PATH: emptyDir, ORCA_TAILSCALE_APP_BIN: fake.bin },',
  '    "config-bin": { PATH: process.env.PATH },',
  "  }[way];",
  "  return { fake, env: { ...env, ...extra } };",
  "}",
  'it.each(WAYS)("own-fake-server-%s", async (way) => {',
  '  const { fake, env } = await given(way, "own-fake-server-" + way);',
  '  expect((await settledTailscale(await startInProcess(env))).status).toBe("ready");',
  "  expect(callsOf(fake)).toBeGreaterThan(0);",
  "});",
  'it.each(WAYS)("own-fake-command-%s", async (way) => {',
  '  const { fake, env } = await given(way, "own-fake-command-" + way);',
  '  expect(await checkTailscale(env)).toMatchObject({ installed: true, running: true });',
  "  expect(callsOf(fake)).toBeGreaterThan(0);",
  "});",
  'it("own-empty-path-server", async () => {',
  '  const { env, emptyDir } = await isolated("own-empty-path-server");',
  "  expect(await settledTailscale(await startInProcess({ ...env, PATH: emptyDir }))).toEqual(NOT_INSTALLED);",
  "});",
  'it("own-empty-path-command", async () => {',
  '  const { env, emptyDir } = await isolated("own-empty-path-command");',
  "  expect((await checkTailscale({ ...env, PATH: emptyDir })).installed).toBe(false);",
  "});",
);

let run: ProbeRun;

beforeAll(() => {
  run = startProbeRun({
    "in-process.e2e.test.ts": IN_PROCESS_PROBE,
    "child-process.e2e.test.ts": CHILD_PROCESS_PROBE,
    "own-fake.e2e.test.ts": OWN_FAKE_PROBE,
  });
});

afterAll(() => run.dispose());

/** 一条探针的结论：把真的执行了几次、自己过没过、没过的话为什么。 */
function verdictOf(result: ProbeRunResult, title: string): unknown {
  return { realCalls: result.realCalls.filter((line) => line.includes(`/cases/${title}/`)), ...result.testOf(title) };
}

const UNTOUCHED_AND_PASSED = { realCalls: [], status: "passed", failure: "" };

it.each([
  { how: "环境里不写 PATH", title: "in-process-no-path" },
  { how: "环境写了 PATH: process.env.PATH", title: "in-process-copied-path" },
  { how: "照公用夹具只写死 ORCA_HOME 和 ORCA_PORT", title: "in-process-fixture-env" },
])("标准 1：测试进程里直接起后台、没给假的，$how：真的没被执行，后台报没装", async ({ title }) => {
  expect(verdictOf(await run.result, title)).toEqual(UNTOUCHED_AND_PASSED);
});

it.each([
  { how: "后台入口", title: "child-server-entry" },
  { how: "orca serve 再起的后台", title: "child-orca-serve" },
  { how: "orca tailscale check", title: "child-orca-tailscale-check" },
])("标准 2：子进程的环境只抄了 PATH，$how：真的没被执行，当没装", async ({ title }) => {
  expect(verdictOf(await run.result, title)).toEqual(UNTOUCHED_AND_PASSED);
});

it.each([
  { how: "环境只抄了 PATH", title: "child-env-copied" },
  { how: "PATH 指到空目录", title: "child-env-empty" },
  { how: "连 PATH 都没有", title: "child-env-missing" },
  { how: "没另给环境", title: "child-env-inherited" },
])("标准 5：子进程（$how）收到的 ORCA_TAILSCALE_APP_BIN 是替身，按收到的 PATH 找不到真的", async ({ title }) => {
  expect(verdictOf(await run.result, title)).toEqual(UNTOUCHED_AND_PASSED);
});

it.each([
  { how: "放在 PATH 最前", way: "path-first" },
  { how: "ORCA_TAILSCALE_BIN", way: "bin-variable" },
  { how: "ORCA_TAILSCALE_APP_BIN", way: "app-bin-variable" },
  { how: "[tailscale].bin", way: "config-bin" },
])("标准 4：测试自己给的假的，用 $how 给，后台和 orca 命令都叫得到", async ({ way }) => {
  const result = await run.result;
  expect(verdictOf(result, `own-fake-server-${way}`)).toEqual(UNTOUCHED_AND_PASSED);
  expect(verdictOf(result, `own-fake-command-${way}`)).toEqual(UNTOUCHED_AND_PASSED);
});

it("标准 4：PATH 指到空目录时，后台和 orca 命令仍然当没装", async () => {
  const result = await run.result;
  expect(verdictOf(result, "own-empty-path-server")).toEqual(UNTOUCHED_AND_PASSED);
  expect(verdictOf(result, "own-empty-path-command")).toEqual(UNTOUCHED_AND_PASSED);
});

it("标准 1、2、4：没人碰真的时整次运行判通过，真的从头到尾一次都没被执行", async () => {
  const { code, output, realCalls } = await run.result;
  expect(realCalls).toEqual([]);
  expect(code, output).toBe(0);
});
