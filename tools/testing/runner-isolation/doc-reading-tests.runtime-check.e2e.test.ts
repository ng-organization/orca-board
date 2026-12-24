// @reads-real-docs: 起的子 vitest 里，小测试故意读仓库里真实的 .md，好看核对那一步红不红
// 验收预写：#1265 做什么第 3 条「平时跑测试时核对」和「怎么算成功」第 2、3 条。
// 接口：核对挂在测试运行器的统一隔离里（vitest.config.ts 的 setupFiles、globalSetup），unit、integration、e2e 都管。
//   一个测试文件读了真实文档，又没被认出来（见 doc-reading-tests.ts），这个文件就红（测试本身没报错也红），
//   报错里有读了哪个文档的仓库相对路径，和要加的那一行 // @reads-real-docs: <为什么>；写了那一行就绿。
//   读文档那一下照常成功，拿到完整内容：核对不改被测代码看到的行为。
// 做法：只起一次子 vitest（配置原样用仓库的，根目录换到临时目录），一次跑完全部小测试，再逐个文件看红绿和报错。
//   小测试在仓库外的临时目录里，所以核对时要拿正在跑的那个测试文件自己去认，不能只查一份仓库里的名单。
//   文档路径在小测试里是 base64，静态看不出来，免得没写标记也被认出来、该红的没红。
//   子进程那种，起的是 .mjs、按名字引 readFileSync、环境变量从零给，跟仓库里起命令行的测试一样。
//   另两种子进程（审查第 1 轮补）：名字带怪后缀的假命令；中间隔一层、只把 NODE_OPTIONS 传下去的孙进程。
//   预加载不改子进程行为、套着的两层汇报目录都记到，不经子 vitest，直接起子进程判。
// 测试里再起 vitest 的归 e2e。子 vitest 全份只起一次：头一条用到它的测试去跑，后面几条等同一个结果。
// git、bash 这类不是 Node 的子进程能管到哪一步，工单要求照实写明，不在这里判。
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  createIsolatedVitestWorkspace,
  runIsolatedVitest,
  type IsolatedVitestRun,
  type IsolatedVitestWorkspace,
} from "./isolated-vitest.integration-helper.ts";

const REPO = resolve(import.meta.dirname, "..", "..", "..");
const WORK_PREFIX = "orca-doc-reading-check-";
const PROBE_PREFIX = "probe-docs-";
const MARKER = "// @reads-real-docs:";
const CHILD_TIMEOUT_MS = 18_000;

// ---- 小测试 ----

/** 六种读法：文件一加载就读、测试里异步读、经夹具读、经 Node 子进程读、经怪后缀的假命令读、经只留 NODE_OPTIONS 的孙进程读。值是「读到几个字节」的写法。 */
const VIAS = {
  load: "loaded.length",
  promises: "(await readFile(target)).length",
  fixture: "readThroughFixture(target)",
  child: 'Number(execFileSync(process.execPath, [childReader, target], { encoding: "utf8", env: { PATH: process.env.PATH } }))',
  dotted: 'Number(execFileSync(dottedReader, [target], { encoding: "utf8", env: { PATH: process.env.PATH } }))',
  grandchild: 'Number(execFileSync(process.execPath, [relay, target], { encoding: "utf8", env: { PATH: process.env.PATH } }))',
} as const;

interface Probe {
  readonly via: keyof typeof VIAS;
  readonly tail: ".test.ts" | ".integration.test.ts" | ".e2e.test.ts";
  /** 仓库相对路径；fake 为 true 时是临时目录里同名的假文档。 */
  readonly doc: string;
  readonly fake?: true;
  readonly marked?: true;
}

