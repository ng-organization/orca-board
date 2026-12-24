// #1696 验收预写：旧代码上的哪些失败算复现（标准 3、4、5）。只看检查命令的退出码和输出。
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  createDemoRepo,
  demoTest,
  READ_HERE_IMPORTS,
  type DemoBranch,
  type DemoRepo,
} from "./replay-demo.e2e-helper.ts";

const PORT = "export function clampPort(port: number): number {\n  return port;\n}\n";
const STATE = `import { readFileSync } from "node:fs";
import { join } from "node:path";

export const readState = (dir: string): unknown => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
export const parseCount = (text: string): number => Number(JSON.parse(text));
`;
const SAFE_STATE = `import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import defaults from "./state.json" with { type: "json" };

export const readState = (dir: string): unknown => {
  const path = join(dir, "state.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : defaults;
};
export const parseCount = (text: string): number => {
  try {
    return Number(JSON.parse(text));
  } catch {
    return 0;
  }
};
`;

/** 本 PR 新增、由产品代码读的数据文件：旧代码那份没有，也不该带过去。 */
const DATA_READER = `import { readFileSync } from "node:fs";
import { join } from "node:path";
import names from "./port-names.json" with { type: "json" };

const read = (name: string): string => readFileSync(join(import.meta.dirname, name), "utf8");
export const table = (): string => read("port-table.toml");
export const ranges = (): string => read("port-ranges.toml");
export const portNames = (): unknown => names;
`;
const PRODUCT_DATA = {
  "data.ts": DATA_READER,
  "port-table.toml": "max = 65535\n",
  "port-ranges.toml": "low = 1\n",
  "port-names.json": '{ "http": 80 }\n',
};

const readHere = (file: string): string => `readFileSync(join(import.meta.dirname, "${file}"), "utf8")`;

const readInsideTest = demoTest({
  imports: READ_HERE_IMPORTS,
  name: "演示：测试里读旧代码没有的文件",
  body: `expect(${readHere("port-ranges.toml")}).toContain("low");`,
});
const missingPackage = demoTest({
  imports: ['import { nothing } from "orca-demo-missing-package";'],
  name: "演示：引入没装的包",
  body: "expect(nothing).toBe(1);",
});

const MISSING_FILES: DemoBranch = {
  name: "fix/missing-files",
  files: {
    ...PRODUCT_DATA,
    "missing-at-load.test.ts": demoTest({
      imports: READ_HERE_IMPORTS,
      setup: [`const table = ${readHere("port-table.toml")};`],
      name: "演示：装载时读旧代码没有的文件",
      body: 'expect(table).toContain("max");',
    }),
    "missing-in-test.test.ts": readInsideTest,
    "missing-import.test.ts": demoTest({
      imports: ['import names from "./port-names.json" with { type: "json" };'],
      name: "演示：引入旧代码没有的数据文件",
      body: "expect(names.http).toBe(80);",
    }),
  },
};

const MISSING_MODULES: DemoBranch = {
  name: "fix/missing-modules",
  files: {
    "package.test.ts": missingPackage,
    "relative.test.ts": demoTest({
      imports: ['import { nothing } from "./never-written.ts";'],
      name: "演示：引入哪里都没有的模块",
      body: "expect(nothing).toBe(1);",
    }),
    "dynamic.test.ts": demoTest({
      name: "演示：测试里才引入哪里都没有的模块",
      body: 'const path = "./never-loaded.ts"; expect(await import(path)).toBeDefined();',
    }),
  },
};

const SYNTAX_ERRORS: DemoBranch = {
  name: "fix/syntax-errors",
  files: {
    "broken-test.test.ts": 'import { it } from "vitest";\nit("演示：测试文件语法错", () => {\n  const = ;\n});\n',
    "broken-cases.json": '{ "ports": [80,, }\n',
    "broken-json.test.ts": demoTest({
      imports: ['import cases from "./broken-cases.json" with { type: "json" };'],
      name: "演示：json 夹具语法错",
      body: "expect(cases).toBeDefined();",
    }),
    "broken-test-fixture.ts": "export const ports = [80,, ;\n",
    "broken-helper.test.ts": demoTest({
      imports: ['import { ports } from "./broken-test-fixture.ts";'],
      name: "演示：夹具模块语法错",
      body: "expect(ports).toBeDefined();",
    }),
  },
};

const MIXED_NAME = "复现演示：混着别的失败时，非正端口钳到 1";
const MIXED: DemoBranch = {
  name: "fix/mixed",
  files: {
    ...PRODUCT_DATA,
    "port.ts": "export function clampPort(port: number): number {\n  return port <= 0 ? 1 : port;\n}\n",
    "port.test.ts": demoTest({
      imports: ['import { clampPort } from "./port.ts";'],
      name: MIXED_NAME,
      body: "expect(clampPort(0)).toBe(1);",
    }),
    "missing-in-test.test.ts": readInsideTest,
    "package.test.ts": missingPackage,
  },
};

