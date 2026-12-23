import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { listSourceFiles } from "./board-mobile-quote-ready-ast-test-fixture.ts";
import {
  SHARED_FIXTURE_EXEMPTIONS, scanSharedFixtureUsage, type SharedFixtureExemption, type SharedFixtureProblem, type SharedFixtureRule,
} from "./shared-fixture-usage-test-fixture.ts";

// #1264 标准 2：apps/server/src 的测试和夹具不自己打包看板、不自起或关掉浏览器、不自造假内核，一律用共享夹具。
// 扫的是整个目录，没有「已迁移」清单，新加的文件自动管到；例外逐个登记并写理由，用不上的例外要报错。
//
// 被测接口（shared-fixture-usage-test-fixture.ts，由实现的人写）：
// - scanSharedFixtureUsage(sources, exemptions)：sources 是 { file, src } 列表，file 是相对 apps/server/src 的路径。
//   纯函数，自己不读盘（读盘在本文件里，每个文件只读一次），跟进本地辅助也只在 sources 里找。
//   语法树一律复用 board-mobile-quote-ready-ast-test-fixture.ts，不另写分词。
// - 返回 { file, line, rule, message }；message 写明该改用哪个共享夹具（非 .test.ts 文件里不许写中文）。
// - rule 四种：第三类拆成两条，登记了「能用帧协议」的文件，照样不许内联假 hc 脚本。
//   board-bundle    用 vite 打包看板
//   own-browser     自起浏览器，或关掉共享浏览器
//   fake-hc-script  内联写 node 的假 hc / hc-relay 脚本（按脚本正文认，别家命令的假脚本不算）
//   herdr-protocol  自建带连接处理的 node:net 服务、手写 9 字节帧头、直接引入 HerdrFramedParser / encodeHerdrFrame
// - 例外 { file, rule, reason } 只放行那个文件的那一条；对不上任何现存写法的例外报成 rule: "stale-exemption"。

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
// 这两份守卫自己的样本就是违规写法，不扫。
const GUARDS_WITH_SAMPLES: readonly string[] = ["testing/shared-fixture-usage-guard.test.ts", "testing/atomic-probe-file-guard.test.ts"];
const NEW_FILE = "board-brand-new.e2e.test.ts";
const REPLACEMENTS: Readonly<Record<SharedFixtureRule, readonly string[]>> = {
  "board-bundle": ["resolvePrebuiltBoardDist", "board-browser-test-fixture.ts"],
  "own-browser": ["withBoardBrowserContext", "board-browser-test-fixture.ts"],
  "fake-hc-script": ["startFakeHerdrServer", "fake-herdr-server.ts"],
  "herdr-protocol": ["startFakeHerdrServer", "fake-herdr-server.ts"],
};

type Files = Readonly<Record<string, readonly string[]>>;
type Samples = Readonly<Record<string, readonly string[]>>;

const toSources = (files: Files) => Object.entries(files).map(([file, lines]) => ({ file, src: `${lines.join("\n")}\n` }));
const scan = (files: Files, exemptions: readonly SharedFixtureExemption[] = []): readonly SharedFixtureProblem[] => scanSharedFixtureUsage(toSources(files), exemptions);
const keysOf = (problems: readonly SharedFixtureProblem[]): readonly string[] => [...new Set(problems.map((p) => `${p.file} ${p.rule}`))].sort();
const format = (problems: readonly SharedFixtureProblem[]): string => problems.map((p) => `${p.file}:${String(p.line)} [${p.rule}] ${p.message}`).join("\n");

/** 每个坏样例都该恰好报这一条、行号落在文件里、写明改用哪个共享夹具；返回不符的样例。 */
function missed(samples: Samples, rule: SharedFixtureRule): readonly string[] {
  return Object.entries(samples).flatMap(([name, lines]) => {
    const problems = scan({ [NEW_FILE]: lines });
    const got = keysOf(problems).join("、");
    return [
      ...(got === `${NEW_FILE} ${rule}` ? [] : [`${name}：应只报 ${rule}，实际「${got}」`]),
      ...problems.filter((p) => p.line < 1 || p.line > lines.length).map((p) => `${name}：行号 ${String(p.line)} 不在文件里`),
      ...problems.filter((p) => REPLACEMENTS[rule].some((word) => !p.message.includes(word))).map((p) => `${name}：报错没写明改用 ${REPLACEMENTS[rule].join(" / ")}（${p.message}）`),
    ];
  });
}

