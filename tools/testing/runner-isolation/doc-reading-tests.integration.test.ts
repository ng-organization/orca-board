// 验收预写：#1265 做什么第 2 条「认出会读真实文档的测试」，外加第 1 条里「没装依赖也能跑」。
// 接口：node tools/testing/runner-isolation/doc-reading-tests.ts --project <unit|integration|e2e>
//   标准输出一行一个仓库相对路径，按字符串默认顺序（JS 的 .sort()）排好，不重复，两次输出一样，退出码 0；
//   一个都没认出来、参数不对、读不了测试文件，退出码非 0。
//   认不出的，测试文件里写一行 // @reads-real-docs: <为什么> 也算。
// 做法：
//   - 真仓库上每个 project 跑两次，核对几个确实在读文档的测试（直接读、经夹具读）都在，明显不读的不在。
//     只列已知的，不核总数：全仓零误报、零漏报由 GitHub 上的全套测试判。
//   - 临时小仓库：把 tools/ 里测试以外的文件拷过去，放进几个自己写的小测试，node_modules 用符号链接，git 里已登记。
//     命令拿自己所在的仓库当根，或拿当前目录当根，用 git 列文件还是直接走目录，都由同一组结果判。
// 安全：小仓库在 mkdtemp 建的临时目录里，删之前核对前缀。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runDetachedNode, type DetachedNodeResult } from "../fixtures/detached-node.integration-helper.ts";
import { removeReadOnlyTree } from "../fixtures/writable-tree-cleanup.ts";

const REPO = resolve(import.meta.dirname, "..", "..", "..");
const CLI = "tools/testing/runner-isolation/doc-reading-tests.ts";
const PATHS_MODULE = "tools/testing/runner-isolation/real-docs-paths.ts";
const WORK_PREFIX = "orca-doc-reading-tests-";
const MARKER_LINE = "// @reads-real-docs: 文档路径是运行时拼的，程序认不出";

function listTests(repo: string, ...args: readonly string[]): Promise<DetachedNodeResult> {
  return runDetachedNode({ args: [join(repo, CLI), ...args], cwd: repo, env: process.env });
}

function linesOf(stdout: string): readonly string[] {
  return stdout.split("\n").filter((line) => line.length > 0);
}

// ---- 真仓库 ----

interface KnownTests {
  readonly project: "unit" | "integration" | "e2e";
  readonly suffix: RegExp;
  readonly reads: readonly string[];
  readonly neverReads: string;
}

const KNOWN: readonly KnownTests[] = [
  {
    project: "unit",
    suffix: /(?<!\.integration|\.e2e)\.test\.tsx?$/u,
    reads: [
      // 直接读：GLOSSARY.md、双语指南、docs/ui-copy.md、docs/decisions.md。
      "packages/contract/src/testing/glossary.test.ts",
      "apps/server/src/quota-guide-docs.test.ts",
      "apps/board/src/conversation/header/ConversationHeaderBar.role-prefix.test.tsx",
      "tools/docs/decisions/decisions-format.acceptance.test.ts",
      // 直接读：docs/push-guard.md。
      "tools/guard/private-repo/private-repo.test.ts",
      // 经夹具读：board-alerts-copy-test-fixture.ts 现读 GLOSSARY.md，测试在同目录和在别的目录各一个。
      "apps/board/src/testing/board-alerts/BoardApp.page-alert-summary-actions.test.tsx",
      "apps/board/src/pairing/devices/DevicesView.push-status.test.tsx",
    ],
    neverReads: "tools/testing/runner-isolation/test-runner-isolation-cache.test.ts",
  },
  {
    project: "integration",
    suffix: /\.integration\.test\.tsx?$/u,
    reads: [
      // 直接读：根目录 README 和双语指南、发版指南；第三个是用 copyFile 把真实 GLOSSARY.md 拷进临时仓库。
      "tools/release/install/install.docs.integration.test.ts",
      "tools/docs/guides/guides.release-guide.acceptance.integration.test.ts",
      "tools/docs/glossary/check-glossary.pin-and-history.integration.test.ts",
    ],
    neverReads: "tools/release/packaging/git-ops.integration.test.ts",
  },
  {
    project: "e2e",
    suffix: /\.e2e\.test\.tsx?$/u,
    reads: [
      // 直接读：docs/decisions.md（文件一加载就读）、按目录找出来的 ADR 0017。
      "tools/docs/decisions/check-decisions.acceptance.e2e.test.ts",
      "apps/server/src/board-observed-question-keys.adr.e2e.test.ts",
      // 经夹具读：board-rename-test-fixture.ts 的 adr0024Names 读 ADR 0024。
      "apps/server/src/testing/board-rename.e2e.test.ts",
    ],
    neverReads: "packages/leak-scan/src/git/git-range-extract.e2e.test.ts",
  },
];

it.for(KNOWN)("#1265 第 2 条：真仓库 --project $project 列出已知会读文档的测试（直接读、经夹具读），只列本类，排好序，两次一样", async (known) => {
  const [first, second] = await Promise.all([listTests(REPO, "--project", known.project), listTests(REPO, "--project", known.project)]);
  const listed = linesOf(first.stdout);
  expect({
    code: first.code,
    missing: known.reads.filter((path) => !listed.includes(path)),
    listsUnrelated: listed.includes(known.neverReads),
    notThisProject: listed.filter((path) => !known.suffix.test(path) || !existsSync(join(REPO, path))),
    sortedUnique: [...new Set(listed)].sort(),
    again: second.stdout,
  }, first.stderr).toEqual({ code: 0, missing: [], listsUnrelated: false, notThisProject: [], sortedUnique: listed, again: first.stdout });
});