const parseBadData = { imports: ['import { parseCount } from "./state.ts";'] };

/** 每种算复现的失败单独一条分支：放在一起的话，有一种算数就把别的盖过去了。 */
const COUNTED: readonly (DemoBranch & { readonly title: string })[] = [
  {
    title: "测试用到本 PR 新加的导出",
    name: "fix/new-export",
    files: {
      "port.ts": `${PORT}export const describePort = (port: number): string => \`port \${String(port)}\`;\n`,
      "describe.test.ts": demoTest({
        imports: ['import { describePort } from "./port.ts";'],
        setup: ["const label = describePort(80);"],
        name: "演示：新加的导出",
        body: 'expect(label).toBe("port 80");',
      }),
    },
  },
  {
    title: "测试用到本 PR 新增的产品代码模块",
    name: "fix/new-module",
    files: {
      "port-format.ts": "export const formatPort = (port: number): string => `:${String(port)}`;\n",
      "format.test.ts": demoTest({
        imports: ['import { formatPort } from "./port-format.ts";'],
        name: "演示：新增的产品模块",
        body: 'expect(formatPort(80)).toBe(":80");',
      }),
    },
  },
  {
    title: "被测代码读临时目录里不存在的文件（本 PR 恰好新增了同名文件）",
    name: "fix/temp-enoent",
    files: {
      "state.ts": SAFE_STATE,
      "state.json": '{ "count": 0 }\n',
      "state.test.ts": demoTest({
        imports: [
          'import { mkdtempSync } from "node:fs";',
          'import { tmpdir } from "node:os";',
          'import { join } from "node:path";',
          'import { readState } from "./state.ts";',
        ],
        name: "演示：空目录读状态",
        body: 'expect(readState(mkdtempSync(join(tmpdir(), "orca-demo-state-")))).toEqual({ count: 0 });',
      }),
    },
  },
  {
    title: "被测代码解析坏数据抛 SyntaxError（测试里）",
    name: "fix/parse-in-test",
    files: {
      "state.ts": SAFE_STATE,
      "state.json": '{ "count": 0 }\n',
      "parse.test.ts": demoTest({ ...parseBadData, name: "演示：解析坏数据", body: 'expect(parseCount("{坏")).toBe(0);' }),
    },
  },
  {
    title: "被测代码解析坏数据抛 SyntaxError（装载测试文件时）",
    name: "fix/parse-at-load",
    files: {
      "state.ts": SAFE_STATE,
      "state.json": '{ "count": 0 }\n',
      "parse.test.ts": demoTest({
        ...parseBadData,
        setup: ['const count = parseCount("{坏");'],
        name: "演示：装载时解析坏数据",
        body: "expect(count).toBe(0);",
      }),
    },
  },
];

let repo: DemoRepo;

beforeAll(async () => {
  repo = await createDemoRepo({ "port.ts": PORT, "state.ts": STATE }, [
    MISSING_FILES,
    MISSING_MODULES,
    SYNTAX_ERRORS,
    MIXED,
    ...COUNTED,
  ]);
});

afterAll(async () => {
  await repo.dispose();
});

/** 检查给出了「未通过」的结论（不是检查自己崩了）；返回 missing 里没写出来的那些。 */
async function redVerdict(branch: DemoBranch, missing: readonly string[]) {
  const res = await repo.check(branch.name);
  return {
    code: res.code,
    concluded: res.stderr.includes("未通过"),
    unnamed: missing.filter((name) => !res.stderr.includes(name)),
  };
}

const RED = { code: 1, concluded: true, unnamed: [] };

it("#1696 标准 3：旧代码那份没有的仓库文件读不到不算复现，检查变红并写出缺了哪些文件", async () => {
  expect(await redVerdict(MISSING_FILES, ["port-table.toml", "port-ranges.toml", "port-names.json"])).toEqual(RED);
});

it("#1696 标准 3：装不上模块不算复现，检查变红并写出模块名", async () => {
  expect(await redVerdict(MISSING_MODULES, ["orca-demo-missing-package", "never-written", "never-loaded"])).toEqual(RED);
});

it("#1696 标准 3：测试文件或夹具本身语法错不算复现，检查变红", async () => {
  expect(await redVerdict(SYNTAX_ERRORS, [])).toEqual(RED);
});

it("#1696 标准 4：混着不算数的失败时，只要有一条算数的失败照旧通过", async () => {
  const res = await repo.check(MIXED.name);
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain(MIXED_NAME);
  expect(res.stdout).toContain("AssertionError");
});

it.each(COUNTED)("#1696 标准 5：照旧算复现——$title", async ({ name }) => {
  const res = await repo.check(name);
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain("（通过）");
});