/** 放行样例一条都不该报；返回误报。 */
const falseAlarms = (samples: Samples): readonly string[] =>
  Object.entries(samples).flatMap(([name, lines]) => scan({ [NEW_FILE]: lines }).map((p) => `${name}：${format([p])}`));

const BUNDLE_BAD: Samples = {
  直接导入: ['import { build } from "vite";', 'await build({ root: "apps/board" });'],
  改名导入: ['import { build as viteBuild } from "vite";', 'await viteBuild({ root: "apps/board" });'],
  跟解析函数混着导入: ['import { parseSync, build as pack } from "vite";', 'parseSync("a.ts", ""); await pack({});'],
  createBuilder: ['import { createBuilder } from "vite";', "const b = await createBuilder({}); await b.buildApp();"],
  整包导入: ['import * as vite from "vite";', "await vite.build({});"],
  默认导入加方括号取: ['import vite from "vite";', 'await vite["createBuilder"]({});'],
  动态导入: ['const vite = await import("vite");', "await vite.build({});"],
  动态导入解构改名: ['const { build: pack } = await import("vite");', "await pack({});"],
  require: ['const pack = require("vite").build;', "await pack({});"],
  转手导出: ['export { build as pack } from "vite";'],
  整包转手导出: ['export * from "vite";'],
  动态导入后在then里解构: ['await import("vite").then(({ build: pack }) => pack({}));'],
  动态导入后在then里取: ['await import("vite").then((vite) => vite.build({}));'],
  模块名写成转义: ['import { build } from "v\\x69te";', "await build({});"],
};
const BUNDLE_OK: Samples = {
  非打包导入: ['import { parseSync, transformWithOxc } from "vite";', 'parseSync("a.ts", ""); await transformWithOxc("", "a.ts");'],
  只导入类型: ['import type { InlineConfig } from "vite";', 'import { type UserConfig, parseSync } from "vite";', 'export const c: InlineConfig & UserConfig = {}; parseSync("a.ts", "");'],
  注释里提到: ['// import { build } from "vite"; await build({});', '/* const vite = await import("vite"); */', "export const x = 1;"],
  字符串里提到: ['export const hint = "import { build } from \'vite\'";'],
  替身里的类型导入: ['vi.mock("vite", async (importOriginal) => {', '  const actual = await importOriginal<typeof import("vite")>();', "  return { ...actual };", "});"],
  自己的同名函数: ["const build = (): number => 1;", "build();"],
};

