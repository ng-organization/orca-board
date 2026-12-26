// 验收打回：账一时写不进、报错又被调用方吞掉、之后账恢复正常时，自己建的目录不能悄悄漏过去。
// 只看外面看得到的结果：目录没留下，或者收尾报错点名它，两种都算对；怎么修不在这里锁死。
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkNoNewOrcaEntries, takeOrcaEntriesSnapshot, type OrcaEntriesSnapshot } from "./temp-cleanup-leak-check.ts";
import { ledgerFileOf } from "./temp-ledger-recorder.ts";
import { closeTempLedger, leaveTempLedger, openTempLedger } from "./temp-ledger.ts";

let root: string;
let runRoot: string;
let shared: string;
let snapshot: OrcaEntriesSnapshot;

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "temp-ledger-write-failure-")));
  runRoot = join(root, "run");
  shared = join(root, "shared");
  fs.mkdirSync(runRoot);
  fs.mkdirSync(shared);
  snapshot = await takeOrcaEntriesSnapshot(shared, shared);
  openTempLedger({ runRoot, baseDirs: [shared] });
});

afterEach(() => {
  leaveTempLedger(runRoot);
  fs.rmSync(root, { recursive: true, force: true });
});

/** 账只读的这段时间里跑 make，之后恢复；make 里的报错由调用方吞掉。 */
async function whileLedgerIsReadOnly(make: () => Promise<void> | void): Promise<void> {
  fs.chmodSync(ledgerFileOf(runRoot), 0o400);
  try {
    await make();
  } finally {
    fs.chmodSync(ledgerFileOf(runRoot), 0o600);
  }
}

/** 收尾报的错；读账时报的和对名单时报的都算，没报错就是空字符串。 */
async function closingError(): Promise<string> {
  try {
    const { leakMessage } = await checkNoNewOrcaEntries(snapshot, { ownPaths: closeTempLedger(runRoot) });
    return leakMessage ?? "";
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** 留在共用目录里、收尾报错又没点名的条目。 */
async function silentLeftovers(): Promise<string[]> {
  const left = fs.readdirSync(shared);
  const message = await closingError();
  return left.filter((name) => !message.includes(name));
}

/** 子进程只拿到基址和名字开头，名字由它自己定；返回它是不是正常退出。 */
function childMakes(prefix: string): boolean {
  const script = "require('node:fs').mkdtempSync(require('node:path').join(process.argv[1], process.argv[2]));";
  return spawnSync(process.execPath, ["-e", script, shared, prefix], { stdio: "ignore" }).status === 0;
}

describe("temp ledger write failure that the caller swallowed", () => {
  it("does not lose directories this process made while the ledger was briefly unwritable", async () => {
    const swallowed: string[] = [];
    await whileLedgerIsReadOnly(async () => {
      try { fs.mkdtempSync(join(shared, "orca-sync-")); } catch (err: unknown) { swallowed.push(`sync: ${String(err)}`); }
      await promisify(fs.mkdtemp)(join(shared, "orca-callback-")).catch((err: unknown) => swallowed.push(`callback: ${String(err)}`));
      await fs.promises.mkdtemp(join(shared, "orca-promise-")).catch((err: unknown) => swallowed.push(`promise: ${String(err)}`));
    });
    expect(swallowed.map((text) => text.split(":")[0])).toEqual(["sync", "callback", "promise"]);
    expect(await silentLeftovers()).toEqual([]);
  });

  it("does not lose a directory a Node child made while the ledger was briefly unwritable", async () => {
    // 对照：账好的时候，同一个子进程确实建得成、也记得上；免得子进程根本没跑起来也算过。
    expect(childMakes("orca-healthy-")).toBe(true);
    expect(fs.readdirSync(shared)).toEqual([expect.stringMatching(/^orca-healthy-/u)]);
    await whileLedgerIsReadOnly(() => {
      expect(childMakes("orca-child-")).toBe(false);
    });
    expect(await silentLeftovers()).toEqual([]);
  });

  it("hooks named imports from node:fs bound before openTempLedger via syncBuiltinESMExports", () => {
    const childRun = join(root, "child-run");
    fs.mkdirSync(childRun);
    const ledgerUrl = new URL("./temp-ledger.ts", import.meta.url).href;
    const target = join(shared, "orca-named-esm-sync");
    const childScript = [
      'import { mkdirSync } from "node:fs";',
      `const { openTempLedger, closeTempLedger } = await import(${JSON.stringify(ledgerUrl)});`,
      `openTempLedger({ runRoot: ${JSON.stringify(childRun)}, baseDirs: [${JSON.stringify(shared)}] });`,
      `mkdirSync(${JSON.stringify(target)});`,
      `console.log(JSON.stringify([...closeTempLedger(${JSON.stringify(childRun)})]));`,
    ].join("\n");
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"] },
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim()).toContain("orca-named-esm-sync");
  });
});
