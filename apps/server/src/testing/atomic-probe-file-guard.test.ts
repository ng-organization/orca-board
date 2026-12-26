import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { listSourceFiles } from "./board-mobile-quote-ready-ast-test-fixture.ts";
import { PROBE_FILE_EXEMPTIONS, scanProbeFileWrites, type ProbeFileExemption, type ProbeFileProblem } from "./atomic-probe-file-test-fixture.ts";

// #1264 标准 4：假进程写给测试读、或测试写给假进程轮询的文件，只整份替换：先写临时文件，再 renameSync 换进去。
// 直接 writeFileSync 会先把文件清空再写，读的一方正好落在两步之间就读到空内容（#884、#946 两次偶发失败都是它）。
//
// 被测接口（atomic-probe-file-test-fixture.ts，由实现的人写）：
// - scanProbeFileWrites(sources, exemptions)：sources 是 { file, src } 列表，file 是相对 apps/server/src 的路径，
//   只管测试和夹具（*.test.ts、*-test-fixture.ts、*-helper.ts、testing/）。纯函数，自己不读盘（读盘在本文件里，每个文件只读一次）。
//   语法树复用 board-mobile-quote-ready-ast-test-fixture.ts，不另写分词。
// - 返回 { file, line, kind, target, message }；message 里要有 renameSync（非 .test.ts 文件里不许写中文）。
//   kind: "script-write"      内联脚本的正文（字符串、模板、逐行数组）里直接 writeFileSync 目标文件，没有同一脚本里的 renameSync 收尾
//   kind: "polled-file-write" 内联脚本会 readFileSync 的注入文件 X（直接读 ${JSON.stringify(X)}，或先存成脚本里的常量再读），
//                             测试代码不经改名就写它。脚本和写入方可以在不同文件里，按名字的最后一段认（options.portFile 认 portFile）
//   target: 写的是哪个文件，记源码里的名字：${JSON.stringify(X)} 和 ${X} 都记成 X，脚本里的变量记变量名。
// - 例外 { file, target, reason } 只放行那个文件里的那一个 target；对不上任何现存写法的例外报成 kind: "stale-exemption"。

const SERVER_SRC_DIR = resolve(import.meta.dirname, "..");
// 这两份守卫自己的样本就是违规写法，不扫。
const GUARDS_WITH_SAMPLES: readonly string[] = ["testing/shared-fixture-usage-guard.test.ts", "testing/atomic-probe-file-guard.test.ts"];
const NEW_FILE = "brand-new-probe.integration.test.ts";

type Lines = readonly string[];
type Bad = Readonly<Record<string, { readonly target: string; readonly lines: Lines }>>;

const scan = (files: Readonly<Record<string, Lines>>, exemptions: readonly ProbeFileExemption[] = []): readonly ProbeFileProblem[] =>
  scanProbeFileWrites(Object.entries(files).map(([file, lines]) => ({ file, src: `${lines.join("\n")}\n` })), exemptions);
const format = (problems: readonly ProbeFileProblem[]): string => problems.map((p) => `${p.file}:${String(p.line)} [${p.kind}] ${p.target}：${p.message}`).join("\n");
const targetsOf = (problems: readonly ProbeFileProblem[]): Lines => [...new Set(problems.map((p) => `${p.file} ${p.kind} ${p.target}`))].sort();

/** 每个坏样例都该恰好报这一处、行号落在文件里、写明用 renameSync；返回不符的样例。 */
function missed(samples: Bad, kind: ProbeFileProblem["kind"]): readonly string[] {
  return Object.entries(samples).flatMap(([name, { target, lines }]) => {
    const problems = scan({ [NEW_FILE]: lines });
    const got = targetsOf(problems).join("、");
    return [
      ...(got === `${NEW_FILE} ${kind} ${target}` ? [] : [`${name}：应只报 ${kind} ${target}，实际「${got}」`]),
      ...problems.filter((p) => !p.message.includes("renameSync")).map((p) => `${name}：报错没写明先写临时文件再 renameSync（${p.message}）`),
      ...problems.filter((p) => p.line < 1 || p.line > lines.length).map((p) => `${name}：行号 ${String(p.line)} 不在文件里`),
    ];
  });
}

