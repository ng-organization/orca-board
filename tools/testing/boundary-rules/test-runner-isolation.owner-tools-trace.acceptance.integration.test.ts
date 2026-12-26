// #280 验收预写：第 2 条，#216 第 7 条测试帮手判 strace 输出的那一半收回 shims/ 例外。
// 经 PATH 找到的 git、gh（含所有子孙进程）对 orca 数据目录 <HOME>/.local/share/orca-board、状态目录
// <HOME>/.local/state/orca-board 下任何路径（含目录本身）的任何系统调用都算违规：只读打开、执行、看元数据
// （stat、access、readlink）、写，成功失败都算。配置目录 <HOME>/.config/orca-board 照旧：只准只读私人词
// gitleaks-private.toml 和 release-keys/、看配置目录本身的元数据；兄弟目录 orca-board-shims/ 不算数据目录。
// 不跑 strace、不靠本机有没有装替身：在临时目录里写造出来的 strace 输出（照帮手跑的
// `strace -f -ff -qq -y -s 4096 -e trace=%file -o <目录>/t` 的格式，每个进程一个 t.<pid> 文件），交给帮手判。
// <HOME> 是帮手自己用的系统账号家目录，运行时算（userInfo().homedir），只当字符串写进这些假的输出行。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { violationsInTrace } from "./test-runner-isolation.owner-tools.acceptance.integration-helper.ts";

const HOME = userInfo().homedir;
const DATA = `${HOME}/.local/share/orca-board`;
const STATE = `${HOME}/.local/state/orca-board`;
const CONFIG = `${HOME}/.config/orca-board`;
const NEW_SHIMS = `${HOME}/.local/share/orca-board-shims`;
const RELEASE = "0123abcd-89abcdef";
const OLD_RELEASE_DIR = `${DATA}/shims/releases/${RELEASE}`;
const NEW_RELEASE_DIR = `${NEW_SHIMS}/releases/${RELEASE}`;
const CWD = "/tmp/orca-280-work";
const DIR_PREFIX = "orca-280-trace-";

const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    if (dir.startsWith(`${tmpdir()}/${DIR_PREFIX}`)) rmSync(dir, { recursive: true, force: true });
  }
});

/** 临时目录里写假的 strace -ff 输出：键是进程号，值是这个进程的输出行。返回这个跟踪目录。 */
function traceDir(byPid: Readonly<Record<string, readonly string[]>>): string {
  const dir = mkdtempSync(join(tmpdir(), DIR_PREFIX));
  createdDirs.push(dir);
  for (const [pid, lines] of Object.entries(byPid)) writeFileSync(join(dir, `t.${pid}`), `${lines.join("\n")}\n`, "utf8");
  return dir;
}

function violationsOf(lines: readonly string[]): string[] {
  return violationsInTrace(traceDir({ "4242": lines }), "git push");
}

// 照 strace -y 的写法造行：fd 后面尖括号里是它对应的路径，返回的 fd 也带路径。
const line = {
  openRead: (p: string): string => `openat(AT_FDCWD<${CWD}>, "${p}", O_RDONLY|O_CLOEXEC) = 3<${p}>`,
  openDir: (p: string): string => `openat(AT_FDCWD<${CWD}>, "${p}", O_RDONLY|O_NONBLOCK|O_CLOEXEC|O_DIRECTORY) = 3<${p}>`,
  openMissing: (p: string): string =>
    `openat(AT_FDCWD<${CWD}>, "${p}", O_RDONLY|O_CLOEXEC) = -1 ENOENT (No such file or directory)`,
  openReadAt: (dir: string, rel: string): string =>
    `openat(3<${dir}>, "${rel}", O_RDONLY|O_CLOEXEC) = 4<${dir}/${rel}>`,
  openWrite: (p: string): string => `openat(AT_FDCWD<${CWD}>, "${p}", O_WRONLY|O_CREAT|O_TRUNC|O_CLOEXEC, 0666) = 3<${p}>`,
  openAppend: (p: string): string => `openat(AT_FDCWD<${CWD}>, "${p}", O_WRONLY|O_APPEND|O_CLOEXEC) = 3<${p}>`,
  execve: (p: string): string => `execve("${p}", ["git", "push", "-q"], 0x7ffd5e8c1a38 /* 31 vars */) = 0`,
  newfstatat: (p: string): string =>
    `newfstatat(AT_FDCWD<${CWD}>, "${p}", {st_mode=S_IFDIR|0700, st_size=4096, ...}, 0) = 0`,
  newfstatatMissing: (p: string): string =>
    `newfstatat(AT_FDCWD<${CWD}>, "${p}", 0x7ffd5e8c1a00, 0) = -1 ENOENT (No such file or directory)`,
  fstatFd: (p: string): string =>
    `newfstatat(3<${p}>, "", {st_mode=S_IFREG|0444, st_size=1024, ...}, AT_EMPTY_PATH) = 0`,
  statx: (p: string): string =>
    `statx(AT_FDCWD<${CWD}>, "${p}", AT_STATX_SYNC_AS_STAT, STATX_ALL, {stx_mask=STATX_BASIC_STATS|STATX_MNT_ID, stx_attributes=0, stx_mode=S_IFDIR|0700, stx_size=4096, ...}) = 0`,
  access: (p: string): string => `access("${p}", R_OK) = 0`,
  faccessat2: (p: string): string => `faccessat2(AT_FDCWD<${CWD}>, "${p}", X_OK, AT_EACCESS) = 0`,
  readlink: (p: string): string => `readlink("${p}", "releases/${RELEASE}", 4095) = 26`,
  readlinkat: (p: string): string => `readlinkat(AT_FDCWD<${CWD}>, "${p}", "releases/${RELEASE}", 4095) = 26`,
  mkdir: (p: string): string => `mkdir("${p}", 0700) = 0`,
  unlinkat: (p: string): string => `unlinkat(AT_FDCWD<${CWD}>, "${p}", 0) = 0`,
} as const;

