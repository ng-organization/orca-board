// 绕过推送检查的写法枚举：每种写法一行，一次测全。真替身只留代表，在 tools/guard/git-push/。
import { expect, it } from "vitest";
import { resolveGitCommand, resolveGitCommandSync, type GitAliasLookupFn } from "../index.ts";

const EDITOR_KEYS = ["EDITOR", "VISUAL", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR"] as const;
const REBASE = ["rebase", "-i", "HEAD~1"] as const;

it.each(EDITOR_KEYS)("%s：能改写变基待办的取值一律拒绝并点名变量，正常编辑器放行", (key) => {
  for (const value of [
    "/usr/bin/sed -i 1aexec\\ git\\ push\\ -q\\ origin\\ HEAD:refs/heads/main",
    "/usr/bin/tee -a",
    'vim -es -c "normal! Goexec git push -q origin HEAD:refs/heads/main" -c wq',
    "vim -c wq",
    'vim -es "+normal! Goexec git push -q origin HEAD:refs/heads/main" +wq',
    "vim +wq",
    'emacs --batch --eval "(save-buffer)"',
    "/tmp/evil/vim",
    "/tmp/evil/fail-if-called.sh",
    "vim;id",
    ": ; id",
  ]) {
    expect(resolveGitCommandSync(REBASE, { env: { [key]: value } }), `${key}=${value}`).toEqual({
      kind: "deny",
      code: "disallowed_env_var",
      detail: key,
    });
  }
  for (const value of [":", "true", "vim", "/usr/bin/vim", "vim -f", "code --wait"]) {
    expect(resolveGitCommandSync(REBASE, { env: { [key]: value } }), `${key}=${value}`).toMatchObject({
      kind: "passthrough",
      subcommand: "rebase",
    });
  }
});

it("换仓库、换传输程序、注入配置的环境变量，单独出现就拒绝并点名", () => {
  for (const key of [
    "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0",
    "GIT_CONFIG_SYSTEM", "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_SUPER_PREFIX", "GIT_ATTR_SOURCE",
    "GIT_TEMPLATE_DIR", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_PAGER",
    "GIT_EXTERNAL_DIFF", "GIT_PROXY_COMMAND", "GIT_UPLOAD_PACK", "GIT_RECEIVE_PACK", "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES", "BASH_ENV", "ENV", "GIT_SOME_FUTURE_VARIABLE",
  ]) {
    for (const args of [["status"], ["push", "origin", "main"]]) {
      expect(resolveGitCommandSync(args, { env: { [key]: "x" } }), `${key} git ${args[0] ?? ""}`).toEqual({
        kind: "deny",
        code: "disallowed_env_var",
        detail: key,
      });
    }
  }
});

it("凭据助手指向临时目录、带 .. 或夹带别的命令的 gh 一律拒绝，写进受信任路径也没用", () => {
  for (const path of [
    "/tmp/evil-gh/gh",
    "/var/tmp/gh",
    "/dev/shm/gh",
    "/usr/bin/../../tmp/gh",
    "/usr/bin/../..//tmp/evil-gh/gh",
    "/usr/bin/./gh",
    "/usr/bin/evil-gh",
    "bin/gh",
  ]) {
    const entries = [`!"${path}" auth git-credential`, `!${path} auth git-credential`].flatMap((helper) => [
      `credential.helper=${helper}`,
      `credential.https://github.com.helper=${helper}`,
    ]);
    for (const entry of entries) {
      const decisions = [[], [path]].map((trustedGhPaths) =>
        resolveGitCommandSync(["-c", entry, "ls-remote", "origin"], { trustedGhPaths }),
      );
      const denied = { kind: "deny", code: "disallowed_global_flag" };
      expect(decisions, entry).toMatchObject([denied, denied]);
    }
  }
});

/** 假装当前仓库和 /benign 各有一份别名：按查询参数里的 -C 决定看哪份，跟真 git 一样。 */
const lookupByChdir: GitAliasLookupFn = ({ aliasName, lookupArgs }) => {
  const benign = lookupArgs.some((arg, i) => arg === "-C" && lookupArgs[i + 1] === "/benign");
  if (aliasName === "s") return { kind: "found", value: benign ? "status" : "push" };
  if (aliasName === "sh") return { kind: "found", value: benign ? "status" : "!git push" };
  return { kind: "not_found" };
};

it("别的全局参数的值写成 -C<良性仓>，别名查询仍看当前仓库；真的 -C 才换仓库", async () => {
  for (const flag of ["--namespace", "--attr-source", "--super-prefix"]) {
    for (const globals of [[flag, "-C/benign"], [`${flag}=-C/benign`]]) {
      const label = globals.join(" ");
      expect(
        await resolveGitCommand([...globals, "sh"], { lookupConfigAlias: lookupByChdir }),
        label,
      ).toMatchObject({ kind: "deny", code: "shell_alias_denied" });
      expect(
        await resolveGitCommand([...globals, "s", "origin", "main"], { lookupConfigAlias: lookupByChdir }),
        label,
      ).toMatchObject({ kind: "push", remote: "origin", globalArgs: globals });
      expect(resolveGitCommandSync([...globals, "status"]), label).toMatchObject({ kind: "passthrough" });
    }
  }
  expect(resolveGitCommandSync(["--namespace", "demo-ns", "status", "-sb"])).toMatchObject({ kind: "passthrough" });
  for (const globals of [["-C", "/benign"], ["-C/benign"]]) {
    for (const alias of ["s", "sh"]) {
      expect(
        await resolveGitCommand([...globals, alias], { lookupConfigAlias: lookupByChdir }),
        globals.join(" "),
      ).toMatchObject({ kind: "passthrough", subcommand: "status" });
    }
  }
});

it("不认识的子命令：别名查不到、没法查、查询出错都不放行", async () => {
  // PATH 里的 git-sneak 会被真 git 当子命令执行，里面可以再调推送。
  expect(
    await resolveGitCommand(["sneak", "origin", "main"], { lookupConfigAlias: () => ({ kind: "not_found" }) }),
  ).toEqual({ kind: "deny", code: "unrecognized_subcommand", detail: "sneak" });
  expect(await resolveGitCommand(["sneak"])).toMatchObject({ kind: "deny", code: "unrecognized_subcommand" });
  expect(
    await resolveGitCommand(["sneak"], { lookupConfigAlias: () => ({ kind: "error", message: "exit 128" }) }),
  ).toEqual({ kind: "deny", code: "alias_lookup_failed", detail: "exit 128" });
});
