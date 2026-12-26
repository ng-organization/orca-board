// 核对守卫（../runner-isolation/test-runner-isolation-docs-guard.ts）在验收测试以外的三种情况（#1265）：
// 复制整个目录、经软链接读、子进程原有的 NODE_OPTIONS 保留。
// 另加一条：整次运行收尾时，端口守卫、迟到的读文档记录、残留三样同时出错，三样都报得出来。
// 不起子进程：把一个临时目录登记成汇报目录，看守卫往里记了哪些文档。
import { cp as cpCallback, cpSync, mkdirSync, mkdtempSync, readFile as readFileCallback, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { installDocsGuard, assertNoLateDocReads, withDocsGuardPreload } from "../runner-isolation/test-runner-isolation-docs-guard.ts";
import setupTestRunnerIsolation from "../runner-isolation/test-runner-isolation-global-setup.ts";

const REPO = resolve(import.meta.dirname, "..", "..", "..");
const STATE_KEY = Symbol.for("orca-board.test-runner-isolation.docs-guard-state");
const ACTIVE_RUN_KEY = Symbol.for("orca-board.test-runner-isolation.active-run");
const work = mkdtempSync(join(tmpdir(), "orca-docs-guard-"));
const childReports = join(work, "child-reports");

afterAll(() => {
  // 让守卫忘掉这里建的汇报目录，免得收尾核对时去读已经删掉的目录。
  installDocsGuard(childReports);
  rmSync(work, { recursive: true, force: true });
});

function getReportDirs(): Set<unknown> {
  const state: unknown = Reflect.get(globalThis, STATE_KEY);
  const dirs: unknown = typeof state === "object" && state !== null ? Reflect.get(state, "reportDirs") : undefined;
  if (!(dirs instanceof Set)) throw new Error("docs guard is not installed");
  return dirs;
}

/** 跑一段读文件的代码，返回守卫记下的真实文档。 */
async function docsRecordedBy(action: () => unknown): Promise<readonly string[]> {
  installDocsGuard(childReports);
  const reportDir = mkdtempSync(join(work, "report-"));
  const dirs = getReportDirs();
  dirs.add(reportDir);
  try {
    await action();
  } finally {
    dirs.delete(reportDir);
  }
  return readdirSync(reportDir)
    .flatMap((name) => readFileSync(join(reportDir, name), "utf8").split("\n"))
    .filter((line) => line.length > 0)
    .sort();
}

function newTarget(): string {
  return join(mkdtempSync(join(work, "copy-")), "out");
}

it("#1265 复制整个文档目录：没给 filter 时记下里面的一个文档，复制结果照常", async () => {
  const target = newTarget();
  const docs = await docsRecordedBy(() => { cpSync(join(REPO, "docs/agents"), target, { recursive: true }); });
  expect(docs).toEqual(["docs/agents/domain.md"]);
  expect(readdirSync(target).sort()).toEqual(readdirSync(join(REPO, "docs/agents")).sort());
});

it("#1265 复制目录时给了 filter：只记真正复制了的文档，同步、异步的 filter 都照原样生效", async () => {
  const keep = (source: string): boolean => !source.endsWith(".md") || source.endsWith("triage-labels.md");
  const [syncTarget, asyncTarget] = [newTarget(), newTarget()];
  const bySync = await docsRecordedBy(() => { cpSync(join(REPO, "docs/agents"), syncTarget, { recursive: true, filter: keep }); });
  const byAsync = await docsRecordedBy(() =>
    cp(join(REPO, "docs/agents"), asyncTarget, { recursive: true, filter: (source) => Promise.resolve(keep(source)) }));
  expect({ bySync, byAsync }).toEqual({ bySync: ["docs/agents/triage-labels.md"], byAsync: ["docs/agents/triage-labels.md"] });
  expect([readdirSync(syncTarget), readdirSync(asyncTarget)]).toEqual([["triage-labels.md"], ["triage-labels.md"]]);
});

it("#1265 复制时的 filter 收到的 this 照旧是选项对象，三种写法都是", async () => {
  const optionsWithThis = (): { recursive: true; skip: string; filter: (this: unknown, source: string) => boolean } => ({
    recursive: true,
    skip: "domain.md",
    filter(source) {
      const skip: unknown = typeof this === "object" && this !== null ? Reflect.get(this, "skip") : undefined;
      return typeof skip === "string" && !source.endsWith(skip);
    },
  });
  const source = join(REPO, "docs/agents");
  const kept = readdirSync(source).filter((name) => name !== "domain.md").sort();
  const targets = [newTarget(), newTarget(), newTarget()] as const;
  await docsRecordedBy(async () => {
    cpSync(source, targets[0], optionsWithThis());
    await cp(source, targets[1], optionsWithThis());
    await new Promise<void>((done, fail) => {
      cpCallback(source, targets[2], optionsWithThis(), (err) => { if (err === null) done(); else fail(err); });
    });
  });
  expect(targets.map((target) => readdirSync(target).sort())).toEqual([kept, kept, kept]);
});

it.for([0, ""])("#1265 filter 返回 %j 跟 Node 一样算不复制，不记成读了文档", async (skipped) => {
  const target = newTarget();
  const filter = (source: string): unknown => (source.endsWith(".md") ? skipped : 1);
  // 类型上 filter 只许返回布尔值，Node 实际按真假值判断；经 Reflect.apply 照原样交过去。
  const docs = await docsRecordedBy(() => Reflect.apply(cpSync, undefined, [join(REPO, "docs/agents"), target, { recursive: true, filter }]));
  expect({ docs, copied: readdirSync(target) }).toEqual({ docs: [], copied: [] });
});

it("#1265 经软链接读：链到真实文档或文档目录的都记成仓库里的路径，链到临时目录里假文档的不记", async () => {
  const links = mkdtempSync(join(work, "links-"));
  mkdirSync(join(links, "docs"));
  writeFileSync(join(links, "docs/decisions.md"), "# 假的\n", "utf8");
  symlinkSync(join(links, "docs/decisions.md"), join(links, "fake.md"));
  symlinkSync(join(REPO, "GLOSSARY.md"), join(links, "words.md"));
  symlinkSync(join(REPO, "docs"), join(links, "linked-docs"), "dir");
  const docs = await docsRecordedBy(() => {
    for (const name of ["fake.md", "docs/decisions.md", "words.md", "linked-docs/ui-copy.md"]) readFileSync(join(links, name));
  });
  expect(docs).toEqual(["GLOSSARY.md", "docs/ui-copy.md"]);
});

it("#1265 子进程原有的 NODE_OPTIONS 原样留在最前，只在后面接预加载和汇报目录；重复接不再加，别的变量和传入的对象都不动", () => {
  installDocsGuard(childReports);
  const existing = "--import=file:///srv/probe%20dir/probe.mjs --max-old-space-size=512";
  const env = { KEEP: "yes", NODE_OPTIONS: existing };
  const patched = withDocsGuardPreload(env);
  const added = patched["NODE_OPTIONS"]?.slice(existing.length) ?? "";
  expect(patched).toEqual({ KEEP: "yes", NODE_OPTIONS: `${existing}${added}` });
  expect(added).toMatch(/^ "?--require=[^"]+\/test-runner-isolation-docs-guard\.ts"? --disable-warning=orca-doc-reads:[^\s"]+$/u);
  expect(withDocsGuardPreload(patched)).toEqual(patched);
  expect(withDocsGuardPreload({})).toEqual({ NODE_OPTIONS: added.trim() });
  expect(env).toEqual({ KEEP: "yes", NODE_OPTIONS: existing });
});