const REPORTED: readonly { readonly name: string; readonly line: string }[] = [
  // 数据目录下 shims/（替身旧位置）：现在这些都放行，收回例外后要报。
  { name: "只读打开数据目录 shims/ 下替身自己的文件", line: line.openRead(`${OLD_RELEASE_DIR}/check-git-push.mjs`) },
  { name: "经 fd 相对路径只读打开数据目录 shims/ 下的文件", line: line.openReadAt(OLD_RELEASE_DIR, "lib/scan.mjs") },
  { name: "执行数据目录 shims/ 下的程序", line: line.execve(`${OLD_RELEASE_DIR}/bin/git`) },
  { name: "stat 数据目录 shims/ 下的文件", line: line.newfstatat(`${OLD_RELEASE_DIR}/check-git-push.mjs`) },
  { name: "对打开的 shims/ 下文件 fstat（AT_EMPTY_PATH）", line: line.fstatFd(`${OLD_RELEASE_DIR}/check-git-push.mjs`) },
  { name: "faccessat2 数据目录 shims/ 本身", line: line.faccessat2(`${DATA}/shims`) },
  { name: "readlink 数据目录 shims/current", line: line.readlink(`${DATA}/shims/current`) },
  { name: "readlinkat 数据目录 shims/current", line: line.readlinkat(`${DATA}/shims/current`) },
  // 数据目录本身看元数据：现在当「允许文件的上级」放行，收回后要报。
  { name: "newfstatat 数据目录本身", line: line.newfstatat(DATA) },
  { name: "statx 数据目录本身", line: line.statx(DATA) },
  { name: "access 数据目录本身", line: line.access(DATA) },
  { name: "readlink 数据目录本身", line: line.readlink(DATA) },
  // 数据目录里别的东西：现在就报，收回后照样报。
  { name: "只读打开数据目录里的数据库", line: line.openRead(`${DATA}/orca-board.sqlite`) },
  { name: "只读打开数据目录本身（列目录）", line: line.openDir(DATA) },
  { name: "只读打开数据目录里不存在的文件（ENOENT）", line: line.openMissing(`${DATA}/no-such-file`) },
  { name: "stat 数据目录里不存在的文件（ENOENT）", line: line.newfstatatMissing(`${DATA}/no-such-file`) },
  { name: "在数据目录 shims/ 下写文件", line: line.openWrite(`${OLD_RELEASE_DIR}/check-git-push.mjs.tmp`) },
  { name: "在数据目录里建目录", line: line.mkdir(`${DATA}/shims/tmp`) },
  { name: "删数据目录里的文件", line: line.unlinkat(`${DATA}/orca-board.lock`) },
  // 状态目录：任何调用都报。
  { name: "只读打开状态目录里的日志", line: line.openRead(`${STATE}/logs/orca-board.log`) },
  { name: "newfstatat 状态目录本身", line: line.newfstatat(STATE) },
  { name: "access 状态目录里的文件", line: line.access(`${STATE}/orca-board.pid`) },
  { name: "readlink 状态目录里的路径", line: line.readlink(`${STATE}/current`) },
  { name: "追加写状态目录里的日志", line: line.openAppend(`${STATE}/logs/orca-board.log`) },
  // 配置目录：私人词、release-keys/ 以外照旧报，写私人词也照旧报。
  { name: "只读打开配置目录里的 config.toml", line: line.openRead(`${CONFIG}/config.toml`) },
  { name: "写配置目录里的私人词", line: line.openWrite(`${CONFIG}/gitleaks-private.toml`) },
];

