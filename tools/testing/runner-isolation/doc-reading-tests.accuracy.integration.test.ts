import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runDetachedNode, type DetachedNodeResult } from "../fixtures/detached-node.integration-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const CLI_REL = "tools/testing/runner-isolation/doc-reading-tests.ts";
const PATHS_REL = "tools/testing/runner-isolation/real-docs-paths.ts";
const WORK_PREFIX = "orca-doc-list-accuracy-";

const TRUE_DOC_READERS: readonly string[] = [
  "apps/server/src/board-observed-question-keys.adr.e2e.test.ts",
  "apps/server/src/testing/board-rename.e2e.test.ts",
  "tools/docs/decisions/check-decisions.acceptance.e2e.test.ts",
  "tools/docs/decisions/check-decisions.reworded.acceptance.e2e.test.ts",
  "tools/docs/glossary/check-glossary.scan-scope.acceptance.e2e.test.ts",
  "tools/release/notices/third-party-notices.acceptance.e2e.test.ts",
  "tools/testing/runner-isolation/doc-reading-tests.runtime-check.e2e.test.ts",
  "tools/testing/tools-tree/board-c4-checks.acceptance.e2e.test.ts",
  "tools/testing/tools-tree/lint-batches.acceptance.e2e.test.ts",
  "tools/workflows/workflows.merge-queue-speedup.e2e.test.ts",
  "tools/workflows/workflows.pr-edit-rerun.e2e.test.ts",
];

const CROSS_FILE_FALSE_POSITIVES: readonly string[] = [
  "apps/server/src/board-composer-file-picker.e2e.test.ts",
  "apps/server/src/board-composer-file-picker.states.e2e.test.ts",
  "apps/server/src/board-foreground-version-update.e2e.test.ts",
  "apps/server/src/board-mobile-quote-bottom.e2e.test.ts",
  "apps/server/src/board-mobile-quote.e2e.test.ts",
  "apps/server/src/board-u19-pickers.e2e.test.ts",
  "apps/server/src/board-u19-quote.e2e.test.ts",
  "apps/server/src/testing/board-ios-quote-bar-1174.e2e.test.ts",
  "apps/server/src/testing/board-mobile-quote-ready.e2e.test.ts",
  "apps/server/src/testing/work-group-role-push-probe.e2e.test.ts",
  "tools/guard/git-push/git-push.binary-and-split-secrets.e2e.test.ts",
  "tools/guard/git-push/git-push.bypass.e2e.test.ts",
  "tools/guard/git-push/git-push.config-parameters.acceptance.e2e.test.ts",
  "tools/guard/git-push/git-push.e2e.test.ts",
  "tools/guard/git-push/git-push.hooks.e2e.test.ts",
  "tools/guard/git-push/git-push.local-only-settings.e2e.test.ts",
  "tools/guard/git-push/git-push.local-only.e2e.test.ts",
  "tools/guard/git-push/git-push.real-gh-trust.acceptance.e2e.test.ts",
  "tools/guard/git-push/git-push.shim-settings.acceptance.e2e.test.ts",
  "tools/guard/git-push/git-push.value-then-dashes.e2e.test.ts",
  "tools/guard/git-push/git-push.workflows.e2e.test.ts",
  "tools/guard/git/git.converted-text.acceptance.e2e.test.ts",
  "tools/guard/git/git.encoded-push.acceptance.e2e.test.ts",
  "tools/guard/git/git.encoded-text.acceptance.e2e.test.ts",
  "tools/guard/git/git.names.acceptance.e2e.test.ts",
  "tools/guard/git/git.undecodable.acceptance.e2e.test.ts",
  "tools/guard/install-shims/install-shims.e2e.test.ts",
  "tools/guard/install-shims/install-shims.failed-install.e2e.test.ts",
  "tools/guard/install-shims/install-shims.missing-files.e2e.test.ts",
  "tools/guard/install-shims/install-shims.shim-paths.e2e.test.ts",
  "tools/guard/install-shims/install-shims.trust-and-integrity.e2e.test.ts",
  "tools/guard/owner-quote/owner-quote.e2e.test.ts",
  "tools/guard/push-check-loading/push-check-loading.acceptance.e2e.test.ts",
  "tools/guard/push-check-loading/push-check-loading.hook-entry.e2e.test.ts",
  "tools/guard/push-check-loading/push-check-loading.installed-stderr.e2e.test.ts",
  "tools/guard/remote-history/remote-history.ask-main.acceptance.e2e.test.ts",
  "tools/guard/remote-history/remote-history.forged-cache.e2e.test.ts",
  "tools/guard/scan/scan.all-timeout.acceptance.e2e.test.ts",
  "tools/guard/scan/scan.all-timing-log.e2e.test.ts",
  "tools/guard/scan/scan.ask-remote.acceptance.e2e.test.ts",
  "tools/guard/scan/scan.hooks.e2e.test.ts",
  "tools/guard/scan/scan.key-next-to-symbols.acceptance.e2e.test.ts",
  "tools/guard/scan/scan.push-range.e2e.test.ts",
  "tools/quality/script-audit/script-audit.hook-order.acceptance.e2e.test.ts",
  "tools/quality/script-audit/script-audit.hook-unconfigured.acceptance.e2e.test.ts",
  "tools/quality/script-audit/script-audit.hook.acceptance.e2e.test.ts",
  "tools/quality/script-audit/script-audit.own-shims-tamper.acceptance.e2e.test.ts",
  "tools/quality/script-audit/script-audit.own-shims.acceptance.e2e.test.ts",
  "tools/workflows/workflows.ci-test-shards.acceptance.e2e.test.ts",
  "tools/workflows/workflows.docs-only-scope.e2e.test.ts",
  "tools/workflows/workflows.pr-draft-gate.e2e.test.ts",
];

