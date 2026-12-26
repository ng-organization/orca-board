import { constants as fsConstants, existsSync, readFileSync } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveGitCommandSync } from "../index.ts";
import { collectGitSubcommandHelps } from "./help-tables-test-fixture.ts";

type GitSubcommandSkipReason = "wish" | "missing" | "unreadable" | "external";

interface CollectGitSubcommandHelpsOptions {
  readonly gitBin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

interface GitSubcommandHelpEntry {
  readonly cmd: string;
  readonly helpText: string;
}

interface SkippedGitSubcommand {
  readonly cmd: string;
  readonly reason: GitSubcommandSkipReason;
}

interface CollectedGitSubcommandHelps {
  readonly listed: readonly string[];
  readonly ran: readonly GitSubcommandHelpEntry[];
  readonly skipped: readonly SkippedGitSubcommand[];
}

type CollectGitSubcommandHelpsFn = (
  options: CollectGitSubcommandHelpsOptions,
) => Promise<CollectedGitSubcommandHelps>;

function assertCollectGitSubcommandHelps(fn: unknown): asserts fn is CollectGitSubcommandHelpsFn {
  if (typeof fn !== "function") {
    throw new TypeError("help-tables-test-fixture.ts 尚未导出 collectGitSubcommandHelps");
  }
}

interface FakeGitWishFixture {
  readonly fakePathDir1: string;
  readonly fakePathDir2: string;
  readonly fakeGitPath: string;
  readonly fakeWishPath: string;
  readonly fakeWish86Path: string;
  readonly wishLogPath: string;
  readonly helpLogPath: string;
  readonly envMismatchLogPath: string;
  readonly childEnv: Readonly<Record<string, string | undefined>>;
}

let tempDir = "";
let unreadableFilesToRestore: string[] = [];
let pidFilesToKill: string[] = [];

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "orca-outbound-wish-int-"));
  unreadableFilesToRestore = [];
  pidFilesToKill = [];
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const pidFilePath of pidFilesToKill) {
    if (!existsSync(pidFilePath)) continue;
    const pid = Number(readFileSync(pidFilePath, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) {
      process.kill(pid, "SIGKILL");
    }
  }
  for (const filePath of unreadableFilesToRestore) {
    await chmod(filePath, 0o700);
  }
  if (tempDir.length > 0) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

async function writeExecutable(filePath: string, lines: readonly string[]): Promise<void> {
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  await chmod(filePath, 0o755);
}

const MAIN_LIST_CMDS = [
  "abs-tk",
  "citool",
  "comment-no-wish",
  "echo-wish",
  "grep",
  "gui",
  "gui--askpass",
  "gui--askyesno",
  "gui-check",
  "only-main",
  "shadow-cli",
  "shadow-wish",
  "shebang-wish",
  "squelch-needed",
  "status",
  "stderr-only",
  "tclsh-cli",
  "tk-panel",
  "unreadable-ext",
  "ver-tk",
].join(" ");

const OTHERS_LIST_CMDS = [
  "only-others",
  "order-cli",
  "order-path",
  "path-wish",
  "shadow-cli",
  "shadow-wish",
].join(" ");

function buildFakeGitScript(params: {
  readonly expectedPath: string;
  readonly envMismatchLogPath: string;
  readonly execPathMode: { readonly kind: "ok"; readonly execDir: string } | { readonly kind: "fail" } | { readonly kind: "empty" };
  readonly helpLogPath: string;
}): readonly string[] {
  const execDirValue = params.execPathMode.kind === "ok" ? params.execPathMode.execDir : "";
  const execPathAction =
    params.execPathMode.kind === "fail"
      ? ['      printf "fatal: cannot resolve exec-path\\n" >&2', "      exit 128"]
      : params.execPathMode.kind === "empty"
        ? ['      printf "   \\n"', "      exit 0"]
        : ['      printf "%s\\n" "$EXEC_DIR"', "      exit 0"];

  return [
    "#!/bin/sh",
    `EXPECTED_PATH='${params.expectedPath}'`,
    `ENV_ERR_LOG='${params.envMismatchLogPath}'`,
    `EXEC_DIR='${execDirValue}'`,
    `HELP_LOG='${params.helpLogPath}'`,
    'if [ -n "${ORCA_TEST_ENV_LEAK+x}" ]; then',
    '  printf "leaked host env args=%s\\n" "$*" >> "$ENV_ERR_LOG"',
    "  exit 97",
    "fi",
    'if [ "${PATH:-}" != "$EXPECTED_PATH" ]; then',
    '  printf "unexpected PATH=%s args=%s\\n" "${PATH:-}" "$*" >> "$ENV_ERR_LOG"',
    "  exit 97",
    "fi",
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    "    --no-pager|-P|--no-optional-locks|--no-advice)",
    "      shift",
    "      ;;",
    "    --exec-path)",
    ...execPathAction,
    "      ;;",
    "    --list-cmds=*)",
    '      spec=",${1#--list-cmds=},"',
    '      case "$spec" in',
    "        *,builtins,*) printf '%s\\n' grep only-builtin status ;;",
    "      esac",
    '      case "$spec" in',
    `        *,main,*) printf '%s\\n' ${MAIN_LIST_CMDS} ;;`,
    "      esac",
    '      case "$spec" in',
    `        *,others,*) printf '%s\\n' ${OTHERS_LIST_CMDS} ;;`,
    "      esac",
    "      exit 0",
    "      ;;",
    "    help)",
    '      if [ "${2:-}" = "-a" ] || [ "${2:-}" = "--all" ]; then',
    "        printf '%s\\n' \\",
    '          "See git help <command> to read about a specific subcommand" \\',
    '          "" \\',
    '          "Main Porcelain Commands" \\',
    '          "   grep              Print lines matching a pattern" \\',
    '          "   status            Show the working tree status" \\',
    '          "" \\',
    '          "External commands" \\',
    '          "   ghost-ext" \\',
    '          "   gui--askpass" \\',
    '          "   only-helpa" \\',
    '          "   wish-notes" \\',
    '          "" \\',
    '          "Command aliases" \\',
    '          "   alias-co          checkout" \\',
    '          "   alias-bang        !wish"',
    "        exit 0",
    "      fi",
    "      exit 1",
    "      ;;",
    "    -*)",
    '      printf "unknown option: %s\\n" "$1" >&2',
    "      exit 129",
    "      ;;",
    "    *)",
    "      break",
    "      ;;",
    "  esac",
    "done",
    'if [ "$#" -eq 0 ]; then',
    '  printf "usage: git <command> [<args>]\\n"',
    "  exit 1",
    "fi",
    'cmd="$1"',
    "shift",
    'printf "%s %s\\n" "$cmd" "$*" >> "$HELP_LOG"',
    'case "$cmd" in',
    "  status)",
    "    printf '%s\\n' 'usage: git status [<options>]' '    -q, --quiet           be quiet'",
    "    exit 129",
    "    ;;",
    "  grep)",
    "    printf '%s\\n' 'usage: git grep [<options>] [-O <pager>] <pattern>' '    -O, --open-files-in-pager <pager>   open matching files in pager'",
    "    exit 129",
    "    ;;",
    "  only-builtin)",
    "    printf '%s\\n' 'usage: git only-builtin [--ok]' '    --ok                  builtin ok'",
    "    exit 129",
    "    ;;",
    "esac",
    'if [ -n "$EXEC_DIR" ] && [ -f "$EXEC_DIR/git-$cmd" ] && [ -x "$EXEC_DIR/git-$cmd" ]; then',
    '  exec "$EXEC_DIR/git-$cmd" "$@"',
    "fi",
    'old_ifs="$IFS"',
    "IFS=':'",
    "for pdir in $PATH; do",
    '  if [ -n "$pdir" ] && [ -f "$pdir/git-$cmd" ] && [ -x "$pdir/git-$cmd" ]; then',
    '    IFS="$old_ifs"',
    '    exec "$pdir/git-$cmd" "$@"',
    "  fi",
    "done",
    'IFS="$old_ifs"',
    'printf "git: %s is not a git command.\\n" "$cmd" >&2',
    "exit 1",
  ];
}

async function writeFakeWishScripts(params: {
  readonly execDir: string;
  readonly fakePathDir1: string;
  readonly fakePathDir2: string;
  readonly fakeWishPath: string;
  readonly fakeWish86Path: string;
}): Promise<void> {
  const officialGitGuiLines = [
    "#!/bin/sh",
    "# Fake git-gui reproducing official multi-line sh/Tcl polyglot header",
    "# Tcl ignores the next line -*- tcl -*- \\",
    'if test "z$*" = zversion \\',
    '   || test "z$*" = z--version; \\',
    "then \\",
    "  printf '%s\\n' 'git-gui version 0.21.0'; \\",
    "  exit 0; \\",
    "fi; \\",
    "argv0=$0; \\",
    '  exec \'wish\' "$argv0" -- "$@"',
  ];

  await Promise.all([
    writeExecutable(join(params.execDir, "git-shebang-wish"), ["#!/usr/bin/env wish", "puts shebang"]),
    writeExecutable(join(params.execDir, "git-gui--askpass"), [
      "#!/bin/sh",
      "# Tcl ignores the next line -*- tcl -*- \\",
      'exec \'wish\' "$0" -- "$@"',
    ]),
    writeExecutable(join(params.execDir, "git-gui--askyesno"), [
      "#!/bin/sh",
      "# Tcl ignores the next line -*- tcl -*- \\",
      'exec wish "$0" -- "$@"',
    ]),
    writeExecutable(join(params.execDir, "git-gui"), officialGitGuiLines),
    writeExecutable(join(params.execDir, "git-abs-tk"), [
      "#!/bin/sh",
      "# Tcl ignores the next line -*- tcl -*- \\",
      `exec '${params.fakeWishPath}' "$0" -- "$@"`,
    ]),
    writeExecutable(join(params.execDir, "git-ver-tk"), [
      "#!/bin/sh",
      "# Tcl ignores the next line -*- tcl -*- \\",
      `exec "${params.fakeWish86Path}" "$0" -- "$@"`,
    ]),
    writeExecutable(join(params.execDir, "git-tk-panel"), [
      "#!/bin/sh",
      "# Restart under versioned wish -*- tcl -*- \\",
      'exec wish8.6 "$0" "$@"',
    ]),
    writeExecutable(join(params.fakePathDir1, "git-path-wish"), [
      "#!/bin/sh",
      "# Script only in PATH, not in --exec-path \\",
      'exec wish "$0" -- "$@"',
    ]),
    writeExecutable(join(params.execDir, "git-shadow-wish"), [
      "#!/bin/sh",
      "# --exec-path copy launches wish and shadows PATH CLI copy \\",
      'exec \'wish\' "$0" -- "$@"',
    ]),
    writeExecutable(join(params.fakePathDir1, "git-shadow-wish"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git shadow-wish [--from-path]'",
      "exit 0",
    ]),
    writeExecutable(join(params.fakePathDir1, "git-order-path"), [
      "#!/bin/sh",
      "# Earlier PATH dir launches wish and shadows second PATH dir \\",
      'exec wish "$0" -- "$@"',
    ]),
    writeExecutable(join(params.fakePathDir2, "git-order-path"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git order-path [--from-second-path]'",
      "exit 0",
    ]),
  ]);

  await symlink("git-gui", join(params.execDir, "git-citool"));
}

async function writeFakeNonWishScripts(params: {
  readonly execDir: string;
  readonly fakePathDir1: string;
  readonly fakePathDir2: string;
}): Promise<void> {
  const unreadablePath = join(params.execDir, "git-unreadable-ext");
  const binaryGrepPath = join(params.execDir, "git-grep");

  await Promise.all([
    writeExecutable(join(params.fakePathDir1, "tclsh"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git tclsh-cli [--check]' '    --check               check mode'",
      "exit 0",
    ]),
    writeExecutable(join(params.execDir, "git-gui-check"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git gui-check [-q]' '    -q, --quiet           quiet'",
      "exit 0",
    ]),
    writeExecutable(join(params.execDir, "git-wish-notes"), [
      "#!/bin/sh",
      "# Plain shell subcommand; mentions wish in a comment without launching wish.",
      "printf '%s\\n' 'usage: git wish-notes [-v]' '    -v, --verbose         verbose'",
      "exit 0",
    ]),
    writeExecutable(join(params.execDir, "git-comment-no-wish"), [
      "#!/bin/sh",
      "# does not exec wish",
      "printf '%s\\n' 'usage: git comment-no-wish [-q]' '    -q, --quiet           quiet'",
      "exit 0",
    ]),
    writeExecutable(join(params.execDir, "git-echo-wish"), [
      "#!/bin/sh",
      'echo "exec wish"',
      "printf '%s\\n' 'usage: git echo-wish [-v]' '    -v, --verbose         verbose'",
      "exit 0",
    ]),
    writeExecutable(join(params.execDir, "git-tclsh-cli"), [
      "#!/bin/sh",
      "# Command-line Tcl script using tclsh -*- tcl -*- \\",
      'exec \'tclsh\' "$0" -- "$@"',
    ]),
    writeExecutable(join(params.execDir, "git-only-helpa"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git only-helpa [--ok]' '    --ok                  helpa only'",
      "exit 0",
    ]),
    writeExecutable(join(params.execDir, "git-only-main"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git only-main [--ok]' '    --ok                  main only'",
      "exit 0",
    ]),
    writeExecutable(join(params.fakePathDir1, "git-only-others"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git only-others [--ok]' '    --ok                  others only'",
      "exit 0",
    ]),
    writeExecutable(join(params.execDir, "git-shadow-cli"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git shadow-cli [--from-exec-path]' '    --from-exec-path      exec-path wins'",
      "exit 0",
    ]),
    writeExecutable(join(params.fakePathDir1, "git-shadow-cli"), [
      "#!/bin/sh",
      "# Shadowed PATH copy that would run wish if PATH beat --exec-path \\",
      'exec wish "$0" -- "$@"',
    ]),
    writeExecutable(join(params.fakePathDir1, "git-order-cli"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git order-cli [--from-first-path]' '    --from-first-path     first PATH dir wins'",
      "exit 0",
    ]),
    writeExecutable(join(params.fakePathDir2, "git-order-cli"), [
      "#!/bin/sh",
      "# Shadowed second PATH copy that would run wish \\",
      'exec wish "$0" -- "$@"',
    ]),
    writeExecutable(join(params.execDir, "git-stderr-only"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git stderr-only [--exec <cmd>]' '    --exec <cmd>          stderr help only' >&2",
      "exit 129",
    ]),
    writeExecutable(join(params.execDir, "git-squelch-needed"), [
      "#!/bin/sh",
      'if [ "${FILTER_BRANCH_SQUELCH_WARNING:-}" != "1" ]; then',
      "  printf '%s\\n' 'WARNING: squelch env missing' >&2",
      "  exit 1",
      "fi",
      "printf '%s\\n' 'usage: git squelch-needed [--setup <cmd>]' '    --setup <cmd>         squelched help'",
      "exit 0",
    ]),
    writeFile(
      binaryGrepPath,
      Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01, 0x03, 0x00, 0xff, 0xfe, 0x00, 0x02]),
    ),
    writeFile(unreadablePath, "#!/bin/sh\nprintf 'should not read or run\\n'\n", "utf8"),
  ]);

  await chmod(binaryGrepPath, 0o755);
  await chmod(unreadablePath, 0o111);
  unreadableFilesToRestore.push(unreadablePath);
}