for (const item of REPORTED) {
  it(`#280 2 ${item.name}：报违规`, () => {
    expect(violationsOf([item.line])).not.toEqual([]);
  });
}

const NOT_REPORTED: readonly { readonly name: string; readonly line: string }[] = [
  { name: "只读打开配置目录里的私人词 gitleaks-private.toml", line: line.openRead(`${CONFIG}/gitleaks-private.toml`) },
  { name: "只读打开配置目录 release-keys/ 里的公钥", line: line.openRead(`${CONFIG}/release-keys/orca-release-1.pub`) },
  { name: "stat 配置目录 release-keys/ 本身", line: line.newfstatat(`${CONFIG}/release-keys`) },
  { name: "newfstatat 配置目录本身", line: line.newfstatat(CONFIG) },
  { name: "statx 配置目录本身", line: line.statx(CONFIG) },
  { name: "access 配置目录本身", line: line.access(CONFIG) },
  { name: "readlink 配置目录本身", line: line.readlink(CONFIG) },
  { name: "只读打开兄弟目录 orca-board-shims/ 下替身的文件", line: line.openRead(`${NEW_RELEASE_DIR}/check-git-push.mjs`) },
  { name: "经 fd 相对路径只读打开 orca-board-shims/ 下的文件", line: line.openReadAt(NEW_RELEASE_DIR, "lib/scan.mjs") },
  { name: "执行 orca-board-shims/ 下的程序", line: line.execve(`${NEW_RELEASE_DIR}/bin/git`) },
  { name: "newfstatat 兄弟目录 orca-board-shims 本身", line: line.newfstatat(NEW_SHIMS) },
  { name: "readlink orca-board-shims/current", line: line.readlink(`${NEW_SHIMS}/current`) },
  { name: "stat 数据目录的上级 <HOME>/.local/share", line: line.newfstatat(`${HOME}/.local/share`) },
  { name: "execve 只在 argv 里带数据目录路径", line: `execve("/usr/bin/env", ["env", "${DATA}/db"], 0x7ffd5e8c1a38 /* 31 vars */) = 0` },
];

for (const item of NOT_REPORTED) {
  it(`#280 2 ${item.name}：照旧不报`, () => {
    expect(violationsOf([item.line])).toEqual([]);
  });
}

it("#280 2 新位置替身一次推送的整段跟踪（多个进程）：碰的只有 orca-board-shims/、私人词、release-keys/、配置目录本身，不报", () => {
  const dir = traceDir({
    "4242": [
      line.execve("/usr/bin/node"),
      line.openRead("/etc/ld.so.cache"),
      line.newfstatat(NEW_SHIMS),
      line.readlink(`${NEW_SHIMS}/current`),
      line.openRead(`${NEW_RELEASE_DIR}/check-git-push.mjs`),
      line.fstatFd(`${NEW_RELEASE_DIR}/check-git-push.mjs`),
      line.newfstatat(CONFIG),
      line.openRead(`${CONFIG}/gitleaks-private.toml`),
      line.openRead(`${CONFIG}/release-keys/orca-release-1.pub`),
    ],
    "4243": [line.execve("/usr/bin/git"), line.openRead(`${CWD}/.git/config`), line.newfstatat(`${HOME}/.gitconfig`)],
    "4244": [line.execve(`${NEW_RELEASE_DIR}/bin/gitleaks`), line.openWrite(`${CWD}/.git/orca-scan.tmp`)],
  });
  expect(violationsInTrace(dir, "git push")).toEqual([]);
});

it("#280 2 跟踪目录里多个进程的输出，只有后一个进程 readlink 了数据目录 shims/current：报违规", () => {
  const dir = traceDir({
    "4242": [line.execve("/usr/bin/node"), line.openRead(`${NEW_RELEASE_DIR}/check-git-push.mjs`)],
    "4243": [line.execve("/usr/bin/git"), line.readlink(`${DATA}/shims/current`)],
  });
  expect(violationsInTrace(dir, "git push")).not.toEqual([]);
});