/** 在自己的临时目录里走一遍整次运行的开头，prepare 往运行目录里放东西，再走收尾；环境变量用完还原。 */
async function closeRunAfter(prepare: (runRoot: string, systemTmp: string) => void): Promise<string> {
  const sandbox = mkdtempSync(join(work, "run-"));
  const [systemTmp, shortBase, cache] = ["sys-tmp", "short-base", "cache"].map((name) => join(sandbox, name));
  if (systemTmp === undefined || shortBase === undefined || cache === undefined) throw new Error("unreachable");
  for (const dir of [systemTmp, shortBase, cache]) mkdirSync(dir);
  const savedEnv = { ...process.env };
  const activeRun: unknown = Reflect.get(globalThis, ACTIVE_RUN_KEY);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const closeHandlers: (() => Promise<void>)[] = [];
  try {
    Reflect.deleteProperty(globalThis, ACTIVE_RUN_KEY);
    Object.assign(process.env, {
      TMPDIR: systemTmp, TMP: systemTmp, TEMP: systemTmp, ORCA_SHORT_SOCKET_BASE_DIR: shortBase, ORCA_TEST_COMPILE_CACHE_DIR: cache,
    });
    await setupTestRunnerIsolation({ vitest: { onClose: (fn) => { closeHandlers.push(fn); } } });
    prepare(dirname(process.env["HOME"] ?? ""), systemTmp);
    const thrown = await closeHandlers[0]?.().then(() => "", (err: unknown) => String(err));
    return [thrown, ...stderr.mock.calls.map(([text]) => String(text))].join("\n");
  } finally {
    stderr.mockRestore();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) Reflect.deleteProperty(process.env, key);
    Object.assign(process.env, savedEnv);
    Reflect.set(globalThis, ACTIVE_RUN_KEY, activeRun);
  }
}

