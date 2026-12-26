import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { classifyProtectedPath } from "@orca-board/leak-scan";
import { expect, it } from "vitest";
import { z } from "zod";
import { checkLayout, type LayoutCheckSource } from "../../layout/check-layout.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const NUMBERED_LIST = "docs/reference/legacy-tests/numbered-test-files.json";
const SOURCE_READ_LIST = "docs/reference/legacy-tests/source-text-read-files.json";
const BASELINE_SCRIPT = "tools/quality/legacy-tests/baseline-legacy-tests.ts";
const LISTS = [NUMBERED_LIST, SOURCE_READ_LIST] as const;

const SERVER = "apps/server/src/service/work-groups";
const CONTRACT = "packages/contract/src/quota";
const BOARD = "apps/board/src/questions";
const TOOLS = "tools/quality/lint";
const SIBLINGS = [`${SERVER}/foo.ts`, `${CONTRACT}/foo.ts`, `${BOARD}/QuestionCard.tsx`, `${TOOLS}/foo.ts`];

const LEGACY = `${SERVER}/foo-1001.test.ts`;
const LEGACY_FIXTURE = `${SERVER}/foo-1001-test-fixture.ts`;
const ADDED = `${SERVER}/foo-1300.test.ts`;

const READS_SOURCE = [
  'import { readFileSync } from "node:fs";',
  'import { join } from "node:path";',
  'export const text = readFileSync(join(import.meta.dirname, "foo.ts"), "utf8");',
  "",
].join("\n");
const READS_JSON = READS_SOURCE.replace("foo.ts", "foo.json");

type SourceWithBaseline = LayoutCheckSource & {
  readonly readBaselineFileText?: (filePath: string) => Promise<string | null>;
};
type ListTexts = Readonly<Partial<Record<(typeof LISTS)[number], readonly string[]>>>;

interface RepoState {
  readonly files: readonly string[];
  readonly lists: ListTexts;
  readonly baseLists?: ListTexts;
  readonly texts?: Readonly<Record<string, string>>;
}

function toTextMap(lists: ListTexts): Map<string, string> {
  return new Map(Object.entries(lists).map(([path, entries]) => [path, `${JSON.stringify(entries, null, 2)}\n`]));
}

function makeSource(state: RepoState): SourceWithBaseline {
  const current = new Map([...toTextMap(state.lists), ...Object.entries(state.texts ?? {})]);
  const source: LayoutCheckSource = {
    listTrackedFiles: () => Promise.resolve([...new Set([...SIBLINGS, ...state.files, ...Object.keys(state.lists)])]),
    readTrackedFileText: (filePath) => Promise.resolve(current.get(filePath) ?? null),
  };
  if (state.baseLists === undefined) return source;
  const base = toTextMap(state.baseLists);
  return { ...source, readBaselineFileText: (filePath) => Promise.resolve(base.get(filePath) ?? null) };
}

async function violationLines(state: RepoState): Promise<readonly string[]> {
  const result = await checkLayout(makeSource(state));
  return result.violations.map((v) => `${v.path}: ${v.message}`);
}

async function reported(state: RepoState, paths: readonly string[]): Promise<readonly string[]> {
  const lines = await violationLines(state);
  return paths.filter((path) => lines.some((line) => line.includes(path)));
}

const EMPTY: ListTexts = { [NUMBERED_LIST]: [], [SOURCE_READ_LIST]: [] };

it("第 1 条：新增带单号或返工轮次号的测试、夹具、辅助文件，一个不漏都拦下", async () => {
  const bad = [
    `${SERVER}/foo-1300.test.ts`,
    `${SERVER}/foo.1300.test.ts`,
    `${SERVER}/foo-1300-test-fixture.ts`,
    `${SERVER}/foo-1300-page-test-fixture.tsx`,
    `${SERVER}/foo-r2.test.ts`,
    `${SERVER}/foo.r3.test.ts`,
    `${SERVER}/foo-r2.edge.test.ts`,
    `${SERVER}/foo-1300-gates.integration.test.ts`,
    `${SERVER}/foo.queue-1300.e2e.test.ts`,
    `${SERVER}/foo-404.test.ts`,
    `${SERVER}/foo-13000.test.ts`,
    `${SERVER}/foo-1300.acceptance.test.ts`,
    `${SERVER}/foo-1300.integration-helper.ts`,
    `${SERVER}/foo-1300.e2e-helper.ts`,
    `${CONTRACT}/foo-1300.test.ts`,
    `${CONTRACT}/foo-1300-test-fixture.ts`,
    `${BOARD}/QuestionCard.step-1300.test.tsx`,
    `${TOOLS}/foo.1300.test.ts`,
  ];
  expect(await reported({ files: bad, lists: EMPTY, baseLists: EMPTY }, bad)).toEqual(bad);
  expect(await reported({ files: bad, lists: {}, baseLists: {} }, bad), "清单文件不存在时当作空清单，照样拦").toEqual(bad);
});

it("第 1、4 条：按功能命名的测试、紧贴字母的数字、位数不对的数字、业务源码名里的数字都放过", async () => {
  const good = [
    `${SERVER}/foo.queue.test.ts`,
    `${SERVER}/foo.queue-order.integration.test.ts`,
    `${SERVER}/foo-queue-test-fixture.ts`,
    `${SERVER}/foo.utf8.test.ts`,
    `${SERVER}/foo-h264.test.ts`,
    `${SERVER}/foo.oauth2-login.e2e.test.ts`,
    `${SERVER}/foo-sha256-test-fixture.ts`,
    `${SERVER}/foo-12.test.ts`,
    `${SERVER}/foo-123456.test.ts`,
    `${SERVER}/retry-1300.ts`,
    `${SERVER}/http-404-page.ts`,
    `${SERVER}/protocol-r2.ts`,
    `${CONTRACT}/foo.queue.test.ts`,
    `${CONTRACT}/foo.utf8.test.ts`,
    `${BOARD}/QuestionCard.empty-state.test.tsx`,
    `${TOOLS}/foo.h264.test.ts`,
  ];
  expect(await reported({ files: good, lists: EMPTY, baseLists: EMPTY }, good)).toEqual([]);
});