// ───────── 假进程写、测试读 ─────────

const HEAD = ["const script = [", '  "#!/usr/bin/env node",', '  "import { renameSync, writeFileSync } from \'node:fs\';",'];
const TAIL = ['].join("\\n");', "writeFileSync(binPath, script, { mode: 0o755 });"];
const ATOMIC_HELPER = "  \"const writeFileAtomic = (target, text) => { const tmp = target + '.' + String(process.pid) + '.tmp'; writeFileSync(tmp, text, 'utf8'); renameSync(tmp, target); };\",";
const SCRIPT_BAD: Bad = {
  直接写注入的路径: { target: "sessionDumpFile", lines: [...HEAD, '  `writeFileSync(${JSON.stringify(sessionDumpFile)}, process.env.HC_SESSION ?? "");`,', ...TAIL] },
  注入的是参数字段: { target: "params.sessionDumpFile", lines: [...HEAD, '  `writeFileSync(${JSON.stringify(params.sessionDumpFile)}, "x", "utf8");`,', ...TAIL] },
  先存成脚本里的变量再写: { target: "pidFile", lines: [...HEAD, "  `const pidFile = ${JSON.stringify(params.pidFile)};`,", '  "writeFileSync(pidFile, String(process.pid));",', ...TAIL] },
  模板脚本里换行后写: { target: "agyOut", lines: ['const script = `#!/usr/bin/env node\\nimport { writeFileSync } from "node:fs";\\nwriteFileSync(${JSON.stringify(agyOut)}, "x");\\n`;', TAIL[1] ?? ""] },
  "带 fs. 前缀": { target: "pidFile", lines: ["const script = [", "  `#!${process.execPath}`,", '  `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");`,', ...TAIL] },
  逐行推进数组: {
    target: "targetLiteral",
    lines: ["const targetLiteral = JSON.stringify(options.envDumpFile);", "lines.push(", '  `writeFileSync(${targetLiteral}, process.env.HC_SESSION ?? "", "utf8");`,', ");"],
  },
  "同一脚本里别的文件走了改名，这个没走": {
    target: "sessionDumpFile",
    lines: [...HEAD, ATOMIC_HELPER, '  "writeFileAtomic(pidFile, String(process.pid));",', '  `writeFileSync(${JSON.stringify(sessionDumpFile)}, "x");`,', ...TAIL],
  },
  叫原子写的函数其实直接写: { target: "target", lines: [...HEAD, "  \"const writeFileAtomic = (target, text) => { writeFileSync(target, text, 'utf8'); };\",", "  `writeFileAtomic(${JSON.stringify(sessionDumpFile)}, \"x\");`,", ...TAIL] },
  前面正则里单独有一个反引号: {
    target: "pidFile",
    lines: ["const TICK_RE = /`/u;", "const script = `#!/usr/bin/env node", 'const fs = require("node:fs");', "fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));", "`;", TAIL[1] ?? ""],
  },
  前面注释里单独有一个反引号: { target: "pidFile", lines: ["// 单独一个 ` 号", "const script = `", "writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));", "`;", TAIL[1] ?? ""] },
  除号后面的模板: { target: "pidFile", lines: ["const half = total / 2; const label = `${half / 2}`;", "const script = `", "writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));", "`;", TAIL[1] ?? ""] },
  插值里再套一层模板: { target: "pidFile", lines: ["const script = `${lines.map((l) => `", "writeFileSync(${JSON.stringify(pidFile)}, ${l});", "`)}`;", TAIL[1] ?? ""] },
};
const SCRIPT_OK: Readonly<Record<string, Lines>> = {
  经原子写函数: [...HEAD, ATOMIC_HELPER, '  `writeFileAtomic(${JSON.stringify(sessionDumpFile)}, "x");`,', '  "writeFileAtomic(pidFile, String(process.pid));",', ...TAIL],
  逐行写临时文件再改名: ["lines.push(", '  `const envTmp = ${targetLiteral} + ".tmp";`,', '  `writeFileSync(envTmp, "x", "utf8");`,', "  `renameSync(envTmp, ${targetLiteral});`,", ");"],
  临时文件的路径也是注入的: [...HEAD, "  `fs.writeFileSync(${JSON.stringify(tempPidFile)}, String(process.pid));`,", "  `fs.renameSync(${JSON.stringify(tempPidFile)}, ${JSON.stringify(pidFile)});`,", ...TAIL],
  只追加的日志: [...HEAD, '  `appendFileSync(${JSON.stringify(callsFile)}, String(process.pid) + "\\\\n");`,', ...TAIL],
  注释里提到: ["// 以前是 `writeFileSync(${JSON.stringify(sessionDumpFile)}, …)`，会读到空文件", "export const x = 1;"],
};

