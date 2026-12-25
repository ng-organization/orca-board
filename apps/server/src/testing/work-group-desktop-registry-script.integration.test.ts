// 桌面工人注册表：发给各台机器的脚本在临时目录里真跑一遍，补解散那条路盖不到的几样——怪路径、看不进去的目录、不守锁的写入者、文件权限。
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import type { ServerLogger } from "../adapters/logger.ts";
import { homeDesktopRegistryPath, pruneDesktopRegistry, resolveDesktopRegistryWorktrees, type DesktopRegistryDeps } from "../service/work-group-desktop-registry.ts";
import { runLocalCommand } from "./work-groups-gc-sweep-test-fixture.ts";

const ODD_NAME = `it's  "odd" $(x) * ü`;
/** 替换前会 fsync 临时文件：第一次 fsync 时不拿锁直接往注册表里加一条。 */
const RUDE_WRITER = `import json, os
real_fsync = os.fsync
def fsync(fd):
    os.fsync = real_fsync
    path = os.environ["RUDE_REGISTRY"]
    with open(path, encoding="utf-8") as source:
        doc = json.load(source)
    doc["projects"]["/rude"] = {}
    with open(path, "w", encoding="utf-8") as target:
        json.dump(doc, target)
    real_fsync(fd)
os.fsync = fsync
`;

let root = "";
let registry = "";
let warns: unknown[] = [];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "desktop-registry-")));
  registry = join(root, "ho me", ".agent-desktop", "gemini-workers.json");
  mkdirSync(join(root, "ho me", ".agent-desktop"), { recursive: true });
  warns = [];
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function deps(env: readonly string[] = []): DesktopRegistryDeps {
  const quiet = (): void => undefined;
  const logger: ServerLogger = {
    debug: quiet, info: quiet, error: quiet, operation: quiet, usage: quiet, registerRemoteMachines: quiet, getDroppedCount: () => 0,
    warn: (event, fields) => { warns.push({ event, ...fields }); },
  };
  const client: DesktopRegistryDeps["client"] = { execOnMachine: (params) => runLocalCommand(["env", `HOME=${join(root, "ho me")}`, ...env, ...params.argv], root, params.timeoutSeconds) };
  return { client, logger, registryPath: homeDesktopRegistryPath };
}
const seed = (keys: readonly string[]): void => { writeFileSync(registry, JSON.stringify({ version: 1, projects: Object.fromEntries(keys.map((key) => [key, {}])) }), "utf8"); };
const keys = (): readonly string[] => Object.keys(parseJson(readFileSync(registry, "utf8"), z.looseObject({ projects: z.record(z.string(), z.unknown()) })).projects);

it("路径带空格、引号、美元括号、星号，又经过已经消失的符号链接，照样认得出；家目录带空格也行", async () => {
  const [real, alias] = [join(root, `real ${ODD_NAME}`), join(root, `alias ${ODD_NAME}`)];
  const [viaAlias, direct] = [join(real, ODD_NAME), join(root, `${ODD_NAME} direct`)];
  mkdirSync(viaAlias, { recursive: true });
  symlinkSync(real, alias);
  seed([viaAlias, direct, "/kept"]);
  const resolved = await resolveDesktopRegistryWorktrees(deps(), [{ machine: "m1", worktreePath: join(alias, ODD_NAME) }, { machine: "m1", worktreePath: direct }]);
  rmSync(real, { recursive: true });
  rmSync(alias);
  await pruneDesktopRegistry(deps(), resolved);
  expect(warns).toEqual([]);
  expect(keys()).toEqual(["/kept"]);
});

// test-guard-reason: root 下 chmod 0o000 对进程仍可读写，无法模拟无权限目录
it.skipIf(process.getuid?.() === 0)("上一级目录没有权限、看不出在不在的，条目保留", async () => {
  const locked = join(root, "locked");
  const [hidden, gone] = [join(locked, "wt"), join(root, "gone")];
  mkdirSync(hidden, { recursive: true });
  seed([hidden, gone]);
  chmodSync(locked, 0o000);
  try {
    await pruneDesktopRegistry(deps(), [{ machine: "m1", worktreePath: hidden }, { machine: "m1", worktreePath: gone }]);
  } finally {
    chmodSync(locked, 0o700);
  }
  expect(keys()).toEqual([hidden]);
});

it("替换前有人不拿锁改了注册表：重读再改，新条目还在，不留临时文件", async () => {
  const gone = join(root, "gone");
  const python = join(root, "python");
  mkdirSync(python);
  writeFileSync(join(python, "sitecustomize.py"), RUDE_WRITER, "utf8");
  seed([gone, "/kept"]);
  await pruneDesktopRegistry(deps([`PYTHONPATH=${python}`, `RUDE_REGISTRY=${registry}`, "PYTHONDONTWRITEBYTECODE=1"]), [{ machine: "m1", worktreePath: gone }]);
  expect(warns).toEqual([]);
  expect(keys()).toEqual(["/kept", "/rude"]);
  expect(readdirSync(join(root, "ho me", ".agent-desktop")).sort()).toEqual(["gemini-ui.lock", "gemini-workers.json"]);
});

it("替换以后文件权限不变", async () => {
  const gone = join(root, "gone");
  seed([gone, "/kept"]);
  chmodSync(registry, 0o640);
  await pruneDesktopRegistry(deps(), [{ machine: "m1", worktreePath: gone }]);
  expect(keys()).toEqual(["/kept"]);
  expect(statSync(registry).mode & 0o777).toBe(0o640);
});
