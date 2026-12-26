import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runDetachedNode } from "../fixtures/detached-node.integration-helper.ts";
import { runRealGit } from "../fixtures/guard-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const CLI_REL = "tools/testing/runner-isolation/doc-reading-tests.ts";
const PATHS_REL = "tools/testing/runner-isolation/real-docs-paths.ts";
const ROOT_LINE = 'const REPO_ROOT = resolve(import.meta.dirname, "../..");\n';
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test Bot",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test Bot",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

const READERS: Readonly<Record<string, string>> = {
  "tools/demo/reads-adr-dir.test.ts": 'readdirSync(resolve(import.meta.dirname, "../../docs/adr"));\n',
  "tools/demo/reads-adr-file.test.ts": `${ROOT_LINE}readFileSync(join(REPO_ROOT, "docs/adr/0001-sample.md"), "utf8");\n`,
  "tools/demo/reads-root-doc.test.ts": `${ROOT_LINE}readFileSync(join(REPO_ROOT, "GLOSSARY.md"), "utf8");\n`,
};
const DOCS_DIR_READERS: Readonly<Record<string, string>> = {
  "tools/demo/lists-docs-climb.integration.test.ts": 'readdirSync(resolve(import.meta.dirname, "../../docs"), { recursive: true });\n',
  "tools/demo/lists-docs-imported-root.integration.test.ts": 'import { REPO_ROOT } from "./root-test-fixture.ts";\nreaddirSync(join(REPO_ROOT, "docs"));\n',
  "tools/demo/lists-docs-root.integration.test.ts": `${ROOT_LINE}readdirSync(join(REPO_ROOT, "docs"));\n`,
  "tools/demo/lists-docs-url.integration.test.ts": 'readdirSync(new URL("../../docs/", import.meta.url));\n',
};

const JOINED_PATH_READERS: Readonly<Record<string, string>> = {
  "tools/demo/climbs-by-segments.e2e.test.ts": 'readFileSync(join(import.meta.dirname, "..", "..", "docs", "guide", "start.md"));\n',
  "tools/demo/climbs-then-doc-path.e2e.test.ts": 'readFileSync(resolve(import.meta.dirname, "../..", "docs/guide/start.md"));\n',
  "tools/demo/imported-root-template.e2e.test.ts": 'import { REPO_ROOT } from "./root-test-fixture.ts";\nreadFileSync(`${REPO_ROOT}/docs/guide/start.md`);\n',
  "tools/demo/local-root-segments.e2e.test.ts": `${ROOT_LINE}readFileSync(join(REPO_ROOT, "docs", "guide", "start.md"));\n`,
};

let repo = "";

async function write(path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content, "utf8");
}

async function commitAll(): Promise<void> {
  await runRealGit("git", repo, ["add", "-A"], GIT_ENV);
  await runRealGit("git", repo, ["commit", "-q", "--no-gpg-sign", "-m", "change"], GIT_ENV);
}

async function listed(project: "unit" | "integration" | "e2e"): Promise<{ readonly code: number | null; readonly files: readonly string[] }> {
  const res = await runDetachedNode({ args: [join(repo, CLI_REL), "--project", project], cwd: repo, env: process.env });
  return { code: res.code, files: res.stdout.split("\n").filter((line) => line.length > 0) };
}

beforeAll(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), "orca-doc-list-removed-")));
  for (const path of [CLI_REL, PATHS_REL]) await write(path, await readFile(join(REPO_ROOT, path), "utf8"));
  await write("tools/demo/root-test-fixture.ts", 'export const REPO_ROOT = resolve(import.meta.dirname, "../..");\n');
  for (const [path, content] of Object.entries({ ...READERS, ...DOCS_DIR_READERS, ...JOINED_PATH_READERS })) await write(path, content);
  for (const path of ["GLOSSARY.md", "README.md", "docs/adr/0001-sample.md", "docs/guide/start.md"]) await write(path, "# sample\n");
  await runRealGit("git", repo, ["init", "-q"], GIT_ENV);
  await commitAll();
  await runRealGit("git", repo, ["update-ref", "refs/remotes/origin/main", "HEAD"], GIT_ENV);
});

afterAll(() => rm(repo, { recursive: true, force: true }));

it("lists tests that read the whole docs directory", async () => {
  expect(await listed("integration")).toEqual({ code: 0, files: Object.keys(DOCS_DIR_READERS) });
});

it("lists tests that join the repo root and a doc path in pieces", async () => {
  expect(await listed("e2e")).toEqual({ code: 0, files: Object.keys(JOINED_PATH_READERS) });
});

it("keeps listing a doc's readers when a docs-only change removes or renames that doc", async () => {
  const before = await listed("unit");
  await rm(join(repo, "GLOSSARY.md"));
  await rename(join(repo, "docs/adr"), join(repo, "docs/decisions"));
  await commitAll();
  expect({ before, after: await listed("unit") }).toEqual({
    before: { code: 0, files: Object.keys(READERS) },
    after: { code: 0, files: Object.keys(READERS) },
  });
});