it("第 1、4 条：清单里的存量文件原样还在就放过，同目录新增的照拦；老调用方不传基准读法也一样，不崩", async () => {
  const files = [LEGACY, LEGACY_FIXTURE, ADDED];
  const lists: ListTexts = { ...EMPTY, [NUMBERED_LIST]: [LEGACY_FIXTURE, LEGACY] };
  expect(await reported({ files, lists, baseLists: lists }, [...files, ...LISTS])).toEqual([ADDED]);
  expect(await reported({ files, lists }, [...files, ...LISTS])).toEqual([ADDED]);
});

it("第 1 条：清单里的旧文件改名成另一个带单号的名字，改不改清单都拦", async () => {
  const baseLists: ListTexts = { ...EMPTY, [NUMBERED_LIST]: [LEGACY] };
  expect(await reported({ files: [ADDED], lists: baseLists, baseLists }, [LEGACY, ADDED])).toEqual([LEGACY, ADDED]);
  const followed: ListTexts = { ...EMPTY, [NUMBERED_LIST]: [ADDED] };
  expect(await reported({ files: [ADDED], lists: followed, baseLists }, [LEGACY, ADDED])).toEqual([ADDED]);
});

interface ListCase {
  readonly name: string;
  readonly list: (typeof LISTS)[number];
  readonly kept: string;
  readonly extra: string;
  readonly fixed: string;
}

const LIST_CASES: readonly ListCase[] = [
  { name: "带单号的清单", list: NUMBERED_LIST, kept: LEGACY, extra: ADDED, fixed: `${SERVER}/foo.queue.test.ts` },
  { name: "读源码的清单", list: SOURCE_READ_LIST, kept: `${SERVER}/foo.scan.test.ts`, extra: `${SERVER}/foo.wiring.test.ts`, fixed: `${SERVER}/foo.queue.test.ts` },
];

const TEXTS = {
  [`${SERVER}/foo.scan.test.ts`]: READS_SOURCE,
  [`${SERVER}/foo.wiring.test.ts`]: READS_SOURCE,
  [`${SERVER}/foo.queue.test.ts`]: READS_JSON,
};

it.each(LIST_CASES)("第 1、3 条：$name 比基准多一行就拦，只报多出来的那行", async ({ list, kept, extra }) => {
  const state: RepoState = {
    files: [kept, extra],
    lists: { ...EMPTY, [list]: [kept, extra] },
    baseLists: { ...EMPTY, [list]: [kept] },
    texts: TEXTS,
  };
  expect(await reported(state, [kept, extra])).toEqual([extra]);
});

it.each(LIST_CASES)("第 1、3 条：$name 里的文件已删或已不违规却还列着就拦，报错指明要改哪份清单", async ({ list, kept, extra, fixed }) => {
  const lists: ListTexts = { ...EMPTY, [list]: [kept, extra, fixed] };
  const state: RepoState = { files: [kept, fixed], lists, baseLists: lists, texts: TEXTS };
  expect(await reported(state, [kept, extra, fixed])).toEqual([extra, fixed]);
  const stale = (await violationLines(state)).filter((line) => line.includes(extra) || line.includes(fixed));
  for (const line of stale) expect(line).toMatch(/legacy-tests/u);
});

it.each(LIST_CASES)("第 1、3、4 条：$name 首次引入（基准上没有）放行；变短且文件确实删了放行", async ({ list, kept, extra }) => {
  const both: ListTexts = { ...EMPTY, [list]: [kept, extra] };
  const watched = [kept, extra, ...LISTS];
  expect(await reported({ files: [kept, extra], lists: both, baseLists: {}, texts: TEXTS }, watched)).toEqual([]);
  const shorter: ListTexts = { ...EMPTY, [list]: [kept] };
  expect(await reported({ files: [kept], lists: shorter, baseLists: both, texts: TEXTS }, watched)).toEqual([]);
  expect(await reported({ files: [kept, extra], lists: both, baseLists: shorter, texts: TEXTS }, watched)).toContain(extra);
});

it("第 1、3 条：普通 PR 删得掉同时列在两份清单里的存量测试：清单不受防改松守卫保护，两行都删就放行，漏删哪一份都拦", async () => {
  expect(LISTS.map((list) => ({ list, kind: classifyProtectedPath(list).kind }))).toEqual(LISTS.map((list) => ({ list, kind: "none" })));

  const baseLists: ListTexts = { [NUMBERED_LIST]: [LEGACY], [SOURCE_READ_LIST]: [LEGACY] };
  const deleted: RepoState = { files: [], lists: EMPTY, baseLists };
  expect(await reported(deleted, [LEGACY, ...LISTS])).toEqual([]);
  for (const list of LISTS) {
    const missedOne: RepoState = { ...deleted, lists: { ...EMPTY, [list]: [LEGACY] } };
    expect(await reported(missedOne, [LEGACY, ...LISTS]), `只漏删 ${list} 里那一行`).toEqual([LEGACY, list]);
  }
});

it("第 1 条：根 package.json 有 baseline:legacy-tests，指向重新生成清单的脚本", () => {
  const { scripts } = parseJson(
    readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
    z.object({ scripts: z.record(z.string(), z.string()) }),
  );
  expect(scripts["baseline:legacy-tests"] ?? "").toContain(BASELINE_SCRIPT);
});