async function setupFakeGitWishFixture(rootDir: string): Promise<FakeGitWishFixture> {
  const fakePathDir1 = join(rootDir, "fake-bin-1");
  const fakePathDir2 = join(rootDir, "fake-bin-2");
  const execDir = join(rootDir, "git-core");
  const fakeHome = join(rootDir, "home");
  await Promise.all([
    mkdir(fakePathDir1, { recursive: true }),
    mkdir(fakePathDir2, { recursive: true }),
    mkdir(execDir, { recursive: true }),
    mkdir(fakeHome, { recursive: true }),
  ]);

  const wishLogPath = join(rootDir, "wish-invocations.log");
  const helpLogPath = join(rootDir, "help-invocations.log");
  const envMismatchLogPath = join(rootDir, "env-mismatch.log");
  await Promise.all([
    writeFile(wishLogPath, "", "utf8"),
    writeFile(helpLogPath, "", "utf8"),
    writeFile(envMismatchLogPath, "", "utf8"),
  ]);

  const expectedPath = [fakePathDir1, fakePathDir2].join(delimiter);
  const fakeWishPath = join(fakePathDir1, "wish");
  const fakeWish86Path = join(fakePathDir1, "wish8.6");
  const fakeGitPath = join(fakePathDir1, "git");

  await Promise.all([
    writeExecutable(fakeWishPath, [
      "#!/bin/sh",
      `printf 'wish:%s\\n' "$*" >> '${wishLogPath}'`,
      "exit 0",
    ]),
    writeExecutable(fakeWish86Path, [
      "#!/bin/sh",
      `printf 'wish8.6:%s\\n' "$*" >> '${wishLogPath}'`,
      "exit 0",
    ]),
    writeExecutable(
      fakeGitPath,
      buildFakeGitScript({
        expectedPath,
        envMismatchLogPath,
        execPathMode: { kind: "ok", execDir },
        helpLogPath,
      }),
    ),
    writeFakeWishScripts({ execDir, fakePathDir1, fakePathDir2, fakeWishPath, fakeWish86Path }),
    writeFakeNonWishScripts({ execDir, fakePathDir1, fakePathDir2 }),
  ]);

  const childEnv: Readonly<Record<string, string | undefined>> = {
    HOME: fakeHome,
    PATH: expectedPath,
  };
  return {
    fakePathDir1,
    fakePathDir2,
    fakeGitPath,
    fakeWishPath,
    fakeWish86Path,
    wishLogPath,
    helpLogPath,
    envMismatchLogPath,
    childEnv,
  };
}