const LAUNCH = 'import { chromium } from "playwright-core";';
const FROM_FIXTURE = 'from "./board-browser-test-fixture.ts";';
const BROWSER_BAD: Samples = {
  自起: [LAUNCH, "const b = await chromium.launch({ headless: true });"],
  方括号取: [LAUNCH, 'const b = await chromium["launch"]({});'],
  持久上下文: [LAUNCH, 'const c = await chromium.launchPersistentContext("/tmp/p", {});'],
  先取出再调: [LAUNCH, "const start = chromium.launch;", "await start.call(chromium, {});"],
  改名导入: ['import { chromium as engine } from "playwright-core";', "const b = await engine.launch({});"],
  用替身包着起: [LAUNCH, 'vi.spyOn(chromium, "launch");'],
  关掉传进来的浏览器: ["export async function stop(sharedBrowser: Browser) { await sharedBrowser.close(); }"],
  可选链关掉: ["export async function stop(browser: Browser | null) { await browser?.close(); }"],
  关掉共享浏览器: [`import { getSharedBoardBrowser } ${FROM_FIXTURE}`, "const shared = await getSharedBoardBrowser();", "await shared.close();"],
  改名取共享浏览器再关: [`import { getSharedBoardBrowser as grab } ${FROM_FIXTURE}`, "let b = null;", "b = await grab();", "await b.close();"],
  不存变量直接关: [`import { getSharedBoardBrowser } ${FROM_FIXTURE}`, "await (await getSharedBoardBrowser()).close();"],
  从上下文绕回去关: ["await page.context().browser()?.close();", "await context.browser()!.close();"],
  从本地文件引入再起: ['import { chromium } from "./browser-engines.ts";', "const b = await chromium.launch({});"],
  从本地文件改名引入再起: ['import { chromium as engine } from "./browser-engines.ts";', "const b = await engine.launch({});"],
  从传进来的整包里取: ["export const boot = (pw: Engines) => pw.chromium.launch({});"],
  从传进来的整包里解构改名: ["export const boot = (pw: Engines) => { const { firefox: engine } = pw; return engine.launch({}); };"],
  存成别名再起: ['import { webkit } from "./browser-engines.ts";', "const engine = webkit;", "await engine.launch({});"],
  转手导出浏览器: ['export { chromium } from "playwright-core";'],
  改名转手导出: ['export { chromium as engine } from "playwright-core";'],
  先引入再导出: [LAUNCH, "export { chromium as engine };"],
  存成常量导出: [LAUNCH, "export const engine = chromium;"],
  整包转手导出: ['export * from "playwright-core";'],
  动态导入后在then里起: ['await import("playwright-core").then(({ chromium: engine }) => engine.launch({}));'],
  换行后才取共享浏览器: [`import { getSharedBoardBrowser } ${FROM_FIXTURE}`, "const b =", "  await getSharedBoardBrowser();", "await b.close();"],
  带类型的变量存共享浏览器: [`import { getSharedBoardBrowser } ${FROM_FIXTURE}`, "const b: Browser = (await getSharedBoardBrowser());", "await b?.close();"],
  方括号关掉: ['export async function stop(browser: Browser) { await browser["close"](); }'],
  动态导入时改名取共享浏览器再关: ['const { getSharedBoardBrowser: grab } = await import("./board-browser-test-fixture.ts");', "const b = await grab();", "await b.close();"],
  链式取出存变量再关: ["const b = page.context().browser();", "await b.close();"],
  链式取出分行写: ["const b = page", "  .context()", "  .browser();", "await b?.close();"],
  从列表里取出再关: ["const b = await list[0].launchBrowser();", "await b.close();"],
  从函数返回的夹具里取出再关: ["let b: Browser | null = null;", "b = await fixtures().sharedBrowser();", "await b.close();"],
};
const BROWSER_OK: Samples = {
  用共享夹具只关自己开的上下文: [
    `import { getSharedBoardBrowser, withBoardBrowserContext } ${FROM_FIXTURE}`,
    "await withBoardBrowserContext({}, async (context) => { const page = await context.newPage(); await page.close(); });",
    "const browser = await getSharedBoardBrowser(); const browserContext = await browser.newContext(); await browserContext.close();",
  ],
  只问装在哪: [LAUNCH, "export const bin = chromium.executablePath();"],
  注释和字符串里提到: ["// await chromium.launch({}); await browser.close();", 'export const hint = "chromium.launch() / browser.close()";'],
  关别的东西: ["await server.close(); await context.close(); socket.close();"],
};

