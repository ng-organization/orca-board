// 桌面工人注册表验收夹具（脚本部分）：往假设备里放一个守规矩的「外部脚本」和几个替身钩子，把并发时机做成必现。
//
// - 外部脚本 writer.py：先拿注册表同目录 gemini-ui.lock 的内核 flock，再读、加一条、写临时文件、改名替换，跟真的外部脚本一个写法。
// - 替换前的钩子：control/arm-replace 在时，被测命令即将把新内容改名替换到注册表的那一刻（python 的 os.replace / os.rename，
//   或 PATH 里的 mv），先放外部脚本进来写。被测命令没拿锁，外部脚本当场写成、随后被盖掉；拿了锁，外部脚本就排队、等锁放了再写。
// - 拿锁的钩子：python 的 fcntl.flock 或 PATH 里的 lockf / flock 一动手就留下 control/lock-attempted，占锁的一方据此放手。
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const REGISTRY_FILE = "gemini-workers.json";
export const HOOK_DIR_ENV = "ORCA_REGISTRY_HOOK_DIR";

const WRITER = `import fcntl, json, os, sys, time

mode, registry, control, key = sys.argv[1:5]

def mark(name):
    open(os.path.join(control, name), "a").close()

def wait_for(name):
    deadline = time.monotonic() + 30
    while not os.path.exists(os.path.join(control, name)) and time.monotonic() < deadline:
        time.sleep(0.005)

def add():
    with open(registry, encoding="utf-8") as source:
        doc = json.load(source)
    doc["projects"][key] = {"window": "external-writer"}
    with open(registry + ".external", "w", encoding="utf-8") as target:
        json.dump(doc, target, ensure_ascii=False)
    os.replace(registry + ".external", registry)

lock = os.open(os.path.join(os.path.dirname(registry), "gemini-ui.lock"), os.O_RDWR | os.O_CREAT, 0o600)
if mode == "hold":
    fcntl.flock(lock, fcntl.LOCK_EX)
    mark("lock-held")
    wait_for("lock-attempted" if key else "release-lock")
else:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        mark("writer-blocked")
        fcntl.flock(lock, fcntl.LOCK_EX)
if key:
    add()
    mark("writer-done")
os.close(lock)
`;

const HOOK = `import fcntl, os, subprocess, sys, time

CONTROL = os.environ["${HOOK_DIR_ENV}"]
WRITER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "writer.py")
real_rename = os.rename
real_flock = fcntl.flock

def path_of(name):
    return os.path.join(CONTROL, name)

def lock_attempted():
    open(path_of("lock-attempted"), "a").close()

def before_replace(target):
    if os.path.basename(os.fsdecode(target)) != "${REGISTRY_FILE}":
        return
    try:
        real_rename(path_of("arm-replace"), path_of("replace-fired"))
    except FileNotFoundError:
        return
    with open(path_of("replace-fired"), encoding="utf-8") as armed:
        key = armed.read()
    env = {k: v for k, v in os.environ.items() if k not in ("PYTHONPATH", "${HOOK_DIR_ENV}")}
    quiet = subprocess.DEVNULL
    subprocess.Popen([sys.executable, WRITER, "add", os.path.realpath(target), CONTROL, key],
                     env=env, stdin=quiet, stdout=quiet, stderr=quiet, start_new_session=True)
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if os.path.exists(path_of("writer-done")) or os.path.exists(path_of("writer-blocked")):
            return
        time.sleep(0.005)

class Replace:
    def __init__(self, real):
        self.real = real
    def __call__(self, src, dst, **kwargs):
        before_replace(dst)
        return self.real(src, dst, **kwargs)

class Flock:
    def __call__(self, fd, operation):
        if operation & fcntl.LOCK_EX:
            lock_attempted()
        return real_flock(fd, operation)

if __name__ == "__main__":
    if sys.argv[1] == "lock":
        lock_attempted()
    else:
        before_replace(sys.argv[-1])
else:
    os.replace = Replace(os.replace)
    os.rename = Replace(os.rename)
    fcntl.flock = Flock()
`;

const SITE = `import os
if "${HOOK_DIR_ENV}" in os.environ:
    import registry_hook
`;

function shim(hookPath: string, event: string, real: string): string {
  return `#!/bin/sh\npython3 '${hookPath}' ${event} "$@"\nexec ${real} "$@"\n`;
}

export interface RegistryHookPaths {
  /** 放在 PATH 最前面的替身目录。 */
  readonly binDir: string;
  /** PYTHONPATH：里面的 sitecustomize 装上钩子。 */
  readonly pythonDir: string;
  readonly writer: string;
}

export function installRegistryHooks(hostDir: string): RegistryHookPaths {
  const binDir = join(hostDir, "shims", "bin");
  const pythonDir = join(hostDir, "shims", "python");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(pythonDir, { recursive: true });
  const hook = join(pythonDir, "registry_hook.py");
  const writer = join(pythonDir, "writer.py");
  writeFileSync(writer, WRITER, "utf8");
  writeFileSync(hook, HOOK, "utf8");
  writeFileSync(join(pythonDir, "sitecustomize.py"), SITE, "utf8");
  for (const [name, event, real] of [["mv", "replace", "/bin/mv"], ["lockf", "lock", "/usr/bin/lockf"], ["flock", "lock", "/usr/bin/flock"]] as const) {
    if (!existsSync(real)) continue;
    writeFileSync(join(binDir, name), shim(hook, event, real), "utf8");
    chmodSync(join(binDir, name), 0o755);
  }
  return { binDir, pythonDir, writer };
}