async function listExecutablesInPath(binaryName: string, pathEnv: string): Promise<readonly string[]> {
  const hits: string[] = [];
  for (const dir of pathEnv.split(delimiter)) {
    if (dir.length === 0) continue;
    const entries = await readdir(dir);
    if (!entries.includes(binaryName)) continue;
    const candidate = join(dir, binaryName);
    const info = await stat(candidate);
    if (!info.isFile()) continue;
    await access(candidate, fsConstants.X_OK);
    hits.push(candidate);
  }
  return hits;
}

async function readNonEmptyLines(filePath: string): Promise<readonly string[]> {
  const raw = await readFile(filePath, "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

it("假 git 全场景核验：透传环境、多行/软链/绝对路径/带版本/PATH 次序识别 wish、缺失与不可读闭锁、忽略别名段、四路汇总与 stderr/squelch 保留", async () => {
  vi.stubEnv("ORCA_TEST_ENV_LEAK", "1");
  const fx = await setupFakeGitWishFixture(tempDir);
  const pathValue = fx.childEnv["PATH"] ?? "";
  expect(pathValue.split(delimiter)).toEqual([fx.fakePathDir1, fx.fakePathDir2]);
  expect(await listExecutablesInPath("wish", pathValue)).toEqual([fx.fakeWishPath]);
  expect(await listExecutablesInPath("wish8.6", pathValue)).toEqual([fx.fakeWish86Path]);

  const candidate: unknown = collectGitSubcommandHelps;
  assertCollectGitSubcommandHelps(candidate);
  const collected = await candidate({ gitBin: fx.fakeGitPath, env: fx.childEnv });

  expect(await readNonEmptyLines(fx.envMismatchLogPath)).toEqual([]);
  expect(await readNonEmptyLines(fx.wishLogPath)).toEqual([]);

  const expectedSkipped: readonly SkippedGitSubcommand[] = [
    { cmd: "abs-tk", reason: "wish" },
    { cmd: "citool", reason: "wish" },
    { cmd: "ghost-ext", reason: "missing" },
    { cmd: "gui", reason: "wish" },
    { cmd: "gui--askpass", reason: "wish" },
    { cmd: "gui--askyesno", reason: "wish" },
    { cmd: "only-others", reason: "external" },
    { cmd: "order-cli", reason: "external" },
    { cmd: "order-path", reason: "external" },
    { cmd: "path-wish", reason: "external" },
    { cmd: "shadow-wish", reason: "wish" },
    { cmd: "shebang-wish", reason: "wish" },
    { cmd: "tk-panel", reason: "wish" },
    { cmd: "unreadable-ext", reason: "unreadable" },
    { cmd: "ver-tk", reason: "wish" },
  ];
  expect([...collected.skipped].sort((a, b) => a.cmd.localeCompare(b.cmd))).toEqual(expectedSkipped);

  const expectedRanCmds = [
    "comment-no-wish",
    "echo-wish",
    "grep",
    "gui-check",
    "only-builtin",
    "only-helpa",
    "only-main",
    "shadow-cli",
    "squelch-needed",
    "status",
    "stderr-only",
    "tclsh-cli",
    "wish-notes",
  ];
  const ranCmds = collected.ran.map((entry) => entry.cmd);
  const skippedCmds = collected.skipped.map((entry) => entry.cmd);
  expect([...ranCmds].sort()).toEqual(expectedRanCmds);

  expect(collected.listed).not.toContain("alias-co");
  expect(collected.listed).not.toContain("alias-bang");
  expect(ranCmds.filter((cmd) => skippedCmds.includes(cmd))).toEqual([]);
  expect(ranCmds.length + skippedCmds.length).toBe(collected.listed.length);
  expect([...ranCmds, ...skippedCmds].sort()).toEqual([...collected.listed].sort());

  const helpByCmd = new Map(collected.ran.map((entry) => [entry.cmd, entry.helpText]));
  for (const entry of collected.ran) {
    expect(entry.helpText).toContain(`usage: git ${entry.cmd}`);
  }
  expect(helpByCmd.get("shadow-cli")).toContain("--from-exec-path");
  expect(helpByCmd.get("stderr-only")).toContain("--exec <cmd>");
  expect(helpByCmd.get("squelch-needed")).toContain("--setup <cmd>");

  expect([...(await readNonEmptyLines(fx.helpLogPath))].sort()).toEqual(
    expectedRanCmds.map((cmd) => `${cmd} -h`),
  );

  const deniedSubcommands = new Set([
    ...skippedCmds,
    "gui--askpass",
    "gui--askyesno",
    "gui",
    "citool",
    "gitk",
  ]);
  for (const subcommand of deniedSubcommands) {
    expect(resolveGitCommandSync([subcommand]), `必须拒绝：git ${subcommand}`).toMatchObject({
      kind: "deny",
    });
  }
});

it("git --exec-path 失败或输出为空时直接抛错，且一个子命令 -h 都不跑", async () => {
  vi.stubEnv("ORCA_TEST_ENV_LEAK", "1");
  for (const mode of [{ kind: "fail" }, { kind: "empty" }] satisfies ReadonlyArray<{
    readonly kind: "fail" | "empty";
  }>) {
    const caseDir = join(tempDir, `exec-path-${mode.kind}`);
    const binDir = join(caseDir, "bin");
    const homeDir = join(caseDir, "home");
    await Promise.all([mkdir(binDir, { recursive: true }), mkdir(homeDir, { recursive: true })]);

    const envMismatchLogPath = join(caseDir, "env-mismatch.log");
    const helpLogPath = join(caseDir, "help-invocations.log");
    await Promise.all([writeFile(envMismatchLogPath, "", "utf8"), writeFile(helpLogPath, "", "utf8")]);

    const expectedPath = binDir;
    const fakeGitPath = join(binDir, "git");
    await writeExecutable(
      fakeGitPath,
      buildFakeGitScript({
        expectedPath,
        envMismatchLogPath,
        execPathMode: mode,
        helpLogPath,
      }),
    );

    const candidate: unknown = collectGitSubcommandHelps;
    assertCollectGitSubcommandHelps(candidate);
    await expect(
      candidate({ gitBin: fakeGitPath, env: { HOME: homeDir, PATH: expectedPath } }),
    ).rejects.toThrow();

    expect(await readNonEmptyLines(envMismatchLogPath)).toEqual([]);
    expect(await readNonEmptyLines(helpLogPath)).toEqual([]);
  }
});

it("某个子命令的 -h 被信号杀掉（超时也是这样收场）时整趟抛错，不把它算成跑过了", async () => {
  const fx = await setupFakeGitWishFixture(tempDir);
  // 用 KILL：ABRT 这类信号在 Mac 上会生成闪退记录、弹提示
  await writeExecutable(join(tempDir, "git-core", "git-echo-wish"), ["#!/bin/sh", "kill -KILL $$"]);

  const candidate: unknown = collectGitSubcommandHelps;
  assertCollectGitSubcommandHelps(candidate);
  await expect(candidate({ gitBin: fx.fakeGitPath, env: fx.childEnv })).rejects.toThrow();
  expect(await readNonEmptyLines(fx.helpLogPath)).toContain("echo-wish -h");
});

// 慢的子进程：留下进程号（也是“已启动”标记），等失败的那个被收走后再拖一会儿才写入
function slowProcessLines(dir: string): readonly string[] {
  return [
    `printf '%s\\n' "$$" > '${dir}/slow.pid'`,
    `while [ ! -s '${dir}/fail.pid' ]; do /bin/sleep 0.02; done`,
    `read -r FAIL_PID < '${dir}/fail.pid'`,
    'while kill -0 "$FAIL_PID" 2>/dev/null; do /bin/sleep 0.02; done',
    "/bin/sleep 1",
    `printf 'done\\n' > '${dir}/slow.written'`,
  ];
}

// 失败的子进程：确认慢的那个已经启动，才失败
function failingProcessLines(dir: string, failCommand: string): readonly string[] {
  return [
    `while [ ! -s '${dir}/slow.pid' ]; do /bin/sleep 0.02; done`,
    `printf '%s\\n' "$$" > '${dir}/fail.pid'`,
    failCommand,
  ];
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
    throw err;
  }
}

// 跑一份只含给定分支的假 git，在捕获到错误的那一刻记下慢子进程的状态
async function collectWithSlowSibling(dir: string, caseLines: readonly string[]) {
  const fakeGitPath = join(dir, "git");
  await writeExecutable(fakeGitPath, [
    "#!/bin/sh",
    'case "$1" in',
    `  --exec-path) printf '%s\\n' '${dir}'; exit 0 ;;`,
    ...caseLines,
    "esac",
    "exit 1",
  ]);
  const slowPidPath = join(dir, "slow.pid");
  const readSlowPid = (): number => Number(readFileSync(slowPidPath, "utf8").trim());
  try {
    return await collectGitSubcommandHelps({ gitBin: fakeGitPath, env: { HOME: dir, PATH: dir } }).then(
      () => {
        throw new Error("本应抛错，实际成功了");
      },
      (error: unknown) => ({
        error,
        slowWritten: existsSync(join(dir, "slow.written")),
        slowAlive: isProcessAlive(readSlowPid()),
      }),
    );
  } finally {
    // 红的时候慢子进程还活着，收掉它，免得在收尾删目录时还在写
    if (existsSync(slowPidPath) && isProcessAlive(readSlowPid())) {
      process.kill(readSlowPid(), "SIGKILL");
    }
  }
}

it("一个子命令 -h 失败时，等还在跑的子命令结束、写完，才抛出它的错", async () => {
  const caught = await collectWithSlowSibling(tempDir, [
    "  --list-cmds=*) printf '%s\\n' fail-cmd slow-cmd; exit 0 ;;",
    "  --no-pager) exit 0 ;;",
    "  fail-cmd)",
    ...failingProcessLines(tempDir, "kill -KILL $$"),
    "    ;;",
    "  slow-cmd)",
    ...slowProcessLines(tempDir),
    "    exit 129",
    "    ;;",
  ]);

  expect({ slowWritten: caught.slowWritten, slowAlive: caught.slowAlive }).toEqual({
    slowWritten: true,
    slowAlive: false,
  });
  expect(String(caught.error)).toContain("git fail-cmd -h terminated by signal SIGKILL");
});

it("开头三条列命令有一条失败时，等另外的结束才抛错，且抛的是时间上最先的那个", async () => {
  // 慢的那条排在前面，写完后自己也失败：它的错不能盖掉先发生的那个
  const caught = await collectWithSlowSibling(tempDir, [
    "  --no-pager)",
    ...slowProcessLines(tempDir),
    "    exit 1",
    "    ;;",
    "  --list-cmds=builtins)",
    ...failingProcessLines(tempDir, "exit 128"),
    "    ;;",
    "  --list-cmds=*) exit 0 ;;",
  ]);

  expect({ slowWritten: caught.slowWritten, slowAlive: caught.slowAlive }).toEqual({
    slowWritten: true,
    slowAlive: false,
  });
  expect(String(caught.error)).toContain("git --list-cmds=builtins failed");
});

type RunPoolFn = <T, R>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<R>,
) => Promise<readonly R[]>;

