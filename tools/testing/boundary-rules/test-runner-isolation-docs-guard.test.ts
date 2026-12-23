// 核对守卫（../runner-isolation/test-runner-isolation-docs-guard.ts）在验收测试以外的三种情况（#1265）：
// 复制整个目录、经软链接读、子进程原有的 NODE_OPTIONS 保留。
// 不起子进程：把一个临时目录登记成汇报目录，看守卫往里记了哪些文档。
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import { installDocsGuard, withDocsGuardPreload } from "../runner-isolation/test-runner-isolation-docs-guard.ts";

const REPO = resolve(import.meta.dirname, "..", "..", "..");
const STATE_KEY = Symbol.for("orca-board.test-runner-isolation.docs-guard-state");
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

it("#1265 子进程原有的 NODE_OPTIONS 原样留在最前，只在后面接一个预加载；重复接不再加，别的变量和传入的对象都不动", () => {
  installDocsGuard(childReports);
  const existing = "--import=file:///srv/probe%20dir/probe.mjs --max-old-space-size=512";
  const env = { KEEP: "yes", NODE_OPTIONS: existing };
  const patched = withDocsGuardPreload(env);
  const added = patched["NODE_OPTIONS"]?.slice(existing.length) ?? "";
  expect(patched).toEqual({ KEEP: "yes", NODE_OPTIONS: `${existing}${added}` });
  expect(added).toMatch(/^ --import=file:\/\/\S+\/test-runner-isolation-docs-guard\.ts\?doc-reads=\S+$/u);
  expect(withDocsGuardPreload(patched)).toEqual(patched);
  expect(withDocsGuardPreload({})).toEqual({ NODE_OPTIONS: added.trim() });
  expect(env).toEqual({ KEEP: "yes", NODE_OPTIONS: existing });
});
