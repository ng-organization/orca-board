// 验收测试：在临时目录里放一份词典包的副本，往里加词典小文件（`*.part.ts`），别的一概不改。
// 标准 1：Node 直接跑、打包后都读得到；键和占位符有类型，键写错、少传占位符都报类型错。
// 标准 2：小文件不成对时，一加载词典包就报错，写明文件（各种错法在 message-parts.test.ts 里测）。
// 标准 3：一份小文件都没有时，两份词典跟旧词典相同（守护，现在就绿）。
// 标准 4：打包产物里没有 node:fs（守护，现在就绿）。
// 标准 5：认小文件的筛选，跟后台服务的加载程序、放置检查、发版打包对同一批文件名结论一致。
// 还没有的文件一律在运行时按路径加载：功能未写时测试跑不过，但能过类型检查与 lint，补齐后无需改动。
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PACKAGE_REL = "packages/i18n";
const LOCALES = ["en", "zh-CN"] as const;

interface CommandOutcome {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const SAMPLE_PART_FILES: Readonly<Record<string, string>> = {
  "zh-CN/sample_notice.part.ts": [
    "export const part = {",
    '  "sample_notice.saved": "**已保存。**后面的话照常显示",',
    '  "sample_notice.unread": "{project} 有 {count} 条没读",',
    "} as const;",
    'declare module "../src/message-parts.ts" {',
    '  interface ZhCnMessageParts { "sample_notice": typeof part }',
    "}",
    "",
  ].join("\n"),
  "en/sample_notice.part.ts": [
    'import { defineTranslation } from "../src/types.ts";',
    'import type { part as zhCnPart } from "../zh-CN/sample_notice.part.ts";',
    "export const part = defineTranslation<typeof zhCnPart>()({",
    '  "sample_notice.saved": "**Saved.** The rest reads as usual",',
    '  "sample_notice.unread": { one: "{count} unread item in {project}", other: "{count} unread items in {project}" },',
    "});",
    'declare module "../src/message-parts.ts" {',
    '  interface EnMessageParts { "sample_notice": typeof part }',
    "}",
    "",
  ].join("\n"),
};

/** 该收的和不该收的混在一起放进两个语言目录；每份带一条自己的词条，收没收看词条在不在。 */
const COLLECTED_NAMES = ["contest.part.ts", "plain.part.ts", "plain.testing.part.ts", "work-groups.part.ts"] as const;
const LEFT_OUT_NAMES = [
  "coverage/in-coverage.part.ts",
  "dist/in-dist.part.ts",
  "node_modules/in-modules.part.ts",
  "plain-test-fixture.part.ts",
  "plain.e2e-helper.part.ts",
  "plain.integration-helper.part.ts",
  "plain.integration.test.part.ts",
  "plain.part-test-fixture.ts",
  "plain.part.test.ts",
  "plain.test.part.ts",
  "testing/in-testing.part.ts",
  "unlisted.ts",
] as const;
/** 词典只收语言目录里直接放的；后台服务各层都收，所以这一份不拿去跟它比。 */
const NESTED_NAME = "nested/in-nested.part.ts";
const PROBE_NAMES: readonly string[] = [...COLLECTED_NAMES, ...LEFT_OUT_NAMES];

function probeKey(name: string): string {
  return `${name.slice(name.lastIndexOf("/") + 1).replace(/(?:\.part)?\.ts$/u, "")}.probe`;
}

function probeFiles(): Readonly<Record<string, string>> {
  return Object.fromEntries(
    LOCALES.flatMap((locale) =>
      [...PROBE_NAMES, NESTED_NAME].map((name) => [
        `${locale}/${name}`,
        `export const part = { ${JSON.stringify(probeKey(name))}: "probe" } as const;\n`,
      ]),
    ),
  );
}

const READ_SAMPLE = [
  'import { defaultTranslator, enMessages, t, zhCnMessages, type MessageKey } from "@orca-board/i18n";',
  'const key: MessageKey = "sample_notice.unread";',
  "console.log(String(defaultTranslator.hasKey(key)));",
  'console.log(t("zh-CN", "sample_notice.saved"));',
  'console.log(t("en", "sample_notice.saved"));',
  'console.log(t("zh-CN", "sample_notice.unread", { count: 3, project: "orca-board" }));',
  'console.log(t("en", "sample_notice.unread", { count: 1, project: "orca-board" }));',
  'console.log(zhCnMessages["sample_notice.saved"] === t("zh-CN", "sample_notice.saved"));',
  'console.log(t("zh-CN", "common.neutral_ai_name"));',
  'for (const name of Object.keys(enMessages)) if (name.endsWith(".probe")) console.log(`en ${name}`);',
  'for (const name of Object.keys(zhCnMessages)) if (name.endsWith(".probe")) console.log(`zh-CN ${name}`);',
  "",
].join("\n");

const SAMPLE_OUTPUT = [
  "true",
  "**已保存。**后面的话照常显示",
  "**Saved.** The rest reads as usual",
  "orca-board 有 3 条没读",
  "1 unread item in orca-board",
  "true",
  "一个 AI",
];

const COMPARE_WITH_OLD = [
  'import { isDeepStrictEqual } from "node:util";',
  'import { enMessages, zhCnMessages } from "@orca-board/i18n";',
  'import { enMessages as oldEn } from "../packages/i18n/en/index.ts";',
  'import { zhCnMessages as oldZhCn } from "../packages/i18n/zh-CN/index.ts";',
  "console.log(Object.keys(oldZhCn).length > 0, isDeepStrictEqual({ ...zhCnMessages }, { ...oldZhCn }));",
  "console.log(Object.keys(oldEn).length > 0, isDeepStrictEqual({ ...enMessages }, { ...oldEn }));",
  "",
].join("\n");

/** 每份只有一处写错；类型检查该恰好点名这几份，别的文件都干净。 */
const WRONG_USAGES: Readonly<Record<string, string>> = {
  "app/wrong-key-type.ts":
    'import type { MessageKey } from "@orca-board/i18n";\nexport const key: MessageKey = "sample_notice.savd";\n',
  "app/wrong-key.ts": 'import { t } from "@orca-board/i18n";\nexport const text = t("en", "sample_notice.savd");\n',
  "app/wrong-no-params.ts":
    'import { t } from "@orca-board/i18n";\nexport const text = t("en", "sample_notice.unread");\n',
  "app/wrong-one-param-missing.ts":
    'import { t } from "@orca-board/i18n";\nexport const text = t("en", "sample_notice.unread", { count: 1 });\n',
};

const VITE_CONFIG = [
  "export default {",
  "  root: import.meta.dirname,",
  '  logLevel: "warn",',
  "  build: {",
  '    outDir: "bundle",',
  "    minify: false,",
  "    modulePreload: false,",
  '    rollupOptions: { input: "app/main.ts", output: { entryFileNames: "main.mjs" } },',
  "  },",
  "};",
  "",
].join("\n");

let tempRoot: string;
let sampleRoot: string;
let nodeRun: CommandOutcome;
let unpairedRun: CommandOutcome;
let unchangedRun: CommandOutcome;
let viteBuild: CommandOutcome;
let bundleRun: CommandOutcome;
let typecheck: CommandOutcome;

function runNode(cwd: string, args: readonly string[]): Promise<CommandOutcome> {
  return new Promise((resolvePromise) => {
    execFile(process.execPath, [...args], { cwd }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : 1;
      resolvePromise({ code, stdout, stderr });
    });
  });
}

