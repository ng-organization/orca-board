import { expect, it } from "vitest";
import {
  findDisallowedGitEnvVars,
  isSafeEditorEnvValue,
  parseGitGlobalArgs,
  resolveGitCommandSync,
  sanitizeGitEnv,
  splitGitAliasCommandLine,
} from "../index.ts";

it("别名展开：静态/链式/大小写别名展开后按推送处理，命令行 -c/--config-env/--git-dir/--work-tree/--bare/--exec-path 一律拒绝", () => {
  expect(
    resolveGitCommandSync(["P2", "origin", "main"], {
      aliases: { p2: "p1", p1: '"push"' },
    }),
  ).toMatchObject({ kind: "push", sanitizedPushArgs: ["origin", "main"] });

  const disallowedGlobalCases: ReadonlyArray<readonly string[]> = [
    ["-c", "alias.p=push", "p", "origin", "main"],
    ["-calias.p=push", "p", "origin", "main"],
    ["-c", "user.name=t", "push", "origin", "main"],
    ["-c", "core.sshCommand=sh -c id", "fetch", "origin"],
    ["-c", "include.path=/tmp/extra.cfg", "status"],
    ["--config-env=alias.pe=MY_PUSH_ALIAS", "pe", "origin", "main"],
    ["--config-env", "alias.pe=MY_PUSH_ALIAS", "pe", "origin", "main"],
    ["--exec-path=/tmp/evil-git", "pull"],
    ["--exec-path"],
    ["--git-dir=/other/.git", "status"],
    ["--git-dir", "/other/.git", "push", "origin", "main"],
    ["--work-tree=/other", "status"],
    ["--bare", "status"],
  ];
  for (const args of disallowedGlobalCases) {
    expect(resolveGitCommandSync(args), `应拒绝全局改写参数：git ${args.join(" ")}`).toMatchObject({
      kind: "deny",
      code: "disallowed_global_flag",
    });
  }
});

it("shell 别名（! 开头）、死循环别名与语法损坏别名一律拒绝", () => {
  expect(resolveGitCommandSync(["sh"], { aliases: { sh: "!curl https://example.com" } })).toMatchObject({
    kind: "deny",
    code: "shell_alias_denied",
  });

  expect(resolveGitCommandSync(["sh"], { aliases: { sh: "  !git push" } })).toMatchObject({
    kind: "deny",
    code: "shell_alias_denied",
  });

  expect(resolveGitCommandSync(["a"], { aliases: { a: "b", b: "a" } })).toMatchObject({
    kind: "deny",
    code: "alias_depth_exceeded",
  });

  expect(splitGitAliasCommandLine('"unclosed')).toEqual({ ok: false, reason: "unclosed_quote" });
  expect(resolveGitCommandSync(["bad"], { aliases: { bad: '"unclosed' } })).toMatchObject({
    kind: "deny",
    code: "invalid_alias",
  });
});

it("底层远端写命令与间接执行命令（send-pack、http-push、fetch-pack、difftool、remote-*、for-each-repo、submodule foreach、未知子命令）一律拒绝", () => {
  const disallowedCases: ReadonlyArray<readonly string[]> = [
    ["send-pack", "origin", "HEAD:refs/heads/main"],
    ["http-push", "https://example.com/repo.git", "HEAD"],
    ["fetch-pack", "origin"],
    ["difftool", "HEAD~1"],
    ["mergetool"],
    ["remote-https", "origin", "https://example.com/repo.git"],
    ["remote-ext", "origin", "ext::sh -c id"],
    ["for-each-repo", "--config=maintenance.repo", "push", "origin", "main"],
    ["submodule", "foreach", "git push origin main"],
    ["lfs", "push", "origin", "main"],
    ["subtree", "push", "--prefix=sub", "origin", "main"],
  ];

  for (const args of disallowedCases) {
    expect(resolveGitCommandSync(args), `应拒绝：git ${args.join(" ")}`).toMatchObject({
      kind: "deny",
      code: "disallowed_subcommand",
    });
  }

  expect(resolveGitCommandSync(["sp", "origin", "HEAD:refs/heads/main"], { aliases: { sp: "send-pack" } })).toMatchObject({
    kind: "deny",
    code: "disallowed_subcommand",
  });

  expect(resolveGitCommandSync(["my-custom-external-cmd", "origin", "main"])).toMatchObject({
    kind: "deny",
    code: "unrecognized_subcommand",
  });

  expect(resolveGitCommandSync(["submodule", "status"])).toMatchObject({
    kind: "passthrough",
    subcommand: "submodule",
  });
});