// ───────── 测试写、假进程轮询 ─────────

const POLLING_FAKE: Lines = [
  "const fakeTailscaleScript = (modeFile: string): string => `#!/usr/bin/env node", 'import { readFileSync } from "node:fs";',
  'const readMode = () => JSON.parse(readFileSync(${JSON.stringify(modeFile)}, "utf8"));', "setInterval(readMode, 25);", "`;",
  "writeFileSync(tsBin, fakeTailscaleScript(modeFile), { mode: 0o755 });",
];
const setMode = (...body: Lines): Lines => [...POLLING_FAKE, "const setMode = (mode: string): void => {", ...body.map((l) => `  ${l}`), "};"];
const polled = (...body: Lines): Bad[string] => ({ target: "modeFile", lines: setMode(...body) });
const POLLED_BAD: Bad = {
  直接写: polled('writeFileSync(modeFile, JSON.stringify(mode), "utf8");'),
  异步直接写: { target: "modeFile", lines: [...POLLING_FAKE, "const setMode = async (mode: string): Promise<void> => { await writeFile(modeFile, JSON.stringify(mode)); };"] },
  先清空再追加: polled("truncateSync(modeFile);", "appendFileSync(modeFile, JSON.stringify(mode));"),
  打开句柄写: polled('const fd = openSync(modeFile, "w");', "writeSync(fd, JSON.stringify(mode));", "closeSync(fd);"),
  写入流: polled("createWriteStream(modeFile).end(JSON.stringify(mode));"),
  临时文件拷过去: polled("const tmp = `${modeFile}.tmp`;", "writeFileSync(tmp, JSON.stringify(mode));", "copyFileSync(tmp, modeFile);"),
  改名换进去的不是刚写的那份: polled("const tmp = `${modeFile}.tmp`;", "writeFileSync(tmp, JSON.stringify(mode));", "renameSync(stale, modeFile);"),
  先改名后写临时文件: polled("const tmp = `${modeFile}.tmp`;", "renameSync(tmp, modeFile);", "writeFileSync(tmp, JSON.stringify(mode));"),
  目标前面的参数里带分号: { target: "portFile", lines: ["const script = `const port = Number(readFileSync(${JSON.stringify(portFile)}, \"utf8\"));`;", "writeFileSync(tsBin, script);", "copyFileSync(pick(() => { reset(); return stale; }), portFile);"] },
  函数名和括号之间换行: { target: "portFile", lines: ["const script = `const port = Number(readFileSync(${JSON.stringify(portFile)}, \"utf8\"));`;", "writeFileSync(tsBin, script);", "writeFileSync", "  (portFile, String(server.port));"] },
  "不在 setMode 里也算": { target: "portFile", lines: ["const script = `const port = Number(readFileSync(${JSON.stringify(portFile)}, \"utf8\"));`;", "writeFileSync(tsBin, script);", "writeFileSync(portFile, String(server.port));"] },
};
const POLLED_OK: Readonly<Record<string, Lines>> = {
  写临时文件再改名: setMode("const tmp = `${modeFile}.tmp`;", 'writeFileSync(tmp, JSON.stringify(mode), "utf8");', "renameSync(tmp, modeFile);"),
  没有假进程读的文件: ['writeFileSync(configFile, "[tailscale]\\n", "utf8");', "writeFileSync(modeFile, JSON.stringify(mode));"],
  注释里提到: [...setMode("const tmp = `${modeFile}.tmp`;", "writeFileSync(tmp, JSON.stringify(mode));", "renameSync(tmp, modeFile);"), "// 不要写成 writeFileSync(modeFile, …)"],
};