function toLines(text: string): readonly string[] {
  return text.split("\n").filter((line) => line.length > 0);
}

/** 建一个小工作区：词典包的副本（不带测试和已有的小文件）加上给定的文件。 */
async function makeWorkspace(name: string, files: Readonly<Record<string, string>>): Promise<string> {
  const root = join(tempRoot, name);
  await cp(join(REPO_ROOT, PACKAGE_REL), join(root, PACKAGE_REL), {
    recursive: true,
    filter: (source) => !/(?:\/node_modules|\.test\.ts|\.part\.ts)$/u.test(source),
  });
  for (const [file, source] of Object.entries({ "package.json": '{ "type": "module" }\n', ...files })) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), source, "utf8");
  }
  await mkdir(join(root, "node_modules/@orca-board"), { recursive: true });
  await mkdir(join(root, "node_modules/@types"), { recursive: true });
  await symlink(join(root, PACKAGE_REL), join(root, "node_modules/@orca-board/i18n"));
  for (const dependency of ["vite", "@types/node"]) {
    await symlink(join(REPO_ROOT, "node_modules", dependency), join(root, "node_modules", dependency));
  }
  return root;
}

function inPackage(files: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(files).map(([file, source]) => [`${PACKAGE_REL}/${file}`, source]));
}

async function loadRepoFunction(file: string, name: string): Promise<(...args: readonly unknown[]) => unknown> {
  const loaded: unknown = await import(pathToFileURL(join(REPO_ROOT, file)).href);
  const found: unknown = typeof loaded === "object" && loaded !== null ? Reflect.get(loaded, name) : undefined;
  if (typeof found !== "function") throw new Error(`${file} 没有导出 ${name}`);
  return (...args) => {
    const result: unknown = Reflect.apply(found, undefined, args);
    return result;
  };
}