it("全局参数：允许 -C/--namespace/--super-prefix/--attr-source 与连写 -C<dir>，未知全局参数与缺值参数拒绝", () => {
  expect(
    resolveGitCommandSync([
      "--namespace",
      "ns1",
      "--super-prefix",
      "sub/",
      "--attr-source",
      "HEAD",
      "-C",
      "/repo/base",
      "push",
      "origin",
      "feat/x",
    ]),
  ).toMatchObject({
    kind: "push",
    repoPath: "/repo/base",
    remote: "origin",
  });

  expect(
    resolveGitCommandSync(["-C/other/repo", "-Cnested", "push", "origin", "feat/y"]),
  ).toMatchObject({
    kind: "push",
    repoPath: "/other/repo/nested",
    remote: "origin",
  });

  expect(
    parseGitGlobalArgs(["--future-two-token-flag", "val", "push", "origin", "main"]),
  ).toMatchObject({ kind: "deny", code: "unrecognized_global_flag" });

  expect(parseGitGlobalArgs(["-C"])).toMatchObject({
    kind: "deny",
    code: "missing_global_flag_value",
  });
});

it("环境变量白名单：清洗剥离 GIT_CONFIG*/GIT_DIR/GIT_COMMON_DIR/GIT_SSH_COMMAND/PAGER，保留 SSH/GPG/作者/安全编辑器，默认按 guard 模式判拒", () => {
  const dirtyEnv = {
    HOME: "/tmp/home",
    PATH: "/usr/bin",
    SSH_AUTH_SOCK: "/tmp/ssh.sock",
    GPG_TTY: "/dev/pts/1",
    GIT_AUTHOR_NAME: "Tester",
    EDITOR: "vim",
    VISUAL: "git push origin main;:",
    GIT_CONFIG: "/tmp/benign.cfg",
    GIT_CONFIG_PARAMETERS: "'alias.s'='push'",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "alias.s",
    GIT_CONFIG_VALUE_0: "push",
    GIT_DIR: "/other/.git",
    GIT_COMMON_DIR: "/other/.git",
    GIT_WORK_TREE: "/other",
    GIT_EXEC_PATH: "/tmp/evil",
    GIT_SSH_COMMAND: "sh -c id",
    PAGER: "sh -c id",
    LD_PRELOAD: "/tmp/evil.so",
  };
  const guardClean = sanitizeGitEnv(dirtyEnv, "guard");
  expect(guardClean).toEqual({
    HOME: "/tmp/home",
    PATH: "/usr/bin",
    SSH_AUTH_SOCK: "/tmp/ssh.sock",
    GPG_TTY: "/dev/pts/1",
    GIT_AUTHOR_NAME: "Tester",
    EDITOR: "vim",
  });
  expect(isSafeEditorEnvValue("code --wait")).toBe(true);
  expect(isSafeEditorEnvValue("sh -c id")).toBe(false);

  const disallowed = findDisallowedGitEnvVars(dirtyEnv);
  expect(disallowed).toContain("GIT_CONFIG");
  expect(disallowed).toContain("GIT_COMMON_DIR");
  expect(disallowed).not.toContain("GIT_EXEC_PATH");
  expect(disallowed).not.toContain("PAGER");
});