describe("#1264 标准 4：直接写会变红，整份替换放行", () => {
  it("假进程写给测试读的文件：直接 writeFileSync 的各种写法", () => { expect(missed(SCRIPT_BAD, "script-write")).toEqual([]); });
  it("测试写给假进程轮询的文件：不经改名的各种写法", () => { expect(missed(POLLED_BAD, "polled-file-write")).toEqual([]); });
  it("先写临时文件再改名、只追加、没人轮询、注释里提到都放行", () => {
    for (const [name, lines] of Object.entries({ ...SCRIPT_OK, ...POLLED_OK })) expect.soft(format(scan({ [NEW_FILE]: lines })), name).toBe("");
  });
  it("假进程的脚本和写入方分在两个文件里也认得出", () => {
    const relay = ["const script = [", "  `const portFile = ${JSON.stringify(portFile)};`,", "  'const port = Number(readFileSync(portFile, \"utf8\"));',", ...TAIL];
    const atomic = ["const tmp = `${options.portFile}.tmp`;", "writeFileSync(tmp, String(port));", "renameSync(tmp, options.portFile);"];
    expect(targetsOf(scan({ "testing/new-relay.ts": relay, "testing/new-core.ts": ["writeFileSync(options.portFile, String(port));"] }))).toEqual(["testing/new-core.ts polled-file-write options.portFile"]);
    expect(format(scan({ "testing/new-relay.ts": relay, "testing/new-core.ts": atomic }))).toBe("");
  });
  it("夹具和 testing/ 里的辅助一样管；业务代码不归这条管", () => {
    const lines = SCRIPT_BAD["逐行推进数组"]?.lines ?? [];
    const files = { "new-test-fixture.ts": lines, "testing/new-relay.ts": lines, "adapters/remote-install.ts": lines };
    expect(targetsOf(scan(files))).toEqual(["new-test-fixture.ts script-write targetLiteral", "testing/new-relay.ts script-write targetLiteral"]);
  });
});

describe("#1264 标准 4：例外逐个登记，用不上的要报错", () => {
  const exempt = (file: string, target: string): ProbeFileExemption => ({ file, target, reason: "sample: only checked for existence" });

  it("例外只放行那个文件里的那一个目标，多余的例外报错", () => {
    const lines = [...(SCRIPT_BAD["先存成脚本里的变量再写"]?.lines ?? []), ...(SCRIPT_BAD["模板脚本里换行后写"]?.lines ?? [])];
    const files = { [NEW_FILE]: lines, "clean.test.ts": ["export const x = 1;"] };
    expect(targetsOf(scan(files, [exempt(NEW_FILE, "pidFile")]))).toEqual([`${NEW_FILE} script-write agyOut`]);
    expect(targetsOf(scan(files, [exempt(NEW_FILE, "pidFile"), exempt(NEW_FILE, "agyOut"), exempt("clean.test.ts", "pidFile"), exempt("gone.test.ts", "pidFile")])))
      .toEqual(["clean.test.ts stale-exemption pidFile", "gone.test.ts stale-exemption pidFile"]);
  });

  it("现有登记不重复，每个都写了理由", () => {
    const keys = PROBE_FILE_EXEMPTIONS.map((e) => `${e.file} ${e.target}`);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
    expect(PROBE_FILE_EXEMPTIONS.filter((e) => e.reason.trim().length < 10).map((e) => e.file)).toEqual([]);
  });
});