// ---- 临时小仓库 ----

const PLAIN_TEST = 'import { expect, it } from "vitest";\n\nit("adds", () => { expect(1 + 1).toBe(2); });\n';
const MARKED_TEST = `${MARKER_LINE}\n${PLAIN_TEST}`;
/** unit 一个都不读；integration 两个写了标记、一个没写；e2e 一个写了标记，另一个文件读不了。 */
const FILE_URL_READER_TEST = [
  'import { readFileSync } from "node:fs";',
  'import { dirname, resolve } from "node:path";',
  'import { fileURLToPath } from "node:url";',
  'import { expect, it } from "vitest";',
  'const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");',
  'it("reads", () => { expect(readFileSync(resolve(repoRoot, "docs/decisions.md"), "utf8").length).toBeGreaterThan(0); });',
  "",
].join("\n");
const DEMO_FILES: Readonly<Record<string, string>> = {
  "docs/decisions.md": "# 已定的事\n",
  "README.md": "# demo\n",
  "tools/demo/plain.test.ts": PLAIN_TEST,
  "tools/demo/zeta.integration.test.ts": MARKED_TEST,
  "tools/demo/file-url.integration.test.ts": FILE_URL_READER_TEST,
  "packages/demo/src/alpha.integration.test.ts": MARKED_TEST,
  "tools/demo/plain.integration.test.ts": PLAIN_TEST,
  "tools/demo/marked.e2e.test.ts": MARKED_TEST,
  "tools/demo/unreadable.e2e.test.ts": PLAIN_TEST,
};
const DEMO_MARKED = [
  "packages/demo/src/alpha.integration.test.ts",
  "tools/demo/file-url.integration.test.ts",
  "tools/demo/zeta.integration.test.ts",
];

let demoRoot = "";
/** 还没有 node_modules 时，单独加载 real-docs-paths.ts 判两个路径的结果。 */
let withoutDeps: DetachedNodeResult = { code: null, stdout: "", stderr: "" };

async function git(cwd: string, ...args: readonly string[]): Promise<void> {
  await promisify(execFile)("git", args, { cwd });
}

beforeAll(async () => {
  demoRoot = await realpath(await mkdtemp(join(tmpdir(), WORK_PREFIX)));
  await cp(join(REPO, "tools"), join(demoRoot, "tools"), { recursive: true, filter: (source) => !/\.test\.tsx?$/u.test(source) });
  for (const name of ["package.json", "tsconfig.json", "vitest.config.ts"]) await cp(join(REPO, name), join(demoRoot, name));
  for (const [path, content] of Object.entries(DEMO_FILES)) {
    await mkdir(dirname(join(demoRoot, path)), { recursive: true });
    await writeFile(join(demoRoot, path), content, "utf8");
  }
  const moduleUrl = pathToFileURL(join(demoRoot, PATHS_MODULE)).href;
  const program = `const { isRealDocPath } = await import(${JSON.stringify(moduleUrl)});`
    + 'process.stdout.write([isRealDocPath("docs/decisions.md"), isRealDocPath("docs/reference/openapi.json")].join(","));';
  withoutDeps = await runDetachedNode({ args: ["--input-type=module", "--eval", program], cwd: demoRoot, env: process.env });
  await symlink(join(REPO, "node_modules"), join(demoRoot, "node_modules"), "dir");
  await git(demoRoot, "init", "-q");
  await git(demoRoot, "add", "--", ...Object.keys(DEMO_FILES));
  await chmod(join(demoRoot, "tools/demo/unreadable.e2e.test.ts"), 0o000);
});

afterAll(() => removeReadOnlyTree(demoRoot, WORK_PREFIX));

it("#1265 第 1 条：没装依赖（没有 node_modules）时，real-docs-paths.ts 照样能加载、能判", () => {
  expect({ code: withoutDeps.code, stdout: withoutDeps.stdout }, withoutDeps.stderr).toEqual({ code: 0, stdout: "true,false" });
});

it("#1265 第 2 条：写了 @reads-real-docs 标记的测试列出来，没写也不读文档的不列；一个都没有、有测试文件读不了，退出码非 0", async () => {
  const [marked, none, unreadable] = await Promise.all([
    listTests(demoRoot, "--project", "integration"),
    listTests(demoRoot, "--project", "unit"),
    listTests(demoRoot, "--project", "e2e"),
  ]);
  expect({
    marked: { code: marked.code, listed: linesOf(marked.stdout) },
    none: { failed: none.code !== 0, listed: linesOf(none.stdout) },
    unreadableFailed: unreadable.code !== 0,
  }, marked.stderr).toEqual({
    marked: { code: 0, listed: DEMO_MARKED },
    none: { failed: true, listed: [] },
    unreadableFailed: true,
  });
});

it("#1265 第 2 条：没给 --project、没给值、给了不认识的值，退出码都非 0，标准输出不列任何测试；同一处给对了是 0", async () => {
  const [valid, ...wrong] = await Promise.all([
    listTests(demoRoot, "--project", "integration"),
    listTests(demoRoot),
    listTests(demoRoot, "--project"),
    listTests(demoRoot, "--project", "smoke"),
  ]);
  expect({ valid: valid.code, wrong: wrong.map((run) => ({ failed: run.code !== 0, stdout: run.stdout })) }, valid.stderr)
    .toEqual({ valid: 0, wrong: wrong.map(() => ({ failed: true, stdout: "" })) });
});
