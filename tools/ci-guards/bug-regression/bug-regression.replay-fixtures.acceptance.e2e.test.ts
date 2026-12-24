// #1696 验收预写：回放旧代码时带哪些夹具（标准 1、2、6）。只看检查命令的退出码和输出。
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDemoRepo, demoTest, READ_HERE_IMPORTS, type DemoRepo } from "./replay-demo.e2e-helper.ts";

const PASSED_ON_OLD = "在合并基准的旧代码上全部通过";
const BYTES = [0xff, 0xfe, 0x00, 0x80, 0x0d, 0x0a, 0x41];
const WORKFLOW = "repo:.github/workflows/demo-replay.yml";

const BUGGY_PORT = "export function clampPort(port: number): number {\n  return port;\n}\n";
const SETTINGS = `import { readFileSync } from "node:fs";
import { join } from "node:path";
import limits from "./port-limits.json" with { type: "json" };

const read = (...parts: string[]): string => readFileSync(join(import.meta.dirname, ...parts), "utf8").trim();

export const minPort = (): number => limits.min;
export const unit = (): string => read("port-units.toml");
export const banner = (name: string): string => read("port-banners", \`\${name}.txt\`);
`;

const BASE_FILES = {
  "port.ts": BUGGY_PORT,
  "settings.ts": SETTINGS,
  "port-limits.json": '{ "min": 0 }\n',
  "port-units.toml": "udp\n",
  "port-banners/hello.txt": "v1\n",
  "demo-screens/known.txt": "80\n",
  [WORKFLOW]: "timeout-minutes: 1\n",
};

const casesByRead = (name: string, body: string): string =>
  demoTest({
    imports: [...READ_HERE_IMPORTS, 'import { clampPort } from "./port.ts";'],
    name,
    body: `const cases: number[] = JSON.parse(readFileSync(join(import.meta.dirname, "port-cases.json"), "utf8")); ${body}`,
  });

/** 假改动：产品代码只是换了个写法，新测试靠 `.json` 夹具，旧代码上本来就是绿的。 */
const FAKE_FIX_JSON = {
  name: "fix/json-fixture",
  files: {
    "port.ts": "export function clampPort(port: number): number {\n  return Number(port);\n}\n",
    "port-cases.json": "[80, 443]\n",
    "port-names.json": '{ "http": 80 }\n',
    "port-read.test.ts": casesByRead("演示：读 json 夹具", "expect(cases.map(clampPort)).toEqual(cases);"),
    "port-import.test.ts": demoTest({
      imports: ['import { clampPort } from "./port.ts";', 'import names from "./port-names.json" with { type: "json" };'],
      name: "演示：引入 json 夹具",
      body: "expect(clampPort(names.http)).toBe(80);",
    }),
  },
};

const FOLDER_FIXTURES = {
  name: "fix/folder-fixtures",
  files: {
    "demo-screens/idle.txt": "80\n443\n",
    "demo-screens/known.txt": "80\n8080\n",
    "demo-screens/narrow/wrapped.txt": "22\n",
    "screens-test-fixture.ts": `import { readFileSync } from "node:fs";
import { join } from "node:path";

export const screen = (name: string): number[] =>
  readFileSync(join(import.meta.dirname, "demo-screens", \`\${name}.txt\`), "utf8").trim().split("\\n").map(Number);
`,
    "screens.test.ts": demoTest({
      imports: ['import { clampPort } from "./port.ts";', 'import { screen } from "./screens-test-fixture.ts";'],
      name: "演示：读功能文件夹里的画面",
      body: 'expect(["idle", "known", "narrow/wrapped"].map((name) => screen(name).map(clampPort))).toEqual([[80, 443], [80, 8080], [22]]);',
    }),
  },
};

const BINARY_FIXTURE = {
  name: "fix/binary-fixture",
  binaryFiles: { "demo-frames/raw.bin": BYTES },
  files: {
    "frames.test.ts": demoTest({
      imports: READ_HERE_IMPORTS,
      name: "演示：夹具字节原样",
      body: `expect([...readFileSync(join(import.meta.dirname, "demo-frames", "raw.bin"))]).toEqual(${JSON.stringify(BYTES)});`,
    }),
  },
};

