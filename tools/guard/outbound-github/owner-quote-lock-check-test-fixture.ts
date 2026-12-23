// #804 验收预写共用判定小工具：报错里该有什么（SQLite 锁类错误码、占锁者 pid 与操作、没登记的说明）、
// 不该有什么（临时目录、本机家目录、用户名、机器名、会话号、原话），以及缓存目录的权限、活库是否还是原来那份。
// 判泄露时只回报「哪一类」漏了；失败提示里的敏感信息先换成「<类别>」，不把本机用户名、机器名、路径打进测试输出。
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { join, relative } from "node:path";
import { FRESH_SESSION, SEED_SESSION, SYNTH } from "./owner-quote-lock-test-fixture.ts";

/** 报错里写明 SQLite 锁类错误码。 */
export const SQLITE_LOCK_CODE_RE = /SQLITE_(?:BUSY|LOCKED)/u;
/** 报错里说明占锁者在做哪类操作。 */
export const OPERATION_RE = /更新|重建|重置|同步|索引|写入|初始化|校验|修复/u;
/** 报错里说明占锁者没登记到本工具链（外部或未知进程）。 */
export const UNREGISTERED_HOLDER_RE = /未登记|无法识别|未知|外部/u;

/** 报错里把占锁者的操作说成「更新」（同步点停住的都是更新那一步）。 */
export const UPDATE_OPERATION_RE = /更新/u;

/** 报错里点名占锁进程号：`pid=<号>`。 */
export function holderPidRe(pid: number): RegExp {
  return new RegExp(`pid=${String(pid)}(?!\\d)`, "u");
}

/** 这些进程里，号码出现在报错里的有哪几个（只回称呼；不管报错怎么写号码，出现就算点到）。 */
export function mentionedProcesses(text: string, pids: Readonly<Record<string, number>>): readonly string[] {
  return Object.entries(pids)
    .filter(([, pid]) => new RegExp(`(?<!\\d)${String(pid)}(?!\\d)`, "u").test(text))
    .map(([label]) => label);
}

function withRealpath(paths: readonly string[]): readonly string[] {
  return paths.flatMap((p) => (existsSync(p) ? [p, realpathSync(p)] : [p]));
}

function sensitiveGroups(extra: Readonly<Record<string, readonly string[]>>): ReadonlyArray<readonly [string, readonly string[]]> {
  const user = userInfo();
  const host = hostname().split(".")[0] ?? "";
  return Object.entries({
    临时目录: withRealpath([tmpdir()]),
    本机家目录: [user.homedir],
    用户名: user.username.length >= 4 ? [user.username] : [],
    机器名: host.length >= 4 ? [host] : [],
    对话文件: [".jsonl"],
    ...extra,
  });
}

/** 文字里漏出来的敏感信息类别（只回类别名）。extra 里放本测试的目录、会话号、原话。 */
export function leakedCategories(text: string, extra: Readonly<Record<string, readonly string[]>>): readonly string[] {
  return sensitiveGroups(extra)
    .filter(([, needles]) => needles.some((n) => n.length > 0 && text.includes(n)))
    .map(([label]) => label);
}

/** 把敏感信息换成「<类别>」后的文字，失败时当提示打印。 */
export function redactSensitive(text: string, extra: Readonly<Record<string, readonly string[]>>): string {
  let out = text;
  for (const [label, needles] of sensitiveGroups(extra)) {
    for (const n of needles) if (n.length > 0) out = out.split(n).join(`<${label}>`);
  }
  return out;
}

/** 本测试的目录、会话号、原话（判泄露用）。 */
export function workspaceSecrets(root: string): Readonly<Record<string, readonly string[]>> {
  return {
    测试目录: withRealpath([root]),
    会话号: [SEED_SESSION, FRESH_SESSION],
    原话: [SYNTH.seedQuote, SYNTH.bulkQuote, SYNTH.freshQuote],
  };
}

/** 缓存目录里权限不对的条目（相对路径 → 八进制权限）：目录应 0700，文件应 0600。 */
export function wrongModes(cacheDir: string): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const mode = statSync(full).mode & 0o777;
      const want = entry.isDirectory() ? 0o700 : 0o600;
      if (mode !== want) out[relative(cacheDir, full)] = mode.toString(8);
      if (entry.isDirectory()) walk(full);
    }
  };
  const rootMode = statSync(cacheDir).mode & 0o777;
  if (rootMode !== 0o700) out["."] = rootMode.toString(8);
  walk(cacheDir);
  return out;
}

export function inodeOf(filePath: string): bigint {
  return statSync(filePath, { bigint: true }).ino;
}
