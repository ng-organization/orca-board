import { constants as fsConstants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveGitCommandSync } from "../index.ts";
import { collectGitSubcommandHelps } from "./help-tables-test-fixture.ts";

interface CollectGitSubcommandHelpsOptions {
  readonly gitBin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

interface GitSubcommandHelpEntry {
  readonly cmd: string;
  readonly helpText: string;
}

interface CollectedGitSubcommandHelps {
  readonly ran: readonly GitSubcommandHelpEntry[];
  readonly skipped: readonly string[];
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
  readonly fakeBinDir: string;
  readonly fakeGitPath: string;
  readonly fakeWishPath: string;
  readonly wishLogPath: string;
  readonly helpLogPath: string;
  readonly childEnv: Readonly<Record<string, string | undefined>>;
}

let tempDir = "";

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "orca-outbound-wish-int-"));
});

afterEach(async () => {
  if (tempDir.length > 0) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

async function writeExecutable(filePath: string, lines: readonly string[]): Promise<void> {
  await writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  await chmod(filePath, 0o755);
}

function buildFakeGitScript(execDir: string, helpLogPath: string): readonly string[] {
  return [
    "#!/bin/sh",
    `EXEC_DIR='${execDir}'`,
    `HELP_LOG='${helpLogPath}'`,
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    "    --no-pager|-P|--no-optional-locks|--no-advice)",
    "      shift",
    "      ;;",
    "    --exec-path)",
    '      printf "%s\\n" "$EXEC_DIR"',
    "      exit 0",
    "      ;;",
    "    --list-cmds=*)",
    '      spec=",${1#--list-cmds=},"',
    '      case "$spec" in',
    "        *,builtins,*) printf '%s\\n' grep status ;;",
    "      esac",
    '      case "$spec" in',
    "        *,main,*) printf '%s\\n' grep gui--askpass gui--askyesno gui-check status tk-panel wish-notes ;;",
    "      esac",
    "      exit 0",
    "      ;;",
    "    help)",
    '      if [ "${2:-}" = "-a" ] || [ "${2:-}" = "--all" ]; then',
    "        printf '%s\\n' \\",
    '          "See git help <command> to read about a specific subcommand" \\',
    '          "" \\',
    '          "Main Porcelain Commands" \\',
    '          "  grep              Print lines matching a pattern" \\',
    '          "  status            Show the working tree status" \\',
    '          "" \\',
    '          "External Commands" \\',
    '          "  gui--askpass      Ask for password via Tcl/Tk" \\',
    '          "  gui--askyesno     Ask yes or no via Tcl/Tk" \\',
    '          "  gui-check         Plain shell command with gui in name" \\',
    '          "  tk-panel          Custom Tcl/Tk panel" \\',
    '          "  wish-notes        Plain shell command mentioning wish in comment"',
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
    'if [ -x "$EXEC_DIR/git-$cmd" ]; then',
    '  exec "$EXEC_DIR/git-$cmd" "$@"',
    "fi",
    'case "$cmd" in',
    "  status)",
    "    printf '%s\\n' 'usage: git status [<options>]' '    -q, --quiet           be quiet'",
    "    exit 129",
    "    ;;",
    "  grep)",
    "    printf '%s\\n' 'usage: git grep [<options>] [-O <pager>] <pattern>' '    -O, --open-files-in-pager <pager>   open matching files in pager'",
    "    exit 129",
    "    ;;",
    "  *)",
    '    printf "git: %s is not a git command.\\n" "$cmd" >&2',
    "    exit 1",
    "    ;;",
    "esac",
  ];
}

async function setupFakeGitWishFixture(rootDir: string): Promise<FakeGitWishFixture> {
  const fakeBinDir = join(rootDir, "fake-bin");
  const execDir = join(rootDir, "git-core");
  const fakeHome = join(rootDir, "home");
  await Promise.all([
    mkdir(fakeBinDir, { recursive: true }),
    mkdir(execDir, { recursive: true }),
    mkdir(fakeHome, { recursive: true }),
  ]);

  const wishLogPath = join(rootDir, "wish-invocations.log");
  const helpLogPath = join(rootDir, "help-invocations.log");
  await Promise.all([writeFile(wishLogPath, "", "utf8"), writeFile(helpLogPath, "", "utf8")]);

  const fakeWishPath = join(fakeBinDir, "wish");
  const fakeGitPath = join(fakeBinDir, "git");

  await Promise.all([
    writeExecutable(fakeWishPath, [
      "#!/bin/sh",
      `printf 'wish:%s\\n' "$*" >> '${wishLogPath}'`,
      "exit 0",
    ]),
    writeExecutable(fakeGitPath, buildFakeGitScript(execDir, helpLogPath)),
    writeExecutable(join(execDir, "git-gui--askpass"), [
      "#!/bin/sh",
      "# Tcl ignores the next line -*- tcl -*- \\",
      'exec \'wish\' "$0" -- "$@"',
    ]),
    writeExecutable(join(execDir, "git-gui--askyesno"), [
      "#!/bin/sh",
      "# Tcl ignores the next line -*- tcl -*- \\",
      'exec wish "$0" -- "$@"',
    ]),
    writeExecutable(join(execDir, "git-tk-panel"), [
      "#!/bin/sh",
      "# Restart with Tcl/Tk wish interpreter \\",
      'exec wish "$0" "$@"',
    ]),
    writeExecutable(join(execDir, "git-gui-check"), [
      "#!/bin/sh",
      "printf '%s\\n' 'usage: git gui-check [-q]' '    -q, --quiet           quiet'",
      "exit 0",
    ]),
    writeExecutable(join(execDir, "git-wish-notes"), [
      "#!/bin/sh",
      "# Plain shell subcommand; mentions wish in a comment without launching wish.",
      "printf '%s\\n' 'usage: git wish-notes [-v]' '    -v, --verbose         verbose'",
      "exit 0",
    ]),
  ]);

  const childEnv: Readonly<Record<string, string | undefined>> = {
    HOME: fakeHome,
    PATH: [fakeBinDir, "/bin"].join(delimiter),
  };
  return { fakeBinDir, fakeGitPath, fakeWishPath, wishLogPath, helpLogPath, childEnv };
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

it("按脚本内容剔除开头 exec wish 的 Tcl 子命令：假 wish 零触发、其余子命令全跑 -h、被剔项与已知图形子命令均被替身拒绝", async () => {
  const fx = await setupFakeGitWishFixture(tempDir);
  const pathValue = fx.childEnv["PATH"] ?? "";
  expect(pathValue.split(delimiter)).toEqual([fx.fakeBinDir, "/bin"]);
  expect(await listExecutablesInPath("wish", pathValue)).toEqual([fx.fakeWishPath]);

  const candidate: unknown = collectGitSubcommandHelps;
  assertCollectGitSubcommandHelps(candidate);
  const collected = await candidate({ gitBin: fx.fakeGitPath, env: fx.childEnv });

  expect(await readNonEmptyLines(fx.wishLogPath)).toEqual([]);

  expect(collected.skipped).toHaveLength(3);
  expect([...collected.skipped].sort()).toEqual(["gui--askpass", "gui--askyesno", "tk-panel"]);

  expect(collected.ran).toHaveLength(4);
  expect(collected.ran.map((entry) => entry.cmd).sort()).toEqual([
    "grep",
    "gui-check",
    "status",
    "wish-notes",
  ]);
  for (const entry of collected.ran) {
    expect(entry.helpText).toContain(`usage: git ${entry.cmd}`);
  }
  expect([...(await readNonEmptyLines(fx.helpLogPath))].sort()).toEqual([
    "grep -h",
    "gui-check -h",
    "status -h",
    "wish-notes -h",
  ]);

  const deniedSubcommands = new Set([
    ...collected.skipped,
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