const NODE = "#!/usr/bin/env node";
const RPC_LINES = [
  '  "if (process.argv[2] !== \'connect\') process.exit(2);",',
  '  "createInterface({ input: process.stdin }).on(\'line\', (line) => { const { id, method } = JSON.parse(line);",',
  '  "  if (method === \'terminal.list\') process.stdout.write(JSON.stringify({ jsonrpc: \'2.0\', id, result: { terminals: [] } }) + \'\\\\n\'); });",',
];
const writeHc = (name = "hc"): string => `writeFileSync(join(dir, "${name}"), script, { mode: 0o755 });`;
const rpcScript = (shebang: string): readonly string[] => ["const script = [", `  ${shebang},`, ...RPC_LINES, '].join("\\n");', writeHc()];
const RELAY_BODY = [
  'const { connect } = require("node:net");', 'const socket = connect({ host: "127.0.0.1", port: ${String(port)} });',
  "process.stdin.pipe(socket);", "socket.pipe(process.stdout);",
];
const HC_BAD: Samples = {
  逐行拼的假应答: rpcScript(`"${NODE}"`),
  "env -S node": rpcScript('"#!/usr/bin/env -S node --no-warnings"'),
  execPath: rpcScript("`#!${process.execPath}`"),
  写死路径的node: rpcScript('"#!/usr/local/bin/node"'),
  模板字符串里的应答表: [
    `const fakeHcScript = (): string => \`${NODE}`, 'const answers = { "terminal.list": { terminals: [] }, "machine.list": { machines: [] } };',
    'process.stdin.on("data", (line) => { const { id, method } = JSON.parse(line); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: answers[method] })); });',
    "`;", 'writeFileSync(join(dir, "fake-hc"), fakeHcScript(), { mode: 0o755 });',
  ],
  "hc-relay 中继": [`const script = \`${NODE}`, ...RELAY_BODY, "`;", writeHc("hc-relay")],
  "hc-pipe 用加号拼": [`const script = "${NODE}\\n" +`, "  'const socket = require(\"node:net\").connect(' + String(port) + ', \"127.0.0.1\");' +", "  'process.stdin.pipe(socket); socket.pipe(process.stdout);';", writeHc("hc-pipe")],
  借静态假hc的生成器: ['import { buildStaticFakeHcConnectSource as makeHc } from "./adapters/herdr-hello-test-fixture.ts";', "const script = makeHc({ terminals: [] });", writeHc()],
  插值拼上正文常量: ["const BODY = `", ...RELAY_BODY, "`;", `const script = \`${NODE}\n\${BODY}\`;`, writeHc("hc-relay")],
  加号拼上正文常量: ["const BODY = `", ...RELAY_BODY, "`;", `const script = "${NODE}\\n" + BODY;`, writeHc("hc-relay")],
  开头写成常量再插值: [`const HEAD = "${NODE}";`, "const script = `${HEAD}", ...RELAY_BODY, "`;", writeHc("hc-relay")],
  开头和正文都是常量用加号拼: [`const HEAD = "${NODE}\\n";`, "const BODY = String.raw`", ...RELAY_BODY, "`;", "const script = HEAD + BODY;", writeHc("hc-relay")],
  正文是逐行常量再插值: ["const BODY = [", ...RPC_LINES, '].join("\\n");', `const script = \`${NODE}\n\${BODY}\`;`, writeHc()],
  加号后面接逐行数组: [`const script = "${NODE}\\n" + [`, ...RPC_LINES, '].join("\\n");', writeHc()],
  常量跟别处同名: ['const other = (): string => { const BODY = "console.log(1)"; return BODY; };', "const BODY = `", ...RELAY_BODY, "`;", 'const third = (): string => { const BODY = "console.log(3)"; return BODY; };', `const script = "${NODE}\\n" + BODY;`, writeHc("hc-relay")],
  方法名紧跟在转义换行后面: [`const script = "${NODE}\\nterminal.list\\n";`, writeHc()],
  插值拼上函数返回的正文: ['const body = (): string => ["a", "b"].map(lineFor).join("\\n");', `const script = \`${NODE}\n\${body()}\n\`;`, writeHc()],
  插值拼上别的文件引入的正文: ['import { BODY } from "./hc-body.ts";', `const script = \`${NODE}\n\${BODY}\`;`, writeHc()],
  插值拼上对象成员: ['import * as parts from "./hc-body.ts";', `const script = \`${NODE}\n\${parts.body}\n\`;`, writeHc()],
  正文从参数传入: ["const writeFake = (body: string): void => {", `  const script = ["${NODE}", 'const fs = require("node:fs");', body].join("\\n");`, `  ${writeHc()}`, "};"],
  加号拼上函数返回的正文: [`const script = "${NODE}\\n" + bodyFor("hc");`, writeHc()],
  关键字拆开拼: [`const script = "${NODE}\\nprocess.stdout.write(JSON.stringify({ json" + "rpc: '2.0', id: 1 }));";`, writeHc()],
};
const HC_OK: Samples = {
  "假 tailscale 脚本，同一文件用共享假内核": [
    'import { startFakeHerdrServer } from "./testing/fake-herdr-server.ts";',
    `const tailscale = \`${NODE}`, 'process.stdout.write(JSON.stringify({ BackendState: "Running", MagicDNSSuffix: "tailnet.example" }) + "\\\\n");', "`;",
    'writeFileSync(join(dir, "tailscale"), tailscale, { mode: 0o755 });',
    'const core = await startFakeHerdrServer({ handlers: { "terminal.list": () => ({ terminals: [] }) } });', "use(core.hcBin);",
  ],
  "假 gh 脚本": ["const gh = [", "  `#!${process.execPath}`,", '  "process.stdout.write(JSON.stringify({ total_count: 0, workflow_runs: [] }));",', '].join("\\n");', 'writeFileSync(join(dir, "gh"), gh, { mode: 0o755 });'],
  "假 gh 脚本，插值拼上正文常量": ["const BODY = 'process.stdout.write(JSON.stringify({ total_count: 0 }));';", `const gh = \`${NODE}\n\${BODY}\`;`, 'writeFileSync(join(dir, "gh"), gh, { mode: 0o755 });'],
  "假 gh 脚本，插值只填一行里的值": [`const gh = \`${NODE}`, "const reply = ${JSON.stringify(reply)};", "process.exit(${String(code)});", "`;", 'writeFileSync(join(dir, "gh"), gh, { mode: 0o755 });'],
  共享夹具写的中继: ['import { writeFakeHcRelay } from "./testing/fake-herdr-server.ts";', 'const relay = writeFakeHcRelay(port, dir, "hc-relay");', "use(relay.bin);"],
  注释里提到: [`// 以前这里内联 ${NODE} 的假 hc，应答 "terminal.list"，jsonrpc: "2.0"`, "export const x = 1;"],
  只断言脚本开头: [`expect(source.startsWith("${NODE}\\n")).toBe(true);`],
};