const SAME_FILE_FALSE_POSITIVES: readonly string[] = [
  "tools/quality/legacy-tests/legacy-tests.e2e.test.ts",
  "tools/quality/push/pre-push-hook.acceptance.e2e.test.ts",
  "tools/quality/push/pre-push-hook.audit-timeout.acceptance.e2e.test.ts",
  "tools/quality/push/pre-push-hook.checkout.acceptance.e2e.test.ts",
  "tools/quality/push/pre-push-hook.failure.acceptance.e2e.test.ts",
  "tools/release/install/install.hardening.e2e.test.ts",
  "tools/release/install/install.reinstall.e2e.test.ts",
  "tools/release/install/install.script.e2e.test.ts",
];

function listTests(repo: string, project: "unit" | "integration" | "e2e"): Promise<DetachedNodeResult> {
  return runDetachedNode({ args: [join(repo, CLI_REL), "--project", project], cwd: repo, env: process.env });
}

function linesOf(stdout: string): readonly string[] {
  return stdout.split("\n").filter((line) => line.length > 0);
}

async function copyFileText(from: string, to: string): Promise<void> {
  const { readFile } = await import("node:fs/promises");
  await mkdir(dirname(to), { recursive: true });
  await writeFile(to, await readFile(from, "utf8"), "utf8");
}

async function writeRepoFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
}

async function createTempRepo(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), WORK_PREFIX)));
  await copyFileText(join(REPO_ROOT, CLI_REL), join(root, CLI_REL));
  await copyFileText(join(REPO_ROOT, PATHS_REL), join(root, PATHS_REL));
  await writeRepoFiles(root, files);
  return root;
}

