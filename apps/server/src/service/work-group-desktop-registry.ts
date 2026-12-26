import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { buildExecParams, formatExecFailure } from "./work-group-worktree-helpers.ts";

const REGISTRY_EXEC_TIMEOUT_SECONDS = 15;

/** 按 herdr-core 设备名给出那台机器上桌面工人注册表的路径；开头的 `~/` 由那台机器按自己的 `HOME` 展开。 */
export type DesktopRegistryPath = (machineName: string) => string;

export const homeDesktopRegistryPath: DesktopRegistryPath = () => "~/.agent-desktop/gemini-workers.json";

export interface DesktopRegistryDeps {
  readonly client: Pick<HerdrClientPort, "execOnMachine">;
  readonly logger: ServerLogger;
  /** 不给就整个跳过：隔离的后台不许回落到真实家目录。 */
  readonly registryPath: DesktopRegistryPath | undefined;
}

export interface DesktopRegistryWorktree {
  readonly machine: string;
  readonly worktreePath: string;
  /** 目录还在时解析出的真实路径；没有就只能在删完以后再解析。 */
  readonly realPath?: string;
}

/** 没有注册表就直接成功退出，连 python3 都不要求装。脚本和路径都走参数，不拼进命令。 */
const RUN_IF_REGISTRY_EXISTS = `script=$1 registry=$2
shift 2
case $registry in "~/"*) registry=$HOME/\${registry#"~/"} ;; esac
[ -e "$registry" ] || exit 0
exec python3 -c "$script" "$registry" "$@"`; // STOPGAP(#1703)

const REAL_PATHS_PY = `import json, os, sys
print(json.dumps([os.path.realpath(path) for path in sys.argv[2:]]))`;

/**
 * 外部脚本写注册表时持有同目录 gemini-ui.lock 的内核 flock，这里用同一把锁，重读、比对、替换都在一次持锁里做完。
 * 界面操作可能一握锁就是几分钟：先不拿锁看一眼，没有要去掉的条目就不去抢；要抢也只等 1.5 秒。
 */
const PRUNE_PY = `import datetime, fcntl, json, os, stat, sys, tempfile, time

registry = sys.argv[1]
targets = set(sys.argv[2:]) | {os.path.realpath(path) for path in sys.argv[2:]}

def read_bytes():
    with open(registry, "rb") as source:
        return source.read()

def parse(raw):
    doc = json.loads(raw.decode("utf-8"))
    if not isinstance(doc, dict) or not isinstance(doc.get("projects"), dict):
        raise ValueError("unrecognized registry structure")
    return doc

def is_gone(path):
    try:
        os.stat(path)
    except (FileNotFoundError, NotADirectoryError):
        return True
    except OSError:
        return False
    return False

def dead_keys(doc):
    return [key for key in doc["projects"] if key in targets and is_gone(key)]

def acquire(lock):
    deadline = time.monotonic() + 1.5
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if time.monotonic() >= deadline:
                sys.exit("registry lock is busy")
            time.sleep(0.05)

def replace_if_unchanged(raw, doc):
    text = json.dumps(doc, ensure_ascii=False, indent=2, allow_nan=False) + "\\n"
    data = text.encode("utf-8")
    fd, temp = tempfile.mkstemp(dir=os.path.dirname(registry), prefix=os.path.basename(registry) + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as target:
            os.fchmod(target.fileno(), stat.S_IMODE(os.stat(registry).st_mode))
            target.write(data)
            target.flush()
            os.fsync(target.fileno())
        if read_bytes() != raw:
            return False
        os.replace(temp, registry)
        temp = None
        return True
    finally:
        if temp is not None:
            os.unlink(temp)

def prune_locked():
    for _ in range(3):
        raw = read_bytes()
        doc = parse(raw)
        dead = dead_keys(doc)
        if not dead:
            return
        for key in dead:
            del doc["projects"][key]
        if "updated_at" in doc:
            doc["updated_at"] = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
        if replace_if_unchanged(raw, doc):
            return
    sys.exit("registry kept changing")

try:
    if dead_keys(parse(read_bytes())):
        lock = os.open(os.path.join(os.path.dirname(registry), "gemini-ui.lock"), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            acquire(lock)
            prune_locked()
        finally:
            os.close(lock)
except FileNotFoundError:
    pass
except (OSError, ValueError) as error:
    sys.exit(f"{type(error).__name__}: {error}")`;

/** 在一台机器上跑脚本并读它的输出；失败只记 warn，返回 null。 */
async function runOnRegistry<T>(
  deps: DesktopRegistryDeps, registryPath: DesktopRegistryPath,
  command: { readonly machine: string; readonly script: string; readonly paths: readonly string[] }, read: (stdout: string) => T,
): Promise<T | null> {
  const { machine, script, paths } = command;
  try {
    const argv = ["sh", "-c", RUN_IF_REGISTRY_EXISTS, "sh", script, registryPath(machine), ...paths];
    const res = await deps.client.execOnMachine(buildExecParams(machine, argv, REGISTRY_EXEC_TIMEOUT_SECONDS));
    if (!res.timed_out && res.code === 0) return read(res.stdout.toString("utf8").trim());
    deps.logger.warn("work_group_desktop_registry_failed", { machine, detail: formatExecFailure("desktop registry update", machine, res) });
  } catch (err: unknown) {
    deps.logger.warn("work_group_desktop_registry_failed", { machine, error: err instanceof Error ? err.message : String(err) });
  }
  return null;
}

function groupByMachine<T extends DesktopRegistryWorktree>(worktrees: readonly T[]): ReadonlyMap<string, readonly T[]> {
  return Map.groupBy(worktrees, (wt) => wt.machine);
}

/** 删工作目录之前调用：趁符号链接还在，把真实路径记下来。顺序不变；解析不了的原样返回，不抛错。 */
export async function resolveDesktopRegistryWorktrees<T extends DesktopRegistryWorktree>(
  deps: DesktopRegistryDeps, worktrees: readonly T[],
): Promise<readonly (T & DesktopRegistryWorktree)[]> {
  const { registryPath } = deps;
  if (registryPath === undefined) return worktrees;
  const realPaths = new Map<T, string>();
  await Promise.all([...groupByMachine(worktrees)].map(async ([machine, own]) => {
    const command = { machine, script: REAL_PATHS_PY, paths: own.map((wt) => wt.worktreePath) };
    const found = await runOnRegistry(deps, registryPath, command, (stdout) => (stdout === "" ? [] : parseJson(stdout, z.array(z.string()))));
    for (const [index, realPath] of (found ?? []).entries()) {
      const wt = own[index];
      if (wt !== undefined) realPaths.set(wt, realPath);
    }
  }));
  return worktrees.map((wt) => {
    const realPath = realPaths.get(wt);
    return realPath === undefined ? wt : { ...wt, realPath };
  });
}

/** 删完工作目录之后调用：去掉各台机器注册表里指向它们的条目；磁盘上还在的不动。失败只记 warn，不抛错。 */
export async function pruneDesktopRegistry(deps: DesktopRegistryDeps, removed: readonly DesktopRegistryWorktree[]): Promise<void> {
  const { registryPath } = deps;
  if (registryPath === undefined) return;
  await Promise.all([...groupByMachine(removed)].map(async ([machine, own]) => {
    const paths = new Set(own.flatMap((wt) => [wt.worktreePath, wt.realPath ?? wt.worktreePath]));
    await runOnRegistry(deps, registryPath, { machine, script: PRUNE_PY, paths: [...paths] }, () => undefined);
  }));
}
