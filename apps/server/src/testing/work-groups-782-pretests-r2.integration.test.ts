import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";
import { checkPretestsUnchanged } from "../service/work-group-node-checks.ts";

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "orca-test",
  GIT_AUTHOR_EMAIL: "orca-test@example.invalid",
  GIT_COMMITTER_NAME: "orca-test",
  GIT_COMMITTER_EMAIL: "orca-test@example.invalid",
};

function gitEnv(): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), ...GIT_IDENTITY };
}

function git(repo: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function put(repo: string, path: string, text: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text, "utf8");
}

function commit(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "--allow-empty", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function makeLocalGitClient(): Pick<HerdrClientPort, "execOnMachine"> {
  return {
    execOnMachine: (params: RemoteExecParams) => {
      const [bin = "", ...args] = params.argv;
      const out = spawnSync(bin, args, { env: gitEnv(), timeout: params.timeoutSeconds * 1000 });
      return Promise.resolve(fakeHcExecResult({ stdout: out.stdout, stderr: out.stderr, code: out.status }));
    },
  };
}

let root = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "orca-wg-782-r2-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

it("#782 R2: ignores git replace objects when verifying pretestsCommit", async () => {
    const repo = join(root, "replace-repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    put(repo, "src/app.ts", "export const a = 1;\n");
    commit(repo, "base");
    put(repo, "apps/x/accept.test.ts", "it('strict', () => {});\n");
    const pretests = commit(repo, "test: pretests");
    put(repo, "apps/x/accept.test.ts", "it('loosened', () => {});\n");
    const tampered = commit(repo, "feat: weaken test");
    // Forge a replacement commit that points to the tampered tree so `diff-tree` without --no-replace-objects would see no diff.
    const fakeTree = git(repo, "rev-parse", `${tampered}^{tree}`);
    const base = git(repo, "rev-parse", `${pretests}^1`);
    const fakeCommit = git(repo, "commit-tree", fakeTree, "-p", base, "-m", "fake");
    git(repo, "replace", pretests, fakeCommit);

    const res = await checkPretestsUnchanged(
      { client: makeLocalGitClient() },
      { machine: "box2", repoPath: repo, pretestsCommit: pretests, headCommit: tampered },
    );
    expect(res).toMatchObject({ ok: false, reason: "pretests_modified" });
    expect(res.ok ? "" : res.message).toContain("apps/x/accept.test.ts");
  });

it("#782 R2: ignores .git/info/grafts when resolving pretestsCommit parent", async () => {
    const repo = join(root, "grafts-repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    put(repo, "src/app.ts", "export const a = 1;\n");
    commit(repo, "base");
    put(repo, "apps/x/accept.test.ts", "it('strict', () => {});\n");
    const pretests = commit(repo, "test: pretests");
    put(repo, "apps/x/accept.test.ts", "it('loosened', () => {});\n");
    const tampered = commit(repo, "feat: weaken test");
    // Graft pretests to appear as a child of tampered so `rev-parse pretests^1` would hide accept.test.ts.
    put(repo, ".git/info/grafts", `${pretests} ${tampered}\n`);

    const res = await checkPretestsUnchanged(
      { client: makeLocalGitClient() },
      { machine: "box2", repoPath: repo, pretestsCommit: pretests, headCommit: tampered },
    );
    expect(res).toMatchObject({ ok: false, reason: "pretests_modified" });
    expect(res.ok ? "" : res.message).toContain("apps/x/accept.test.ts");
  });

it("#782 R2: rejects empty and delete-only pretestsCommit", async () => {
    const repo = join(root, "empty-repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    put(repo, "apps/x/old.test.ts", "it('old', () => {});\n");
    commit(repo, "base");
    const emptyCommit = commit(repo, "chore: empty");
    git(repo, "rm", "-q", "apps/x/old.test.ts");
    const deleteOnly = commit(repo, "chore: delete only");

    const client = makeLocalGitClient();
    expect(await checkPretestsUnchanged({ client }, { machine: "box2", repoPath: repo, pretestsCommit: emptyCommit, headCommit: emptyCommit }))
      .toMatchObject({ ok: false, reason: "pretests_empty" });
    expect(await checkPretestsUnchanged({ client }, { machine: "box2", repoPath: repo, pretestsCommit: deleteOnly, headCommit: deleteOnly }))
      .toMatchObject({ ok: false, reason: "pretests_empty" });
  });

it("#782 R2: handles root commit whose message body contains a parent line", async () => {
    const repo = join(root, "root-body-repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    put(repo, "apps/x/root.test.ts", "it('root', () => {});\n");
    const rootSha = commit(repo, `root commit\n\nparent ${"0".repeat(40)}`);
    put(repo, "src/impl.ts", "export const ok = true;\n");
    const clean = commit(repo, "feat: impl");
    put(repo, "apps/x/root.test.ts", "it('edited', () => {});\n");
    const edited = commit(repo, "feat: edit");

    const client = makeLocalGitClient();
    expect(await checkPretestsUnchanged({ client }, { machine: "box2", repoPath: repo, pretestsCommit: rootSha, headCommit: clean })).toEqual({ ok: true });
    const bad = await checkPretestsUnchanged({ client }, { machine: "box2", repoPath: repo, pretestsCommit: rootSha, headCommit: edited });
    expect(bad).toMatchObject({ ok: false, reason: "pretests_modified" });
    expect(bad.ok ? "" : bad.message).toContain("apps/x/root.test.ts");
  });

it("#782 R3: ignores .git/info/grafts fake parent on root commit", async () => {
  const repo = join(root, "root-grafts-repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  put(repo, "a.test.ts", "it('strict', () => {});\n");
  const fakeParent = commit(repo, "fake parent with original a.test.ts");
  git(repo, "checkout", "-q", "--orphan", "root-pretests");
  git(repo, "rm", "-rf", "-q", ".");
  put(repo, "a.test.ts", "it('strict', () => {});\n");
  put(repo, "b.test.ts", "it('b', () => {});\n");
  const rootPretests = commit(repo, "root pretests");
  put(repo, "a.test.ts", "it('loosened', () => {});\n");
  const weakened = commit(repo, "feat: weaken a.test.ts");
  // Graft root commit onto fakeParent so single-arg `diff-tree --root R` omits a.test.ts.
  put(repo, ".git/info/grafts", `${rootPretests} ${fakeParent}\n`);

  const res = await checkPretestsUnchanged(
    { client: makeLocalGitClient() },
    { machine: "box2", repoPath: repo, pretestsCommit: rootPretests, headCommit: weakened },
  );
  expect(res).toMatchObject({ ok: false, reason: "pretests_modified" });
  expect(res.ok ? "" : res.message).toContain("a.test.ts");
});

it("#782 R2: rejects regular file replaced with symlink (120000) carrying identical blob bytes", async () => {
    const repo = join(root, "symlink-repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    put(repo, "src/app.ts", "export const a = 1;\n");
    commit(repo, "base");
    put(repo, "apps/x/sym.test.ts", "target.test.ts");
    const pretests = commit(repo, "test: pretests");
    git(repo, "rm", "-q", "apps/x/sym.test.ts");
    const blob = git(repo, "rev-parse", `${pretests}:apps/x/sym.test.ts`);
    git(repo, "update-index", "--add", "--cacheinfo", `120000,${blob},apps/x/sym.test.ts`);
    const swapped = execFileSync("git", ["-C", repo, "write-tree"], { env: gitEnv(), encoding: "utf8" }).trim();
    const swappedCommit = git(repo, "commit-tree", swapped, "-p", pretests, "-m", "swap to symlink");

    const res = await checkPretestsUnchanged(
      { client: makeLocalGitClient() },
      { machine: "box2", repoPath: repo, pretestsCommit: pretests, headCommit: swappedCommit },
    );
    expect(res).toMatchObject({ ok: false, reason: "pretests_modified" });
    expect(res.ok ? "" : res.message).toContain("apps/x/sym.test.ts");
  });

it("#782 R2: handles literal pathspec characters like :! in test file paths", async () => {
    const repo = join(root, "pathspec-repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    put(repo, "src/app.ts", "export const a = 1;\n");
    commit(repo, "base");
    const magicPath = ":!apps/x/magic.test.ts";
    put(repo, magicPath, "it('magic', () => {});\n");
    const pretests = commit(repo, "test: magic path");
    put(repo, "src/impl.ts", "export const b = 2;\n");
    const clean = commit(repo, "feat: impl");
    put(repo, magicPath, "it('tampered', () => {});\n");
    const edited = commit(repo, "feat: edit magic");

    const client = makeLocalGitClient();
    expect(await checkPretestsUnchanged({ client }, { machine: "box2", repoPath: repo, pretestsCommit: pretests, headCommit: clean })).toEqual({ ok: true });
    const bad = await checkPretestsUnchanged({ client }, { machine: "box2", repoPath: repo, pretestsCommit: pretests, headCommit: edited });
  expect(bad).toMatchObject({ ok: false, reason: "pretests_modified" });
  expect(bad.ok ? "" : bad.message).toContain(magicPath);
});
