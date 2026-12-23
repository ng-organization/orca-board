// @vitest-environment happy-dom
// 界面测试起的 Node 子进程、孙进程建的东西也要进账：预加载的路径在 happy-dom 里照样得算对。
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { closeTempLedger, leaveTempLedger, openTempLedger } from "./temp-ledger.ts";

/** 子进程只拿到基址和名字开头，完整路径不出现在命令里，免得被「参数里写着完整路径」那条代劳。 */
const LEAVES = "require('node:fs').mkdtempSync(require('node:path').join(process.argv[1], process.argv[2]));";
const LEAVES_AND_SPAWNS =
  `${LEAVES} require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(LEAVES)}, process.argv[1], process.argv[3]]);`;

let root: string;
let runRoot: string;
let shared: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "temp-ledger-dom-child-")));
  runRoot = join(root, "run");
  shared = join(root, "shared");
  fs.mkdirSync(runRoot);
  fs.mkdirSync(shared);
  openTempLedger({ runRoot, baseDirs: [shared] });
});

afterEach(() => {
  leaveTempLedger(runRoot);
  fs.rmSync(root, { recursive: true, force: true });
});

it("records what Node children and grandchildren of a browser-like test create", async () => {
  const sync = spawnSync(process.execPath, ["-e", LEAVES_AND_SPAWNS, shared, "orca-sync-child-", "orca-grandchild-"], { encoding: "utf8" });
  expect({ status: sync.status, stderr: sync.stderr }).toEqual({ status: 0, stderr: "" });
  const child = spawn(process.execPath, ["-e", LEAVES, shared, "orca-async-child-"], { stdio: "ignore" });
  expect(await once(child, "close")).toEqual([0, null]);
  const present = fs.readdirSync(shared).sort();
  expect(present).toHaveLength(3);
  expect([...closeTempLedger(runRoot)].map((path) => basename(path)).sort()).toEqual(present);
});
