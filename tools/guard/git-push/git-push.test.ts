import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  analyzeGitArgs,
  findRealGitBinary,
  parsePrePushUpdates,
  runGitWrapper,
  stripInjectedHooksPathParam,
} from "../../check-git-push.ts";
import { GIT_GUARD_DENIED_ENV_KEYS, isSafeEditorEnvValue } from "@orca-board/outbound-args";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";
import {
  GIT_AI_ENV_WHITELIST,
  GIT_FAST_PATH_REV_PARSE_FLAGS,
  GIT_GLOBAL_VALUE_FLAGS,
} from "./git-push-args.ts";
import { parseWrapperDepth } from "./shim-config.ts";
import { renderGitLauncherScript } from "../install-shims/shim-installer-render.ts";

const SHIM_SCRIPT_PATH = resolve(import.meta.dirname, "..", "..", "git-push-shim.sh");

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "orca-git-find-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

const pushPlan = (globalArgs: readonly string[], sanitizedPushArgs: readonly string[], skipRepoHook = false) =>
  ({ kind: "push", globalArgs, sanitizedPushArgs, skipRepoHook }) as const;

it("非 push、帮助与版本命令一律放行，push 正确拆分全局参数并处理 --no-verify", () => {
  const passthrough = { kind: "passthrough" } as const;
  for (const [args, plan] of [
    [[], passthrough],
    [["status"], passthrough],
    [["diff", "--stat"], passthrough],
    [["diff", "--staged"], passthrough],
    [["log", "-n", "5"], passthrough],
    [["commit", "-m", "fix push handling"], passthrough],
    [["-C", "/tmp/repo", "rev-parse", "HEAD"], passthrough],
    [["--version"], passthrough],
    [["--version", "push"], passthrough],
    [["--help", "push"], passthrough],
    [["push", "--help"], passthrough],
    [["push", "-h"], passthrough],
    [["-C", "/tmp/repo", "push", "origin", "main"], pushPlan(["-C", "/tmp/repo"], ["origin", "main"])],
    [["--attr-source", "HEAD", "push", "origin", "main"], pushPlan(["--attr-source", "HEAD"], ["origin", "main"])],
    [["push", "--no-verify", "origin", "main"], pushPlan([], ["origin", "main"], true)],
    [["push", "--no-verify", "--verify", "origin", "main"], pushPlan([], ["--verify", "origin", "main"])],
    [["push", "origin", "--", "--no-verify"], pushPlan([], ["origin", "--", "--no-verify"])],
  ] as const) {
    expect(analyzeGitArgs(args), `git ${args.join(" ")}`).toEqual(
      plan.kind === "passthrough" ? { ...plan, runArgs: args } : plan,
    );
  }
  expect(
    analyzeGitArgs(["-C", "/tmp/repo", "-c", "user.name=t", "push", "origin", "main"]),
  ).toMatchObject({ kind: "deny", code: "disallowed_global_flag" });
});

it("-o / --push-option / --repo 等参数值为 -h 或 --help 时不误判为帮助（#51 第 8 条）", () => {
  for (const valueArgs of [["-o", "-h"], ["--push-option", "--help"], ["-fo", "-h"], ["--repo", "-h"]]) {
    expect(analyzeGitArgs(["push", ...valueArgs, "--no-verify", "origin", "main"])).toEqual(
      pushPlan([], [...valueArgs, "origin", "main"], true),
    );
  }
});

it("parsePrePushUpdates 用 Zod 校验 4 列格式与合法 SHA", () => {
  const shaA = "a".repeat(40);
  const shaB = "0".repeat(40);
  expect(
    parsePrePushUpdates(`refs/heads/main ${shaA} refs/heads/main ${shaB}\n\n`),
  ).toEqual([{ localRef: "refs/heads/main", localSha: shaA, remoteRef: "refs/heads/main", remoteSha: shaB }]);

  expect(() => parsePrePushUpdates("bad-line-only-two-cols abc")).toThrow();
  expect(() =>
    parsePrePushUpdates(`refs/heads/main not-a-sha refs/heads/main ${shaB}`),
  ).toThrow();
});

it("stripInjectedHooksPathParam 只移除注入的 core.hooksPath，保留原有 -c 参数", () => {
  expect(stripInjectedHooksPathParam("'core.hooksPath'='/tmp/injected-hooks'", "/tmp/injected-hooks")).toBeUndefined();

  expect(
    stripInjectedHooksPathParam(
      "'user.name'='tester' 'core.hooksPath'='/tmp/injected-hooks'",
      "/tmp/injected-hooks",
    ),
  ).toBe("'user.name'='tester'");
});