const RPC_REPLY = 'socket.on("data", (d) => { const { id } = JSON.parse(String(d)); socket.write(JSON.stringify({ jsonrpc: "2.0", id, result: { terminals: [] } })); });';
const PROTOCOL_IMPORT = 'from "./adapters/herdr-framed-protocol.ts";';
const PROTOCOL_BAD: Samples = {
  "node:net 起假内核": ['import { createServer } from "node:net";', `const core = createServer((socket) => { ${RPC_REPLY} });`, "core.listen(0);"],
  改名导入: ['import { createServer as listenTcp } from "net";', `const core = listenTcp((socket) => { ${RPC_REPLY} });`],
  整包导入: ['import * as net from "node:net";', `const core = net.createServer((socket) => { ${RPC_REPLY} });`],
  默认导入: ['import net from "node:net";', `const core = net.createServer({ noDelay: true }, (socket) => { ${RPC_REPLY} });`],
  动态导入: ['const { createServer } = await import("node:net");', `const core = createServer((socket) => { ${RPC_REPLY} });`],
  先建再挂连接处理: ['import { createServer } from "node:net";', "const core = createServer();", `core.on("connection", (socket) => { ${RPC_REPLY} });`],
  引入帧解析器: [`import { HerdrFramedParser } ${PROTOCOL_IMPORT}`, "const parser = new HerdrFramedParser({ onHelloLine, onFrame, onProtocolError });"],
  改名引入帧编码: [`import { encodeHerdrFrame as pack } ${PROTOCOL_IMPORT}`, "socket.write(pack(0, 0, payload));"],
  手写帧头: ["const header = Buffer.alloc(9);", "header.writeUInt32LE(channel, 0);", "header.writeUInt8(kind, 4);", "header.writeUInt32LE(payload.length, 5);"],
  手拆帧头: ["const channel = inbox.readUInt32LE(0);", "const kind = inbox.readUInt8(4);", "const len = inbox.readUInt32LE(5);"],
};
const PROTOCOL_OK: Samples = {
  "http 代理的 createServer": ['import { createServer } from "node:http";', "const proxy = createServer((req, res) => { res.end(req.url); });", "proxy.listen(0);"],
  只为找空闲端口: ['import { createServer } from "node:net";', "const probe = createServer();", 'probe.listen(0, "127.0.0.1", () => { probe.close(); });'],
  只当客户端连: ['import { connect, type Socket } from "node:net";', 'const socket: Socket = connect(port, "127.0.0.1");', "socket.destroy();"],
  只导入类型: [`import type { HerdrFramedParser } ${PROTOCOL_IMPORT}`, `import { HERDR_FRAME_DATA, type HerdrDecodedFrame } ${PROTOCOL_IMPORT}`, "export type P = [HerdrFramedParser, HerdrDecodedFrame, typeof HERDR_FRAME_DATA];"],
  别的二进制格式: ["const idLength = body.readUInt8(SALT_BYTES + 4);", "const size = png.readUInt32BE(16);"],
  注释和字符串里提到: ["// createServer((socket) => ...) + HerdrFramedParser + header.writeUInt8(kind, 4)", 'export const hint = "encodeHerdrFrame / createServer(";'],
};