const EXEC_SCRIPT_BAD: Readonly<Record<string, Lines>> = {
  "原地写假程序后放进 PATH 调起（runOrca 同类写法）": [
    "export function runOrca(h: { root: string }, dir: string, args: readonly string[]): Promise<unknown> {",
    '  const bin = join(h.root, "fake-bin");',
    "  mkdirSync(bin, { recursive: true });",
    '  writeFileSync(join(bin, "hc"), "#!/bin/sh\\necho \'{\\"labels\\":{}}\'\\n", { mode: 0o755 });',
    '  const env = { PATH: `${dir}:${bin}:/usr/bin:/bin` };',
    "  return new Promise((done) => {",
    '    execFile(join(dir, "orca"), [...args], { env }, (err) => done(err));',
    "  });",
    "}",
  ],
  "原地写可执行脚本后直接执行": [
    "export function runFake(dir: string): void {",
    '  const script = join(dir, "fake-cli");',
    '  writeFileSync(script, "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });',
    "  execFileSync(script, []);",
    "}",
  ],
  "没有可执行位、交给 node 跑（合并队列里红过的假 claude 就是这样写的）": [
    "export function startFake(root: string, sessionId: string): unknown {",
    '  const script = join(root, "fake-claude.mjs");',
    '  writeFileSync(script, FAKE_CLAUDE_SCRIPT, "utf8");',
    "  const args = [script, sessionId];",
    '  return spawn("/bin/sh", ["-c", \'"$0" "$@"; exit $?\', process.execPath, ...args], { cwd: root });',
    "}",
  ],
  "写完再补可执行位": [
    "export function runFake(script: string, source: string): void {",
    '  writeFileSync(script, source, "utf8");',
    "  chmodSync(script, 0o755);",
    "  execFileSync(script, []);",
    "}",
  ],
  "改名在写之前，写完没有换进去": [
    "export function runFake(script: string): void {",
    "  const tmp = `${script}.${String(process.pid)}.tmp`;",
    "  renameSync(tmp, script);",
    '  writeFileSync(tmp, "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });',
    "  execFileSync(script, []);",
    "}",
  ],
  "只看得出可执行位，看不出内容": [
    "export function runFake(script: string, source: string): void {",
    "  writeFileSync(script, source, { mode: 0o700 });",
    '  spawnSync("sh", ["-c", "./fake"], { cwd: dirname(script) });',
    "}",
  ],
  "只看得出 #! 开头的模板，没写可执行位": [
    "export function runFake(script: string, log: string): void {",
    '  writeFileSync(script, `#!/bin/sh\\necho start >> "${log}"\\n`);',
    '  spawn("sh", ["-c", "./fake"], { cwd: dirname(script) });',
    "}",
  ],
  "异步写": [
    "export async function runFake(script: string, source: string): Promise<void> {",
    "  await writeFile(script, source, { mode: 0o755 });",
    "  spawn(script, []);",
    "}",
  ],
  "写完再补可执行位，执行时没写出路径": [
    "export function runFake(script: string, source: string): void {",
    '  writeFileSync(script, source, "utf8");',
    "  chmodSync(script, 0o755);",
    '  spawnSync("sh", ["-c", "./fake"], { cwd: dirname(script) });',
    "}",
  ],
  "整条命令就是写出来的那个文件": [
    "export function runFake(script: string, source: string): void {",
    '  writeFileSync(script, source, "utf8");',
    "  execFileSync(script);",
    "}",
  ],
  "路径是对象上的字段": [
    "export function runFake(files: { script: string }, source: string): void {",
    '  writeFileSync(files.script, source, "utf8");',
    '  execFileSync(process.execPath, [files.script, "status"]);',
    "}",
  ],
  "写和执行两处都现拼路径": [
    "export function runFake(dir: string, source: string): void {",
    '  writeFileSync(join(dir, "fake.mjs"), source, "utf8");',
    '  execFileSync(process.execPath, [join(dir, "fake.mjs")]);',
    "}",
  ],
  "执行参数里把路径再包一层调用": [
    "export function runFake(script: string, source: string): void {",
    '  writeFileSync(script, source, "utf8");',
    "  execFileSync(process.execPath, [resolve(script)]);",
    "}",
  ],
  "路径拼在整条命令的模板里": [
    "export function runFake(script: string, source: string): void {",
    '  writeFileSync(script, source, "utf8");',
    "  execSync(`node ${script} status`);",
    "}",
  ],
  "里层回调里先拼好参数再执行": [
    "export function runFake(script: string, source: string): Promise<unknown> {",
    '  writeFileSync(script, source, "utf8");',
    "  return new Promise((done) => {",
    '    const args = [script, "status"];',
    '    spawn(process.execPath, args).once("close", done);',
    "  });",
    "}",
  ],
};