/** 从 `[{ [field]: string }]` 这样的列表里取出一列。 */
function pluck(list: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(list)) throw new Error("返回的不是列表");
  return list.map((entry: unknown): unknown =>
    typeof entry === "object" && entry !== null ? Reflect.get(entry, field) : undefined,
  );
}

beforeAll(async () => {
  tempRoot = await realpath(await mkdtemp(join(tmpdir(), "orca-i18n-parts-")));
  const unpairedFile = "zh-CN/sample_notice.part.ts";
  const [sample, unpaired, unchanged] = await Promise.all([
    makeWorkspace("sample", {
      ...inPackage({ ...SAMPLE_PART_FILES, ...probeFiles() }),
      ...WRONG_USAGES,
      "app/main.ts": READ_SAMPLE,
      "vite.config.mjs": VITE_CONFIG,
      "tsconfig.json": JSON.stringify({
        extends: join(REPO_ROOT, "apps/board/tsconfig.json"),
        include: ["app/*.ts", ...Object.keys(inPackage(SAMPLE_PART_FILES))],
      }),
    }),
    makeWorkspace("unpaired", {
      ...inPackage({ [unpairedFile]: SAMPLE_PART_FILES[unpairedFile] ?? "" }),
      "app/main.ts": 'import "@orca-board/i18n";\n',
    }),
    makeWorkspace("unchanged", { "app/main.ts": COMPARE_WITH_OLD }),
  ]);
  sampleRoot = sample;
  [nodeRun, unpairedRun, unchangedRun] = await Promise.all([
    runNode(sample, ["app/main.ts"]),
    runNode(unpaired, ["app/main.ts"]),
    runNode(unchanged, ["app/main.ts"]),
  ]);
});

beforeAll(async () => {
  viteBuild = await runNode(sampleRoot, [join(REPO_ROOT, "node_modules/vite/bin/vite.js"), "build"]);
  bundleRun = await runNode(sampleRoot, ["bundle/main.mjs"]);
});