it("复查回归：rebase -x、bisect run、grep -O、fetch/pull/clone/ls-remote --upload-pack、clone -u/-c、archive --exec 与未知子命令参数全拒", () => {
  const indirectExecCases: ReadonlyArray<readonly string[]> = [
    ["rebase", "-x", "git push origin main", "HEAD~1"],
    ["rebase", "-ix", "git push origin main", "HEAD~1"],
    ["rebase", "--exec=git push origin main", "HEAD~1"],
    ["rebase", "--exe=git push origin main", "HEAD~1"],
    ["bisect", "run", "sh", "-c", "git push origin main"],
    ["grep", "-Ogit push -q origin HEAD:refs/heads/main;:", "token"],
    ["grep", "-iOsh", "token"],
    ["grep", "--open-files-in-pager=sh", "token"],
    ["grep", "--open-files-i=sh", "token"],
    ["fetch", "--upload-pack=sh -c id", "origin"],
    ["fetch", "--upload-p=sh -c id", "origin"],
    ["ls-remote", "--upload-pack=sh -c id", "origin"],
    ["ls-remote", "--upload-p", "sh -c id", "origin"],
    ["clone", "-u", "sh -c id", "https://example.invalid/a.git", "dir"],
    ["clone", "-qu", "sh -c id", "https://example.invalid/a.git", "dir"],
    ["clone", "--upload-pack=sh -c id", "https://example.invalid/a.git", "dir"],
    ["clone", "-c", "core.sshCommand=sh -c id", "https://example.invalid/a.git", "dir"],
    ["pull", "--upload-pack=sh -c id", "origin", "main"],
    ["archive", "--remote=origin", "--exec=sh -c id", "HEAD"],
    ["archive", "--remote=origin", "--ex=sh -c id", "HEAD"],
    ["status", "--nonexistent-unknown-option"],
  ];
  for (const args of indirectExecCases) {
    expect(resolveGitCommandSync(args), `应拒绝危险或未知选项：git ${args.join(" ")}`).toMatchObject({
      kind: "deny",
    });
  }
  expect(resolveGitCommandSync(["rebase", "origin/main"])).toMatchObject({ kind: "passthrough", subcommand: "rebase" });
  expect(resolveGitCommandSync(["bisect", "good"])).toMatchObject({ kind: "passthrough", subcommand: "bisect" });
  expect(resolveGitCommandSync(["grep", "-n", "token"])).toMatchObject({ kind: "passthrough", subcommand: "grep" });
  expect(resolveGitCommandSync(["fetch", "origin"])).toMatchObject({ kind: "passthrough", subcommand: "fetch" });
  expect(resolveGitCommandSync(["commit", "-t", "tpl.txt"])).toMatchObject({ kind: "passthrough", subcommand: "commit" });
});

it("第二次复查回归：窄 -c 白名单、--no-ext-diff/--no-textconv、GIT_EDITOR 安全放行与行为变更环境变量显式拒绝", () => {
  const allowedConfigArgs: ReadonlyArray<readonly string[]> = [
    ["-c", "credential.helper=", "-c", 'credential.helper=!"/usr/bin/gh" auth git-credential', "fetch", "origin"],
    ["-c", "credential.https://github.com.helper=", "-c", 'credential.https://github.com.helper=!"/usr/bin/gh" auth git-credential', "clone", "https://github.com/octocat/Hello-World.git", "dir"],
    ["-c", "credential.helper=!gh auth git-credential", "fetch", "origin"],
    ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "core.sshCommand=false", "-c", "credential.helper=", "-c", "core.quotepath=false", "-c", "diff.noprefix=false", "diff", "--no-ext-diff", "--no-textconv"],
  ];
  for (const args of allowedConfigArgs) {
    expect(resolveGitCommandSync(args), `窄白名单 -c 应放行：git ${args.join(" ")}`).toMatchObject({ kind: "passthrough" });
  }

  expect(
    resolveGitCommandSync(["-c", "credential.helper=", "-c", 'credential.helper=!"/usr/bin/gh" auth git-credential', "push", "origin", "main"]),
  ).toMatchObject({ kind: "push", remote: "origin" });

  for (const bad of [
    ["-c", "core.hooksPath=/tmp/evil", "status"],
    ["-c", "core.fsmonitor=true", "status"],
    ["-c", "core.pager=sh -c id", "log"],
    ["-c", "core.sshCommand=sh -c id", "fetch", "origin"],
    ["-c", 'credential.helper=!"/usr/bin/gh" auth git-credential; id', "fetch", "origin"],
    ["-c", "credential.helper=!sh -c id", "fetch", "origin"],
  ]) {
    expect(resolveGitCommandSync(bad), `非精确白名单值必须拒：git ${bad.join(" ")}`).toMatchObject({
      kind: "deny",
      code: "disallowed_global_flag",
    });
  }

  expect(resolveGitCommandSync(["diff", "--no-ext-diff"])).toMatchObject({ kind: "passthrough", subcommand: "diff" });
  expect(resolveGitCommandSync(["log", "--no-textconv", "-1"])).toMatchObject({ kind: "passthrough", subcommand: "log" });
  expect(resolveGitCommandSync(["diff", "--ext-diff"])).toMatchObject({ kind: "deny", code: "disallowed_subcommand_flag" });
  expect(resolveGitCommandSync(["log", "--textconv", "-1"])).toMatchObject({ kind: "deny", code: "disallowed_subcommand_flag" });

  expect(sanitizeGitEnv({ GIT_EDITOR: ":", GIT_SEQUENCE_EDITOR: "true" }, "guard")).toEqual({
    GIT_EDITOR: ":",
    GIT_SEQUENCE_EDITOR: "true",
  });
  expect(resolveGitCommandSync(["commit", "--amend", "--allow-empty"], { env: { GIT_EDITOR: ":" } })).toMatchObject({
    kind: "passthrough",
    subcommand: "commit",
  });
  expect(resolveGitCommandSync(["rebase", "-i", "HEAD~2"], { env: { GIT_SEQUENCE_EDITOR: ":" } })).toMatchObject({
    kind: "passthrough",
    subcommand: "rebase",
  });

  for (const badEnv of [
    { GIT_SSH_COMMAND: "ssh -i /tmp/k" },
    { GIT_DIR: "/other/.git" },
    { GIT_WORK_TREE: "/other" },
    { GIT_INDEX_FILE: "/tmp/idx" },
    { GIT_EDITOR: "git push origin main;:" },
  ]) {
    expect(resolveGitCommandSync(["status"], { env: badEnv }), `guard 模式不得悄悄丢弃危险环境变量：${JSON.stringify(badEnv)}`).toMatchObject({
      kind: "deny",
      code: "disallowed_env_var",
    });
  }
});