const EXEC_SCRIPT_OK: Readonly<Record<string, Lines>> = {
  "先写带进程号的临时文件再改名（runOrca 改好后的写法）": [
    "export function runOrca(h: { root: string }, dir: string, args: readonly string[]): Promise<unknown> {",
    '  const bin = join(h.root, "fake-bin");',
    "  mkdirSync(bin, { recursive: true });",
    '  const target = join(bin, "hc");',
    "  const tmp = `${target}.${String(process.pid)}.tmp`;",
    '  writeFileSync(tmp, "#!/bin/sh\\necho \'{\\"labels\\":{}}\'\\n", { mode: 0o755 });',
    "  renameSync(tmp, target);",
    '  const env = { PATH: `${dir}:${bin}:/usr/bin:/bin` };',
    "  return new Promise((done) => {",
    '    execFile(join(dir, "orca"), [...args], { env }, (err) => done(err));',
    "  });",
    "}",
  ],
  "先写带进程号的临时文件再改名后直接执行": [
    "export function runFake(dir: string): void {",
    '  const script = join(dir, "fake-cli");',
    "  const tmp = `${script}.${String(process.pid)}.tmp`;",
    '  writeFileSync(tmp, "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });',
    "  renameSync(tmp, script);",
    "  execFileSync(script, []);",
    "}",
  ],
  "同一个对象上写的是数据，执行的是别的字段": [
    "export function runFake(files: { script: string; note: string }, text: string): void {",
    '  writeFileSync(files.note, text, "utf8");',
    '  execFileSync(process.execPath, [files.script, "status"]);',
    "}",
  ],
  "写的变量跟执行参数里的字段只是同名": [
    "export function runFake(files: { script: string }, script: string, text: string): void {",
    '  writeFileSync(script, text, "utf8");',
    '  execFileSync(process.execPath, [files.script, "status"]);',
    "}",
  ],
};

describe("#1667 第四块：写出来随后拿去执行的文件也要整份替换", () => {
  it("测试或夹具直接原地写随后被执行的文件（含 runOrca 那种写法）要报，并提示先写临时文件再 renameSync", () => {
    for (const [name, lines] of Object.entries(EXEC_SCRIPT_BAD)) {
      const problems = scan({ [NEW_FILE]: lines });
      expect.soft(problems.length, `${name}：应报出 1 处，实际：\n${format(problems)}`).toBe(1);
      for (const problem of problems) {
        expect.soft(problem.message, name).toContain("renameSync");
        expect.soft(problem.line, name).toBeGreaterThanOrEqual(1);
        expect.soft(problem.line, name).toBeLessThanOrEqual(lines.length);
      }
    }
  });

  it("先写带进程号的临时名再改名换进去放行", () => {
    for (const [name, lines] of Object.entries(EXEC_SCRIPT_OK)) {
      expect.soft(format(scan({ [NEW_FILE]: lines })), name).toBe("");
    }
  });
});

it("#1264 标准 4：扫 apps/server/src 全部测试和夹具，除登记的例外外一处没有；同一次扫描里新加的直接写会被拦", () => {
  const sources = listSourceFiles(SERVER_SRC_DIR)
    .map((path) => ({ path, file: relative(SERVER_SRC_DIR, path).replaceAll("\\", "/") }))
    .filter(({ file }) => !GUARDS_WITH_SAMPLES.includes(file))
    .map(({ path, file }) => ({ file, src: readFileSync(path, "utf8") }));
  expect(sources.length, "应扫到整个目录").toBeGreaterThan(500);
  const planted = [
    { file: "planted-dump.e2e.test.ts", src: (SCRIPT_BAD["直接写注入的路径"]?.lines ?? []).join("\n") },
    { file: "planted-mode.integration.test.ts", src: (POLLED_BAD["直接写"]?.lines ?? []).join("\n") },
  ];
  const problems = scanProbeFileWrites([...sources, ...planted], PROBE_FILE_EXEMPTIONS);
  const real = problems.filter((p) => !p.file.startsWith("planted-"));
  expect(real, format(real)).toEqual([]);
  expect(targetsOf(problems)).toEqual(["planted-dump.e2e.test.ts script-write sessionDumpFile", "planted-mode.integration.test.ts polled-file-write modeFile"]);
});