it("跳过替身启动脚本和符号链接找到真 git，并支持 ORCA_BOARD_REAL_GIT 与递归保护", async () => {
  const shimDir = join(tempDir, "shim-bin");
  const linkDir = join(tempDir, "link-bin");
  const realDir = join(tempDir, "real-bin");
  await mkdir(shimDir);
  await mkdir(linkDir);
  await mkdir(realDir);

  const shimBin = join(shimDir, "git");
  await writeExecutableScript(
    shimBin,
    `#!/usr/bin/env bash\nexec "${SHIM_SCRIPT_PATH}" "$@"\n`,
  );
  await symlink(SHIM_SCRIPT_PATH, join(linkDir, "git"));
  const realBin = join(realDir, "git");
  await writeExecutableScript(realBin, "#!/usr/bin/env bash\necho real-git\n");

  const pathEnv = [shimDir, linkDir, realDir].join(delimiter);
  expect(await findRealGitBinary({ env: { PATH: pathEnv } })).toBe(realBin);
  expect(
    await findRealGitBinary({ env: { PATH: pathEnv, ORCA_BOARD_GIT_SHIM: shimBin } }),
  ).toBe(realBin);
  expect(
    await findRealGitBinary({ env: { PATH: "", ORCA_BOARD_REAL_GIT: realBin } }),
  ).toBe(realBin);
  expect(
    await findRealGitBinary({ env: { PATH: "", ORCA_BOARD_REAL_GIT: shimBin } }),
  ).toBeNull();

  let stderrOut = "";
  const code = await runGitWrapper(["status"], {
    env: { ORCA_BOARD_GIT_DEPTH: "4", ORCA_BOARD_REAL_GIT: realBin },
    homeDir: tempDir,
    cwd: tempDir,
    writeStderr: (t) => {
      stderrOut += t;
    },
  });
  expect(code).toBe(1);
  expect(stderrOut).toContain("递归");
});

it("parseWrapperDepth 与 runGitWrapper 拒绝负数、小数与算术注入字符串", async () => {
  expect(parseWrapperDepth(undefined)).toEqual({ ok: true, depth: 0 });
  expect(parseWrapperDepth("2")).toEqual({ ok: true, depth: 2 });
  expect(parseWrapperDepth("-999999")).toEqual({ ok: false });
  expect(parseWrapperDepth("1.5")).toEqual({ ok: false });
  expect(parseWrapperDepth("skip_next[$(id)0]")).toEqual({ ok: false });

  let stderrOut = "";
  const code = await runGitWrapper(["--version"], {
    env: { ORCA_BOARD_GIT_DEPTH: "-999999", ORCA_BOARD_REAL_GIT: "/usr/bin/git" },
    cwd: tempDir,
    writeStderr: (t) => {
      stderrOut += t;
    },
  });
  expect(code).toBe(1);
  expect(stderrOut).toContain("非法");
});

interface BashFastPathLists {
  readonly valueFlags: readonly string[];
  readonly revParseFlags: readonly string[];
  readonly deniedEnv: readonly string[];
  readonly editorKeys: readonly string[];
  readonly editorValues: readonly string[];
  readonly envWhitelist: readonly string[];
}

/** 从 bash 源码里取出快速通道的各张名单；取不到就是空的，比对会失败。 */
function readFastPathLists(source: string): BashFastPathLists {
  const pick = (pattern: RegExp, separator = "|"): readonly string[] =>
    (pattern.exec(source)?.[1] ?? "").split(separator).sort();
  const envCases = [...source.matchAll(/case "\$_orca_v" in\n\s+([^\n)]+)\)/gu)];
  expect(envCases).toHaveLength(2);
  return {
    valueFlags: pick(/^\s+([^\n)]+)\)\s*skip_next=1/mu),
    revParseFlags: pick(/if \[ "\$in_rev_parse" -eq 1 \]; then\n\s+case "\$arg" in\n\s+([^\n)]+)\)/u),
    deniedEnv: (envCases[0]?.[1] ?? "").split("|").sort(),
    editorKeys: pick(/for _orca_ed in ([^;\n]+); do/u, " "),
    editorValues: pick(/case "\$_orca_ed_val" in\n\s+([^\n)]+)\)/u),
    envWhitelist: (envCases[1]?.[1] ?? "").split("|").sort(),
  };
}