/** 修法全在产品代码读的数据和配置里；期望值放在只有测试读的夹具里。 */
const DATA_FIX_NAMES = [
  "演示：静态引入的数据文件改对了下限",
  "演示：按文件名读的配置改对了单位",
  "演示：测试也直接读的产品配置改对了",
  "演示：功能文件夹里产品在读的模板改对了",
  "演示：工作流配置改对了时限",
] as const;
const DATA_FIX_BODIES = [
  "expect(minPort()).toBe(expected().min);",
  "expect(unit()).toBe(expected().unit);",
  'expect(read("port-units.toml").trim()).toBe(expected().unit);',
  'expect(banner("hello")).toBe(expected().banner);',
  'expect(read("../../../../.github/workflows/demo-replay.yml").trim()).toBe(expected().workflow);',
];
const DATA_FIX = {
  name: "fix/product-data",
  files: {
    "port-limits.json": '{ "min": 1 }\n',
    "port-units.toml": "tcp\n",
    "port-banners/hello.txt": "v2\n",
    [WORKFLOW]: "timeout-minutes: 10\n",
    "settings-expected.json": '{ "min": 1, "unit": "tcp", "banner": "v2", "workflow": "timeout-minutes: 10" }\n',
    "settings.test.ts": [
      'import { readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { expect, it } from "vitest";',
      'import { banner, minPort, unit } from "./settings.ts";',
      'const read = (name: string): string => readFileSync(join(import.meta.dirname, name), "utf8");',
      'const expected = () => JSON.parse(read("settings-expected.json"));',
      ...DATA_FIX_NAMES.map((name, i) => `it(${JSON.stringify(name)}, () => {\n  ${String(DATA_FIX_BODIES[i])}\n});`),
      "",
    ].join("\n"),
  },
};

const REAL_FIX = {
  name: "fix/real-with-fixture",
  files: {
    "port.ts": "export function clampPort(port: number): number {\n  return port <= 0 ? 1 : port;\n}\n",
    "port-cases.json": "[0, -5]\n",
    "port.test.ts": casesByRead("复现演示：夹具里的非正端口钳到 1", "expect(cases.map(clampPort)).toEqual([1, 1]);"),
  },
};

let repo: DemoRepo;

beforeAll(async () => {
  repo = await createDemoRepo(BASE_FILES, [FAKE_FIX_JSON, FOLDER_FIXTURES, BINARY_FIXTURE, DATA_FIX, REAL_FIX]);
});

afterAll(async () => {
  await repo.dispose();
});

it("#1696 标准 1：靠 .json 夹具、旧代码上本来是绿的假 bug 改动，夹具带过去后测试全过，检查变红", async () => {
  const res = await repo.check(FAKE_FIX_JSON.name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain(PASSED_ON_OLD);
});

it("#1696 标准 2：功能文件夹里只有测试在读的夹具（新增的、改动过的、子目录里的）认得出、带过去", async () => {
  const res = await repo.check(FOLDER_FIXTURES.name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain(PASSED_ON_OLD);
});

it("#1696 标准 2：夹具按字节原样带过去（不是 UTF-8 文本的也一样）", async () => {
  const res = await repo.check(BINARY_FIXTURE.name);
  expect(res.code, res.stdout).toBe(1);
  expect(res.stderr).toContain(PASSED_ON_OLD);
});

it("#1696 标准 2：产品代码在读的数据、配置文件和工作流配置不带，只带测试夹具，真复现的照旧通过", async () => {
  const res = await repo.check(DATA_FIX.name);
  expect(res.code, res.stderr).toBe(0);
  for (const name of DATA_FIX_NAMES) expect(res.stdout).toContain(name);
  expect(res.stdout).toContain("AssertionError");
  expect(res.stdout).not.toContain("ENOENT");
});

it("#1696 标准 6：靠 .json 夹具真复现了的 bug 单照旧通过，旧代码上是断言失败而不是找不到夹具", async () => {
  const res = await repo.check(REAL_FIX.name);
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain("复现演示：夹具里的非正端口钳到 1");
  expect(res.stdout).toContain("AssertionError");
  expect(res.stdout).not.toContain("ENOENT");
});