it("#1265 整次运行收尾：端口守卫、测试结束后子进程才读的文档、残留三样同时出错，三样都报出来", async () => {
  const missedTest = join(REPO, "tools/testing/runner-isolation/test-runner-isolation-cache.test.ts");
  const report = await closeRunAfter((runRoot, systemTmp) => {
    const violation = ["ERR_ORCA_UNIT_PORT_BLOCKED", "1", "a.test.ts", "", encodeURIComponent("port guard says no")].join("\t");
    writeFileSync(join(runRoot, "unit-port-violations", "1.tsv"), violation, "utf8");
    const reads = join(runRoot, "doc-reads", "file-late");
    mkdirSync(reads, { recursive: true });
    writeFileSync(join(reads, "test-file"), missedTest, "utf8");
    writeFileSync(join(reads, "1.txt"), "docs/ui-copy.md\n", "utf8");
    mkdtempSync(join(systemTmp, "orca-left-behind-"));
  });
  expect(report).toContain("port guard says no");
  expect(report).toContain(`${missedTest} reads real docs`);
  expect(report).toContain("docs/ui-copy.md");
  expect(report).toContain("orca-left-behind-");
});

it("assertNoLateDocReads 取走汇报文件后会删掉，再调一次不会重复报错", () => {
  const missedTest = join(REPO, "tools/testing/runner-isolation/test-runner-isolation-cache.test.ts");
  const base = mkdtempSync(join(work, "late-once-"));
  const fileDir = join(base, "file-1");
  mkdirSync(fileDir, { recursive: true });
  writeFileSync(join(fileDir, "test-file"), missedTest, "utf8");
  writeFileSync(join(fileDir, "1.txt"), "docs/ui-copy.md\n", "utf8");
  expect(() => { assertNoLateDocReads(base, () => false); }).toThrow(/docs\/ui-copy\.md/u);
  expect(() => { assertNoLateDocReads(base, () => false); }).not.toThrow();
});

it("读取不存在的 .md 文件时仍经原调用报 ENOENT，不因守卫同步抛错且不记为已读文档", async () => {
  const missingDoc = join(work, "does-not-exist.md");
  let caughtCode: unknown;
  const docs = await docsRecordedBy(async () => {
    caughtCode = await new Promise<unknown>((resolveCode) => {
      readFileCallback(missingDoc, "utf8", (err) => {
        resolveCode(err !== null && "code" in err ? err.code : undefined);
      });
    });
  });
  expect({ caughtCode, docs }).toEqual({ caughtCode: "ENOENT", docs: [] });
});

it("汇报目录已删除时读真实文档不往 stderr 打印写入失败告警", () => {
  installDocsGuard(childReports);
  const removedDir = mkdtempSync(join(work, "gone-report-"));
  rmSync(removedDir, { recursive: true, force: true });
  const dirs = getReportDirs();
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  dirs.add(removedDir);
  let output: string;
  try {
    readFileSync(join(REPO, "docs/agents/domain.md"), "utf8");
    output = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    dirs.delete(removedDir);
    stderr.mockRestore();
  }
  expect(output).not.toContain("Docs guard could not report");
});

it("收尾时若 temp-ledger.log 无法读取，必须报错而不是当作无泄漏", async () => {
  const report = await closeRunAfter((runRoot) => {
    rmSync(join(runRoot, "temp-ledger.log"), { force: true });
  });
  expect(report).toMatch(/ledger|ENOENT/iu);
});