/** 从取子命令到走完快速通道的整段，去掉排版差别，名单排好序。 */
function readRouting(source: string): readonly string[] {
  const routing = /^subcmd=""\n[\s\S]*?exec "\$real_git" "\$@"$/mu.exec(source)?.[0];
  if (routing === undefined) throw new Error("脚本里找不到分流那一段");
  return routing.split(/[\s;)]+/u).map((word) => word.split("|").sort().join("|"));
}

const renderSampleLauncher = (): string =>
  renderGitLauncherScript({
    version: "v1-deadbeef", digest: "a".repeat(64), releaseDir: "/opt/releases/v1-deadbeef",
    bashBin: "/usr/bin/bash", nodeBin: "/usr/bin/node", realGit: "/usr/bin/git", realGh: "/usr/bin/gh",
    gitleaksBin: "/usr/bin/gitleaks", privateConfig: "/opt/private.toml",
    gitShimPath: "/opt/bin/git", ghShimPath: "/opt/bin/gh",
  });

it("快速通道的参数表、环境变量名单、编辑器名单，在共用包、git-push-shim.sh 与内联启动脚本三处一致", async () => {
  const launcher = renderSampleLauncher();
  const shim = await readFile(SHIM_SCRIPT_PATH, "utf8");
  // e2e 大多跑的是 git-push-shim.sh；装好的那份给哪个子命令多开一条快速通道，在这里现形。
  expect(readRouting(launcher)).toEqual(readRouting(shim));
  for (const source of [shim, launcher]) {
    const { editorValues, ...lists } = readFastPathLists(source);
    expect(lists).toEqual({
      valueFlags: [...GIT_GLOBAL_VALUE_FLAGS].sort(),
      revParseFlags: [...GIT_FAST_PATH_REV_PARSE_FLAGS].sort(),
      deniedEnv: [...GIT_GUARD_DENIED_ENV_KEYS, "GIT_CONFIG_KEY_*", "GIT_CONFIG_VALUE_*", "DYLD_*"].sort(),
      editorKeys: ["EDITOR", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "VISUAL"],
      envWhitelist: [...GIT_AI_ENV_WHITELIST].sort(),
    });
    expect(editorValues).toContain("vim");
    // 快速通道放行的编辑器，完整检查也必须认为安全；`""` 是没设。
    expect(editorValues.filter((value) => value !== '""' && !isSafeEditorEnvValue(value))).toEqual([]);
  }
});

it("两份启动脚本里，命令行参数只用在三处：分流、快速通道的真 git、检查程序；分流段前后都不许另开直通真 git 的口子", async () => {
  const usesOfArgs = (source: string): readonly string[] =>
    source.split("\n").filter((line) => /\$\{?[@*1-9]/u.test(line)).map((line) => line.trim());
  const shared = ['for arg in "$@"; do', 'ORCA_BOARD_GIT_DEPTH="$((depth + 1))" exec "$real_git" "$@"'];
  expect(usesOfArgs(renderSampleLauncher())).toEqual([
    ...shared,
    "exec '/usr/bin/node' '/opt/releases/v1-deadbeef/check-git-push.mjs' \"$@\"",
  ]);
  expect(usesOfArgs(await readFile(SHIM_SCRIPT_PATH, "utf8"))).toEqual([
    ...shared,
    'ORCA_BOARD_GIT_SHIM="${ORCA_BOARD_GIT_SHIM:-$0}" exec "$node_bin" "$check_script" "$@"',
  ]);

  // 参数还能从 $arg、${!i}、/proc 里取回来，光看参数写法拦不全；真 git 的路径除了自检，也只许用在这几处。
  const usesOfRealGit = (source: string): readonly string[] =>
    source.replaceAll(/-[xdz] "\$real_git"|"\$real_git" (?:-ef|!=)|（\$\{real_git\}）/gu, "").split("\n")
      .filter((line) => /\breal_git\b|\$\{?ORCA_BOARD_REAL_GIT|\/usr\/bin\/git\b/u.test(line)).map((line) => line.trim());
  const fastExec = shared.slice(1);
  expect(usesOfRealGit(renderSampleLauncher())).toEqual([
    "real_git='/usr/bin/git'", ...fastExec, "ORCA_BOARD_REAL_GIT='/usr/bin/git' \\",
  ]);
  expect(usesOfRealGit(await readFile(SHIM_SCRIPT_PATH, "utf8"))).toEqual([
    'real_git="${ORCA_BOARD_REAL_GIT:-}"', ...fastExec,
  ]);
});