const SYNTHETIC_FIXTURES: Readonly<Record<string, string>> = {
  "docs/decisions.md": "# Decisions\n",
  "docs/adr/0001-sample.md": "# ADR\n",
  "docs/reference/legacy-tests/list.json": "[]\n",
  "tools/demo/adr-const.ts": 'export const ADR_RELATIVE_DIR = "docs/adr";\n',
  "tools/demo/root-test-fixture.ts": [
    'import { resolve } from "node:path";',
    'export const REPO_ROOT = resolve(import.meta.dirname, "../..");',
    "",
  ].join("\n"),
  "tools/demo/temp-readme-test-fixture.ts": [
    'export function createTempRepo() { return { fileName: "README.md", content: "fake" }; }',
    "",
  ].join("\n"),
  "tools/demo/real-adr-test-fixture.ts": [
    'import { readFileSync } from "node:fs";',
    'import { join, resolve } from "node:path";',
    'const ADR_DIR = resolve(import.meta.dirname, "../../docs/adr");',
    'export function readAdr() { return readFileSync(join(ADR_DIR, "0001-sample.md"), "utf8"); }',
    "",
  ].join("\n"),
  "tools/demo/true-climb.e2e.test.ts": [
    'import { readFileSync } from "node:fs";',
    'import { resolve } from "node:path";',
    'import { it } from "vitest";',
    'it("reads", () => { readFileSync(resolve(import.meta.dirname, "../../docs/decisions.md"), "utf8"); });',
    "",
  ].join("\n"),
  "tools/demo/true-same-file-root.e2e.test.ts": [
    'import { readFileSync } from "node:fs";',
    'import { join, resolve } from "node:path";',
    'import { it } from "vitest";',
    'const REPO_ROOT = resolve(import.meta.dirname, "../..");',
    'const DOC_PATH = "docs/decisions.md";',
    'it("reads", () => { readFileSync(join(REPO_ROOT, DOC_PATH), "utf8"); });',
    "",
  ].join("\n"),
  "tools/demo/true-marker.e2e.test.ts": [
    "// @reads-real-docs: runtime path",
    'import { it } from "vitest";',
    'it("reads", () => {});',
    "",
  ].join("\n"),
  "tools/demo/true-via-fixture.e2e.test.ts": [
    'import { it } from "vitest";',
    'import { readAdr } from "./real-adr-test-fixture.ts";',
    'it("reads", () => { readAdr(); });',
    "",
  ].join("\n"),
  "tools/demo/true-imported-const.e2e.test.ts": [
    'import { readdirSync } from "node:fs";',
    'import { join, resolve } from "node:path";',
    'import { it } from "vitest";',
    'import { ADR_RELATIVE_DIR } from "./adr-const.ts";',
    'const REPO_ROOT = resolve(import.meta.dirname, "../..");',
    'it("reads", () => { readdirSync(join(REPO_ROOT, ADR_RELATIVE_DIR)); });',
    "",
  ].join("\n"),
  "tools/demo/false-cross-file.e2e.test.ts": [
    'import { it } from "vitest";',
    'import { REPO_ROOT } from "./root-test-fixture.ts";',
    'import { createTempRepo } from "./temp-readme-test-fixture.ts";',
    'it("fake", () => { createTempRepo(); void REPO_ROOT; });',
    "",
  ].join("\n"),
  "tools/demo/false-bare-docs-enum.e2e.test.ts": [
    'import { resolve } from "node:path";',
    'import { it } from "vitest";',
    'const REPO_ROOT = resolve(import.meta.dirname, "../..");',
    'const scopeOutput = "docs";',
    'it("scope", () => { void REPO_ROOT; void scopeOutput; });',
    "",
  ].join("\n"),
  "tools/demo/false-temp-glossary-map.e2e.test.ts": [
    'import { resolve } from "node:path";',
    'import { it } from "vitest";',
    'const REPO_ROOT = resolve(import.meta.dirname, "../..");',
    'const SAMPLE_FILES = { "GLOSSARY.md": "# fake\\n" };',
    'it("temp", () => { void REPO_ROOT; void SAMPLE_FILES; });',
    "",
  ].join("\n"),
  "tools/demo/false-non-md-under-docs.e2e.test.ts": [
    'import { readFileSync } from "node:fs";',
    'import { join, resolve } from "node:path";',
    'import { it } from "vitest";',
    'const REPO_ROOT = resolve(import.meta.dirname, "../..");',
    'const LIST_DIR = "docs/reference/legacy-tests";',
    'const LIST_FILE = `${LIST_DIR}/list.json`;',
    'it("json", () => { readFileSync(join(REPO_ROOT, LIST_FILE), "utf8"); });',
    "",
  ].join("\n"),
};