describe("#1264 标准 2：三类违规放进新文件名也被拦，报错写明改用哪个共享夹具", () => {
  it("用 vite 打包看板的各种写法", () => { expect(missed(BUNDLE_BAD, "board-bundle")).toEqual([]); });
  it("自起浏览器、关掉共享浏览器的各种写法", () => { expect(missed(BROWSER_BAD, "own-browser")).toEqual([]); });
  it("内联假 hc / hc-relay 脚本的各种写法", () => { expect(missed(HC_BAD, "fake-hc-script")).toEqual([]); });
  it("自建假内核 TCP 服务、手写帧协议的各种写法", () => { expect(missed(PROTOCOL_BAD, "herdr-protocol")).toEqual([]); });

  it("测试文件、夹具和 testing/ 里的辅助一样管，行号指到违规那一行", () => {
    const lines = [LAUNCH, "", "export const boot = () => chromium.launch({});"];
    for (const file of ["service/new-thing.integration.test.ts", "board-new-test-fixture.ts", "testing/new-helper.ts", "adapters/new.e2e-helper.ts"]) {
      expect.soft(scan({ [file]: lines }).map(({ rule, line, ...p }) => `${p.file}:${String(line)} ${rule}`), file).toEqual([`${file}:3 own-browser`]);
    }
  });

  it("把违规写法藏进名字看不出是夹具的本地辅助，隔两层引入也拦得住", () => {
    const hide = (rule: SharedFixtureRule, lines: readonly string[]): void => {
      const problems = scan({
        [NEW_FILE]: ['import { start } from "./board-boot-options.ts";', "await start();"],
        "board-boot-options.ts": ['export { start } from "./service/boot-source.ts";'],
        "service/boot-source.ts": [...lines, "export const start = (): void => undefined;"],
      });
      expect.soft(problems.map((p) => p.rule), `藏起来的 ${rule}`).toContain(rule);
    };
    hide("fake-hc-script", HC_BAD["逐行拼的假应答"] ?? []);
    hide("board-bundle", BUNDLE_BAD["改名导入"] ?? []);
    hide("own-browser", BROWSER_BAD["自起"] ?? []);
  });
});

describe("#1264 标准 2：不该拦的放行", () => {
  it("非打包的 vite 导入、类型、注释和字符串", () => { expect(falseAlarms(BUNDLE_OK)).toEqual([]); });
  it("用共享浏览器、只关自己开的上下文", () => { expect(falseAlarms(BROWSER_OK)).toEqual([]); });
  it("假 tailscale / 假 gh 脚本、共享夹具写的中继、注释里提到", () => { expect(falseAlarms(HC_OK)).toEqual([]); });
  it("跟假内核无关的 createServer、客户端连接、只用类型", () => { expect(falseAlarms(PROTOCOL_OK)).toEqual([]); });
  it("业务代码用帧协议、写别的 node 脚本不归这条管", () => {
    expect(format(scan({
      [NEW_FILE]: ['import { link } from "./adapters/herdr-link.ts";', 'import { cli } from "./service/thin-cli.ts";', "use(link, cli);"],
      "adapters/herdr-link.ts": [`import { HerdrFramedParser, encodeHerdrFrame } ${PROTOCOL_IMPORT.replace("./adapters/", "./")}`, "export const link = [HerdrFramedParser, encodeHerdrFrame];"],
      "service/thin-cli.ts": [`export const cli = ["${NODE}", 'process.stdout.write("orca");'].join("\\n");`],
    }))).toBe("");
  });
});