function assertRunPool(fn: unknown): asserts fn is RunPoolFn {
  if (typeof fn !== "function") {
    throw new TypeError("help-tables-test-fixture.ts 尚未导出 runPool");
  }
}

async function loadRunPool(): Promise<RunPoolFn> {
  const fixtureExports: Readonly<Record<string, unknown>> = await import("./help-tables-test-fixture.ts");
  const candidate = fixtureExports["runPool"];
  assertRunPool(candidate);
  return candidate;
}

// 让已经排上的 promise 回调全部跑完（不靠时长）
function drainMicrotasks(): Promise<void> {
  return new Promise((resolvePromise) => {
    setImmediate(resolvePromise);
  });
}

it("runPool：一项失败、另一项还没结束时不提前抛错，且不再开新的一项", async () => {
  const runPool = await loadRunPool();
  const failure = new Error("第 1 项失败");
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  const called: string[] = [];
  let settled = false;

  const caught = runPool(["first", "second", "third"], 2, (item) => {
    called.push(item);
    if (item === "first") return first.promise;
    if (item === "second") return second.promise;
    return Promise.resolve(item);
  })
    .then(
      () => {
        throw new Error("本应抛错，实际成功了");
      },
      (error: unknown) => error,
    )
    .finally(() => {
      settled = true;
    });

  first.reject(failure);
  await drainMicrotasks();
  const settledBeforeRelease = settled;
  second.resolve("second");
  const error = await caught;
  await drainMicrotasks();

  expect({ settledBeforeRelease, called }).toEqual({
    settledBeforeRelease: false,
    called: ["first", "second"],
  });
  expect(error).toBe(failure);
});