const PROBES = {
  "load": { via: "load", tail: ".test.ts", doc: "docs/decisions.md" },
  "promises": { via: "promises", tail: ".e2e.test.ts", doc: "README.zh-CN.md" },
  "fixture": { via: "fixture", tail: ".integration.test.ts", doc: "GLOSSARY.md" },
  "child": { via: "child", tail: ".integration.test.ts", doc: "docs/ui-copy.md" },
  "load-marked": { via: "load", tail: ".test.ts", doc: "docs/decisions.md", marked: true },
  "promises-marked": { via: "promises", tail: ".e2e.test.ts", doc: "README.zh-CN.md", marked: true },
  "fixture-marked": { via: "fixture", tail: ".integration.test.ts", doc: "GLOSSARY.md", marked: true },
  "child-marked": { via: "child", tail: ".integration.test.ts", doc: "docs/ui-copy.md", marked: true },
  "dotted": { via: "dotted", tail: ".integration.test.ts", doc: "docs/push-guard.md" },
  "dotted-marked": { via: "dotted", tail: ".integration.test.ts", doc: "docs/push-guard.md", marked: true },
  "grandchild": { via: "grandchild", tail: ".integration.test.ts", doc: "docs/privacy-words.md" },
  "grandchild-marked": { via: "grandchild", tail: ".integration.test.ts", doc: "docs/privacy-words.md", marked: true },
  "load-fake": { via: "load", tail: ".test.ts", doc: "docs/decisions.md", fake: true },
  "child-fake": { via: "child", tail: ".integration.test.ts", doc: "docs/decisions.md", fake: true },
  "load-openapi": { via: "load", tail: ".test.ts", doc: "docs/reference/openapi.json" },
  "child-openapi": { via: "child", tail: ".integration.test.ts", doc: "docs/reference/openapi.json" },
} as const satisfies Readonly<Record<string, Probe>>;
type ProbeId = keyof typeof PROBES;

function probeFileName(id: string, probe: Probe): string {
  return `${PROBE_PREFIX}${id}${probe.tail}`;
}

function probeSource(ws: IsolatedVitestWorkspace, id: string, probe: Probe): string {
  const encoded = Buffer.from(join(probe.fake === true ? ws.root : REPO, probe.doc), "utf8").toString("base64");
  return [
    ...(probe.marked === true ? [`${MARKER} 路径是运行时解出来的，程序认不出`] : []),
    'import { execFileSync } from "node:child_process";',
    'import { readFileSync, statSync, writeFileSync } from "node:fs";',
    'import { readFile } from "node:fs/promises";',
    'import { it } from "vitest";',
    'import { readThroughFixture } from "./byte-count-test-fixture.ts";',
    `const childReader = ${JSON.stringify(join(ws.root, "child-reader.mjs"))};`,
    `const dottedReader = ${JSON.stringify(join(ws.root, "gh.real"))};`,
    `const relay = ${JSON.stringify(join(ws.root, "relay.cjs"))};`,
    `const target = Buffer.from(${JSON.stringify(encoded)}, "base64").toString("utf8");`,
    ...(probe.via === "load" ? ["const loaded = readFileSync(target);"] : []),
    `it("reads one file", async () => {`,
    `  const bytes = ${VIAS[probe.via]};`,
    `  writeFileSync(${JSON.stringify(join(ws.reports, id))}, bytes > 0 && bytes === statSync(target).size ? "whole" : "wrong: " + String(bytes));`,
    "});",
    "",
  ].join("\n");
}

const FIXTURE_SOURCE = 'import { readFileSync } from "node:fs";\n\nexport function readThroughFixture(path) { return readFileSync(path).length; }\n';
const CHILD_READER_SOURCE = 'import { readFileSync } from "node:fs";\n\nprocess.stdout.write(String(readFileSync(process.argv[2]).length));\n';

/** 没有认得的后缀、靠 #! 起的 CJS 命令，测试里的假 gh、假 claude 就是这种。 */
const DOTTED_READER_SOURCE = '#!/usr/bin/env node\nconst { readFileSync } = require("node:fs");\nprocess.stdout.write(String(readFileSync(process.argv[2]).length));\n';
/** 产品代码会给子进程筛环境变量，只留 NODE_OPTIONS 这类；照样筛一遍再起下一层。 */
const RELAY_SOURCE = [
  'const { execFileSync } = require("node:child_process");',
  'const { join } = require("node:path");',
  "const env = { NODE_OPTIONS: process.env.NODE_OPTIONS };",
  'process.stdout.write(execFileSync(process.execPath, [join(__dirname, "child-reader.mjs"), process.argv[2]], { env }));',
  "",
].join("\n");

