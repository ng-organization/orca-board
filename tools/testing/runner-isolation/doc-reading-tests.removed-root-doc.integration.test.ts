import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
  "tools/demo/reads-by-helper-function.test.ts": `${ROOT_LINE}const readRepoText = (path) => readFileSync(resolve(REPO_ROOT, path), "utf8");\nreadRepoText("GLOSSARY.md");\n`,
  "tools/demo/reads-by-name-list.test.ts": `${ROOT_LINE}const required = ["tools/setup.sh", "README.md"];\nrequired.map((path) => readFileSync(join(REPO_ROOT, path), "utf8"));\n`,
  "tools/demo/reads-through-fixture.test.ts": 'import { forbiddenWords } from "./glossary-test-fixture.ts";\nforbiddenWords();\n',
};
const NON_READER = "tools/demo/names-packaged-file.test.ts";

let repo = "";

async function write(path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content, "utf8");
}

async function commitAll(): Promise<void> {
  await runRealGit("git", repo, ["add", "-A"], GIT_ENV);
  await runRealGit("git", repo, ["commit", "-q", "--no-gpg-sign", "-m", "change"], GIT_ENV);
}

async function listed(): Promise<{ readonly code: number | null; readonly files: readonly string[] }> {
  const res = await runDetachedNode({ args: [join(repo, CLI_REL), "--project", "unit"], cwd: repo, env: process.env });
  return { code: res.code, files: res.stdout.split("\n").filter((line) => line.length > 0) };
}

beforeAll(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), "orca-doc-list-root-doc-")));
  for (const path of [CLI_REL, PATHS_REL]) await write(path, await readFile(join(REPO_ROOT, path), "utf8"));
  await write(
    "tools/demo/glossary-test-fixture.ts",
    'const repoRootFileUrl = (path) => new URL(path, new URL("../../", import.meta.url));\nexport const forbiddenWords = () => readFileSync(repoRootFileUrl("GLOSSARY.md"), "utf8");\n',
  );
  for (const [path, content] of Object.entries(READERS)) await write(path, content);
  await write(NON_READER, `${ROOT_LINE}const packaged = ["LICENSE", "THIRD_PARTY_NOTICES.md"];\nvoid REPO_ROOT;\nvoid packaged;\n`);
  for (const path of ["GLOSSARY.md", "README.md", "docs/guide/start.md"]) await write(path, "# sample\n");
  await runRealGit("git", repo, ["init", "-q"], GIT_ENV);
  await commitAll();
  await runRealGit("git", repo, ["update-ref", "refs/remotes/origin/main", "HEAD"], GIT_ENV);
});

afterAll(() => rm(repo, { recursive: true, force: true }));

it("keeps listing tests that name a removed root doc outside a join call", async () => {
  const before = await listed();
  await Promise.all(["GLOSSARY.md", "README.md"].map((path) => rm(join(repo, path))));
  await commitAll();
  expect({ before, after: await listed() }).toEqual({
    before: { code: 0, files: Object.keys(READERS) },
    after: { code: 0, files: Object.keys(READERS) },
  });
});