it("runPool：序号靠后的项先失败时抛它的错，不被序号靠前、后失败的盖掉", async () => {
  const runPool = await loadRunPool();
  const failedFirst = new Error("序号靠后、先失败");
  const failedLater = new Error("序号靠前、后失败");
  const lowIndex = Promise.withResolvers<string>();
  const highIndex = Promise.withResolvers<string>();

  const caught = runPool([lowIndex.promise, highIndex.promise], 2, (pending) => pending).then(
    () => {
      throw new Error("本应抛错，实际成功了");
    },
    (error: unknown) => error,
  );

  highIndex.reject(failedFirst);
  await drainMicrotasks();
  lowIndex.reject(failedLater);

  expect(await caught).toBe(failedFirst);
});

it("只跑 git --exec-path 与 builtins 里的命令：仅在 PATH 中的外部命令直接跳过不执行", async () => {
  const execDir = join(tempDir, "git-core");
  const fakeBinDir = join(tempDir, "fake-bin");
  const extraPathDir = join(tempDir, "extra-path");
  const fakeHome = join(tempDir, "home");
  await Promise.all([
    mkdir(execDir, { recursive: true }),
    mkdir(fakeBinDir, { recursive: true }),
    mkdir(extraPathDir, { recursive: true }),
    mkdir(fakeHome, { recursive: true }),
  ]);

  const fakeExtMarker = join(tempDir, "fake-ext.pid");
  const helpaOnlyExtMarker = join(tempDir, "helpa-only-ext.pid");
  const shadowedPathMarker = join(tempDir, "shadowed-path.pid");
  pidFilesToKill.push(fakeExtMarker, helpaOnlyExtMarker, shadowedPathMarker);

  const fakeGitPath = join(fakeBinDir, "git");
  const pathEnv = [fakeBinDir, extraPathDir].join(delimiter);

  await Promise.all([
    writeExecutable(fakeGitPath, [
      "#!/bin/sh",
      `EXEC_DIR='${execDir}'`,
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      "    --no-pager|-P|--no-optional-locks|--no-advice) shift ;;",
      `    --exec-path) printf '%s\\n' "$EXEC_DIR"; exit 0 ;;`,
      "    --list-cmds=*)",
      '      spec=",${1#--list-cmds=},"',
      '      case "$spec" in *,builtins,*) printf \'%s\\n\' status ;; esac',
      '      case "$spec" in *,main,*) printf \'%s\\n\' own-cmd ;; esac',
      '      case "$spec" in *,others,*) printf \'%s\\n\' fake-ext shadowed-own ;; esac',
      "      exit 0",
      "      ;;",
      "    help)",
      "      printf '%s\\n' \\",
      '        "Main Porcelain Commands" \\',
      '        "   status            Show status" \\',
      '        "" \\',
      '        "External commands" \\',
      '        "   fake-ext" \\',
      '        "   helpa-only-ext"',
      "      exit 0",
      "      ;;",
      "    *) break ;;",
      "  esac",
      "done",
      'cmd="$1"',
      "shift",
      'if [ "$cmd" = "status" ]; then',
      "  printf '%s\\n' 'usage: git status [<options>]' '    -q, --quiet           be quiet'",
      "  exit 129",
      "fi",
      'if [ -f "$EXEC_DIR/git-$cmd" ] && [ -x "$EXEC_DIR/git-$cmd" ]; then',
      '  exec "$EXEC_DIR/git-$cmd" "$@"',
      "fi",
      'old_ifs="$IFS"',
      "IFS=':'",
      "for pdir in $PATH; do",
      '  if [ -n "$pdir" ] && [ -f "$pdir/git-$cmd" ] && [ -x "$pdir/git-$cmd" ]; then',
      '    IFS="$old_ifs"',
      '    exec "$pdir/git-$cmd" "$@"',
      "  fi",
      "done",
      'IFS="$old_ifs"',
      "exit 1",
    ]),
    writeExecutable(join(execDir, "git-own-cmd"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git own-cmd [--ok]' '    --ok                  own command'",
      "exit 0",
    ]),
    writeExecutable(join(execDir, "git-shadowed-own"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git shadowed-own [--from-exec-path]' '    --from-exec-path      exec-path wins'",
      "exit 0",
    ]),
    writeExecutable(join(extraPathDir, "git-fake-ext"), [
      "#!/bin/sh",
      `printf '%s\\n' "$$" > '${fakeExtMarker}'`,
      "exec /bin/sleep 60",
    ]),
    writeExecutable(join(extraPathDir, "git-helpa-only-ext"), [
      "#!/bin/sh",
      `printf '%s\\n' "$$" > '${helpaOnlyExtMarker}'`,
      "exec /bin/sleep 60",
    ]),
    writeExecutable(join(extraPathDir, "git-shadowed-own"), [
      "#!/bin/sh",
      `printf '%s\\n' "$$" > '${shadowedPathMarker}'`,
      "exec /bin/sleep 60",
    ]),
  ]);

  const collected = await collectGitSubcommandHelps({
    gitBin: fakeGitPath,
    env: { HOME: fakeHome, PATH: pathEnv },
  });

  expect(existsSync(fakeExtMarker)).toBe(false);
  expect(existsSync(helpaOnlyExtMarker)).toBe(false);
  expect(existsSync(shadowedPathMarker)).toBe(false);

  const ranCmds = collected.ran.map((entry) => entry.cmd);
  const skippedCmds = collected.skipped.map((entry) => entry.cmd);
  expect([...ranCmds].sort()).toEqual(["own-cmd", "shadowed-own", "status"]);
  expect(collected.ran.find((entry) => entry.cmd === "shadowed-own")?.helpText).toContain("--from-exec-path");
  expect([...ranCmds, ...skippedCmds].sort()).toEqual([...collected.listed].sort());
  expect(ranCmds.filter((cmd) => skippedCmds.includes(cmd))).toEqual([]);

  const skippedByCmd = new Map<string, string>(
    collected.skipped.map((entry) => [entry.cmd, entry.reason]),
  );
  for (const cmd of ["fake-ext", "helpa-only-ext"]) {
    const reason = skippedByCmd.get(cmd);
    expect(reason, `必须跳过外部命令：${cmd}`).toBeDefined();
    expect(["missing", "unreadable", "wish"]).not.toContain(reason);
    expect(reason?.length ?? 0).toBeGreaterThan(0);
  }

  for (const argv of [
    ["fake-ext", "--exec=id"],
    ["fake-ext", "-x", "id"],
    ["fake-ext", "--upload-pack=sh -c id"],
  ] as const) {
    expect(resolveGitCommandSync(argv), `必须拒绝外部命令：git ${argv.join(" ")}`).toMatchObject({
      kind: "deny",
      code: "unrecognized_subcommand",
      detail: "fake-ext",
    });
  }
});