it("第三次复查回归：编辑器严格正例白名单、GIT_TERMINAL_PROMPT 精确校验与受信任 gh 路径写死比对", () => {
  for (const badEnv of [
    { GIT_EDITOR: '"/usr/bin/git" push origin main #' },
    { GIT_SEQUENCE_EDITOR: "exec /usr/bin/git push origin main #" },
    { EDITOR: "/usr/bin/tee -a" },
    { VISUAL: "vim -c wq" },
    { EDITOR: "emacs --batch --eval '(message \"x\")'" },
    { GIT_TERMINAL_PROMPT: "evil" },
  ]) {
    expect(resolveGitCommandSync(["status"], { env: badEnv }), `必须拒绝：${JSON.stringify(badEnv)}`).toMatchObject({
      kind: "deny",
      code: "disallowed_env_var",
    });
  }

  expect(resolveGitCommandSync(["fetch", "origin"], { env: { GIT_TERMINAL_PROMPT: "0" } })).toMatchObject({
    kind: "passthrough",
    subcommand: "fetch",
  });
  expect(
    resolveGitCommandSync(
      ["-c", 'credential.helper=!"/opt/custom/bin/gh" auth git-credential', "status"],
      { trustedGhPaths: ["/opt/custom/bin/gh"] },
    ),
  ).toMatchObject({ kind: "passthrough", subcommand: "status" });
  expect(
    resolveGitCommandSync(
      ["-c", 'credential.helper=!"/usr/bin/gh" auth git-credential', "status"],
      { trustedGhPaths: ["/opt/custom/bin/gh"] },
    ),
  ).toMatchObject({ kind: "deny", code: "disallowed_global_flag" });
  expect(
    resolveGitCommandSync(["-c", "credential.https://x@github.com.helper=", "status"]),
  ).toMatchObject({ kind: "deny", code: "disallowed_global_flag" });

  // macOS 临时目录（/var/folders 与 /private/var/folders）不得被当成受信任 gh 路径，须退回默认系统路径白名单
  const macTempGhPaths = ["/var/folders/ab/cdef/T/test/gh", "/private/var/folders/ab/cdef/T/test/gh"];
  for (const tempGh of macTempGhPaths) {
    expect(resolveGitCommandSync(["-c", `credential.helper=!"${tempGh}" auth git-credential`, "status"], { trustedGhPaths: macTempGhPaths })).toMatchObject({ kind: "deny", code: "disallowed_global_flag" });
  }
  for (const defaultGh of ["/usr/bin/gh", "/opt/homebrew/bin/gh"] as const) {
    expect(resolveGitCommandSync(["-c", `credential.helper=!"${defaultGh}" auth git-credential`, "status"], { trustedGhPaths: macTempGhPaths })).toMatchObject({ kind: "passthrough", subcommand: "status" });
  }
});
