// #195 验收预写：第 2 条。在小的临时工作区里（根配置 + 真的 packages/host-runtime + 其余工作区包空壳），
// 往 host-runtime 里故意放一处违规，进程内用仓库真实规则跑 checkLayout 和 dependency-cruiser，
// 断言变红，且报错里在出事路径附近写明移到哪、改成什么名（按关键字判，不绑原文）。
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  cleanupWorkDirs,
  createSmallLayoutRepo,
  runSmallChecksInProcess,
  writeFiles,
} from "../testing/fixtures/layout-acceptance.e2e-helper.ts";

const WORK_PREFIX = join(tmpdir(), "orca-acceptance-195-");
const workDirs: string[] = [];

afterEach(async () => {
  await cleanupWorkDirs(workDirs, WORK_PREFIX);
});

// 出事路径所在的行和紧跟的 3 行：报错里「移到哪、改成什么名」应写在这附近。
function excerptAround(output: string, needle: string): string {
  const lines = output.split("\n");
  return lines.flatMap((line, idx) => (line.includes(needle) ? lines.slice(idx, idx + 4) : [])).join("\n");
}

const SRC = "packages/host-runtime/src";
const MOD = "export const VALUE = 1;\n";
const TEST = 'import { expect, it } from "vitest";\n\nit("works", () => {\n  expect(1).toBe(1);\n});\n';
// 「移进哪个功能文件夹」：写出词表里的功能名、占位写法（如 src/<功能>/），或指向 tools/layout/ 下的词表/登记处。
const FEATURE_HINT = /tools\/layout\/|<[^>\s]+>|\b(?:agents|config|conversation|credentials|env|pairing|paths|questions|shared|terminals)\b/u;

interface ViolationCase {
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
  readonly removeDir?: string;
  readonly needle: string;
  readonly hint: RegExp;
}