beforeAll(async () => {
  typecheck = await runNode(sampleRoot, [join(REPO_ROOT, "node_modules/typescript/bin/tsc"), "--noEmit", "--pretty", "false"]);
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

it("标准 1：加一对词典小文件，Node 直接跑就读得到，旧词条照旧", () => {
  expect(nodeRun.stderr).not.toContain("Error");
  expect(toLines(nodeRun.stdout).slice(0, SAMPLE_OUTPUT.length)).toEqual(SAMPLE_OUTPUT);
});

it("标准 1：打包以后读得到，跟 Node 直接跑的结果一样", () => {
  expect(viteBuild).toMatchObject({ code: 0 });
  expect(bundleRun.stderr).toBe("");
  expect(toLines(bundleRun.stdout).slice(0, SAMPLE_OUTPUT.length)).toEqual(SAMPLE_OUTPUT);
});

it("标准 1：键和占位符有类型，键写错、少传占位符都报类型错，写对的不报", () => {
  const errors = toLines(typecheck.stdout).filter((line) => /\berror TS\d+:/u.test(line));
  const filesWithErrors = new Set(errors.map((line) => line.replace(/\(\d+,\d+\): error TS.*$/u, "")));
  expect([...filesWithErrors].sort(), typecheck.stdout).toEqual(Object.keys(WRONG_USAGES).sort());
});

it("标准 2：小文件只有一种语言时，一加载词典包就报错，写明文件", () => {
  expect(unpairedRun.code).not.toBe(0);
  expect(unpairedRun.stderr).toMatch(/(?:zh-CN|en)\/sample_notice\.part\.ts/u);
});

it("标准 3（守护）：一份小文件都没有时，两份词典的内容跟旧词典相同", () => {
  expect(unchangedRun).toMatchObject({ code: 0, stdout: "true true\ntrue true\n" });
});

it("标准 4（守护）：打包产物里没有 node:fs，也没有别的 Node 内置模块", async () => {
  expect(viteBuild).toMatchObject({ code: 0 });
  const code = await readFile(join(sampleRoot, "bundle/main.mjs"), "utf8");
  expect(code).toContain("common.neutral_ai_name");
  expect(code).not.toMatch(/["'`]node:|__vite-browser-external|\breaddirSync\b|\bcreateRequire\b/u);
});

it("标准 5：loadMessagePartModules 只收两个语言目录里直接放的小文件，按相对路径排好序，带上加载好的模块", async () => {
  const load = await loadRepoFunction(`${PACKAGE_REL}/src/part-modules.node.ts`, "loadMessagePartModules");
  const loaded = load(join(sampleRoot, PACKAGE_REL));
  const expected = LOCALES.flatMap((locale) =>
    [...COLLECTED_NAMES, "sample_notice.part.ts"].map((name) => `${locale}/${name}`),
  ).sort();
  expect(pluck(loaded, "file")).toEqual(expected);
  expect(pluck(loaded, "module")[expected.indexOf("zh-CN/plain.part.ts")]).toMatchObject({
    part: { "plain.probe": "probe" },
  });
});

it("标准 5：Node 和打包两条路收的是同一批小文件，测试、夹具和子文件夹里的都不收", () => {
  const readBy = (run: CommandOutcome, locale: string): readonly string[] =>
    [...PROBE_NAMES, NESTED_NAME].filter((name) => toLines(run.stdout).includes(`${locale} ${probeKey(name)}`));
  expect({
    nodeZh: readBy(nodeRun, "zh-CN"),
    nodeEn: readBy(nodeRun, "en"),
    bundledZh: readBy(bundleRun, "zh-CN"),
    bundledEn: readBy(bundleRun, "en"),
  }).toEqual({
    nodeZh: COLLECTED_NAMES,
    nodeEn: COLLECTED_NAMES,
    bundledZh: COLLECTED_NAMES,
    bundledEn: COLLECTED_NAMES,
  });
});

it("标准 5：后台服务加载、放置检查、发版打包对同一批文件名的结论，跟词典收的一致", async () => {
  const zhDir = `${PACKAGE_REL}/zh-CN`;
  const loadPartModules = await loadRepoFunction("packages/host-runtime/src/files/part-modules.ts", "loadPartModules");
  const checkPlacement = await loadRepoFunction("tools/testing/boundary-rules/part-placement.ts", "checkPartPlacement");
  const isLeftOut = await loadRepoFunction("tools/release/packaging/staging.ts", "isExcludedFromReleaseCopy");

  const hostRuntimeFiles = pluck(await loadPartModules(join(sampleRoot, zhDir)), "file");
  const partNames = [...PROBE_NAMES, NESTED_NAME].filter((name) => name.endsWith(".part.ts"));
  const misplaced = pluck(checkPlacement(partNames.map((name) => `${zhDir}/${name}`)), "path");

  expect({
    hostRuntime: PROBE_NAMES.filter((name) => hostRuntimeFiles.includes(name)),
    placement: partNames.filter((name) => !misplaced.includes(`${zhDir}/${name}`)),
    release: PROBE_NAMES.filter((name) => name.endsWith(".part.ts") && isLeftOut(`${zhDir}/${name}`) === false),
  }).toEqual({ hostRuntime: COLLECTED_NAMES, placement: COLLECTED_NAMES, release: COLLECTED_NAMES });
});