// ---- 逐个文件的结果 ----

/** 子 vitest 跑完时，把每个测试文件的红绿和全部报错（文件级、测试级）写成 JSON。 */
function reporterSource(outFile: string): string {
  return [
    'import { writeFileSync } from "node:fs";',
    'import { basename } from "node:path";',
    "export default class {",
    "  onTestRunEnd(modules) {",
    "    const messagesOf = (m) => [...m.errors(), ...[...m.children.allTests()].flatMap((t) => t.result().errors ?? [])].map((e) => e.message);",
    "    const files = modules.map((m) => ({ file: basename(m.moduleId), state: m.state(), message: messagesOf(m).join(\"\\n\") }));",
    `    writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(files));`,
    "  }",
    "}",
    "",
  ].join("\n");
}

const FileOutcomesSchema = z.array(z.object({ file: z.string(), state: z.string(), message: z.string() }));

let workspace: IsolatedVitestWorkspace | undefined;
let run: IsolatedVitestRun = { code: null, output: "" };
let outcomes: z.infer<typeof FileOutcomesSchema> = [];
const contentSeen = new Map<string, string>();

beforeAll(async () => {
  const ws = await createIsolatedVitestWorkspace(WORK_PREFIX, { withPrebuiltBoardStub: true });
  workspace = ws;
  const at = (...parts: readonly string[]): string => join(ws.root, ...parts);
  const files: Record<string, string> = {
    "docs/decisions.md": "# 假的决定记录\n",
    "child-reader.mjs": CHILD_READER_SOURCE,
    "relay.cjs": RELAY_SOURCE,
    "outcome-reporter.mjs": reporterSource(at("outcomes.json")),
    "tools/byte-count-test-fixture.ts": FIXTURE_SOURCE,
  };
  for (const [id, probe] of Object.entries(PROBES)) files[`tools/${probeFileName(id, probe)}`] = probeSource(ws, id, probe);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(at(path)), { recursive: true });
    await writeFile(at(path), content, "utf8");
  }
  await writeFile(at("gh.real"), DOTTED_READER_SOURCE, { mode: 0o755 });
});

let probesRun: Promise<void> | undefined;

/** 全份共用的那一次子 vitest：头一条调用的测试起它，后面的等同一个结果（跑挂了也是同一个报错）。 */
function runProbesOnce(): Promise<void> {
  probesRun ??= runProbes();
  return probesRun;
}

async function runProbes(): Promise<void> {
  const ws = preparedWorkspace();
  const at = (...parts: readonly string[]): string => join(ws.root, ...parts);
  const args = ["--reporter=default", `--reporter=${at("outcome-reporter.mjs")}`, PROBE_PREFIX];
  run = await runIsolatedVitest(ws, args, AbortSignal.timeout(CHILD_TIMEOUT_MS)).catch((err: unknown) => {
    throw new Error(`子 vitest 没跑完（时限 ${String(CHILD_TIMEOUT_MS)} 毫秒）：${String(err)}`, { cause: err });
  });
  outcomes = parseJson(await readFile(at("outcomes.json"), "utf8"), FileOutcomesSchema);
  for (const id of Object.keys(PROBES)) contentSeen.set(id, await readFile(join(ws.reports, id), "utf8").catch((err: unknown) => String(err)));
}

afterAll(async () => { await workspace?.remove(); });

function preparedWorkspace(): IsolatedVitestWorkspace {
  if (workspace === undefined) throw new Error("workspace was not created");
  return workspace;
}

/** 一个小测试的结果：读到完整内容没有、文件红还是绿、报错点名了文档和要加的那一行没有。 */
function outcomeOf(id: ProbeId): { readonly read: string | undefined; readonly state: string; readonly namesDoc: boolean; readonly saysFix: boolean } {
  const probe: Probe = PROBES[id];
  const found = outcomes.find((item) => item.file === probeFileName(id, probe));
  const message = found?.message ?? "";
  return { read: contentSeen.get(id), state: found?.state ?? "not run", namesDoc: message.includes(probe.doc), saysFix: message.includes(MARKER) };
}

