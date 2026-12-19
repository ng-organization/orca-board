import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkGhInvocation, type GuardDeps } from "../../check-outbound-github.ts";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "orca-gh-aliases-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

it("checkGhInvocation 支持 ORCA_BOARD_BOUND_REPO_ALIASES，仅设别名不设主绑定时不拦截，非法别名 fail-closed", async () => {
  const newRepo = "fake-new-org/fake-repo";
  const oldRepo = "fake-old-org/fake-repo";
  let seenAliases: unknown;
  const baseDeps: GuardDeps = {
    env: {
      ORCA_BOARD_PRIVATE_GITLEAKS: join(tempDir, "fake-private.toml"),
      ORCA_BOARD_GITLEAKS_BIN: join(tempDir, "fake-gitleaks"),
    },
    homeDir: tempDir,
    cwd: tempDir,
    stdinIsTTY: true,
    readStdinBytes: () => Promise.resolve(Buffer.alloc(0)),
    readFileBytes: () => Promise.reject(new Error("unexpected")),
    checkPrivateConfigReadable: () => Promise.resolve(null),
    checkCwdRemote: ({ boundRepoAliases }) => {
      seenAliases = boundRepoAliases;
      return Promise.resolve(null);
    },
    runGitleaksStdin: () => Promise.resolve({ kind: "clean" }),
    findRealGh: () => Promise.resolve("/usr/bin/gh"),
    execRealGh: () => Promise.resolve({ exitCode: 0, signal: null }),
  };

  // Aliases without ORCA_BOARD_BOUND_REPO leave bound-repo enforcement disabled.
  const onlyAliases = await checkGhInvocation(
    ["issue", "view", "1", "-R", "other-org/other-repo"],
    { ...baseDeps, env: { ...baseDeps.env, ORCA_BOARD_BOUND_REPO_ALIASES: "not-a-repo" } },
  );
  expect(onlyAliases.action).toBe("allow");

  // Forward env config allows alias and forwards aliases to checkCwdRemote.
  const boundEnv = {
    ...baseDeps.env,
    ORCA_BOARD_BOUND_REPO: newRepo,
    ORCA_BOARD_BOUND_REPO_ALIASES: ` ${oldRepo} `,
  };
  expect(
    (await checkGhInvocation(["issue", "comment", "1", "-R", oldRepo, "-b", "ok"], { ...baseDeps, env: boundEnv })).action,
  ).toBe("allow");
  expect((await checkGhInvocation(["run", "rerun", "1"], { ...baseDeps, env: boundEnv })).action).toBe("allow");
  expect(seenAliases).toBe(` ${oldRepo} `);

  // Invalid alias fails closed even when targeting primary bound repo.
  const badEnv = {
    ...baseDeps.env,
    ORCA_BOARD_BOUND_REPO: newRepo,
    ORCA_BOARD_BOUND_REPO_ALIASES: `${oldRepo},not-a-repo`,
  };
  const denied = await checkGhInvocation(["issue", "view", "1", "-R", newRepo], { ...baseDeps, env: badEnv });
  expect(denied.action).toBe("deny");
  expect("reason" in denied ? denied.reason : "").toContain("已拦下");
});