const EXPECTED_SYNTHETIC_TRUE: readonly string[] = [
  "tools/demo/true-climb.e2e.test.ts",
  "tools/demo/true-imported-const.e2e.test.ts",
  "tools/demo/true-marker.e2e.test.ts",
  "tools/demo/true-same-file-root.e2e.test.ts",
  "tools/demo/true-via-fixture.e2e.test.ts",
];

const EXPECTED_SYNTHETIC_FALSE: readonly string[] = [
  "tools/demo/false-bare-docs-enum.e2e.test.ts",
  "tools/demo/false-cross-file.e2e.test.ts",
  "tools/demo/false-non-md-under-docs.e2e.test.ts",
  "tools/demo/false-temp-glossary-map.e2e.test.ts",
];

const tempDirs: string[] = [];
let realRepoRun: DetachedNodeResult = { code: null, stdout: "", stderr: "" };
let syntheticRepo = "";
let syntheticRun: DetachedNodeResult = { code: null, stdout: "", stderr: "" };
let emptyRepo = "";

beforeAll(async () => {
  const [repoResult, synthDir, blankDir] = await Promise.all([
    listTests(REPO_ROOT, "e2e"),
    createTempRepo(SYNTHETIC_FIXTURES),
    createTempRepo({ "tools/demo/plain.e2e.test.ts": 'import { it } from "vitest";\nit("ok", () => {});\n' }),
  ]);
  realRepoRun = repoResult;
  syntheticRepo = synthDir;
  emptyRepo = blankDir;
  tempDirs.push(synthDir, blankDir);
  syntheticRun = await listTests(syntheticRepo, "e2e");
});

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("doc-reading-tests e2e list accuracy", () => {
  it("lists every confirmed real-doc-reading e2e test in sorted unique order", () => {
    const listed = linesOf(realRepoRun.stdout);
    expect({
      code: realRepoRun.code,
      missing: TRUE_DOC_READERS.filter((path) => !listed.includes(path)),
      missingOnDisk: listed.filter((path) => !existsSync(join(REPO_ROOT, path))),
      sortedUnique: [...new Set(listed)].sort(),
    }, realRepoRun.stderr).toEqual({
      code: 0,
      missing: [],
      missingOnDisk: [],
      sortedUnique: listed,
    });
  });

  it("excludes cross-file false-positive e2e tests", () => {
    const listed = linesOf(realRepoRun.stdout);
    expect(CROSS_FILE_FALSE_POSITIVES.filter((path) => listed.includes(path))).toEqual([]);
  });

  it("excludes same-file non-doc-reading e2e tests", () => {
    const listed = linesOf(realRepoRun.stdout);
    expect(SAME_FILE_FALSE_POSITIVES.filter((path) => listed.includes(path))).toEqual([]);
  });

  it("keeps all synthetic true doc readers", () => {
    const listed = linesOf(syntheticRun.stdout);
    expect({
      code: syntheticRun.code,
      missing: EXPECTED_SYNTHETIC_TRUE.filter((path) => !listed.includes(path)),
    }, syntheticRun.stderr).toEqual({
      code: 0,
      missing: [],
    });
  });

  it("rejects synthetic cross-file, enum, temp fixture map, and non-markdown docs paths", () => {
    const listed = linesOf(syntheticRun.stdout);
    expect(EXPECTED_SYNTHETIC_FALSE.filter((path) => listed.includes(path))).toEqual([]);
  });

  it("exits non-zero with empty stdout when no e2e doc-reading test is found", async () => {
    const res = await listTests(emptyRepo, "e2e");
    expect({ failed: res.code !== 0, stdout: res.stdout }).toEqual({ failed: true, stdout: "" });
  });
});