describe("#1264 标准 2：例外逐个登记，用不上的要报错", () => {
  const both: Files = { [NEW_FILE]: [LAUNCH, 'import { build } from "vite";', "await chromium.launch({}); await build({});"], "other.e2e.test.ts": BROWSER_BAD["自起"] ?? [] };
  const exempt = (file: string, rule: SharedFixtureRule): SharedFixtureExemption => ({ file, rule, reason: "sample: needs its own copy" });

  it("例外只放行那个文件的那一条，同一文件的别的违规、别的文件的同类违规照拦", () => {
    expect(keysOf(scan(both, [exempt(NEW_FILE, "own-browser")]))).toEqual([`${NEW_FILE} board-bundle`, "other.e2e.test.ts own-browser"].sort());
  });

  it("文件已经不违规、文件不在了、登记的不是那一条，都报成多余的例外", () => {
    const files: Files = { "clean.e2e.test.ts": ["export const x = 1;"], "other.e2e.test.ts": BROWSER_BAD["自起"] ?? [] };
    const problems = scan(files, [exempt("clean.e2e.test.ts", "own-browser"), exempt("gone.e2e.test.ts", "fake-hc-script"), exempt("other.e2e.test.ts", "board-bundle"), exempt("other.e2e.test.ts", "own-browser")]);
    expect(problems.map((p) => `${p.file} ${p.rule}`).sort()).toEqual(["clean.e2e.test.ts stale-exemption", "gone.e2e.test.ts stale-exemption", "other.e2e.test.ts stale-exemption"]);
    expect(problems.find((p) => p.file === "gone.e2e.test.ts")?.message, "写明多余的是哪一条").toContain("fake-hc-script");
  });

  it("写了处数上限的例外：够数放行；超出就全部照报，不当成多余的例外", () => {
    const capped: SharedFixtureExemption = { ...exempt(NEW_FILE, "own-browser"), lines: 1 };
    const once = BROWSER_BAD["自起"] ?? [];
    const twice = [...once, "const second = await chromium.launch({});"];
    expect(format(scan({ [NEW_FILE]: once }, [capped]))).toBe("");
    expect(scan({ [NEW_FILE]: twice }, [capped]).map((p) => `${String(p.line)} ${p.rule}`)).toEqual(["2 own-browser", "3 own-browser"]);
  });

  it("现有登记不重复，每个都写了理由", () => {
    const keys = SHARED_FIXTURE_EXEMPTIONS.map((e) => `${e.file} ${e.rule}`);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
    expect(SHARED_FIXTURE_EXEMPTIONS.filter((e) => e.reason.trim().length < 10).map((e) => e.file)).toEqual([]);
  });
});

it("#1264 标准 2：扫 apps/server/src 全目录，除登记的例外外一处没有；同一次扫描里新加的违规文件会被拦", () => {
  const sources = listSourceFiles(SERVER_SRC_DIR)
    .map((path) => ({ path, file: relative(SERVER_SRC_DIR, path).replaceAll("\\", "/") }))
    .filter(({ file }) => !GUARDS_WITH_SAMPLES.includes(file))
    .map(({ path, file }) => ({ file, src: readFileSync(path, "utf8") }));
  expect(sources.length, "应扫到整个目录").toBeGreaterThan(500);
  const planted = toSources({
    "planted-bundle.e2e.test.ts": BUNDLE_BAD["改名导入"] ?? [], "planted-browser.e2e.test.ts": BROWSER_BAD["自起"] ?? [],
    "planted-hc-test-fixture.ts": HC_BAD["逐行拼的假应答"] ?? [], "testing/planted-core.ts": PROTOCOL_BAD["node:net 起假内核"] ?? [],
  });
  const problems = scanSharedFixtureUsage([...sources, ...planted], SHARED_FIXTURE_EXEMPTIONS);
  const real = problems.filter((p) => !p.file.includes("planted-"));
  expect(real, format(real)).toEqual([]);
  expect(keysOf(problems)).toEqual(["planted-browser.e2e.test.ts own-browser", "planted-bundle.e2e.test.ts board-bundle", "planted-hc-test-fixture.ts fake-hc-script", "testing/planted-core.ts herdr-protocol"]);
});
