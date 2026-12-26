import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runDetachedNode } from "../fixtures/detached-node.integration-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const CLI_REL = "tools/testing/runner-isolation/doc-reading-tests.ts";
const PATHS_REL = "tools/testing/runner-isolation/real-docs-paths.ts";
const ROOT_LINE = 'const REPO_ROOT = resolve(import.meta.dirname, "../..");\n';

const TRUE_READERS: Readonly<Record<string, string>> = {
  "tools/demo/alias-imported-root-docs.test.ts": 'import { REPO_ROOT as ROOT } from "./root-test-fixture.ts";\nreaddirSync(`${ROOT}/docs`);\n',
  "tools/demo/climb-docs-segments.test.ts": 'readdirSync(join(import.meta.dirname, "..", "..", "docs"));\n',
  "tools/demo/climb-doc-const.test.ts": 'const DOC_FILE = "GLOSSARY.md";\nreadFileSync(resolve(import.meta.dirname, "../..", DOC_FILE));\n',
  "tools/demo/cwd-join-docs.test.ts": 'readdirSync(join(process.cwd(), "docs"));\n',
  "tools/demo/cwd-template-docs.test.ts": 'readdirSync(`${process.cwd()}/docs`);\n',
  "tools/demo/direct-readdir-docs.test.ts": 'readdirSync("docs");\n',
  "tools/demo/direct-read-root-doc.test.ts": 'readFileSync("GLOSSARY.md", "utf8");\n',
  "tools/demo/filename-climb-root-doc.test.ts": 'readFileSync(resolve(dirname(import.meta.filename), "../..", "GLOSSARY.md"));\n',
  "tools/demo/fileurl-climb-docs.test.ts": 'readdirSync(resolve(dirname(fileURLToPath(import.meta.url)), "../..", "docs"));\n',
  "tools/demo/fileurl-climb-segments.test.ts": 'readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "guide", "start.md"));\n',
  "tools/demo/local-cwd-join-docs.test.ts": 'const ROOT = process.cwd();\nreaddirSync(join(ROOT, "docs"));\n',
  "tools/demo/local-lookup-join-docs.test.ts": 'const ROOT = findRepoRoot(import.meta.dirname);\nreaddirSync(join(ROOT, "docs"));\n',
  "tools/demo/local-root-template-doc.test.ts": `${ROOT_LINE}readFileSync(\`\${REPO_ROOT}/docs/guide/start.md\`);\n`,
  "tools/demo/local-root-template-docs-dir.test.ts": `${ROOT_LINE}readdirSync(\`\${REPO_ROOT}/docs\`);\n`,
  "tools/demo/local-root-template-const-dir.test.ts": `${ROOT_LINE}const DOCS_DIR = "docs";\nreadFileSync(\`\${REPO_ROOT}/\${DOCS_DIR}/guide.md\`);\n`,
  "tools/demo/local-root-template-const-doc.test.ts": `${ROOT_LINE}const DOC_FILE = "GLOSSARY.md";\nreadFileSync(\`\${REPO_ROOT}/\${DOC_FILE}\`);\n`,
  "tools/demo/local-root-template-expr.test.ts": `${ROOT_LINE}readFileSync(\`\${REPO_ROOT}/docs/\${lang ?? "en"}/start.md\`);\n`,
  "tools/demo/local-root-multiline-join.test.ts": `${ROOT_LINE}readFileSync(join(\n  REPO_ROOT,\n  "docs",\n  "guide",\n  "start.md",\n));\n`,
  "tools/demo/local-root-removed-dir-join.test.ts": `${ROOT_LINE}readdirSync(join(REPO_ROOT, "docs", "adr"));\n`,
};

const FALSE_READERS: Readonly<Record<string, string>> = {
  "tools/demo/false-bare-docs-slash.test.ts": `${ROOT_LINE}const scopeOutput = "docs/";\nvoid REPO_ROOT;\nvoid scopeOutput;\n`,
  "tools/demo/false-bare-missing-root-md.test.ts": `${ROOT_LINE}const entries = ["LICENSE", "THIRD_PARTY_NOTICES.md"];\nvoid REPO_ROOT;\nvoid entries;\n`,
  "tools/demo/false-climb-githooks.test.ts": 'readFileSync(resolve(import.meta.dirname, "../..", ".githooks"));\n',
  "tools/demo/false-docs-dotdot-package.test.ts": `${ROOT_LINE}readFileSync(join(REPO_ROOT, "docs", "..", "package.json"));\n`,
  "tools/demo/false-line-suffix.test.ts": `${ROOT_LINE}const ref = "docs/adr/0001-history.md:4";\nvoid REPO_ROOT;\nvoid ref;\n`,
  "tools/demo/false-non-md-dir.test.ts": `${ROOT_LINE}readdirSync(join(REPO_ROOT, "docs", "reference", "legacy-tests"));\n`,
  "tools/demo/false-non-md-file.test.ts": `${ROOT_LINE}readFileSync(join(REPO_ROOT, "docs", "reference", "legacy-tests", "list.json"));\n`,
  "tools/demo/false-other-template-root.test.ts": 'const FAKE_DIR = "/tmp/demo";\nreadFileSync(`${FAKE_DIR}/docs/guide/start.md`);\n',
};

let repo = "";

async function write(path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content, "utf8");
}

async function listed(): Promise<{ readonly code: number | null; readonly files: readonly string[]; readonly stderr: string }> {
  const res = await runDetachedNode({ args: [join(repo, CLI_REL), "--project", "unit"], cwd: repo, env: process.env });
  return { code: res.code, files: res.stdout.split("\n").filter((line) => line.length > 0), stderr: res.stderr };
}

beforeAll(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), "orca-doc-list-edges-")));
  for (const path of [CLI_REL, PATHS_REL]) await write(path, await readFile(join(REPO_ROOT, path), "utf8"));
  await write("tools/demo/root-test-fixture.ts", 'export const REPO_ROOT = resolve(import.meta.dirname, "../..");\n');
  for (const [path, content] of Object.entries({ ...TRUE_READERS, ...FALSE_READERS })) await write(path, content);
  for (const path of ["GLOSSARY.md", "docs/adr/0001-sample.md", "docs/guide/start.md"]) await write(path, "# sample\n");
  await write("docs/reference/legacy-tests/list.json", "[]\n");
});

afterAll(() => rm(repo, { recursive: true, force: true }));

it("recognizes equivalent root, climb, template, and direct doc-reading forms while keeping non-readers out", async () => {
  const before = await listed();
  await rm(join(repo, "GLOSSARY.md"));
  await rename(join(repo, "docs/adr"), join(repo, "docs/decisions"));
  const after = await listed();
  const expected = Object.keys(TRUE_READERS).sort();
  expect({
    before: { code: before.code, files: before.files },
    after: { code: after.code, files: after.files },
  }, `${before.stderr}\n${after.stderr}`).toEqual({
    before: { code: 0, files: expected },
    after: { code: 0, files: expected },
  });
});