const RED = { read: "whole", state: "failed", namesDoc: true, saysFix: true };
const GREEN = { read: "whole", state: "passed", namesDoc: false, saysFix: false };

it.for([
  { how: "直接读（文件一加载就读，unit）", bare: "load", marked: "load-marked" },
  { how: "直接读（测试里异步读，e2e）", bare: "promises", marked: "promises-marked" },
  { how: "经夹具读（integration）", bare: "fixture", marked: "fixture-marked" },
  { how: "经 Node 子进程读（integration）", bare: "child", marked: "child-marked" },
  { how: "经怪后缀的 CJS 假命令读（integration）", bare: "dotted", marked: "dotted-marked" },
  { how: "经只留 NODE_OPTIONS 的孙进程读（integration）", bare: "grandchild", marked: "grandchild-marked" },
] as const)("#1265 第 3 条：$how：没标记时这个文件红，报错有文档路径和要加的那一行；有标记就绿；两种都照常读到完整内容", async ({ bare, marked }) => {
  await runProbesOnce();
  expect({ bare: outcomeOf(bare), marked: outcomeOf(marked), exitedNonZero: run.code !== null && run.code !== 0 }, run.output)
    .toEqual({ bare: RED, marked: GREEN, exitedNonZero: true });
});

it("#1265 怎么算成功第 3 条：同一次运行里读真实的 docs/decisions.md 红，读临时目录里同名的、读 openapi.json 都不红（自己读、经子进程读都是）", async () => {
  await runProbesOnce();
  const ids = ["load", "load-fake", "child-fake", "load-openapi", "child-openapi"] as const;
  expect(ids.map((id) => [id, outcomeOf(id)]), run.output).toEqual(ids.map((id) => [id, id === "load" ? RED : GREEN]));
});

// ---- 直接起子进程：这个测试进程自己就装着守卫 ----

it("#1265 预加载不改 CJS 子进程的行为：同步抛错的来源仍是 uncaughtException，nextTick 仍先于 Promise，module.parent 仍是 null", async () => {
  const script = join(preparedWorkspace().root, "behaviour.cjs");
  await writeFile(script, [
    "const seen = [process.env.NODE_OPTIONS.includes('docs-guard'), module.parent === null];",
    "process.on('uncaughtException', (err, origin) => { seen.push(origin); });",
    "process.on('exit', () => { process.stdout.write(seen.join(' ')); });",
    "process.nextTick(() => { seen.push('tick'); });",
    "Promise.resolve().then(() => { seen.push('micro'); });",
    "throw new Error('boom');",
    "",
  ].join("\n"), "utf8");
  const child = spawnSync(process.execPath, [script], { encoding: "utf8" });
  expect({ code: child.status, stdout: child.stdout }, child.stderr).toEqual({ code: 0, stdout: "true true uncaughtException tick micro" });
});

it("#1265 套着的两层汇报目录都记到，目录名带空格也行", async () => {
  const dirs = [join(preparedWorkspace().root, "outer reads"), join(preparedWorkspace().root, "inner reads")];
  for (const dir of dirs) await mkdir(dir);
  const NODE_OPTIONS = dirs.map((dir) => `--disable-warning=orca-doc-reads:${encodeURIComponent(dir)}`).join(" ");
  const args = [join(preparedWorkspace().root, "child-reader.mjs"), join(REPO, "GLOSSARY.md")];
  const child = spawnSync(process.execPath, args, { encoding: "utf8", env: { PATH: process.env["PATH"], NODE_OPTIONS } });
  const reported = await Promise.all(dirs.map(async (dir) => {
    const names = await readdir(dir);
    return Promise.all(names.map((name) => readFile(join(dir, name), "utf8")));
  }));
  expect({ code: child.status, reported }, child.stderr).toEqual({ code: 0, reported: [["GLOSSARY.md\n"], ["GLOSSARY.md\n"]] });
});