const VIOLATIONS: readonly ViolationCase[] = [
  {
    name: "第 2 条（按功能分）：src/ 下不在词表的文件夹 frobnicate/ 变红，报错指明改成词表里的功能名",
    files: { [`${SRC}/frobnicate/frob.ts`]: MOD },
    needle: "frobnicate",
    hint: FEATURE_HINT,
  },
  {
    name: "第 2 条（按功能分）：技术分类文件夹 components/ 变红，报错指明移进哪个功能文件夹",
    files: { [`${SRC}/components/port-view.ts`]: MOD },
    needle: "src/components",
    hint: FEATURE_HINT,
  },
  {
    name: "第 2 条（按功能分，12-08 组长改）：acceptance/ 不在词表、不放行，照样报按功能分的错",
    files: { [`${SRC}/acceptance/port.e2e.test.ts`]: TEST },
    needle: "src/acceptance",
    hint: /\.acceptance\.|tools\/layout\/|<[^>\s]+>|\b(?:config|credentials|env|paths)\b/u,
  },
  {
    name: "第 2 条（起名）：foo-utils.ts 变红，报错给出新名字 foo.ts",
    files: { [`${SRC}/config/foo-utils.ts`]: MOD },
    needle: "foo-utils",
    hint: /(?<![\w.-])foo(?:-<[^>]+>)?\.ts/u,
  },
  {
    name: "第 2 条（起名）：segment3-layout.ts 变红，报错给出新名字 layout.ts",
    files: { [`${SRC}/paths/segment3-layout.ts`]: MOD },
    needle: "segment3-layout",
    hint: /(?<![\w.-])layout\.ts/u,
  },
  {
    name: "第 2 条（起名）：port-regressions.test.ts 变红，报错给出 port.test.ts",
    files: { [`${SRC}/config/port-regressions.test.ts`]: TEST },
    needle: "port-regressions",
    hint: /(?<![\w.-])port\.test\.ts/u,
  },
  {
    name: "第 2 条（起名）：port-review.test.ts 变红，报错给出 port.test.ts",
    files: { [`${SRC}/config/port-review.test.ts`]: TEST },
    needle: "port-review",
    hint: /(?<![\w.-])port\.test\.ts/u,
  },
  {
    name: "第 2 条（起名）：port-audit.e2e.test.ts 变红，报错给出 port.e2e.test.ts",
    files: { [`${SRC}/config/port-audit.e2e.test.ts`]: TEST },
    needle: "port-audit",
    hint: /(?<![\w.-])port\.e2e\.test\.ts/u,
  },
  {
    name: "第 2 条（有子文件夹的层不散放文件）：有子文件夹的 src/ 根上散放没登记的文件变红，报错指明移进功能文件夹",
    files: { [`${SRC}/runtime-version.ts`]: MOD },
    needle: "runtime-version",
    hint: FEATURE_HINT,
  },
  {
    name: "第 2 条（测试放哪）：没有同名被测文件的 orphan.test.ts 变红，报错指明改名或移到哪",
    files: { [`${SRC}/config/orphan.test.ts`]: TEST },
    needle: "orphan.test.ts",
    hint: /(?<![\w.-])config(?:\.[\w-]+)*\.test\.ts|(?<![\w.-])orphan\.ts|testing\//u,
  },
  {
    name: "第 2 条（测试放哪）：src/ 根上的 index.test.ts 变红，报错指明移到哪",
    files: { [`${SRC}/index.test.ts`]: TEST },
    needle: "src/index.test.ts",
    hint: /testing\/|tools\/layout\/|<[^>\s]+>|\b(?:config|credentials|env|paths)\b/u,
  },
  {
    name: "第 2 条（不放分散说明）：包里的 README.md 变红，报错指明说明该放哪",
    files: { "packages/host-runtime/README.md": "# host-runtime\n" },
    needle: "host-runtime/README.md",
    hint: /docs\/(?!adr\/0012)|GLOSSARY/u,
  },
  {
    name: "第 2 条（按功能分）：功能文件夹里只转手的 index.ts 变红，报错指明直接从哪引或删掉",
    files: { [`${SRC}/config/index.ts`]: 'export { isValidPortNumber } from "./port.ts";\n' },
    needle: "config/index.ts",
    hint: /(?<![\w.-])port\.ts|src\/index\.ts|删|remove|delete/iu,
  },
  {
    name: "第 2 条（shared）：shared/ 里的文件引了功能文件夹 config/ 变红",
    files: {
      [`${SRC}/shared/clock.ts`]: 'import { isValidPortNumber } from "../config/port.ts";\n\nexport const CLOCK_PORT_OK = isValidPortNumber;\n',
      [`${SRC}/env/env-clock.ts`]: 'import { CLOCK_PORT_OK } from "../shared/clock.ts";\n\nexport const ENV_CLOCK = CLOCK_PORT_OK;\n',
      [`${SRC}/paths/paths-clock.ts`]: 'import { CLOCK_PORT_OK } from "../shared/clock.ts";\n\nexport const PATHS_CLOCK = CLOCK_PORT_OK;\n',
    },
    needle: "shared/clock",
    hint: /config/u,
  },
  {
    name: "第 2 条（shared）：shared/ 里只被 credentials 一个功能引的文件变红，报错指明移到 credentials",
    files: {
      [`${SRC}/shared/clock.ts`]: "export const CLOCK_START = 0;\n",
      [`${SRC}/credentials/credential-clock.ts`]: 'import { CLOCK_START } from "../shared/clock.ts";\n\nexport const CREDENTIAL_CLOCK = CLOCK_START;\n',
    },
    needle: "shared/clock",
    hint: /credentials/u,
  },
  {
    name: "第 2 条（按功能分）：包的 src/ 下不分功能文件夹、平铺几个文件变红，报错指明分功能或去哪登记单功能包",
    removeDir: SRC,
    files: {
      [`${SRC}/index.ts`]: 'export { PORT_FLOOR } from "./port.ts";\n',
      [`${SRC}/port.ts`]: "export const PORT_FLOOR = 1024;\n",
      [`${SRC}/locations.ts`]: MOD,
      [`${SRC}/scrub.ts`]: MOD,
    },
    needle: "host-runtime/src",
    hint: FEATURE_HINT,
  },
];

it.each(VIOLATIONS)("$name", async ({ files, removeDir, needle, hint }) => {
  const small = await createSmallLayoutRepo({ prefix: WORK_PREFIX, includeHostRuntime: true });
  workDirs.push(small.work);
  if (removeDir !== undefined) await rm(join(small.repo, removeDir), { recursive: true, force: true });
  await writeFiles(small.repo, files);
  const result = await runSmallChecksInProcess(small);
  expect(result.failed, result.output).toBe(true);
  expect(result.output).toContain(needle);
  expect(excerptAround(result.output, needle), result.output).toMatch(hint);
});
