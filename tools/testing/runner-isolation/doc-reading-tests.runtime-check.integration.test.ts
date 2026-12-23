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
// git、bash 这类不是 Node 的子进程能管到哪一步，工单要求照实写明，不在这里判。
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
const CHILD_TIMEOUT_MS = 9_000;

// ---- 小测试 ----

/** 四种读法：文件一加载就读、测试里异步读、经夹具读、经 Node 子进程读。值是「读到几个字节」的写法。 */
const VIAS = {
  load: "loaded.length",
  promises: "(await readFile(target)).length",
  fixture: "readThroughFixture(target)",
  child: 'Number(execFileSync(process.execPath, [childReader, target], { encoding: "utf8", env: { PATH: process.env.PATH } }))',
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
    "outcome-reporter.mjs": reporterSource(at("outcomes.json")),
    "tools/byte-count-test-fixture.ts": FIXTURE_SOURCE,
  };
  for (const [id, probe] of Object.entries(PROBES)) files[`tools/${probeFileName(id, probe)}`] = probeSource(ws, id, probe);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(at(path)), { recursive: true });
    await writeFile(at(path), content, "utf8");
  }
  const args = ["--reporter=default", `--reporter=${at("outcome-reporter.mjs")}`, PROBE_PREFIX];
  run = await runIsolatedVitest(ws, args, AbortSignal.timeout(CHILD_TIMEOUT_MS));
  outcomes = parseJson(await readFile(at("outcomes.json"), "utf8"), FileOutcomesSchema);
  for (const id of Object.keys(PROBES)) contentSeen.set(id, await readFile(join(ws.reports, id), "utf8").catch((err: unknown) => String(err)));
});

afterAll(async () => { await workspace?.remove(); });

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
] as const)("#1265 第 3 条：$how：没标记时这个文件红，报错有文档路径和要加的那一行；有标记就绿；两种都照常读到完整内容", ({ bare, marked }) => {
  expect({ bare: outcomeOf(bare), marked: outcomeOf(marked), exitedNonZero: run.code !== null && run.code !== 0 }, run.output)
    .toEqual({ bare: RED, marked: GREEN, exitedNonZero: true });
});

it("#1265 怎么算成功第 3 条：同一次运行里读真实的 docs/decisions.md 红，读临时目录里同名的、读 openapi.json 都不红（自己读、经子进程读都是）", () => {
  const ids = ["load", "load-fake", "child-fake", "load-openapi", "child-openapi"] as const;
  expect(ids.map((id) => [id, outcomeOf(id)]), run.output).toEqual(ids.map((id) => [id, id === "load" ? RED : GREEN]));
});
